// Cross-platform bounded process tree shutdown (Windows taskkill /T + POSIX ps fallback).
import { execFile, spawn } from 'node:child_process';

let pendingCleanups = 0;
export const hasPendingProcessCleanup = () => pendingCleanups > 0;

function taskkillTree(pid, force) {
  return new Promise((resolve) => {
    const args = ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])];
    const killer = spawn('taskkill', args, { stdio: 'ignore', windowsHide: true });
    killer.on('error', () => resolve(false));
    killer.on('close', (code) => resolve(code === 0));
  });
}

function unixProcessTable() {
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,lstart='], { timeout: 2000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve(null);
      const table = new Map();
      for (const line of String(stdout).split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (match) table.set(Number(match[1]), { ppid: Number(match[2]), started: match[3] });
      }
      resolve(table);
    });
  });
}

function descendantsOf(table, root) {
  const children = new Map();
  for (const [pid, { ppid }] of table) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const found = [];
  const seen = new Set([root]);
  const queue = [root];
  while (queue.length) {
    for (const pid of children.get(queue.shift()) || []) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      found.push(pid);
      queue.push(pid);
    }
  }
  return found;
}

export function createProcessStopper(child, { graceMs = 4000, killGraceMs = 4000, onEscalate = () => {} } = {}) {
  let requested = false;
  const alive = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  const schedule = (fn, ms) => {
    const timer = setTimeout(() => { void fn(); }, ms);
    timer.unref?.();
    return timer;
  };

  if (process.platform === 'win32') {
    return {
      get requested() { return requested; },
      async stop() {
        if (requested) return;
        requested = true;
        if (!alive()) return;
        pendingCleanups++;
        const pid = child.pid;
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        schedule(async () => {
          if (alive()) {
            const ok = await taskkillTree(pid, false);
            if (ok) onEscalate('SIGTERM', 1);
          }
          schedule(async () => {
            try {
              if (alive()) {
                const ok = await taskkillTree(pid, true);
                if (ok) onEscalate('SIGKILL', 1);
              }
            } finally {
              pendingCleanups = Math.max(0, pendingCleanups - 1);
            }
          }, killGraceMs);
        }, Math.min(graceMs, 1500));
      },
    };
  }

  const remembered = new Map();
  function rememberTree(table) {
    if (!table || !alive()) return;
    for (const pid of descendantsOf(table, child.pid)) remembered.set(pid, table.get(pid).started);
  }
  async function signalTree(signal) {
    const table = await unixProcessTable();
    const targets = new Set();
    if (table) {
      rememberTree(table);
      for (const [pid, started] of remembered) {
        if (table.get(pid)?.started !== started) continue;
        targets.add(pid);
        for (const descendant of descendantsOf(table, pid)) {
          remembered.set(descendant, table.get(descendant).started);
          targets.add(descendant);
        }
      }
    }
    if (alive()) targets.add(child.pid);
    let delivered = 0;
    for (const pid of targets) {
      try {
        process.kill(pid, signal);
        delivered++;
      } catch {
        // already exited
      }
    }
    if (delivered) onEscalate(signal, delivered);
  }

  return {
    get requested() { return requested; },
    async stop() {
      if (requested) return;
      requested = true;
      if (!alive()) return;
      pendingCleanups++;
      rememberTree(await unixProcessTable());
      try {
        child.kill('SIGINT');
      } catch {
        // already exited
      }
      schedule(async () => {
        await signalTree('SIGTERM');
        schedule(async () => {
          try {
            await signalTree('SIGKILL');
          } finally {
            pendingCleanups = Math.max(0, pendingCleanups - 1);
          }
        }, killGraceMs);
      }, graceMs);
    },
  };
}

export function closeStdioAfterExit(child, graceMs, onForced = () => {}) {
  let closed = false;
  let timer = null;
  child.once('close', () => {
    closed = true;
    if (timer) clearTimeout(timer);
  });
  child.once('exit', () => {
    if (closed) return;
    timer = setTimeout(() => {
      if (closed) return;
      onForced();
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
    }, graceMs);
    timer.unref?.();
  });
}
