// Gemini 4 Neon Antigravity ACP turn runner (no Claude dependency).
// Adapted from EthanSK/claude-in-codex (MIT) for Windows + Antigravity ACP only.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { BRIDGE_HOME } from './config.js';
import { rid, usageObject } from './responsesStream.js';
import { makeMarker } from './codexInput.js';
import { diagnostics, logLifecycle } from './diagnostics.js';
import { createProcessStopper, closeStdioAfterExit, hasPendingProcessCleanup } from './processControl.js';
import {
  CODEX_TOOLS_SERVER,
  CodexToolServer,
  codexToolCatalog,
  antigravityToolSuggestions,
  codexOutputToMcp,
  forgetCodexCalls,
  waitForCodexResults,
} from './codexTools.js';

const PLAIN_TEXT_QUESTIONS_NOTE =
  'You cannot show interactive permission prompts or ask multiple-choice questions here: if you need a decision, ask in plain text and end your turn.';

const EFFORT_MAP = {
  none: 'low',
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
  ultra: 'xhigh',
  persistent: 'xhigh',
};

const sessionLocks = new Map();
const STDIO_CLOSE_GRACE_MS = 5000;
const CODEX_TOOL_TIMEOUT_MS = 24 * 60 * 60 * 1000;

function codexQuestionsNote(questionTool, prefix) {
  const lines = [
    `You cannot show interactive permission prompts here. To ask the user for a decision, preference or clarification, call \`${prefix}${questionTool.mcpTool.name}\` instead of asking in plain text. If Codex refuses the tool, ask in plain text instead and end your turn.`,
  ];
  if (questionTool.name.endsWith('_async')) {
    lines.push('It returns `{"accepted":true}` straight away and the answer arrives later as a user message.');
  }
  return lines.join(' ');
}

export function resolveNeonEffort(modelCfg, requestedEffort) {
  if (modelCfg.lockedEffort) return modelCfg.lockedEffort;
  const mapped = EFFORT_MAP[String(requestedEffort || '').toLowerCase()];
  if (mapped) {
    if (!modelCfg.supportedEfforts || modelCfg.supportedEfforts.includes(mapped)) return mapped;
  }
  return modelCfg.defaultEffort || 'high';
}

export function hasActiveNeonTurns() {
  return sessionLocks.size > 0 || hasPendingProcessCleanup();
}

async function withSessionLock(key, fn) {
  const prev = sessionLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((r) => (release = r));
  const queued = prev.then(() => next);
  sessionLocks.set(key, queued);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (sessionLocks.get(key) === queued) sessionLocks.delete(key);
  }
}

function neonEnvironment(threadId) {
  const env = { ...process.env, AGY_NEON_BRIDGE: '1' };
  delete env.CODEX_THREAD_ID;
  if (typeof threadId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    env.CODEX_THREAD_ID = threadId;
  }
  return env;
}

function stopperFor(child, config, log, id) {
  const graceMs = config.stopGraceMs ?? 4000;
  return createProcessStopper(child, {
    graceMs,
    killGraceMs: graceMs,
    onEscalate: (signal, processes) => {
      diagnostics.processEscalated(id);
      logLifecycle(log, 'signal', { turn: id, pid: child.pid, signal, processes });
    },
  });
}

function usageSoFar(ctx, outputTokens) {
  const u = ctx.lastUsage || {};
  const reportedContext = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  // Prefer Antigravity ACP's live `usage_update.used` (true current context-window occupancy)
  // so Codex Desktop displays live context % during multi-step tool handoffs and triggers
  // auto-compaction accurately without double-counting cumulative multi-step input tokens.
  const contextTokens = Number.isFinite(ctx.contextUsed) && ctx.contextUsed > 0
    ? ctx.contextUsed
    : reportedContext;
  const cached = Math.min(u.cache_read_input_tokens || 0, contextTokens);
  return usageObject({ input: contextTokens, cached, output: outputTokens ?? u.output_tokens ?? 0 });
}

