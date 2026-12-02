// Fake Antigravity ACP server for deterministic Windows & POSIX unit tests.
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const scenario = process.env.FAKE_AGY_SCENARIO || 'normal';
const SESSION_ID = '00000000-0000-4000-8000-000000000001';

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
let mcpServers = [];
let currentModel = 'gemini-4-neon';
let currentEffort = 'high';
let promptCalls = 0;
let nextReqId = 100;
const pendingClient = new Map();

function askClient(method, params) {
  return new Promise((resolve) => {
    const id = ++nextReqId;
    pendingClient.set(id, resolve);
    send({ id, method, params });
  });
}

function callMcpTool(serverSpec, toolName, args) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const entry of serverSpec.env || []) env[entry.name] = entry.value;
    const child = spawn(serverSpec.command, serverSpec.args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === 2) {
          child.kill();
          resolve(msg.result);
        }
      }
    });
    child.on('error', reject);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args } })}\n`);
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && !msg.method && pendingClient.has(msg.id)) {
    const res = pendingClient.get(msg.id);
    pendingClient.delete(msg.id);
    res(msg.result);
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    if (process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY) {
      send({ id, error: { code: -32000, message: 'API key env var leaked into agy acp' } });
      return;
    }
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === 'session/new') {
    mcpServers = params?.mcpServers || [];
    send({ id, result: { sessionId: SESSION_ID } });
  } else if (method === 'session/load') {
    mcpServers = params?.mcpServers || [];
    send({ id, result: {} });
  } else if (method === 'session/set_config_option') {
    if (scenario === 'reject-model' && params.configId === 'model') {
      send({ id, result: { configOptions: [{ id: 'model', currentValue: 'gemini-4-argon' }] } });
      return;
    }
    if (params.configId === 'model') currentModel = params.value;
    if (params.configId === 'thought_level') currentEffort = params.value;
    send({
      id,
      result: {
        configOptions: [
          { id: 'model', currentValue: currentModel },
          { id: 'thought_level', currentValue: currentEffort },
          { id: 'mode', currentValue: params.configId === 'mode' ? params.value : 'default' },
        ],
      },
    });
  } else if (method === 'session/prompt') {
    promptCalls += 1;
    if (scenario === 'missing-reply' && promptCalls === 1) {
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 50 } } });
      return;
    }
    if (scenario === 'tool-handoff') {
      // 1. Verify native AGY tools and non-offered/external MCP tools are rejected
      for (const forbiddenTool of ['run_shell_command', 'mcp_other_server_tool', 'mcp_codex_handoff__handoff_plan']) {
        const perm = await askClient('session/request_permission', {
          sessionId: SESSION_ID,
          toolCall: { toolCallId: `denied-${forbiddenTool}`, name: forbiddenTool },
          options: [
            { optionId: 'allow', kind: 'allow_once' },
            { optionId: 'deny', kind: 'reject_once' },
          ],
        });
        if (perm?.outcome?.optionId !== 'deny') {
          send({ id, error: { code: -32001, message: `Tool ${forbiddenTool} should have been denied` } });
          return;
        }
      }
      // 2. Verify Codex MCP tool permission is allowed once
      const codexPerm = await askClient('session/request_permission', {
        sessionId: SESSION_ID,
        toolCall: { toolCallId: 'codex-1', name: 'mcp_codex_exec_command' },
        options: [
          { optionId: 'allow', kind: 'allow_once' },
          { optionId: 'deny', kind: 'reject_once' },
        ],
      });
      if (codexPerm?.outcome?.optionId !== 'allow') {
        send({ id, error: { code: -32002, message: 'Codex MCP tool should have been allowed' } });
        return;
      }
      send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'usage_update', used: 42000, size: 1048576 } } });
      send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking workspace via Codex' } } } });
      send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running command...' } } } });
      send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'tool_call', toolCallId: 'codex-1' } } });
      const toolResult = await callMcpTool(mcpServers[0], 'exec_command', { cmd: 'echo hello', toolSummary: 'noise' });
      const outputText = toolResult?.content?.[0]?.text || '';
      send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'usage_update', used: 45600, size: 1048576 } } });
      send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Codex tool returned: ${outputText}` } } } });
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 600, cachedReadTokens: 87000, outputTokens: 25, thoughtTokens: 10 } } });
      return;
    }

    const promptText = (params?.prompt || []).map((b) => b.text || '').join('\n');
    send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `effort=${currentEffort}` } } } });
    send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Neon(${currentModel}/${currentEffort}): ${promptText.includes('resume-check') ? 'resumed-ok' : 'ok'}` } } } });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 12, thoughtTokens: 5 } } });
  }
});
