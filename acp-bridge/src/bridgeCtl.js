#!/usr/bin/env node
// Clean Windows/cross-platform lifecycle manager for the local AGY Neon ACP Bridge.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BRIDGE_HOME, DEFAULTS, resolveDefaultAgyPath } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverJs = path.join(__dirname, 'server.js');
const pidFile = path.join(BRIDGE_HOME, 'bridge.pid');
const logsDir = path.join(BRIDGE_HOME, 'logs');

async function checkHealth(host, port) {
  try {
    const res = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const json = await res.json();
    return json?.bridge === 'agy-neon-codex-bridge' ? json : null;
  } catch {
    return null;
  }
}

function isPortOpen(host, port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (open) => {
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(300, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function inspectWindowsNodePid(pid) {
  const res = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const line = (res.stdout || '').trim();
  if (!line || !line.startsWith('"')) return { exists: false, isNode: false, image: '' };
  const image = line.split(',')[0].replace(/^"|"$/g, '').toLowerCase();
  return { exists: true, isNode: image === 'node.exe', image };
}

async function stopBridge(host, port) {
  let pid = null;
  let verifiedByHealth = false;
  const health = await checkHealth(host, port);
  if (health?.diagnostics?.pid) {
    pid = Number(health.diagnostics.pid);
    verifiedByHealth = true;
  }
  if (!pid && fs.existsSync(pidFile)) {
    const raw = fs.readFileSync(pidFile, 'utf8').trim();
    if (/^\d+$/.test(raw)) pid = Number(raw);
  }
  if (!pid) {
    console.log('AGY Neon ACP Bridge is not running.');
    return;
  }
  if (process.platform === 'win32') {
    if (!verifiedByHealth) {
      const info = inspectWindowsNodePid(pid);
      if (!info.exists) {
        try { fs.rmSync(pidFile, { force: true }); } catch { /* ignore */ }
        console.log(`Stale PID file removed (${pid}); process already exited.`);
        return;
      }
      if (!info.isNode) {
        throw new Error(`Refusing to stop PID ${pid} because image is "${info.image}", not node.exe.`);
      }
    }
    await new Promise((resolve) => {
      const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      k.on('close', resolve);
      k.on('error', resolve);
    });
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { /* exited */ }
  }
  try { fs.rmSync(pidFile, { force: true }); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 300));
  console.log(`Stopped AGY Neon ACP Bridge (PID ${pid}).`);
}

async function startBridge(host, port, restart, foreground = false) {
  const existing = await checkHealth(host, port);
  if (existing?.ok) {
    if (!restart) {
      console.log(`AGY Neon ACP Bridge is already running on http://${host}:${port} (PID ${existing.diagnostics?.pid}).`);
      return;
    }
    await stopBridge(host, port);
  }

  if (await isPortOpen(host, port)) {
    throw new Error(`Port ${port} on ${host} is already occupied by another process. Free the port or specify --port <other>.`);
  }

  const agyPath = resolveDefaultAgyPath();
  if (!agyPath || !fs.existsSync(agyPath)) {
    throw new Error(`Antigravity CLI not found at "${agyPath}". Install agy first.`);
  }

  fs.mkdirSync(logsDir, { recursive: true });
  const outLog = path.join(logsDir, 'bridge.out.log');
  const errLog = path.join(logsDir, 'bridge.err.log');

  if (foreground) {
    const child = spawn(process.execPath, [serverJs], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env,
        AGY_NEON_BRIDGE_HOST: host,
        AGY_NEON_BRIDGE_PORT: String(port),
        AGY_NEON_BRIDGE_AGY: agyPath,
      },
      stdio: 'inherit',
    });
    const forward = (sig) => {
      try { child.kill(sig); } catch { /* ignore */ }
    };
    process.on('SIGINT', () => forward('SIGINT'));
    process.on('SIGTERM', () => forward('SIGTERM'));
    const code = await new Promise((resolve) => child.on('exit', (c) => resolve(c ?? 0)));
    process.exit(code);
  }

  const outFd = fs.openSync(outLog, 'a');
  const errFd = fs.openSync(errLog, 'a');

  const child = spawn(process.execPath, [serverJs], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      AGY_NEON_BRIDGE_HOST: host,
      AGY_NEON_BRIDGE_PORT: String(port),
      AGY_NEON_BRIDGE_AGY: agyPath,
    },
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outFd, errFd],
  });
  child.unref();
  fs.closeSync(outFd);
  fs.closeSync(errFd);

  const deadline = Date.now() + 10_000;
  let health = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    health = await checkHealth(host, port);
    if (health?.ok) break;
  }
  if (!health?.ok) {
    const errTail = fs.existsSync(errLog) ? fs.readFileSync(errLog, 'utf8').split(/\r?\n/).slice(-15).join('\n') : '';
    throw new Error(`Bridge failed to become healthy at http://${host}:${port}/health.\n${errTail}`);
  }
  console.log(`AGY Neon ACP Bridge started (PID ${health.diagnostics?.pid}) on http://${host}:${port}/backend-api/codex`);
  console.log(`Registered models: ${(health.models || []).join(', ')}`);
  console.log(`Logs: ${outLog} | ${errLog}`);
}

const args = process.argv.slice(2);
const cmd = args[0] || 'status';
const getArg = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const host = getArg('--host', DEFAULTS.host);
const port = Number(getArg('--port', String(DEFAULTS.port)));
const restart = args.includes('--restart');
const foreground = args.includes('--foreground');

try {
  if (cmd === 'start') {
    await startBridge(host, port, restart, foreground);
  } else if (cmd === 'stop') {
    await stopBridge(host, port);
  } else {
    const h = await checkHealth(host, port);
    console.log(JSON.stringify(h || { ok: false, running: false }, null, 2));
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