export function handleAdapterEvent(ev, ctx, stream, state = null, modelSlug = null, maxContextWindow = null) {
  switch (ev.type) {
    case 'system':
      if (ev.subtype === 'init' && ev.session_id) ctx.sid = ev.session_id;
      return;
    case 'usage_update':
      if (Number.isFinite(ev.used) && ev.used >= 0) ctx.contextUsed = ev.used;
      if (Number.isFinite(ev.size) && ev.size > 0) {
        // Never auto-expand above the configured standard 512K window (avoids high-cost long-context overshoot).
        const cappedSize = maxContextWindow && maxContextWindow > 0 ? Math.min(ev.size, maxContextWindow) : ev.size;
        ctx.contextSize = cappedSize;
        if (state && modelSlug) state.setContextWindow(modelSlug, cappedSize);
      }
      return;
    case 'stream_event': {
      const e = ev.event || {};
      if (e.type === 'content_block_delta') {
        const d = e.delta || {};
        if (d.type === 'text_delta') stream.textDelta(d.text);
        else if (d.type === 'thinking_delta') stream.reasoningDelta(d.thinking);
      }
      return;
    }
    case 'assistant': {
      const msg = ev.message || {};
      if (msg.usage) ctx.lastUsage = msg.usage;
      return;
    }
    case 'result':
      ctx.result = ev;
      if (ev.session_id) ctx.sid = ev.session_id;
      return;
    default:
  }
}

