#!/usr/bin/env node
// Supervised daemon entrypoint for Windows Task Scheduler (`conhost.exe --headless node daemonEntry.js`).
// Keeps stdout/stderr appended to ~/.agy-neon-bridge/logs/ and exits with the child server's exit code
// so Task Scheduler can accurately monitor health and auto-restart on unexpected crashes.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BRIDGE_HOME, DEFAULTS, resolveDefaultAgyPath } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverJs = path.join(__dirname, 'server.js');
const logsDir = path.join(BRIDGE_HOME, 'logs');

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const host = getArg('--host', DEFAULTS.host);
const port = getArg('--port', String(DEFAULTS.port));

fs.mkdirSync(logsDir, { recursive: true });
const outLog = path.join(logsDir, 'bridge.out.log');
const errLog = path.join(logsDir, 'bridge.err.log');

// Simple log rotation if a log exceeds 10 MiB
for (const file of [outLog, errLog]) {
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 10 * 1024 * 1024) {
      fs.renameSync(file, `${file}.1`);
    }
  } catch {
    // non-fatal
  }
}

const outFd = fs.openSync(outLog, 'a');
const errFd = fs.openSync(errLog, 'a');
const agyPath = resolveDefaultAgyPath();

const child = spawn(process.execPath, [serverJs], {
  cwd: path.resolve(__dirname, '..'),
  env: {
    ...process.env,
    AGY_NEON_BRIDGE_HOST: host,
    AGY_NEON_BRIDGE_PORT: String(port),
    ...(agyPath ? { AGY_NEON_BRIDGE_AGY: agyPath } : {}),
  },
  stdio: ['ignore', outFd, errFd],
  windowsHide: true,
});

const forward = (sig) => {
  try { child.kill(sig); } catch { /* ignore */ }
};
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));

child.on('exit', (code, signal) => {
  try { fs.closeSync(outFd); } catch { /* ignore */ }
  try { fs.closeSync(errFd); } catch { /* ignore */ }
  process.exit(code ?? (signal ? 1 : 0));
});
