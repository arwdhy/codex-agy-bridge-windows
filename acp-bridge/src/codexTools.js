// Adapted from EthanSK/claude-in-codex (MIT) with Windows Named Pipe support.
// Exposes Codex's tools to Antigravity ACP over a per-turn local MCP server so
// Codex Harness executes every tool call and enforces Codex permissions/sandbox.
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { rid } from './responsesStream.js';
import { classifyUserText, normalizeAgentMessage } from './codexInput.js';

export const CODEX_TOOLS_SERVER = 'codex';
const MAX_TOOL_NAME_LENGTH = 50;
const CORE_TOOL_PRIORITY = [
  'exec_command',
  'apply_patch',
  'write_stdin',
  'view_image',
  'request_user_input_async',
  'request_user_input',
  'exec',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
];

const waitingCalls = new Map();

function isCodexAppsNamespace(namespaceName, toolName) {
  const ns = String(namespaceName || '');
  const name = String(toolName || '');
  return ns === 'mcp__codex_apps' || ns.startsWith('mcp__codex_apps__') || ns.startsWith('codex_apps__') || name.startsWith('codex_apps__');
}

function isHandoffNamespace(namespaceName, toolName) {
  const ns = String(namespaceName || '');
  const name = String(toolName || '');
  return ns === 'mcp__handoff' || ns === 'handoff' || name.startsWith('handoff__') || name.startsWith('handoff_');
}

function isDesktopNamespace(namespaceName) {
  const namespace = namespaceName.replace(/^mcp__/, '').replace(/^codex_apps__/, '');
  return /^(?:cua_repl|computer_use|desktop_commander|remote_desktop_commander)(?:__|$)/.test(namespace);
}

function toolPriority(mcpName, namespaceName) {
  const coreIdx = CORE_TOOL_PRIORITY.indexOf(mcpName);
  if (coreIdx >= 0) return coreIdx;
  if (!namespaceName) return 20;
  if (namespaceName === 'collaboration' || namespaceName === 'multi_agent_v1') return 30;
  if (namespaceName === 'mcp__node_repl' || namespaceName === 'mcp__cua_repl') return 40;
  return 50;
}

export function codexToolCatalog(tools, options = {}) {
  const {
    includeCodexApps = false,
    includeHandoffMcp = false,
    includeDesktopTools = false,
    allowedToolNamespaces = [],
    maxCodexTools = 32,
  } = options;
  const allowedNs = new Set(Array.isArray(allowedToolNamespaces) ? allowedToolNamespaces : []);
  const stats = { total: 0, exposed: 0, filteredApps: 0, filteredHandoff: 0, filteredDesktop: 0, truncated: 0 };
  const candidates = [];

  const add = (tool, namespace) => {
    if (tool?.type !== 'function' && tool?.type !== 'custom') return;
    if (typeof tool.name !== 'string' || !tool.name) return;
    stats.total += 1;
    const nsName = namespace?.name || '';
    const explicitlyAllowed = nsName && (allowedNs.has(nsName) || allowedNs.has(nsName.replace(/^mcp__/, '')));
    const desktop = isDesktopNamespace(nsName);
    if (desktop && !includeDesktopTools && !explicitlyAllowed) {
      stats.filteredDesktop += 1;
      return;
    }
    if (!desktop && !includeCodexApps && !explicitlyAllowed && isCodexAppsNamespace(nsName, tool.name)) {
      stats.filteredApps += 1;
      return;
    }
    if (!includeHandoffMcp && !explicitlyAllowed && isHandoffNamespace(nsName, tool.name)) {
      stats.filteredHandoff += 1;
      return;
    }
    const prefix = nsName ? `${nsName.replace(/^mcp__/, '')}__` : '';
    const mcpName = `${prefix}${tool.name}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, MAX_TOOL_NAME_LENGTH);
    const description = [namespace?.description, tool.description].filter(Boolean).join('\n\n');
    const custom = tool.type === 'custom';
    candidates.push({
      mcpName,
      priority: desktop ? 35 : toolPriority(mcpName, nsName),
      order: candidates.length,
      entry: {
        name: tool.name,
        namespace: namespace?.name,
        custom,
        mcpTool: {
          name: mcpName,
          description: custom
            ? `${description}\n\nPass the tool's raw input text as \`input\`.${tool.format?.definition ? ` It must match this ${tool.format.syntax || ''} grammar:\n${tool.format.definition}` : ''}`
            : description,
          inputSchema: custom
            ? { type: 'object', properties: { input: { type: 'string', description: 'Raw input for this freeform Codex tool, not JSON-encoded.' } }, required: ['input'] }
            : tool.parameters || { type: 'object', properties: {} },
        },
      },
    });
  };
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (tool?.type === 'namespace') for (const nested of tool.tools || []) add(nested, tool);
    else add(tool, null);
  }

  candidates.sort((a, b) => a.priority - b.priority || a.order - b.order);
  const limit = Number.isFinite(maxCodexTools) && maxCodexTools > 0 ? Math.floor(maxCodexTools) : candidates.length;
  const catalog = new Map();
  for (const item of candidates) {
    if (catalog.has(item.mcpName)) continue;
    if (catalog.size >= limit) {
      stats.truncated += 1;
      continue;
    }
    catalog.set(item.mcpName, item.entry);
  }
  stats.exposed = catalog.size;
  catalog.stats = stats;
  return catalog;
}