export async function runNeonTurn({ config, state, stream, parsed, modelCfg, effort, userMessage, log, codexTools, toolCatalog = null, compact = false }) {
  const nativeModel = modelCfg.antigravityModel;
  const effortLevel = resolveNeonEffort(modelCfg, effort);

  if (!config.antigravityPath || !fs.existsSync(config.antigravityPath)) {
    stream.fail(`Antigravity CLI not found at "${config.antigravityPath}". Install agy and verify antigravityPath.`);
    return;
  }

  let cwd = parsed.cwd && fs.existsSync(parsed.cwd) ? parsed.cwd : os.homedir();
  try {
    cwd = fs.realpathSync(cwd);
  } catch {
    // keep unresolved cwd
  }

  const lockKey = parsed.resume && !parsed.fork ? parsed.resume.sid : rid(parsed.fork ? 'fork_' : 'new_');
  if (sessionLocks.has(lockKey)) log.info(`antigravity session ${lockKey} is busy; waiting for running turn`);

  await withSessionLock(lockKey, async () => {
    if (stream.res.destroyed || stream.res.writableEnded) return;

    const catalog = toolCatalog ?? codexToolCatalog(codexTools, {
      includeCodexApps: config.includeCodexApps,
      includeHandoffMcp: config.includeHandoffMcp,
      allowedToolNamespaces: config.allowedToolNamespaces,
      maxCodexTools: config.maxCodexTools,
    });
    const questionTool = catalog.get('request_user_input_async') ?? catalog.get('request_user_input');
    const toolPrefix = `mcp_${CODEX_TOOLS_SERVER}_`;
    const questionsNote = questionTool ? codexQuestionsNote(questionTool, toolPrefix) : PLAIN_TEXT_QUESTIONS_NOTE;
    const skills = parsed.skills
      ? `The user's Codex skills are listed below. When a task matches one, read its SKILL.md via Codex tools and follow it.\n\n${parsed.skills}`
      : '';
    const bridgeInstructions = [
      'You are Gemini 4 Neon running inside the Codex CLI Agent Harness through a local Antigravity ACP bridge. Reply in Markdown and link local files with absolute paths.',
      `The Codex workspace is ${cwd}. Your native working directory is isolated and separate from the Codex workspace.`,
      'Use the offered Codex MCP tools (`mcp_codex_*`) for all file reading, editing, shell execution, and testing. Codex executes those tools and enforces the user’s sandbox and approval policy.',
      process.platform === 'win32' ? 'On Windows, Codex runs PowerShell 5.1 by default; use ";" instead of "&&" to chain shell commands.' : '',
      parsed.planMode ? 'Codex is in Plan mode. Do not perform file writes or other mutations, including through Codex tools.' : '',
      ...antigravityToolSuggestions(catalog, toolPrefix),
    ].filter(Boolean).join('\n');

    const system = [bridgeInstructions, questionsNote, config.extraSystemPrompt, ...parsed.agentsMd, skills, parsed.codexMemory]
      .filter(Boolean)
      .join('\n\n');

    const queuedCodexCalls = [];
    let codexToolServer = null;
    const mcpServers = [];
    if (catalog.size) {
      codexToolServer = new CodexToolServer(catalog, (call) => {
        queuedCodexCalls.push(call);
        scheduleCodexHandoff();
      });
      const socketPath = await codexToolServer.listen();
      mcpServers.push({
        name: CODEX_TOOLS_SERVER,
        command: process.execPath,
        args: [fileURLToPath(new URL('./codexToolsMcpProxy.js', import.meta.url))],
        env: [
          { name: 'AGY_NEON_BRIDGE_TOOLS_SOCKET', value: socketPath },
          { name: 'MCP_TOOL_TIMEOUT', value: String(CODEX_TOOL_TIMEOUT_MS) },
        ],
      });
      const s = catalog.stats || {};
      log.info(`codex tools for Antigravity Neon (${catalog.size}/${s.total ?? catalog.size}, filteredApps=${s.filteredApps ?? 0}, filteredHandoff=${s.filteredHandoff ?? 0}, truncated=${s.truncated ?? 0}): ${[...catalog.keys()].join(', ')}`);
    }

    const nativeCwd = path.join(BRIDGE_HOME, 'antigravity-workspace');
    try {
      fs.mkdirSync(nativeCwd, { recursive: true, mode: 0o700 });
    } catch (error) {
      codexToolServer?.close();
      stream.fail(`Could not create Antigravity isolated workspace (${error.code}).`);
      return;
    }

    const kind = compact ? 'compact' : 'turn';
    const nativeTurnId = rid(compact ? 'compact_' : 'turn_');
    const session = parsed.resume ? (parsed.fork ? 'fork' : 'resume') : 'new';

    log.info(
      `antigravity turn model=${nativeModel} effort=${effortLevel} sandbox=${parsed.sandboxMode || '-'} cwd=${cwd} ${
        parsed.resume ? `${parsed.fork ? 'fork' : 'resume'}=${parsed.resume.sid}` : 'new-session'
      }`,
    );

    const nativeInput = {
      agy: config.antigravityPath,
      model: nativeModel,
      effort: effortLevel,
      resume: parsed.fork ? undefined : parsed.resume?.sid,
      planMode: compact || parsed.planMode,
      compact,
      system,
      content: userMessage.message.content,
      tools: [...catalog.keys()],
      mcpServers,
    };

    const adapterScript = fileURLToPath(new URL('./antigravityAdapter.js', import.meta.url));
    const child = spawn(process.execPath, [adapterScript], {
      cwd: nativeCwd,
      env: neonEnvironment(parsed.threadId),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const exited = new Promise((resolve) => child.on('close', resolve));

    diagnostics.processStarted({
      id: nativeTurnId,
      kind,
      threadId: parsed.threadId,
      codexTurnId: parsed.codexTurnId,
      pid: child.pid,
      model: `${nativeModel}-${effortLevel}`,
      session,
    });
    logLifecycle(log, 'spawn', {
      turn: nativeTurnId,
      ...(compact ? { kind } : {}),
      thread: parsed.threadId,
      codexTurn: parsed.codexTurnId,
      pid: child.pid,
      model: `${nativeModel}-${effortLevel}`,
      session,
      codexTools: catalog.size,
    });

    const stopper = stopperFor(child, config, log, nativeTurnId);
    closeStdioAfterExit(child, STDIO_CLOSE_GRACE_MS, () => {
      diagnostics.processStdioForced(nativeTurnId);
      logLifecycle(log, 'stdio-forced-close', { turn: nativeTurnId, pid: child.pid });
    });
    child.once('close', (code, signal) => {
      const ended = diagnostics.processEnded(nativeTurnId);
      if (!ended) return;
      const reason = ended.endReason ?? (ended.pid === null ? 'spawn-error' : code === 0 ? 'completed' : 'failed');
      logLifecycle(log, 'exit', {
        turn: nativeTurnId,
        thread: parsed.threadId,
        pid: ended.pid,
        code,
        signal,
        reason,
        durationMs: ended.durationMs,
        handoffs: ended.handoffs,
      });
    });

    let finished = false;
    const stopNeon = (reason) => {
      const stopping = diagnostics.processStopping(nativeTurnId, reason);
      if (stopping) logLifecycle(log, 'stop', { turn: nativeTurnId, thread: parsed.threadId, pid: child.pid, reason, waitedMs: stopping.waitedMs });
      stopper.stop();
    };
    const onClientGone = () => {
      if (finished) return;
      log.info('codex closed the stream; stopping Antigravity ACP turn');
      stopNeon('client-gone');
    };
    const watchClient = (res) => res.on('close', () => {
      if (!res.writableFinished) onClientGone();
    });
    watchClient(stream.res);

    const keepAlive = setInterval(() => stream?.keepAlive(), config.keepAliveSeconds * 1000);
    child.stdin.on('error', () => {});
    child.stdin.end(`${JSON.stringify(nativeInput)}\n`);

    let stderr = '';
    child.stderr.on('data', (d) => {
      const text = d.toString();
      stderr += text;
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
      for (const line of text.split(/\r?\n/)) {
        if (line.includes('[acp-adapter]')) log.info(line.trim());
      }
    });

    const ctx = {
      sid: parsed.fork ? null : (parsed.resume?.sid || null),
      cwd,
      lastUsage: null,
      contextUsed: null,
      contextSize: null,
      result: null,
    };

    const turnStartedAt = Date.now();
    let handoffCount = 0;

    const maxContextWindow = modelCfg.contextWindow || config.defaultContextWindow;
    const heldEvents = [];
    const handle = (ev) => {
      // Always track real-time context usage updates even while waiting on a Codex tool handoff or compacting.
      if (ev.type === 'usage_update') {
        handleAdapterEvent(ev, ctx, null, state, modelCfg.slug, maxContextWindow);
        diagnostics.processContextUsage(nativeTurnId, ctx.contextUsed, ctx.contextSize);
        return;
      }
      if (compact && !['system', 'assistant', 'result'].includes(ev.type)) return;
      if (!stream) {
        heldEvents.push(ev);
        return;
      }
      try {
        handleAdapterEvent(ev, ctx, stream, state, modelCfg.slug, maxContextWindow);
      } catch (err) {
        log.error(`event handling failed: ${err.stack || err}`);
      }
    };

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      handle(ev);
    });

    const waiting = new Map();
    const turn = {
      id: nativeTurnId,
      threadId: parsed.threadId,
      agentMessageIds: new Set(parsed.agentMessageIds),
      resume(nextStream, { outputs, userText, userAttachments, agentMessageIds }) {
        stream = nextStream;
        watchClient(stream.res);
        const calls = [...waiting.values()];
        const waitedMs = diagnostics.processResumed(nativeTurnId);
        logLifecycle(log, 'resume', { turn: nativeTurnId, thread: parsed.threadId, waitedMs, results: [...outputs.keys()].length, calls: calls.length });
        forgetCodexCalls(waiting.keys());
        waiting.clear();
        calls.forEach((call, index) => {
          const content = outputs.has(call.callId)
            ? codexOutputToMcp(outputs.get(call.callId))
            : [{ type: 'text', text: 'Codex returned no result for this tool call.' }];
          if (index === calls.length - 1 && (userText || userAttachments.length)) {
            content.push({ type: 'text', text: `New messages arrived while the tool was running:\n\n${userText}` });
            content.push(...userAttachments);
          }
          call.reply(content);
        });
        for (const id of agentMessageIds) turn.agentMessageIds.add(id);
        if (ctx.sid && agentMessageIds.length) state.recordAgentMessageIds(ctx.sid, [...turn.agentMessageIds]);
        for (const ev of heldEvents.splice(0)) handle(ev);
        scheduleCodexHandoff();
      },
      async cancel(reason = 'new-request') {
        log.info(`stopping waiting Antigravity turn (${reason})`);
        forgetCodexCalls(waiting.keys());
        stopNeon(reason);
        await exited;
      },
    };

    let handoffTimer = null;
    function scheduleCodexHandoff() {
      if (!stream || handoffTimer || !queuedCodexCalls.length) return;
      handoffTimer = setTimeout(handOffCodexCalls, 100);
    }
    function handOffCodexCalls() {
      handoffTimer = null;
      if (!stream?.canSend || !queuedCodexCalls.length) return;
      const calls = queuedCodexCalls.splice(0);
      stream.closeOpen('commentary');
      let marker;
      if (ctx.sid) {
        const turnId = rid('t');
        marker = makeMarker(ctx.sid, turnId);
        stream.marker(marker);
        state.recordTurn(ctx.sid, turnId, parsed.threadId, [...turn.agentMessageIds]);
      }
      for (const call of calls) {
        stream.codexToolCall(call);
        waiting.set(call.callId, call);
      }
      waitForCodexResults(calls, turn, marker);
      handoffCount += 1;
      diagnostics.processWaiting(nativeTurnId);
      log.info(`handed ${calls.map((call) => call.entry.name).join(', ')} to codex`);
      logLifecycle(log, 'handoff', { turn: nativeTurnId, thread: parsed.threadId, tools: calls.map((call) => call.entry.name).join(','), calls: calls.length });
      stream.complete(usageSoFar(ctx), { endTurn: false });
      stream = null;
    }

    const exitCode = await new Promise((resolve) => {
      child.on('error', (err) => {
        stderr += `\n${err.message}`;
        resolve(-1);
      });
      exited.then(resolve);
    });
    await new Promise((r) => setImmediate(r));
    finished = true;
    clearInterval(keepAlive);
    clearTimeout(handoffTimer);
    forgetCodexCalls(waiting.keys());
    codexToolServer?.close();

    if (!stream?.canSend) return;

    const r = ctx.result;
    if (!r || r.is_error) {
      const reason = r?.result || `Process exited with code ${exitCode}.`;
      log.error(`antigravity failed: ${reason}`);
      stream.fail(`Antigravity stopped. ${reason}`);
      return;
    }
    if (compact) {
      if (!r.session_id || exitCode !== 0) {
        stream.fail('Antigravity compaction did not return a resumable session.');
        return;
      }
      const turnId = rid('t');
      stream.compaction(makeMarker(ctx.sid, turnId));
      state.recordTurn(ctx.sid, turnId, parsed.threadId, [...turn.agentMessageIds]);
      stream.complete(usageSoFar(ctx, r?.usage?.output_tokens));
      return;
    }
    if (!stream.hasOpenReplyText()) {
      log.error('antigravity finished without final reply text');
      stream.fail(`${modelCfg.displayName} stopped before giving a final reply. Check any tool results before retrying.`);
      return;
    }
    stream.closeOpen('final_answer');

    if (ctx.sid) {
      const turnId = rid('t');
      stream.marker(makeMarker(ctx.sid, turnId));
      state.recordTurn(ctx.sid, turnId, parsed.threadId, [...turn.agentMessageIds]);
    }
    const finalUsage = usageSoFar(ctx, r?.usage?.output_tokens);
    const rawUsage = ctx.lastUsage || r?.usage || {};
    state.recordUsage({
      model: modelCfg.slug,
      effort: effortLevel,
      inputTokens: (rawUsage.input_tokens || 0) + (rawUsage.cache_read_input_tokens || 0) + (rawUsage.cache_creation_input_tokens || 0) || finalUsage.input_tokens,
      cachedTokens: rawUsage.cache_read_input_tokens || 0,
      outputTokens: r?.usage?.output_tokens ?? rawUsage.output_tokens ?? 0,
      contextUsed: ctx.contextUsed ?? finalUsage.input_tokens,
      contextSize: ctx.contextSize ?? modelCfg.contextWindow ?? config.defaultContextWindow,
      handoffs: handoffCount,
      durationMs: Date.now() - turnStartedAt,
    });
    stream.complete(finalUsage);
  });
}
