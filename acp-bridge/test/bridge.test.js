import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-neon-test-'));
process.env.AGY_NEON_BRIDGE_HOME = tmpRoot;

const fakeAgyBin = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

test('Neon-only model catalog exposes Gemini 4 Neon with 4 selectable efforts and rejects Claude models', async () => {
  const { loadModels } = await import('../src/config.js');
  const { neonCatalogEntries } = await import('../src/catalog.js');
  const models = loadModels({});
  const slugs = models.map((m) => m.slug);
  assert.deepEqual(slugs, ['gemini-4-neon', 'gemini-4-neon-high', 'gemini-4-neon-xhigh']);
  assert.equal(models.some((m) => /claude/i.test(m.slug) || m.claudeModel), false);

  const catalog = neonCatalogEntries({ models, defaultContextWindow: 512000 }, null);
  const main = catalog.find((m) => m.slug === 'gemini-4-neon');
  const high = catalog.find((m) => m.slug === 'gemini-4-neon-high');
  const xhigh = catalog.find((m) => m.slug === 'gemini-4-neon-xhigh');
  assert.equal(main.visibility, 'list');
  assert.equal(main.default_reasoning_level, 'high');
  assert.deepEqual(main.supported_reasoning_levels.map((e) => e.effort), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(main.supports_reasoning_effort_updates, true);
  assert.equal(main.context_window, 512000);
  assert.equal(main.apply_patch_tool_type, 'freeform');
  assert.equal(main.shell_type, 'shell_command');
  assert.equal(high.visibility, 'hide');
  assert.equal(xhigh.visibility, 'hide');
  assert.equal(xhigh.default_reasoning_level, 'xhigh');
  assert.deepEqual(xhigh.supported_reasoning_levels.map((e) => e.effort), ['low', 'medium', 'high', 'xhigh']);

  assert.throws(
    () => loadModels({ models: [{ slug: 'claude-opus', displayName: 'Opus', claudeModel: 'opus' }] }),
    /Claude models are disabled/,
  );
});

test('subscriptionEnvironment strips all API keys and rejects modelProvider overrides', async () => {
  const { subscriptionEnvironment } = await import('../src/antigravityAdapter.js');
  const fakeHome = path.join(tmpRoot, 'env-home');
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'), '{"agentMode":"default"}\n');

  const env = subscriptionEnvironment({
    PATH: 'x',
    GEMINI_API_KEY: 'secret1',
    GOOGLE_API_KEY: 'secret2',
    OPENAI_API_KEY: 'secret3',
    GOOGLE_APPLICATION_CREDENTIALS: '/tmp/creds.json',
    GOOGLE_GENAI_USE_VERTEXAI: '1',
  }, fakeHome);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.GOOGLE_API_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  assert.equal(env.GOOGLE_GENAI_USE_VERTEXAI, undefined);

  fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'), '{"modelProvider":"gemini-api-key"}\n');
  assert.throws(() => subscriptionEnvironment({}, fakeHome), /signed-in Google account/);
});

test('The optional AGY catalog keeps the leading native GPT selectable', async () => {
  const { loadModels, DEFAULTS } = await import('../src/config.js');
  const { mergeCatalog } = await import('../src/catalog.js');
  const example = JSON.parse(fs.readFileSync(new URL('../config.models.example.json', import.meta.url), 'utf8'));
  const models = loadModels(example);
  const leadingGpt = { slug: 'gpt-first', visibility: 'list', priority: 10 };
  const laterGpt = { slug: 'gpt-later', visibility: 'list', priority: 20 };
  const built = mergeCatalog({ ...DEFAULTS, models }, null, [leadingGpt, laterGpt]);
  const listed = built.filter((model) => model.visibility === 'list');

  assert.deepEqual(listed.map((model) => model.slug), [
    'gpt-first', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen',
    'agy-claude-sonnet-5-5', 'agy-claude-opus-5-5', 'gpt-later',
  ]);
  assert.ok(listed.slice(1).every((model) => model.priority > leadingGpt.priority));
  assert.equal(built.filter((model) => model.visibility === 'hide').length, 2);
});

test('Bridge HTTP SSE handles /models, Codex tool handoff over Windows Named Pipe, and declines non-Neon housekeeping', async (t) => {
  const { createBridge } = await import('../src/server.js');
  const { DEFAULTS } = await import('../src/config.js');
  const { State } = await import('../src/state.js');

  const state = new State(path.join(tmpRoot, 'handoff-state.json'));
  const { server } = createBridge({ ...DEFAULTS, antigravityPath: fakeAgyBin, logLevel: 'error' }, state);
  const prevScenario = process.env.FAKE_AGY_SCENARIO;
  t.after(async () => {
    if (prevScenario === undefined) delete process.env.FAKE_AGY_SCENARIO;
    else process.env.FAKE_AGY_SCENARIO = prevScenario;
    await new Promise((resolve) => server.close(resolve));
    state.flush();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/backend-api/codex`;

  // 1. /health, /models, and browser Origin rejection
  const health = await (await fetch(`http://127.0.0.1:${server.address().port}/health`)).json();
  assert.equal(health.ok, true);
  assert.deepEqual(health.models, ['gemini-4-neon', 'gemini-4-neon-high', 'gemini-4-neon-xhigh']);

  const originResp = await fetch(`http://127.0.0.1:${server.address().port}/health`, {
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(originResp.status, 403);

  const modelsResp = await (await fetch(`${baseUrl}/models`)).json();
  assert.equal(modelsResp.models.length, 3);

  // 2. Non-Neon background housekeeping (e.g. gpt-6-luna) is cleanly declined without calling AGY
  const hk = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6-luna', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'title' }] }] }),
  });
  assert.equal(hk.status, 400);

  // 3. Full Codex tool handoff loop: AGY requests mcp_codex_exec_command -> Bridge emits function_call -> Codex returns output -> AGY finishes
  process.env.FAKE_AGY_SCENARIO = 'tool-handoff';
  const reqBody = {
    model: 'gemini-4-neon-high',
    reasoning: { effort: 'high' },
    tools: [{ type: 'function', name: 'exec_command', description: 'Run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } }],
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run echo hello' }] }],
  };
  const r1 = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'thread-id': 'thr-tool-1' },
    body: JSON.stringify(reqBody),
  });
  assert.equal(r1.status, 200);
  const ev1 = (await r1.text()).split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
  const done1 = ev1.at(-1);
  assert.equal(done1.type, 'response.completed');
  assert.equal(done1.response.end_turn, false);
  // Live context occupancy is available separately and must not become billable input.
  assert.equal(done1.response.usage, null);
  const waitingUsage = await (await fetch(`http://127.0.0.1:${server.address().port}/usage`)).json();
  assert.equal(waitingUsage.activeTurns[0].contextUsed, 42000);
  const callItem = done1.response.output.find((i) => i.type === 'function_call');
  assert.equal(callItem.name, 'exec_command');
  assert.deepEqual(JSON.parse(callItem.arguments), { cmd: 'echo hello' }); // toolSummary stripped

  // Codex executes tool and sends function_call_output back
  const r2 = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'thread-id': 'thr-tool-1' },
    body: JSON.stringify({
      ...reqBody,
      input: [
        ...reqBody.input,
        ...done1.response.output,
        { type: 'function_call_output', call_id: callItem.call_id, output: 'hello-from-codex-harness' },
      ],
    }),
  });
  assert.equal(r2.status, 200);
  const ev2 = (await r2.text()).split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
  const done2 = ev2.at(-1);
  assert.equal(done2.type, 'response.completed');
  assert.equal(done2.response.end_turn, true);
  assert.equal(done2.response.usage.input_tokens, 87600);
  assert.equal(done2.response.usage.input_tokens_details.cached_tokens, 87000);
  assert.equal(done2.response.usage.output_tokens, 35);
  const finalMsg = done2.response.output.find((i) => i.type === 'message' && i.phase === 'final_answer');
  assert.match(finalMsg.content[0].text, /Codex tool returned: hello-from-codex-harness/);
  const markerItem = done2.response.output.find((i) => i.encrypted_content?.startsWith('anb:v1:agy-'));
  assert.ok(markerItem, 'Expected persistent Antigravity session marker');

  // 3b. Verify local /usage JSON, /usage/ui HTML, 512K window cap (not expanded to 1M), and zero-quota `!agy-usage`
  const usageJson = await (await fetch(`http://127.0.0.1:${server.address().port}/usage`)).json();
  assert.equal(usageJson.ok, true);
  assert.equal(usageJson.window5h.turns, 1);
  assert.equal(usageJson.window5h.handoffs, 1);
  assert.ok(usageJson.window5h.totalTokens > 0);
  assert.equal(usageJson.recent[0].contextSize, 512000);
  assert.equal(usageJson.recent[0].contextUsed, 45600);
  assert.equal(usageJson.window5h.cachedTokens, 87000);
  assert.equal(state.contextWindow('gemini-4-neon-high'), 512000);

  const usageUiResp = await fetch(`http://127.0.0.1:${server.address().port}/usage/ui`);
  assert.equal(usageUiResp.status, 200);
  assert.match(await usageUiResp.text(), /Antigravity 本地实时用量/);

  const localUsageTurn = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'thread-id': 'thr-tool-1' },
    body: JSON.stringify({
      ...reqBody,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '!agy-usage' }] }],
    }),
  });
  assert.equal(localUsageTurn.status, 200);
  const evUsage = (await localUsageTurn.text()).split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
  assert.equal(evUsage.at(-1).type, 'response.completed');
  assert.match(evUsage.at(-1).response.output.find((i) => i.type === 'message').content[0].text, /本地实时用量统计/);
  // Confirm zero-quota command did NOT increment usage turns
  const usageAfter = await (await fetch(`http://127.0.0.1:${server.address().port}/usage`)).json();
  assert.equal(usageAfter.window5h.turns, 1);

  // 4. Reject model fallback when AGY cannot select requested model
  process.env.FAKE_AGY_SCENARIO = 'reject-model';
  const r3 = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'thread-id': 'thr-reject' },
    body: JSON.stringify(reqBody),
  });
  const ev3 = (await r3.text()).split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
  assert.equal(ev3.at(-1).type, 'response.failed');
  assert.match(ev3.at(-1).response.error.message, /Automatic model fallback is disabled/);

  // The fake agent would answer on a second prompt, so failure here proves no automatic retry.
  process.env.FAKE_AGY_SCENARIO = 'missing-reply';
  const noReply = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'thread-id': 'thr-missing-reply' },
    body: JSON.stringify(reqBody),
  });
  const noReplyEvents = (await noReply.text()).split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
  assert.equal(noReplyEvents.at(-1).type, 'response.failed');
  assert.match(noReplyEvents.at(-1).response.error.message, /before giving a final reply/);
});

