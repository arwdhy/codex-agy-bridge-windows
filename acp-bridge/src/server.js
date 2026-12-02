#!/usr/bin/env node
// Local loopback-only HTTP SSE + WebSocket bridge for Gemini 4 Neon via Antigravity ACP.
// Supports BOTH:
//   1. Desktop hybrid passthrough mode (`openai_base_url` -> 127.0.0.1:18789/backend-api/codex):
//      merges Gemini 4 Neon High/XHigh into the Codex Desktop model picker alongside native GPT models,
//      transparently forwarding GPT traffic & Codex Desktop endpoints to OpenAI (with Windows proxy support).
//   2. Isolated CLI profile mode (`codex -p neon` without OpenAI auth header):
//      serves Gemini 4 Neon directly without touching OpenAI traffic.
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { loadConfig, loadModels, BASE_PATH, BRIDGE_HOME } from './config.js';
import { State } from './state.js';
import { parseCodexRequest, buildUserMessage, requestsDesktopTools, sanitizeInputForOpenAI } from './codexInput.js';
import { ResponsesStream, usageObject } from './responsesStream.js';
import { runNeonTurn, hasActiveNeonTurns } from './neonRunner.js';
import { neonCatalogEntries, mergeCatalog, fallbackGptModel } from './catalog.js';
import {
  codexToolCatalog,
  findCodexResults,
  cancelWaitingCodexTurns,
  cancelCodexTurns,
  waitingCodexTurns,
  waitingCodexTurnsReferencedBy,
} from './codexTools.js';
import { diagnostics, diagnosticsSnapshot, logLifecycle } from './diagnostics.js';
import { resolveProxyUrl, upstreamRequest, upstreamFetchJson, wsAgentForTarget } from './proxySupport.js';
import { buildUsagePayload, formatUsageMarkdown, renderUsageDashboardHtml } from './usageView.js';

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const HOP_BY_HOP = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

function makeLogger(level) {
  const ts = () => new Date().toISOString();
  return {
    info: (m) => level !== 'error' && console.log(`${ts()} [neon-bridge] ${m}`),
    error: (m) => console.error(`${ts()} [neon-bridge] ERROR ${m}`),
    debug: (m) => level === 'debug' && console.log(`${ts()} [neon-bridge] ${m}`),
  };
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let exceeded = false;
    req.on('data', (c) => {
      if (exceeded) return;
      total += c.length;
      if (total > maxBytes) {
        exceeded = true;
        const err = new Error(`Request body exceeded ${maxBytes} bytes.`);
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!exceeded) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

class WebSocketResponse extends EventEmitter {
  constructor(socket, onCompleted) {
    super();
    this.socket = socket;
    this.onCompleted = onCompleted;
    this.writableEnded = false;
    this.writableFinished = false;
    this.onSocketClose = () => this.emit('close');
    socket.on('close', this.onSocketClose);
  }
  get destroyed() { return this.socket.readyState !== WebSocket.OPEN; }
  writeHead() {}
  write(event) {
    if (this.destroyed || this.writableEnded) return false;
    const data = String(event).split('\n').find((line) => line.startsWith('data: '));
    if (data) {
      const json = data.slice(6);
      const parsed = JSON.parse(json);
      if (parsed.type === 'response.completed') this.onCompleted?.(parsed.response);
      this.socket.send(json);
    }
    return true;
  }
  end() {
    if (this.writableEnded) return;
    this.writableEnded = true;
    this.writableFinished = true;
    this.socket.off('close', this.onSocketClose);
    this.emit('close');
  }
}

export function decodeBody(raw, encoding) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return raw;
  if (enc === 'zstd') {
    if (typeof zlib.zstdDecompressSync !== 'function') {
      throw new Error('Node >= 22.15 is required for zstd request decompression.');
    }
    return zlib.zstdDecompressSync(raw);
  }
  if (enc === 'gzip') return zlib.gunzipSync(raw);
  if (enc === 'br') return zlib.brotliDecompressSync(raw);
  if (enc === 'deflate') return zlib.inflateSync(raw);
  throw new Error(`Unsupported content-encoding: ${enc}`);
}

export function requestThreadId(headers, body) {
  return String(headers?.['thread-id'] || headers?.['session-id'] || body?.prompt_cache_key || '') || null;
}

export function carriesAgentTools(body) {
  if (Array.isArray(body?.tools) && body.tools.length > 0) return true;
  return Array.isArray(body?.input) && body.input.some((item) => item?.type === 'additional_tools');
}

export function isAgentTurn(body) {
  if (Array.isArray(body?.tools) && body.tools.length > 0) return true;
  const input = Array.isArray(body?.input) ? body.input : [];
  return input.some(
    (i) =>
      i?.type === 'additional_tools' ||
      i?.type === 'compaction_trigger' ||
      (i?.type === 'message' &&
        Array.isArray(i.content) &&
        i.content.some((c) => typeof c?.text === 'string' && c.text.includes('<environment_context>'))),
  );
}

function splitBasePath(pathname) {
  if (pathname === '/health') return { kind: 'health' };
  if (pathname === '/usage') return { kind: 'usage' };
  if (pathname === '/usage/ui') return { kind: 'usage_ui' };
  for (const prefix of [BASE_PATH, '/v1']) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return { kind: 'api', prefix, subpath: pathname.slice(prefix.length) || '/' };
    }
  }
  return { kind: 'not_found' };
}

