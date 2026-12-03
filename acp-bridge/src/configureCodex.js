#!/usr/bin/env node
// Surgical, backup-protected Codex configuration for AGY Neon ACP Bridge.
// Supports two managed modes (both strictly marker-delimited and byte-identically reversible):
//   - desktop  (default): adds `openai_base_url = "<url>" # agy-neon-bridge` for Codex Desktop hybrid picker
//                         (GPT + Gemini 4 Neon side-by-side) AND keeps isolated `[model_providers.antigravity]` + `neon.config.toml`.
//   - isolated:           adds ONLY `[model_providers.antigravity]` + `neon.config.toml` (leaves `openai_base_url` untouched).
//   - --remove:           removes all managed lines/sections and restores original config.toml cleanly.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DESKTOP_ROUTE_MARKER = '# agy-neon-bridge';
export const BEGIN_MARKER = '# >>> agy-neon-bridge managed provider (do not edit manually) >>>';
export const END_MARKER = '# <<< agy-neon-bridge managed provider <<<';
export const PROFILE_HEADER = '# agy-neon-bridge managed profile (codex -p neon)';
const WIN_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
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
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
      } catch {
        // ignore
      }
    }
  }
}

export function buildProviderBlock(baseUrl) {
  return [
    BEGIN_MARKER,
    '[model_providers.antigravity]',
    'name = "Antigravity Neon (Local ACP Bridge)"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    END_MARKER,
  ].join('\n');
}

export function buildNeonProfileToml(baseUrl, { model = 'gemini-4-neon', effort = 'high' } = {}) {
  return [
    PROFILE_HEADER,
    'model_provider = "antigravity"',
    `model = ${JSON.stringify(model)}`,
    `model_reasoning_effort = ${JSON.stringify(effort)}`,
    '',
    '[model_providers.antigravity]',
    'name = "Antigravity Neon (Local ACP Bridge)"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    '',
  ].join('\n');
}

function updateDesktopRouteLine(lines, baseUrl, enableDesktopRoute) {
  const firstTableIdx = lines.findIndex((l) => /^\s*\[/.test(l));
  const rootEnd = firstTableIdx < 0 ? lines.length : firstTableIdx;
  const rootLines = lines.slice(0, rootEnd);

  // Check if top-level model_provider selects a custom non-openai provider
  if (enableDesktopRoute) {
    const providerMatch = rootLines.join('\n').match(/^\s*model_provider\s*=\s*"([^"\n]+)"/m);
    if (providerMatch && providerMatch[1] !== 'openai') {
      throw new Error(`config.toml selects custom model_provider "${providerMatch[1]}"; refusing to override openai_base_url.`);
    }
  }

  const existingIdx = rootLines.findIndex((l) => /^\s*openai_base_url\s*=/.test(l));
  const isManaged = existingIdx >= 0 && rootLines[existingIdx].includes(DESKTOP_ROUTE_MARKER);

  if (!enableDesktopRoute) {
    if (!isManaged) return lines;
    return [...lines.slice(0, existingIdx), ...lines.slice(existingIdx + 1)];
  }

  if (existingIdx >= 0 && !isManaged) {
    throw new Error('Codex config.toml already has an unmanaged openai_base_url; refusing to overwrite it.');
  }

  const managedLine = `openai_base_url = ${JSON.stringify(baseUrl)} ${DESKTOP_ROUTE_MARKER}`;
  if (existingIdx >= 0) {
    const copy = [...lines];
    copy[existingIdx] = managedLine;
    return copy;
  }
  return [managedLine, ...lines];
}

