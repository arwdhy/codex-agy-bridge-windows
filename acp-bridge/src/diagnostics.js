// Metadata-only lifecycle & resource diagnostics (never logs prompts, credentials or file contents).
const MIB = 1024 * 1024;
const SAFE_VALUE = /^[\w.:@+-]*$/;
const MAX_VALUE_LENGTH = 400;
const MAX_LISTED_TURNS = 50;

const processes = new Map();
const sockets = new Map();
const contexts = new Map();
const totals = {
  spawned: 0,
  exited: 0,
  cancelled: 0,
  clientGone: 0,
  handoffs: 0,
  resumes: 0,
  escalations: 0,
  forcedStdioClose: 0,
};
let httpActive = 0;

function clean(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(Math.round(value * 10) / 10) : String(value);
  if (typeof value === 'boolean') return String(value);
  const text = String(value).slice(0, MAX_VALUE_LENGTH);
  return SAFE_VALUE.test(text) ? text : JSON.stringify(text);
}

export function formatFields(fields) {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${clean(value)}`)
    .join(' ');
}

function counts() {
  let running = 0;
  let waiting = 0;
  let stopping = 0;
  let compacting = 0;
  for (const record of processes.values()) {
    if (record.kind === 'compact') compacting++;
    else if (record.state === 'waiting') waiting++;
    else if (record.state === 'stopping') stopping++;
    else running++;
  }
  return { running, waiting, stopping, compacting };
}

export function logLifecycle(log, event, fields = {}) {
  const live = counts();
  log.info(`lifecycle ${event} ${formatFields({ ...fields, running: live.running, waiting: live.waiting, stopping: live.stopping, compacting: live.compacting })}`);
}

export const diagnostics = {
  processStarted({ id, kind = 'turn', threadId = null, codexTurnId = null, pid = null, model = null, session = null }) {
    const record = { id, kind, threadId, codexTurnId, pid: pid ?? null, model, session, startedAt: Date.now(), state: 'running', waitingSince: null, handoffs: 0, contextUsed: null, contextSize: null, endReason: null };
    processes.set(id, record);
    totals.spawned++;
    return record;
  },
  processContextUsage(id, used, size) {
    const record = processes.get(id);
    if (!record) return;
    if (Number.isFinite(used) && used >= 0) record.contextUsed = used;
    if (Number.isFinite(size) && size > 0) record.contextSize = size;
  },
  processWaiting(id) {
    const record = processes.get(id);
    if (!record) return;
    record.state = 'waiting';
    record.waitingSince = Date.now();
    record.handoffs++;
    totals.handoffs++;
  },
  processResumed(id) {
    const record = processes.get(id);
    if (!record || record.state !== 'waiting') return null;
    const waited = Date.now() - record.waitingSince;
    record.state = 'running';
    record.waitingSince = null;
    totals.resumes++;
    return waited;
  },
  processStopping(id, reason) {
    const record = processes.get(id);
    if (!record || record.endReason) return null;
    const waitedMs = record.waitingSince ? Date.now() - record.waitingSince : null;
    record.endReason = reason;
    record.state = 'stopping';
    if (reason === 'client-gone') totals.clientGone++;
    else totals.cancelled++;
    return { waitedMs };
  },
  processEscalated() { totals.escalations++; },
  processStdioForced() { totals.forcedStdioClose++; },
  processEnded(id) {
    const record = processes.get(id);
    if (!record) return null;
    processes.delete(id);
    totals.exited++;
    return { ...record, durationMs: Date.now() - record.startedAt };
  },
  trackSocket(socket) {
    if (sockets.has(socket)) return;
    sockets.set(socket, { openedAt: Date.now() });
    socket.once('close', () => {
      sockets.delete(socket);
      contexts.delete(socket);
    });
  },
  setContextBytes(socket, bytes) {
    if (sockets.has(socket)) contexts.set(socket, bytes);
  },
  requestStarted() { httpActive++; },
  requestFinished() { httpActive = Math.max(0, httpActive - 1); },
};

export function diagnosticsSnapshot({ state = null, now = Date.now() } = {}) {
  const memory = process.memoryUsage();
  const live = counts();
  const turns = [...processes.values()]
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(0, MAX_LISTED_TURNS)
    .map((record) => ({
      turn: record.id,
      kind: record.kind,
      thread: record.threadId,
      codexTurn: record.codexTurnId,
      pid: record.pid,
      model: record.model,
      session: record.session,
      state: record.state,
      ageSeconds: Math.round((now - record.startedAt) / 1000),
      waitingSeconds: record.waitingSince ? Math.round((now - record.waitingSince) / 1000) : null,
      handoffs: record.handoffs,
      contextUsed: record.contextUsed,
      contextSize: record.contextSize,
    }));
  let clients = 0;
  let contextBytes = 0;
  for (const [socket] of sockets) {
    if (socket.readyState === 3) {
      sockets.delete(socket);
      contexts.delete(socket);
      continue;
    }
    clients++;
  }
  for (const bytes of contexts.values()) contextBytes += bytes;
  return {
    pid: process.pid,
    uptimeSeconds: Math.round(process.uptime()),
    memoryMiB: {
      rss: Math.round((memory.rss / MIB) * 10) / 10,
      heapUsed: Math.round((memory.heapUsed / MIB) * 10) / 10,
    },
    antigravity: {
      ...live,
      totals: { ...totals },
    },
    turns,
    websockets: { clients, cachedContexts: contexts.size, cachedContextBytes: contextBytes },
    http: { active: httpActive },
    state: state?.stats ? state.stats() : null,
  };
}
