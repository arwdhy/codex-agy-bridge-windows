// Persistent session & upstream catalog store with Windows-safe atomic rename.
// Splits session markers (state.json) from cached upstream GPT catalogs (state.catalogs.json)
// so frequent turns stay small while desktop model picker survives brief upstream hiccups.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BRIDGE_HOME, stripBom } from './config.js';

export const CATALOG_KEY_LIMIT = 16;
const SAVE_DELAY_MS = 200;
const CATALOG_SAVE_DELAY_MS = 60_000;
const WIN_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function digest(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function renameSyncSafe(src, dest) {
  if (process.platform !== 'win32') {
    fs.renameSync(src, dest);
    return;
  }
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      if (!WIN_RETRY_CODES.has(err?.code) || attempt === maxAttempts) throw err;
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      } catch {
        // ignore
      }
    }
  }
}

function readJson(file) {
  let text;
  try {
    text = stripBom(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? { text, value } : null;
  } catch {
    return null;
  }
}

export function catalogFileFor(stateFile) {
  return stateFile.endsWith('.json') ? `${stateFile.slice(0, -5)}.catalogs.json` : `${stateFile}.catalogs.json`;
}

function emptyCatalogs() {
  return { latest: null, keys: {}, bodies: {} };
}

export class State {
  constructor(
    file = path.join(BRIDGE_HOME, 'state.json'),
    { catalogFile = catalogFileFor(file), catalogKeyLimit = CATALOG_KEY_LIMIT, catalogSaveDelayMs = CATALOG_SAVE_DELAY_MS } = {},
  ) {
    this.file = file;
    this.catalogFile = catalogFile;
    this.catalogKeyLimit = catalogKeyLimit;
    this.catalogSaveDelayMs = catalogSaveDelayMs;
    this.data = { sessions: {}, contextWindows: {}, usageLog: [], catalogs: emptyCatalogs() };
    this.timer = null;
    this.catalogTimer = null;
    this.dirty = { state: false, catalogs: false };
    this.written = { state: null, catalogs: null };
    this.bytes = { state: 0, catalogs: 0 };
    this.counters = { writes: 0, skippedWrites: 0, writeErrors: 0, unchangedCatalogs: 0 };

    const loaded = readJson(file);
    if (loaded) {
      if (loaded.value.sessions && typeof loaded.value.sessions === 'object') this.data.sessions = loaded.value.sessions;
      if (loaded.value.contextWindows && typeof loaded.value.contextWindows === 'object') this.data.contextWindows = loaded.value.contextWindows;
      if (Array.isArray(loaded.value.usageLog)) this.data.usageLog = loaded.value.usageLog;
      this.written.state = digest(loaded.text);
      this.bytes.state = Buffer.byteLength(loaded.text);
    }

    const loadedCatalogs = readJson(this.catalogFile);
    if (loadedCatalogs) {
      this.data.catalogs = this.normalizeCatalogs(loadedCatalogs.value);
      this.written.catalogs = digest(loadedCatalogs.text);
      this.bytes.catalogs = Buffer.byteLength(loadedCatalogs.text);
    }
    this.lastCatalogUse = Math.max(0, ...Object.values(this.data.catalogs.keys).map((entry) => entry.at));
    if (this.trimCatalogs()) this.dirty.catalogs = true;
  }

  catalogUseTime() {
    this.lastCatalogUse = Math.max(Date.now(), this.lastCatalogUse + 1);
    return this.lastCatalogUse;
  }

  isLatestTurn(sid, turnId) {
    return this.data.sessions[sid]?.lastTurnId === turnId;
  }

  ownerThread(sid) {
    return this.data.sessions[sid]?.threadId ?? null;
  }

  agentMessageIds(sid) {
    return this.data.sessions[sid]?.agentMessageIds ?? [];
  }

  recordAgentMessageIds(sid, agentMessageIds) {
    if (!this.data.sessions[sid]) return;
    this.data.sessions[sid].agentMessageIds = agentMessageIds;
    this.save();
  }

  recordTurn(sid, turnId, threadId = null, agentMessageIds = this.agentMessageIds(sid)) {
    const prev = this.data.sessions[sid] || {};
    this.data.sessions[sid] = {
      lastTurnId: turnId,
      threadId: threadId || prev.threadId || null,
      agentMessageIds,
      updatedAt: new Date().toISOString(),
    };
    this.prune();
    this.save();
  }

  setContextWindow(model, size) {
    if (!size || this.data.contextWindows[model] === size) return;
    this.data.contextWindows[model] = size;
    this.save();
  }

  contextWindow(model) {
    return this.data.contextWindows[model] ?? null;
  }

  recordUsage({
    model = 'gemini-4-neon',
    effort = 'high',
    inputTokens = 0,
    cachedTokens = 0,
    outputTokens = 0,
    contextUsed = 0,
    contextSize = 0,
    handoffs = 0,
    durationMs = 0,
    at = Date.now(),
  } = {}) {
    if (!Array.isArray(this.data.usageLog)) this.data.usageLog = [];
    this.data.usageLog.push({
      at,
      model,
      effort,
      inputTokens: Math.max(0, Math.round(Number(inputTokens) || 0)),
      cachedTokens: Math.max(0, Math.round(Number(cachedTokens) || 0)),
      outputTokens: Math.max(0, Math.round(Number(outputTokens) || 0)),
      contextUsed: Math.max(0, Math.round(Number(contextUsed) || 0)),
      contextSize: Math.max(0, Math.round(Number(contextSize) || 0)),
      handoffs: Math.max(0, Math.round(Number(handoffs) || 0)),
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    });
    const cutoff = at - 8 * 24 * 60 * 60 * 1000;
    if (this.data.usageLog.length > 2000 || (this.data.usageLog[0]?.at ?? at) < cutoff) {
      this.data.usageLog = this.data.usageLog.filter((e) => e && e.at >= cutoff).slice(-2000);
    }
    this.save();
  }

  usageSummary(now = Date.now()) {
    const entries = Array.isArray(this.data.usageLog) ? this.data.usageLog : [];
    const aggregate = (windowMs) => {
      const since = now - windowMs;
      const stats = { turns: 0, handoffs: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalTokens: 0, byEffort: {} };
      for (const e of entries) {
        if (!e || e.at < since) continue;
        stats.turns += 1;
        stats.handoffs += e.handoffs || 0;
        stats.inputTokens += e.inputTokens || 0;
        stats.cachedTokens += e.cachedTokens || 0;
        stats.outputTokens += e.outputTokens || 0;
        stats.totalTokens += (e.inputTokens || 0) + (e.outputTokens || 0);
        const eff = e.effort || 'high';
        stats.byEffort[eff] = (stats.byEffort[eff] || 0) + 1;
      }
      return stats;
    };
    return {
      generatedAt: new Date(now).toISOString(),
      window5h: aggregate(5 * 60 * 60 * 1000),
      window24h: aggregate(24 * 60 * 60 * 1000),
      window7d: aggregate(7 * 24 * 60 * 60 * 1000),
      recent: entries.slice(-10).reverse(),
    };
  }

  setUpstreamModels(models, cacheKey) {
    const catalogs = this.data.catalogs;
    const hash = this.addCatalogBody(models);
    const changed = catalogs.keys[cacheKey]?.hash !== hash;
    catalogs.keys[cacheKey] = { hash, at: this.catalogUseTime() };
    catalogs.latest = hash;
    if (!changed) {
      this.counters.unchangedCatalogs++;
      return;
    }
    this.trimCatalogs();
    this.dirty.catalogs = true;
    this.scheduleCatalogs();
  }

  upstreamCatalog(cacheKey) {
    const entry = this.data.catalogs.keys[cacheKey];
    const body = entry && this.data.catalogs.bodies[entry.hash];
    if (!body) return null;
    entry.at = this.catalogUseTime();
    return body;
  }

  upstreamModels() {
    const { latest, bodies } = this.data.catalogs;
    return (latest && bodies[latest]) || null;
  }

  addCatalogBody(models) {
    const hash = digest(JSON.stringify(models));
    this.data.catalogs.bodies[hash] ??= models;
    return hash;
  }

  normalizeCatalogs(value) {
    const catalogs = emptyCatalogs();
    for (const [hash, models] of Object.entries(value.bodies || {})) {
      if (Array.isArray(models)) catalogs.bodies[hash] = models;
    }
    for (const [key, entry] of Object.entries(value.keys || {})) {
      if (typeof entry?.hash === 'string' && catalogs.bodies[entry.hash]) {
        catalogs.keys[key] = { hash: entry.hash, at: Number(entry.at) || 0 };
      }
    }
    if (typeof value.latest === 'string' && catalogs.bodies[value.latest]) catalogs.latest = value.latest;
    return catalogs;
  }

  trimCatalogs() {
    const catalogs = this.data.catalogs;
    let changed = false;
    const entries = Object.entries(catalogs.keys);
    if (entries.length > this.catalogKeyLimit) {
      entries.sort((a, b) => b[1].at - a[1].at);
      catalogs.keys = Object.fromEntries(entries.slice(0, this.catalogKeyLimit));
      changed = true;
    }
    const used = new Set(Object.values(catalogs.keys).map((entry) => entry.hash));
    if (catalogs.latest) used.add(catalogs.latest);
    for (const hash of Object.keys(catalogs.bodies)) {
      if (!used.has(hash)) {
        delete catalogs.bodies[hash];
        changed = true;
      }
    }
    return changed;
  }

  prune() {
    const entries = Object.entries(this.data.sessions);
    if (entries.length <= 2000) return;
    entries.sort((a, b) => (a[1].updatedAt < b[1].updatedAt ? 1 : -1));
    this.data.sessions = Object.fromEntries(entries.slice(0, 1500));
  }

  save() {
    this.dirty.state = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flushState();
    }, SAVE_DELAY_MS);
    this.timer.unref?.();
  }

  scheduleCatalogs() {
    if (this.catalogTimer) return;
    this.catalogTimer = setTimeout(() => {
      this.catalogTimer = null;
      this.flushCatalogs();
    }, this.catalogSaveDelayMs);
    this.catalogTimer.unref?.();
  }

  flush() {
    if (this.catalogTimer) {
      clearTimeout(this.catalogTimer);
      this.catalogTimer = null;
    }
    this.flushCatalogs();
    this.flushState();
  }

  flushState() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty.state) return;
    const { catalogs: _c, ...rest } = this.data;
    if (this.writeFile('state', this.file, `${JSON.stringify(rest, null, 2)}\n`)) {
      this.dirty.state = false;
    }
  }

  flushCatalogs() {
    if (!this.dirty.catalogs) return;
    const { latest, keys, bodies } = this.data.catalogs;
    if (this.writeFile('catalogs', this.catalogFile, JSON.stringify({ version: 1, latest, keys, bodies }))) {
      this.dirty.catalogs = false;
    }
  }

  writeFile(kind, file, text) {
    const hash = digest(text);
    if (hash === this.written[kind]) {
      this.counters.skippedWrites++;
      return true;
    }
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, text, 'utf8');
      renameSyncSafe(tmp, file);
      this.written[kind] = hash;
      this.bytes[kind] = Buffer.byteLength(text);
      this.counters.writes++;
      return true;
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      this.counters.writeErrors++;
      console.error(`[neon-bridge] could not save ${kind}: ${err.message}`);
      return false;
    }
  }

  stats() {
    return {
      sessions: Object.keys(this.data.sessions).length,
      catalogKeys: Object.keys(this.data.catalogs.keys).length,
      catalogBodies: Object.keys(this.data.catalogs.bodies).length,
      stateBytes: this.bytes.state,
      catalogBytes: this.bytes.catalogs,
      pendingWrite: Boolean(this.timer || this.catalogTimer),
      ...this.counters,
    };
  }
}