export function updateCodexConfigToml(originalText, baseUrl, { remove = false, mode = 'isolated' } = {}) {
  const eol = originalText.includes('\r\n') ? '\r\n' : '\n';
  const normalized = stripBom(originalText).replace(/\r\n/g, '\n');

  let lines = normalized.split('\n');
  const startIdx = lines.findIndex((l) => l.trim() === BEGIN_MARKER);
  const endIdx = startIdx >= 0 ? lines.findIndex((l, i) => i > startIdx && l.trim() === END_MARKER) : -1;

  if (startIdx >= 0 && endIdx < 0) {
    throw new Error('Corrupted agy-neon-bridge marker block in config.toml (missing end marker); refusing to modify.');
  }

  if (startIdx >= 0) {
    let removeStart = startIdx;
    let removeEnd = endIdx + 1;
    if (removeStart > 0 && lines[removeStart - 1] === '' && (removeEnd >= lines.length || lines[removeEnd] === '')) {
      removeStart -= 1;
    }
    lines = [...lines.slice(0, removeStart), ...lines.slice(removeEnd)];
  }

  const enableDesktopRoute = !remove && mode === 'desktop';
  lines = updateDesktopRouteLine(lines, baseUrl, enableDesktopRoute);

  if (remove) {
    const out = lines.join('\n').replace(/\n+$/, originalText.endsWith('\n') ? '\n' : '');
    return out.replace(/\n/g, eol);
  }

  const hasUnmanagedProvider = lines.some((l) => /^\s*\[model_providers\.(?:"antigravity"|antigravity)\]\s*(?:#.*)?$/.test(l));
  if (hasUnmanagedProvider) {
    throw new Error('An unmanaged [model_providers.antigravity] section already exists in config.toml; leaving it unchanged.');
  }

  const trimmed = lines.join('\n').replace(/\n+$/, '');
  const block = buildProviderBlock(baseUrl);
  const updated = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  return updated.replace(/\n/g, eol);
}

export function applyCodexNeonConfig({
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  baseUrl = 'http://127.0.0.1:18789/backend-api/codex',
  model = 'gemini-4-neon',
  effort = 'high',
  mode = 'desktop',
  remove = false,
} = {}) {
  if (!remove && !['desktop', 'isolated'].includes(mode)) {
    throw new Error(`Unsupported mode "${mode}". Use "desktop" or "isolated".`);
  }
  const configPath = path.join(codexHome, 'config.toml');
  const profilePath = path.join(codexHome, 'neon.config.toml');
  fs.mkdirSync(codexHome, { recursive: true });

  const existingProfile = fs.existsSync(profilePath) ? fs.readFileSync(profilePath, 'utf8') : null;
  const managedProfile = existingProfile !== null &&
    stripBom(existingProfile).split(/\r?\n/, 1)[0] === PROFILE_HEADER;
  if (!remove && existingProfile !== null && !managedProfile) {
    throw new Error('An unmanaged neon.config.toml already exists in Codex home; leaving it unchanged.');
  }

  const exists = fs.existsSync(configPath);
  const original = exists ? fs.readFileSync(configPath, 'utf8') : '';
  const updated = updateCodexConfigToml(original, baseUrl, { remove, mode });

  let backupPath = null;
  if (updated !== original) {
    if (exists) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backupPath = `${configPath}.bak-agy-neon-${stamp}`;
      fs.copyFileSync(configPath, backupPath);
    }
    const tmp = `${configPath}.anb-tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, updated, 'utf8');
      renameSyncSafe(tmp, configPath);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  }

  let profileAction = 'unchanged';
  if (remove) {
    if (existingProfile !== null) {
      if (managedProfile) {
        fs.rmSync(profilePath, { force: true });
        profileAction = 'removed';
      } else {
        profileAction = 'kept-unmanaged';
      }
    }
  } else {
    const profileText = buildNeonProfileToml(baseUrl, { model, effort });
    if (existingProfile !== profileText) {
      fs.writeFileSync(profilePath, profileText, 'utf8');
      profileAction = 'written';
    }
  }

  return { mode: remove ? 'removed' : mode, configPath, backupPath, configChanged: updated !== original, profilePath, profileAction };
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]).toLowerCase() === fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  const args = process.argv.slice(2);
  const remove = args.includes('--remove');
  const getArg = (flag, fallback) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const baseUrl = getArg('--base-url', 'http://127.0.0.1:18789/backend-api/codex');
  const model = getArg('--model', 'gemini-4-neon');
  const effort = getArg('--effort', 'high');
  const mode = getArg('--mode', 'desktop');
  const result = applyCodexNeonConfig({ baseUrl, model, effort, mode, remove });
  console.log(JSON.stringify(result, null, 2));
}
