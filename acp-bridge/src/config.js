// Configuration for the Gemini 4 Neon Antigravity ACP bridge (no Claude dependency).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BRIDGE_HOME =
  process.env.AGY_NEON_BRIDGE_HOME || path.join(os.homedir(), '.agy-neon-bridge');

export const BASE_PATH = '/backend-api/codex';
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);

export function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function resolveDefaultAgyPath() {
  if (process.env.AGY_NEON_BRIDGE_AGY) return process.env.AGY_NEON_BRIDGE_AGY;
  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  for (const dir of pathDirs) candidates.push(path.join(dir, exeName));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore inaccessible candidate
    }
  }
  return candidates[0];
}

function readUserConfig() {
  try {
    const raw = stripBom(fs.readFileSync(path.join(BRIDGE_HOME, 'config.json'), 'utf8'));
    const user = JSON.parse(raw);
    if (!user || typeof user !== 'object' || Array.isArray(user)) {
      throw new Error('Expected a configuration object in config.json');
    }
    return user;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function validateModels(rawModels) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) {
    throw new Error('Expected a non-empty Antigravity Neon model list');
  }
  const slugs = new Set();
  for (const model of rawModels) {
    if (
      !model ||
      typeof model.slug !== 'string' || !model.slug.trim() ||
      typeof model.displayName !== 'string' || !model.displayName.trim() ||
      slugs.has(model.slug)
    ) {
      throw new Error('Each model needs a unique slug and displayName');
    }
    if (model.claudeModel !== undefined) {
      throw new Error('Claude models are disabled in this Gemini Neon-only bridge');
    }
    if (typeof model.antigravityModel !== 'string' || !model.antigravityModel.trim()) {
      throw new Error(`Model "${model.slug}" must specify antigravityModel`);
    }
    if (model.defaultEffort && !VALID_EFFORTS.has(model.defaultEffort)) {
      throw new Error(`Invalid defaultEffort "${model.defaultEffort}" for ${model.slug}`);
    }
    if (model.lockedEffort && !VALID_EFFORTS.has(model.lockedEffort)) {
      throw new Error(`Invalid lockedEffort "${model.lockedEffort}" for ${model.slug}`);
    }
    if (model.supportedEfforts !== undefined) {
      if (!Array.isArray(model.supportedEfforts) || model.supportedEfforts.length === 0 ||
          model.supportedEfforts.some((e) => !VALID_EFFORTS.has(e))) {
        throw new Error(`Invalid supportedEfforts for ${model.slug}`);
      }
    }
    if (model.hidden !== undefined && typeof model.hidden !== 'boolean') {
      throw new Error(`Model "${model.slug}" hidden flag must be a boolean`);
    }
    slugs.add(model.slug);
  }
  return rawModels;
}

export function loadModels(user = readUserConfig()) {
  const configured = user.models === undefined
    ? JSON.parse(stripBom(fs.readFileSync(new URL('./models.json', import.meta.url), 'utf8')))
    : user.models;
  return validateModels(configured);
}

export const DEFAULTS = {
  host: '127.0.0.1',
  port: 18789,
  upstream: 'https://chatgpt.com/backend-api/codex',
  proxyUrl: null,
  antigravityPath: resolveDefaultAgyPath(),
  models: loadModels({}),
  hiddenModels: [],
  fallbackModel: null,
  defaultContextWindow: 512000,
  historyTokenBudget: 100000,
  includeCodexApps: false,
  includeHandoffMcp: false,
  allowedToolNamespaces: [],
  maxCodexTools: 64,
  extraSystemPrompt: '',
  keepAliveSeconds: 15,
  stopGraceMs: 4000,
  debugDumpDir: null,
  logLevel: 'info',
};

export function loadConfig() {
  const file = path.join(BRIDGE_HOME, 'config.json');
  let user = {};
  try {
    user = readUserConfig();
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`[neon-bridge] could not read ${file}: ${err.message}`);
    }
  }
  const config = {
    ...DEFAULTS,
    ...user,
    antigravityPath: user.antigravityPath || resolveDefaultAgyPath(),
    models: loadModels(user),
  };
  if (process.env.AGY_NEON_BRIDGE_PORT) config.port = Number(process.env.AGY_NEON_BRIDGE_PORT);
  if (process.env.AGY_NEON_BRIDGE_HOST) config.host = process.env.AGY_NEON_BRIDGE_HOST;
  if (process.env.AGY_NEON_BRIDGE_UPSTREAM) config.upstream = process.env.AGY_NEON_BRIDGE_UPSTREAM;
  if (process.env.AGY_NEON_BRIDGE_PROXY) config.proxyUrl = process.env.AGY_NEON_BRIDGE_PROXY;
  if (process.env.AGY_NEON_BRIDGE_AGY) config.antigravityPath = process.env.AGY_NEON_BRIDGE_AGY;
  return config;
}