export function antigravityToolSuggestions(catalog, prefix) {
  if (!catalog.size) return [];
  const exec = catalog.get('exec');
  const execCommand = catalog.get('exec_command');
  const applyPatch = catalog.get('apply_patch');
  const browser = catalog.get('cua_repl__js');
  const collaboration = [...catalog.values()].find((entry) => entry.namespace === 'collaboration');
  return [
    execCommand && `For reading files, running shell commands, and running tests, use \`${prefix}${execCommand.mcpTool.name}\`.`,
    applyPatch && `For creating, editing, or deleting workspace files, use \`${prefix}${applyPatch.mcpTool.name}\` and pass the raw patch in \`input\`.`,
    exec?.mcpTool.description.includes('ALL_TOOLS') && `For Codex app actions and connected services, consider \`${prefix}${exec.mcpTool.name}\` and inspect ALL_TOOLS.`,
    browser && `For the in-app browser or desktop interaction, consider \`${prefix}${browser.mcpTool.name}\`.`,
    collaboration && `For Codex agent coordination, see the offered collaboration tools, such as \`${prefix}${collaboration.mcpTool.name}\`.`,
    'Never attempt to use Antigravity native file or shell tools; use only tools prefixed with `mcp_codex_`. Codex executes every call under the user’s permissions.',
  ].filter(Boolean);
}

export class CodexToolServer {
  constructor(catalog, onCall) {
    this.catalog = catalog;
    this.onCall = onCall;
    this.dir = null;
    this.socketPath = null;
    this.server = null;
    this.sockets = new Set();
  }