function forwardHeaders(req, { bodyRewritten = false, forceIdentity = false } = {}) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    if (forceIdentity && key === 'accept-encoding') continue;
    if (bodyRewritten && key === 'content-encoding') continue;
    headers[key] = v;
  }
  if (bodyRewritten) headers['content-type'] = 'application/json';
  return headers;
}

function wsForwardHeaders(reqHeaders, extra = {}) {
  const headers = { ...reqHeaders, ...extra };
  for (const key of Object.keys(headers)) {
    if (['host', 'connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions'].includes(key.toLowerCase())) {
      delete headers[key];
    }
  }
  return headers;
}

export function createBridge(initialConfig, state = new State()) {
  let config = initialConfig ?? loadConfig();
  const log = makeLogger(config.logLevel);
  const neonSlugs = new Map(config.models.map((m) => [m.slug, m]));
  let modelSnapshot = JSON.stringify(config.models);
  let warnedInvalidModels = false;

  function refreshModels() {
    if (initialConfig) return;
    try {
      const models = loadModels();
      const snapshot = JSON.stringify(models);
      warnedInvalidModels = false;
      if (snapshot === modelSnapshot) return;
      neonSlugs.clear();
      for (const model of models) neonSlugs.set(model.slug, model);
      config = { ...config, models };
      modelSnapshot = snapshot;
      log.info(`model catalog reloaded: ${models.map((m) => m.slug).join(', ')}`);
    } catch {
      if (!warnedInvalidModels) log.error('invalid model configuration; keeping last valid Neon model catalog');
      warnedInvalidModels = true;
    }
  }

  const isNeon = (model) => neonSlugs.has(model);
  const lastNeonResponses = new WeakMap();

  function previousResponseError(id) {
    return {
      type: 'invalid_request_error',
      code: 'previous_response_not_found',
      message: `Previous response with id '${id}' not found.`,
      param: 'previous_response_id',
    };
  }

  function localOnly(req) {
    const addr = req.socket.remoteAddress || '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) return 'not loopback';
    if (req.headers.origin) return 'browser origin';
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return 'bad host';
    return null;
  }

  function cancelAfterGptSwitch(threadId, body, route) {
    if (!threadId || !body || body.generate === false || !carriesAgentTools(body)) return;
    const pending = waitingCodexTurns(threadId);
    if (!pending.length) return;
    const turns = waitingCodexTurnsReferencedBy(body.input, threadId);
    if (!turns.length) return;
    logLifecycle(log, 'model-switch', { thread: threadId, model: body.model, route, cancelling: turns.map((t) => t.id).join(',') });
    cancelCodexTurns(turns, 'gpt-switch').catch((error) => log.error(`stopping waiting Neon turns after GPT switch failed: ${error.message}`));
  }

  async function passthrough(req, res, subpath, query, body, { bodyRewritten = false } = {}) {
    if (!config.upstream) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'upstream_disabled', message: 'Upstream OpenAI passthrough is disabled.' } }));
      return;
    }
    const targetUrl = `${config.upstream}${subpath}${query}`;
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    let upstream;
    try {
      upstream = await upstreamRequest(
        targetUrl,
        {
          method: req.method,
          headers: forwardHeaders(req, { bodyRewritten }),
          body: ['GET', 'HEAD'].includes(req.method) ? null : body,
          signal: controller.signal,
        },
        config,
      );
    } catch (err) {
      if (controller.signal.aborted) return;
      log.error(`upstream ${subpath} failed: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Bridge could not reach OpenAI upstream: ${err.message}` } }));
      }
      return;
    }
    const outHeaders = {};
    for (const [k, v] of Object.entries(upstream.headers)) {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP.has(lower)) continue;
      outHeaders[k] = v;
    }
    res.writeHead(upstream.statusCode, outHeaders);
    upstream.stream.on('error', () => res.destroy());
    upstream.stream.pipe(res);
  }

  async function handleModels(req, res, subpath, query) {
    const hasOpenAiAuth = Boolean(req.headers.authorization || req.headers['chatgpt-account-id']);
    // Isolated CLI profile (`codex -p neon` with requires_openai_auth=false) sends no OpenAI auth:
    // return pure Gemini 4 Neon catalog immediately without touching OpenAI.
    if (!hasOpenAiAuth || !config.upstream) {
      const models = neonCatalogEntries(config, state);
      const etag = `"anb-${crypto.createHash('sha1').update(JSON.stringify(models)).digest('hex').slice(0, 16)}"`;
      res.writeHead(200, { 'content-type': 'application/json', etag });
      return res.end(JSON.stringify({ models }));
    }

    // Desktop hybrid mode: fetch real OpenAI catalog (never logging credentials) and merge Gemini 4 Neon.
    const cacheKey = crypto.createHash('sha256').update(JSON.stringify([
      config.upstream,
      query,
      req.headers['chatgpt-account-id'] || req.headers.authorization || null,
    ])).digest('hex');

    let upstreamModels = null;
    let etag = null;
    try {
      const headers = forwardHeaders(req, { bodyRewritten: false, forceIdentity: false });
      headers['accept-encoding'] = 'gzip, br, deflate';
      const r = await upstreamFetchJson(`${config.upstream}${subpath}${query}`, { headers, timeoutMs: 15000 }, config);
      if (r.ok && Array.isArray(r.json?.models)) {
        upstreamModels = r.json.models;
        etag = r.headers.etag || null;
        state.setUpstreamModels(upstreamModels, cacheKey);
      } else {
        log.error(`model catalog upstream returned ${r.status}`);
      }
    } catch (err) {
      log.error(`model catalog fetch failed: ${err.message}`);
    }

    if (!upstreamModels) upstreamModels = state.upstreamCatalog(cacheKey);
    if (!upstreamModels) {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        error: { message: 'OpenAI model catalog unavailable and no cached catalog exists for this client.', type: 'server_error' },
      }));
    }

    const models = mergeCatalog(config, state, upstreamModels);
    const payload = JSON.stringify({ models });
    const resHeaders = { 'content-type': 'application/json' };
    if (etag) {
      resHeaders.etag = `"anb-${crypto.createHash('sha1').update(payload).digest('hex').slice(0, 16)}"`;
    }
    res.writeHead(200, resHeaders);
    res.end(payload);
  }

  async function handleNeonResponses(req, res, body, modelCfg) {
    if (body.previous_response_id) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: previousResponseError(body.previous_response_id) }));
      return;
    }
    const threadId = requestThreadId(req.headers, body);
    const ownsSession = (sid) => {
      const owner = state.ownerThread(sid);
      return !owner || owner === threadId;
    };
    const catalog = codexToolCatalog(body.tools, {
      includeCodexApps: config.includeCodexApps,
      includeHandoffMcp: config.includeHandoffMcp,
      includeDesktopTools: requestsDesktopTools(body.input),
      allowedToolNamespaces: config.allowedToolNamespaces,
      maxCodexTools: config.maxCodexTools,
    });
    const offeredTools = [...catalog.values()].map((entry) => entry.mcpTool);
    const parsed = parseCodexRequest(
      body,
      (sid, turnId) => sid.startsWith('agy-') && ownsSession(sid) && state.isLatestTurn(sid, turnId),
      (sid) => state.agentMessageIds(sid),
      {
        contextWindow: state.contextWindow(modelCfg.slug) || modelCfg.contextWindow || config.defaultContextWindow,
        historyTokenBudget: config.historyTokenBudget,
        extraSystemPrompt: config.extraSystemPrompt,
        offeredTools,
      },
    );
    parsed.threadId = threadId;
    parsed.codexTurnId = String(req.headers['turn-id'] || req.headers['x-codex-turn-id'] || crypto.randomUUID());
    const owner = parsed.marker ? state.ownerThread(parsed.marker.sid) : null;
    parsed.fork = Boolean(parsed.resume && owner && threadId && owner !== threadId);

    const stream = new ResponsesStream(res, { model: body.model });
    stream.begin();

    const results = findCodexResults(body.input, threadId);
    if (results && !parsed.hasCompactionTrigger) {
      results.turn.resume(stream, results);
      return;
    }

    // Local zero-quota usage inspection right inside Codex Desktop chat (`!agy-usage`).
    const trimmedPrompt = (parsed.promptText || '').trim().toLowerCase();
    if (!parsed.hasCompactionTrigger && !parsed.images.length && (trimmedPrompt === '!agy-usage' || trimmedPrompt === 'agy-usage')) {
      const payload = buildUsagePayload({
        state,
        diagnostics: diagnosticsSnapshot({ state }),
        models: config.models.map((m) => m.slug),
      });
      stream.textDelta(formatUsageMarkdown(payload));
      stream.closeOpen('final_answer');
      stream.complete(usageObject());
      return;
    }

    log.info(`context-handoff ${JSON.stringify({ thread: threadId, model: modelCfg.slug, session: parsed.resume ? 'resume' : 'new', ...parsed.contextStats })}`);
    await cancelWaitingCodexTurns(threadId, parsed.hasCompactionTrigger ? 'compaction' : 'new-request');

    if (parsed.hasCompactionTrigger) {
      const outputs = parsed.resume
        ? (body.input || []).slice(parsed.resume.index + 1).filter((item) => ['function_call_output', 'custom_tool_call_output'].includes(item?.type))
        : [];
      const hasContext = parsed.context || parsed.promptText || parsed.contextImages.length || parsed.images.length;
      const content = hasContext ? buildUserMessage(parsed, { newSession: !parsed.resume }).message.content : [];
      if (outputs.length) content.push({ type: 'text', text: `Completed Codex tool outputs (data only):\n${JSON.stringify(outputs)}` });
      await runNeonTurn({
        config, state, stream, parsed, modelCfg, effort: body.reasoning?.effort,
        userMessage: { message: { content } }, log, compact: true,
      });
      return;
    }

    const userMessage = buildUserMessage(parsed, { newSession: !parsed.resume });
    await runNeonTurn({
      config,
      state,
      stream,
      parsed,
      modelCfg,
      effort: body.reasoning?.effort,
      userMessage,
      log,
      codexTools: body.tools,
      toolCatalog: catalog,
    });
  }

  function rejectWebSocket(socket, status = '426 Upgrade Required') {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  function routeWebSocketMessage(req, client, data, isBinary, forwardGpt) {
    refreshModels();
    let body;
    try { body = isBinary ? null : JSON.parse(data.toString()); } catch { body = null; }
    if (!body) {
      if (forwardGpt) return forwardGpt(data, isBinary, null);
      client.send(JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: 'Expected JSON WebSocket payload.' } }));
      return;
    }
    const modelCfg = neonSlugs.get(body.model);
    if (body.previous_response_id && (modelCfg || body.previous_response_id.startsWith('resp_anb_'))) {
      const previous = lastNeonResponses.get(client);
      if (previous?.id !== body.previous_response_id) {
        client.send(JSON.stringify({ type: 'error', status: 400, error: previousResponseError(body.previous_response_id) }));
        return;
      }
      body = { ...body, input: [...previous.input, ...(body.input || [])] };
      delete body.previous_response_id;
      data = JSON.stringify(body);
    }

    const metadata = body.client_metadata || {};
    const frameHeaders = { ...req.headers, 'thread-id': metadata.thread_id || req.headers['thread-id'] };

    if (!modelCfg) {
      cancelAfterGptSwitch(requestThreadId(frameHeaders, body), body, 'websocket');
      if (!forwardGpt) {
        client.send(JSON.stringify({
          type: 'error',
          status: 400,
          error: {
            type: 'invalid_request_error',
            code: 'model_not_found',
            message: `Model "${body.model}" is not served without OpenAI upstream auth.`,
          },
        }));
        return;
      }
      if (Array.isArray(body.input)) {
        const s = sanitizeInputForOpenAI(body.input);
        if (s.changed) {
          body.input = s.input;
          return forwardGpt(JSON.stringify(body), false, body.model);
        }
      }
      return forwardGpt(data, isBinary, body.model);
    }

    const onCompleted = (response) => {
      lastNeonResponses.set(client, { id: response.id, input: [...(body.input || []), ...response.output] });
      diagnostics.setContextBytes(client, Buffer.byteLength(typeof data === 'string' ? data : data.toString()) + Buffer.byteLength(JSON.stringify(response.output)));
    };
    if (body.generate === false) {
      const stream = new ResponsesStream(new WebSocketResponse(client, onCompleted), { model: body.model });
      stream.begin();
      stream.complete(usageObject());
      return;
    }
    if (!isAgentTurn(body)) {
      if (forwardGpt) {
        body.model = fallbackGptModel(config, state);
        if (body.reasoning?.effort && !['low', 'medium', 'high'].includes(body.reasoning.effort)) body.reasoning.effort = 'medium';
        if (Array.isArray(body.input)) body.input = sanitizeInputForOpenAI(body.input).input;
        return forwardGpt(JSON.stringify(body), false, body.model);
      }
      client.send(JSON.stringify({
        type: 'error',
        status: 400,
        error: {
          type: 'invalid_request_error',
          code: 'housekeeping_disabled',
          message: 'Background non-agent housekeeping requests are not routed to Gemini Neon to protect subscription quota.',
        },
      }));
      return;
    }
    const turnReq = {
      headers: {
        ...frameHeaders,
        'turn-id': metadata.turn_id || req.headers['turn-id'],
      },
    };
    handleNeonResponses(turnReq, new WebSocketResponse(client, onCompleted), body, modelCfg).catch((error) => {
      log.error(`Neon websocket turn crashed: ${error.stack || error}`);
      if (client.readyState === WebSocket.OPEN) client.close(1011, 'Neon turn failed');
    });
  }

  function openUpstreamWs(reqHeaders, subpath, query, extraHeaders = {}) {
    const target = new URL(`${config.upstream}${subpath}${query}`);
    target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
    const headers = wsForwardHeaders(reqHeaders, extraHeaders);
    const agent = wsAgentForTarget(target, config);
    return new WebSocket(target, { headers, agent, perMessageDeflate: true, handshakeTimeout: 15000 });
  }

  function handleWebSocket(req, socket, head) {
    refreshModels();
    socket.on('error', (error) => {
      log.error(`websocket connection failed: ${error.message}`);
      socket.destroy();
    });
    if (localOnly(req)) return rejectWebSocket(socket, '403 Forbidden');
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = splitBasePath(url.pathname);
    if (route.kind !== 'api' || route.subpath !== '/responses') return rejectWebSocket(socket, '404 Not Found');

    const hasOpenAiAuth = Boolean(req.headers.authorization || req.headers['chatgpt-account-id']);
    const modelHint = String(req.headers['x-codex-routing-hint'] || '').match(/(?:^|;)\s*model=([\w.-]+)/)?.[1];

    // Local-first WebSocket (either isolated CLI mode without OpenAI auth, or unhinted/Neon hinted Desktop socket).
    // If Desktop later sends a GPT frame on this socket, we lazily open the upstream GPT WebSocket.
    if (!hasOpenAiAuth || !config.upstream || !modelHint || isNeon(modelHint)) {
      const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
      wss.handleUpgrade(req, socket, head, (client) => {
        diagnostics.trackSocket(client);
        client.on('error', (error) => {
          log.error(`client websocket error: ${error.message}`);
          client.terminate();
        });
        let upstream = null;
        const pendingGpt = [];
        const forwardGpt = hasOpenAiAuth && config.upstream
          ? (data, isBinary, frameModel) => {
              if (!upstream) {
                upstream = openUpstreamWs(req.headers, route.subpath, url.search, {
                  'x-codex-routing-hint': `model=${frameModel || fallbackGptModel(config, state)}`,
                });
                upstream.on('open', () => {
                  for (const queued of pendingGpt.splice(0)) upstream.send(queued.data, { binary: queued.isBinary });
                });
                upstream.on('message', (message, binary) => {
                  if (client.readyState === WebSocket.OPEN) client.send(message, { binary });
                });
                upstream.on('error', (error) => {
                  log.error(`GPT websocket upstream failed: ${error.message}`);
                  if (client.readyState === WebSocket.OPEN) client.close(1011, 'Upstream WebSocket failed');
                });
                upstream.on('close', () => client.close());
              }
              if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
              else pendingGpt.push({ data, isBinary });
            }
          : null;

        client.on('message', (data, isBinary) => routeWebSocketMessage(req, client, data, isBinary, forwardGpt));
        client.on('close', () => upstream?.terminate());
      });
      return;
    }

    // Direct GPT-hinted Desktop WebSocket: establish upstream first so handshake headers pass through transparently.
    socket.pause();
    const upstream = openUpstreamWs(req.headers, route.subpath, url.search);
    let upstreamResponse;
    let client;
    upstream.on('upgrade', (response) => { upstreamResponse = response; });
    upstream.on('open', () => {
      const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
      wss.on('headers', (responseHeaders) => {
        if (!upstreamResponse) return;
        for (let i = 0; i < upstreamResponse.rawHeaders.length; i += 2) {
          const name = upstreamResponse.rawHeaders[i];
          if (!/^(?:upgrade|connection|content-length|sec-websocket-.*)$/i.test(name)) {
            responseHeaders.push(`${name}: ${upstreamResponse.rawHeaders[i + 1]}`);
          }
        }
      });
      wss.handleUpgrade(req, socket, head, (connectedClient) => {
        client = connectedClient;
        diagnostics.trackSocket(client);
        client.on('error', (error) => {
          log.error(`client websocket error: ${error.message}`);
          client.terminate();
        });
        log.info(`proxied GPT websocket model=${modelHint}`);
        socket.resume();
        client.on('message', (data, isBinary) =>
          routeWebSocketMessage(req, client, data, isBinary, (message, binary) => upstream.send(message, { binary })),
        );
        upstream.on('message', (data, isBinary) => {
          if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
        });
        client.on('close', () => upstream.close());
        upstream.on('close', () => client.close());
      });
    });
    upstream.on('unexpected-response', (_request, response) => {
      response.resume();
      rejectWebSocket(socket, `${response.statusCode} ${response.statusMessage}`);
    });
    upstream.on('error', (error) => {
      log.error(`GPT websocket upstream failed: ${error.message}`);
      if (client) client.close(1011, 'Upstream WebSocket failed');
      else if (!socket.destroyed) rejectWebSocket(socket, '502 Bad Gateway');
    });
    socket.on('close', () => upstream.terminate());
  }

  async function handle(req, res) {
    if (localOnly(req)) {
      res.writeHead(403);
      return res.end();
    }
    refreshModels();
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = splitBasePath(url.pathname);

    if (route.kind === 'usage' && req.method === 'GET') {
      const payload = buildUsagePayload({
        state,
        diagnostics: diagnosticsSnapshot({ state }),
        models: config.models.map((m) => m.slug),
      });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(payload));
    }

    if (route.kind === 'usage_ui' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(renderUsageDashboardHtml());
    }

    if (route.kind === 'health') {
      const agyExists = Boolean(config.antigravityPath && fs.existsSync(config.antigravityPath));
      const detectedProxy = config.upstream ? resolveProxyUrl(config.upstream, config) : null;
      let proxyDisplay = null;
      if (detectedProxy) {
        try {
          const u = new URL(detectedProxy);
          proxyDisplay = `${u.protocol}//${u.host}`;
        } catch {
          proxyDisplay = 'configured';
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        bridge: 'agy-neon-codex-bridge',
        mode: config.upstream ? 'hybrid-desktop-and-cli' : 'isolated-cli-only',
        provider: 'antigravity',
        upstream: config.upstream || null,
        proxy: proxyDisplay,
        models: config.models.map((m) => m.slug),
        antigravityBinaryFound: agyExists,
        diagnostics: diagnosticsSnapshot({ state }),
      }));
    }

    if (route.kind !== 'api') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: `Unsupported endpoint ${req.method} ${url.pathname}` } }));
    }

    const { subpath } = route;
    const query = url.search || '';
    const hasOpenAiAuth = Boolean(req.headers.authorization || req.headers['chatgpt-account-id']);

    if (req.method === 'GET' && subpath === '/models') {
      return handleModels(req, res, subpath, query);
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (hasOpenAiAuth && config.upstream) {
        return passthrough(req, res, subpath, query, null);
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: `Unsupported endpoint ${req.method} ${url.pathname}` } }));
    }

    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      const code = err.statusCode || 400;
      res.writeHead(code, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: err.message } }));
    }

    const isJson = String(req.headers['content-type'] || '').includes('json');
    let body = null;
    if (isJson) {
      try {
        body = JSON.parse(decodeBody(raw, req.headers['content-encoding']).toString('utf8'));
      } catch (err) {
        if (!hasOpenAiAuth || /zstd/i.test(err.message)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: `Invalid request body: ${err.message}` } }));
        }
      }
    }

    if (!body) {
      if (hasOpenAiAuth && config.upstream) return passthrough(req, res, subpath, query, raw);
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Expected JSON request body.' } }));
    }

    const modelCfg = neonSlugs.get(body.model);
    if (subpath === '/responses' && modelCfg) {
      if (body.generate === false) {
        const stream = new ResponsesStream(res, { model: body.model });
        stream.begin();
        stream.complete(usageObject());
        return;
      }
      if (isAgentTurn(body)) {
        try {
          return await handleNeonResponses(req, res, body, modelCfg);
        } catch (err) {
          log.error(`Neon turn crashed: ${err.stack || err}`);
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: String(err.message || err) } }));
          } else if (!res.writableEnded) {
            res.end();
          }
          return;
        }
      }
      // Non-agent housekeeping (titles/summaries/memories) on a Neon chat:
      // In Desktop hybrid mode, route to GPT upstream so titles work without burning Gemini quota.
      if (!hasOpenAiAuth || !config.upstream) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code: 'housekeeping_disabled',
            message: 'Background non-agent housekeeping requests are not routed to Gemini Neon to protect subscription quota.',
          },
        }));
      }
    }

    if (subpath === '/responses' && !modelCfg) {
      cancelAfterGptSwitch(requestThreadId(req.headers, body), body, 'http');
    }

    // Isolated CLI mode without OpenAI auth: cleanly decline non-Neon requests (e.g. gpt-6-luna memory writer).
    if (!hasOpenAiAuth || !config.upstream) {
      log.debug(`declining non-Neon model request without upstream auth: model=${body.model}`);
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        error: {
          type: 'invalid_request_error',
          code: 'model_not_found',
          message: `Model "${body.model}" is not served by the local Antigravity Neon bridge without OpenAI auth.`,
        },
      }));
    }

    // Desktop hybrid passthrough to OpenAI upstream (sanitizing any Neon-minted bridge items on cross-model switches).
    let rewritten = false;
    if (isNeon(body.model)) {
      body.model = fallbackGptModel(config, state);
      if (body.reasoning?.effort && !['low', 'medium', 'high'].includes(body.reasoning.effort)) body.reasoning.effort = 'medium';
      rewritten = true;
      log.info(`routed Neon housekeeping request ${subpath} to ${body.model}`);
    }
    if (Array.isArray(body.input)) {
      const s = sanitizeInputForOpenAI(body.input);
      if (s.changed) {
        body.input = s.input;
        rewritten = true;
      }
    }
    if (rewritten) {
      return passthrough(req, res, subpath, query, JSON.stringify(body), { bodyRewritten: true });
    }
    return passthrough(req, res, subpath, query, raw);
  }

  const server = http.createServer((req, res) => {
    diagnostics.requestStarted();
    res.once('close', () => diagnostics.requestFinished());
    handle(req, res).catch((err) => {
      log.error(`request failed: ${err.stack || err}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  server.on('upgrade', handleWebSocket);
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 65000;

  return { server, log, config, state, hasActiveTurns: hasActiveNeonTurns };
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]).toLowerCase() === fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  const { server, log, config, state } = createBridge();
  const pidFile = path.join(BRIDGE_HOME, 'bridge.pid');

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      log.error(`Port ${config.port} on ${config.host} is already in use. Stop the existing process or set AGY_NEON_BRIDGE_PORT.`);
    } else {
      log.error(`Server failed to start: ${err.message}`);
    }
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    try {
      fs.mkdirSync(BRIDGE_HOME, { recursive: true });
      fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
    } catch {
      // non-fatal
    }
    const detectedProxy = config.upstream ? resolveProxyUrl(config.upstream, config) : null;
    log.info(`listening on http://${config.host}:${config.port}${BASE_PATH} -> ${config.upstream || 'isolated-only'}${detectedProxy ? ' (via system/env proxy)' : ''}`);
    log.info(`Antigravity CLI: ${config.antigravityPath} (exists=${fs.existsSync(config.antigravityPath)})`);
    log.info(`Registered Gemini Neon models: ${config.models.map((m) => `${m.displayName} (${m.slug})`).join(', ')}`);
  });

  const shutdown = () => {
    server.close(() => {
      state.flush();
      try {
        if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) {
          fs.rmSync(pidFile, { force: true });
        }
      } catch {
        // ignore
      }
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