test('Bridge WebSocket supports Neon turns and previous_response_id continuation', async (t) => {
  const { createBridge } = await import('../src/server.js');
  const { DEFAULTS } = await import('../src/config.js');
  const { State } = await import('../src/state.js');

  const state = new State(path.join(tmpRoot, 'ws-state.json'));
  const { server } = createBridge({ ...DEFAULTS, antigravityPath: fakeAgyBin, logLevel: 'error' }, state);
  process.env.FAKE_AGY_SCENARIO = 'normal';
  t.after(async () => {
    delete process.env.FAKE_AGY_SCENARIO;
    await new Promise((resolve) => server.close(resolve));
    state.flush();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/backend-api/codex/responses`);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });

  function sendTurn(payload) {
    return new Promise((resolve, reject) => {
      const frames = [];
      const onMsg = (raw) => {
        const msg = JSON.parse(raw.toString());
        frames.push(msg);
        if (['response.completed', 'response.failed', 'error'].includes(msg.type)) {
          ws.off('message', onMsg);
          resolve(frames);
        }
      };
      ws.on('message', onMsg);
      ws.once('error', reject);
      ws.send(JSON.stringify(payload));
    });
  }

  const f1 = await sendTurn({
    model: 'gemini-4-neon-xhigh',
    tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }],
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first ws turn' }] }],
  });
  const resp1 = f1.at(-1).response;
  assert.equal(f1.at(-1).type, 'response.completed');
  assert.match(resp1.output.find((i) => i.type === 'message').content[0].text, /Neon\(gemini-4-neon\/xhigh\)/);

  const f2 = await sendTurn({
    model: 'gemini-4-neon-xhigh',
    previous_response_id: resp1.id,
    tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }],
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'resume-check' }] }],
  });
  assert.equal(f2.at(-1).type, 'response.completed');
  assert.match(f2.at(-1).response.output.find((i) => i.type === 'message').content[0].text, /resumed-ok/);

  // WebSocket housekeeping without agent context is also rejected to protect quota
  const hkWs = await sendTurn({
    model: 'gemini-4-neon-xhigh',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'background title' }] }],
  });
  assert.equal(hkWs.at(-1).type, 'error');
  assert.equal(hkWs.at(-1).error.code, 'housekeeping_disabled');

  ws.close();
});

test('codexToolCatalog prioritizes core Codex tools and filters bloated codex_apps / recursive handoff MCPs', async () => {
  const { codexToolCatalog } = await import('../src/codexTools.js');
  const codexTools = [
    {
      type: 'namespace',
      name: 'mcp__codex_apps__github',
      tools: Array.from({ length: 80 }, (_, i) => ({ type: 'function', name: `gh_tool_${i}`, parameters: { type: 'object' } })),
    },
    {
      type: 'namespace',
      name: 'mcp__handoff',
      tools: [{ type: 'function', name: 'handoff_plan', parameters: { type: 'object' } }],
    },
    { type: 'namespace', name: 'mcp__cua_repl', tools: [{ type: 'function', name: 'js' }] },
    { type: 'namespace', name: 'mcp__codex_apps__remote_desktop_commander', tools: [{ type: 'function', name: 'get_config' }] },
    { type: 'function', name: 'write_stdin', parameters: { type: 'object' } },
    { type: 'custom', name: 'apply_patch', description: 'Apply patch' },
    { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
    { type: 'function', name: 'view_image', parameters: { type: 'object' } },
  ];

  const filtered = codexToolCatalog(codexTools);
  const names = [...filtered.keys()];
  assert.equal(names[0], 'exec_command');
  assert.equal(names[1], 'apply_patch');
  assert.equal(names.includes('write_stdin'), true);
  assert.equal(names.includes('view_image'), true);
  assert.equal(names.some((n) => n.includes('codex_apps')), false);
  assert.equal(names.some((n) => n.includes('handoff')), false);
  assert.equal(names.some((n) => n.includes('cua_repl') || n.includes('remote_desktop')), false);
  const desktop = codexToolCatalog(codexTools, { includeDesktopTools: true });
  assert.equal(desktop.has('cua_repl__js'), true);
  assert.equal([...desktop.keys()].some((n) => n.includes('remote_desktop')), true);
  assert.equal(filtered.stats.filteredApps, 80);
  assert.equal(filtered.stats.filteredHandoff, 1);

  const allowGithub = codexToolCatalog(codexTools, { allowedToolNamespaces: ['mcp__codex_apps__github'], maxCodexTools: 10 });
  assert.equal(allowGithub.size, 10);
  assert.equal([...allowGithub.keys()][0], 'exec_command');
  assert.equal([...allowGithub.keys()][1], 'apply_patch');
  assert.equal([...allowGithub.keys()].some((n) => n.startsWith('codex_apps__github__')), true);

  // Verify history budget uses filtered offeredTools instead of raw bloated tools
  const { parseCodexRequest, requestsDesktopTools } = await import('../src/codexInput.js');
  const desktopRequest = { type: 'message', role: 'user', content: [{ type: 'input_text', text: '!agy-desktop\nInspect the window' }] };
  const desktopReply = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '!agy-desktop' }] };
  const regularRequest = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Now run the tests' }] };
  assert.equal(requestsDesktopTools([desktopRequest, desktopReply]), true);
  assert.equal(requestsDesktopTools([desktopRequest, desktopReply, regularRequest]), false);
  assert.equal(requestsDesktopTools([regularRequest, desktopReply]), false);
  const hugeApps = [{
    type: 'namespace',
    name: 'mcp__codex_apps__mega',
    tools: Array.from({ length: 450 }, (_, i) => ({
      type: 'function',
      name: `mega_tool_${i}`,
      description: 'x'.repeat(1000),
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
    })),
  }, { type: 'function', name: 'exec_command', parameters: { type: 'object' } }];
  const offeredTools = [...codexToolCatalog(hugeApps).values()].map((e) => e.mcpTool);
  const parsed = parseCodexRequest({
    tools: hugeApps,
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'earlier turn context' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'earlier reply' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'current question' }] },
    ],
  }, () => false, () => [], { contextWindow: 512000, historyTokenBudget: 100000, offeredTools });
  assert.ok(parsed.contextStats.budgetTokens >= 50000, `Expected healthy budgetTokens, got ${parsed.contextStats.budgetTokens}`);
  assert.match(parsed.context, /earlier turn context/);
});

test('configureCodex surgically adds and rolls back [model_providers.antigravity] without touching openai_base_url', async () => {
  const { applyCodexNeonConfig, updateCodexConfigToml } = await import('../src/configureCodex.js');
  const fakeCodexHome = path.join(tmpRoot, 'fake-codex-home');
  fs.mkdirSync(fakeCodexHome, { recursive: true });
  const originalToml = 'model = "gpt-6.2-sol"\r\n\r\n[windows]\r\nsandbox = "elevated"\r\n';
  const configPath = path.join(fakeCodexHome, 'config.toml');
  fs.writeFileSync(configPath, originalToml, 'utf8');

  const added = applyCodexNeonConfig({ codexHome: fakeCodexHome, baseUrl: 'http://127.0.0.1:18789/backend-api/codex', mode: 'isolated' });
  assert.equal(added.configChanged, true);
  assert.ok(added.backupPath && fs.existsSync(added.backupPath));
  assert.equal(added.profileAction, 'written');

  const afterAdd = fs.readFileSync(configPath, 'utf8');
  assert.match(afterAdd, /\[model_providers\.antigravity\]/);
  assert.match(afterAdd, /requires_openai_auth = false/);
  assert.doesNotMatch(afterAdd, /openai_base_url/);

  // Upgrade to desktop hybrid mode
  const desktop = applyCodexNeonConfig({ codexHome: fakeCodexHome, baseUrl: 'http://127.0.0.1:18789/backend-api/codex', mode: 'desktop' });
  assert.equal(desktop.configChanged, true);
  const afterDesktop = fs.readFileSync(configPath, 'utf8');
  assert.match(afterDesktop, /^openai_base_url = "http:\/\/127\.0\.0\.1:18789\/backend-api\/codex" # agy-neon-bridge/m);
  assert.match(afterDesktop, /\[model_providers\.antigravity\]/);

  // Idempotent re-apply in desktop mode
  const second = applyCodexNeonConfig({ codexHome: fakeCodexHome, baseUrl: 'http://127.0.0.1:18789/backend-api/codex', mode: 'desktop' });
  assert.equal(second.configChanged, false);

  // Surgical rollback restores exact original content byte-for-byte
  const removed = applyCodexNeonConfig({ codexHome: fakeCodexHome, remove: true });
  assert.equal(removed.configChanged, true);
  assert.equal(removed.profileAction, 'removed');
  assert.equal(fs.readFileSync(configPath, 'utf8'), originalToml);
  const profilePath = path.join(fakeCodexHome, 'neon.config.toml');
  assert.equal(fs.existsSync(profilePath), false);

  // A pre-existing custom profile must survive installation and rollback.
  const customProfile = 'model = "custom"\n# agy-neon-bridge managed profile (codex -p neon)\n';
  fs.writeFileSync(profilePath, customProfile, 'utf8');
  for (const mode of ['desktop', 'isolated']) {
    assert.throws(() => applyCodexNeonConfig({ codexHome: fakeCodexHome, mode }), /unmanaged neon\.config\.toml/);
    assert.equal(fs.readFileSync(configPath, 'utf8'), originalToml);
    assert.equal(fs.readFileSync(profilePath, 'utf8'), customProfile);
  }
  assert.equal(applyCodexNeonConfig({ codexHome: fakeCodexHome, remove: true }).profileAction, 'kept-unmanaged');
  assert.equal(fs.readFileSync(profilePath, 'utf8'), customProfile);

  // Refuses to touch an unmanaged [model_providers.antigravity] or unmanaged openai_base_url
  assert.throws(
    () => updateCodexConfigToml('[model_providers.antigravity]\nname = "Manual"\n', 'http://127.0.0.1:18789/backend-api/codex', { mode: 'isolated' }),
    /unmanaged \[model_providers\.antigravity\]/,
  );
  assert.throws(
    () => updateCodexConfigToml('openai_base_url = "https://custom.example/v1"\n', 'http://127.0.0.1:18789/backend-api/codex', { mode: 'desktop' }),
    /unmanaged openai_base_url/,
  );
});

test('Desktop hybrid mode merges GPT + Gemini Neon catalogs, sanitizes cross-model history, and proxies HTTP + WebSocket GPT traffic', async (t) => {
  const http = await import('node:http');
  const { WebSocketServer } = await import('ws');
  const { createBridge } = await import('../src/server.js');
  const { DEFAULTS } = await import('../src/config.js');
  const { State } = await import('../src/state.js');
  const { resolveProxyUrl } = await import('../src/proxySupport.js');

  assert.equal(resolveProxyUrl('http://127.0.0.1:18789/health', { proxyUrl: 'http://127.0.0.1:9999' }), null);
  assert.equal(resolveProxyUrl('https://chatgpt.com/backend-api/codex/models', { proxyUrl: '127.0.0.1:8080' }), 'http://127.0.0.1:8080/');

  let upstreamDown = false;
  let lastUpstreamHttpBody = null;
  let lastUpstreamWsBody = null;
  const upstreamServer = http.createServer((req, res) => {
    if (upstreamDown) {
      res.writeHead(503);
      return res.end('down');
    }
    if (req.url.startsWith('/backend-api/codex/models')) {
      res.writeHead(200, { 'content-type': 'application/json', etag: '"gpt-etag-1"' });
      return res.end(JSON.stringify({
        models: [
          { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', priority: 1, context_window: 272000 },
          { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', visibility: 'list', priority: 2, context_window: 272000 },
          { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', visibility: 'list', priority: 5, context_window: 272000 },
        ],
      }));
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      lastUpstreamHttpBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, forwardedModel: lastUpstreamHttpBody.model }));
    });
  });
  const upstreamWss = new WebSocketServer({ noServer: true });
  upstreamServer.on('upgrade', (req, socket, head) => {
    upstreamWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => {
        lastUpstreamWsBody = JSON.parse(data.toString());
        ws.send(JSON.stringify({
          type: 'response.completed',
          response: { id: 'resp_gpt_ws_1', model: lastUpstreamWsBody.model, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'gpt-ws-ok' }] }] },
        }));
      });
    });
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}/backend-api/codex`;

  const state = new State(path.join(tmpRoot, 'hybrid-state.json'));
  const [neon, ...aliases] = DEFAULTS.models;
  const carbon = { ...neon, slug: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', antigravityModel: 'gemini-4-carbon', priority: 4 };
  const models = [{ ...neon, priority: 4 }, carbon, ...aliases];
  const { server } = createBridge({ ...DEFAULTS, models, upstream: upstreamUrl, antigravityPath: fakeAgyBin, logLevel: 'error' }, state);
  process.env.FAKE_AGY_SCENARIO = 'normal';
  t.after(async () => {
    delete process.env.FAKE_AGY_SCENARIO;
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => upstreamServer.close(resolve));
    state.flush();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/backend-api/codex`;

  // 1. Desktop receives the promoted AGY models in display order.
  const m1 = await (await fetch(`${baseUrl}/models`, { headers: { authorization: 'Bearer test-token' } })).json();
  const slugs = m1.models.map((m) => m.slug);
  assert.deepEqual(slugs, ['gpt-6.2-sol', 'gpt-6.2-astra', 'gemini-4-neon', 'gemini-4-carbon', 'gpt-6.1-sol', 'gemini-4-neon-high', 'gemini-4-neon-xhigh']);

  // 2. Cached catalog survives brief upstream outage
  upstreamDown = true;
  const m2 = await (await fetch(`${baseUrl}/models`, { headers: { authorization: 'Bearer test-token' } })).json();
  assert.deepEqual(m2.models.map((m) => m.slug), slugs);
  upstreamDown = false;

  // 3. Switching from Neon -> GPT strips bridge-minted IDs & reasoning markers before hitting OpenAI
  const gptResp = await (await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
    body: JSON.stringify({
      model: 'gpt-6.2-sol',
      input: [
        { type: 'reasoning', id: 'rs_anb_123', encrypted_content: 'anb:v1:agy-abc:t1', summary: [] },
        { type: 'message', id: 'msg_anb_456', role: 'assistant', content: [{ type: 'output_text', text: 'from neon' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'now ask sol' }] },
      ],
    }),
  })).json();
  assert.equal(gptResp.forwardedModel, 'gpt-6.2-sol');
  assert.equal(lastUpstreamHttpBody.input.some((i) => i.id?.startsWith('rs_anb_') || i.id?.startsWith('msg_anb_')), false);
  assert.equal(lastUpstreamHttpBody.input.some((i) => i.role === 'assistant' && i.content[0].text === 'from neon'), true);

  // 4. Desktop Neon housekeeping call routes to fallback GPT model instead of burning Gemini quota
  const hkResp = await (await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
    body: JSON.stringify({
      model: 'gemini-4-neon-high',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Generate a 3-word chat title' }] }],
    }),
  })).json();
  assert.equal(hkResp.forwardedModel, 'gpt-6.2-sol');

  // 5. Same WebSocket switches from Neon -> GPT with previous_response_id reconstruction & sanitization
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/backend-api/codex/responses`, {
    headers: { authorization: 'Bearer test-token' },
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const sendWs = (payload) => new Promise((resolve, reject) => {
    const onMsg = (raw) => {
      const msg = JSON.parse(raw.toString());
      if (['response.completed', 'response.failed', 'error'].includes(msg.type)) {
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
    ws.once('error', reject);
    ws.send(JSON.stringify(payload));
  });
  const neonDone = await sendWs({
    model: 'gemini-4-neon-high',
    tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }],
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi neon' }] }],
  });
  assert.equal(neonDone.type, 'response.completed');
  const gptDone = await sendWs({
    model: 'gpt-6.2-sol',
    previous_response_id: neonDone.response.id,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'now sol' }] }],
  });
  assert.equal(gptDone.type, 'response.completed');
  assert.equal(gptDone.response.id, 'resp_gpt_ws_1');
  assert.equal(lastUpstreamWsBody.previous_response_id, undefined);
  assert.equal(lastUpstreamWsBody.input.some((i) => String(i.id || '').includes('_anb_')), false);
  ws.close();
});

test('processControl terminates a spawned child tree cleanly on Windows and POSIX', async () => {
  const { createProcessStopper } = await import('../src/processControl.js');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = new Promise((resolve) => child.once('close', resolve));
  const stopper = createProcessStopper(child, { graceMs: 100, killGraceMs: 100 });
  await stopper.stop();
  await exited;
  assert.ok(child.exitCode !== null || child.signalCode !== null);
});