  async listen() {
    if (process.platform === 'win32') {
      // Windows Node net.Server uses Named Pipes rather than Unix domain .sock files.
      this.socketPath = `\\\\.\\pipe\\agy-neon-tools-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
    } else {
      this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-neon-tools-'));
      this.socketPath = path.join(this.dir, 'mcp.sock');
    }
    this.server = net.createServer((socket) => this.serve(socket));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, resolve);
    });
    return this.socketPath;
  }

  serve(socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    const send = (message) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    };
    readline.createInterface({ input: socket }).on('line', (line) => {
      let request;
      try {
        request = JSON.parse(line);
      } catch {
        return;
      }
      const { id, method, params } = request;
      if (id === undefined || id === null) return;
      if (method === 'initialize') {
        send({
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: CODEX_TOOLS_SERVER, version: '1' },
          },
        });
      } else if (method === 'tools/list') {
        send({ id, result: { tools: [...this.catalog.values()].map((entry) => entry.mcpTool) } });
      } else if (method === 'tools/call') {
        const entry = this.catalog.get(params?.name);
        if (!entry) {
          send({
            id,
            result: {
              content: [{ type: 'text', text: `Codex does not offer a tool named ${params?.name}.` }],
              isError: true,
            },
          });
          return;
        }
        const args = { ...(params.arguments || {}) };
        if (!Object.hasOwn(entry.mcpTool.inputSchema.properties || {}, 'toolSummary')) {
          delete args.toolSummary;
        }
        this.onCall({
          callId: rid('call_anb_'),
          entry,
          args,
          queuedAt: Date.now(),
          reply: (content) => send({ id, result: { content } }),
        });
      } else if (method === 'ping') {
        send({ id, result: {} });
      } else {
        send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    });
  }

  close() {
    this.server?.close();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (this.dir) fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

export function waitForCodexResults(calls, turn, marker) {
  for (const call of calls) waitingCalls.set(call.callId, { turn, entry: call.entry, marker });
}

export function forgetCodexCalls(callIds) {
  for (const callId of callIds) waitingCalls.delete(callId);
}

export function findCodexResults(input, threadId) {
  if (!Array.isArray(input)) return null;
  const matches = (waiting) => !threadId || waiting?.turn.threadId === threadId;
  let turn = null;
  let lastOutput = -1;
  const outputs = new Map();
  input.forEach((item, index) => {
    if (item?.type !== 'function_call_output' && item?.type !== 'custom_tool_call_output') return;
    const waiting = waitingCalls.get(item.call_id);
    if (!waiting || !matches(waiting)) return;
    turn = waiting.turn;
    lastOutput = index;
    outputs.set(item.call_id, item.output);
  });
  if (!turn) return null;
  const pending = [...waitingCalls.entries()].filter(([, waiting]) => waiting.turn === turn);
  const markerIndex = input.findLastIndex((item) => pending.some(([, waiting]) => waiting.marker && item?.encrypted_content === waiting.marker));
  const callIndex = input.findIndex((item) => ['function_call', 'custom_tool_call'].includes(item?.type) && pending.some(([callId]) => item.call_id === callId));
  const messagesStart = markerIndex >= 0 ? markerIndex : callIndex >= 0 ? callIndex : lastOutput;
  const userText = [];
  const userAttachments = [];
  const agentMessageIds = [];
  for (const [index, rawItem] of input.entries()) {
    const item = normalizeAgentMessage(rawItem);
    if (item !== rawItem && typeof item.id === 'string') {
      if (turn.agentMessageIds?.has(item.id) || agentMessageIds.includes(item.id)) continue;
      agentMessageIds.push(item.id);
    } else if (index <= messagesStart) continue;
    if (item?.type !== 'message' || item.role !== 'user') continue;
    for (const part of item.content || []) {
      if (part?.type === 'input_image') userAttachments.push(...codexOutputToMcp([part]));
      if (part?.type !== 'input_text') continue;
      const kind = classifyUserText(part.text);
      if (kind === 'prompt' || kind === 'context') userText.push(part.text);
      else if (kind === 'aborted') userText.push('(The user stopped the turn while this tool was running.)');
    }
  }
  return { turn, outputs, userText: userText.join('\n\n'), userAttachments, agentMessageIds };
}

export function waitingCodexTurns(threadId) {
  if (!threadId) return [];
  return [...new Set([...waitingCalls.values()].map((waiting) => waiting.turn).filter((turn) => turn.threadId === threadId))];
}

export function waitingCodexTurnsReferencedBy(input, threadId) {
  if (!threadId || !Array.isArray(input)) return [];
  const callIds = new Set();
  const markers = new Set();
  for (const item of input) {
    if (typeof item?.call_id === 'string') callIds.add(item.call_id);
    if (typeof item?.encrypted_content === 'string') markers.add(item.encrypted_content);
  }
  const turns = new Set();
  for (const [callId, waiting] of waitingCalls) {
    if (waiting.turn.threadId !== threadId) continue;
    if (callIds.has(callId) || (waiting.marker && markers.has(waiting.marker))) turns.add(waiting.turn);
  }
  return [...turns];
}

export async function cancelCodexTurns(turns, reason) {
  await Promise.all(turns.map((turn) => turn.cancel(reason)));
}

export async function cancelWaitingCodexTurns(threadId, reason = 'new-request') {
  await cancelCodexTurns(waitingCodexTurns(threadId), reason);
}

export function codexOutputToMcp(output) {
  let items = [];
  if (typeof output === 'string') items = [{ type: 'input_text', text: output }];
  else if (Array.isArray(output)) items = output;
  else if (output && typeof output === 'object') items = [{ type: 'input_text', text: typeof output.content === 'string' ? output.content : JSON.stringify(output) }];
  const content = [];
  for (const item of items) {
    if (typeof item?.text === 'string') {
      content.push({ type: 'text', text: item.text });
    } else if (typeof item?.image_url === 'string') {
      const image = item.image_url.match(/^data:([^;,]+);base64,(.*)$/s);
      content.push(image ? { type: 'image', mimeType: image[1], data: image[2] } : { type: 'text', text: item.image_url });
    }
  }
  return content.length ? content : [{ type: 'text', text: '(The tool returned no output.)' }];
}
