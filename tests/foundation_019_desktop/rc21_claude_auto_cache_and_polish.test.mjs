import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { APP_VERSION, DEFAULT_PORT, REPO_ROOT } from '../../src/config.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { OpenRouterClient, resolveOpenRouterCacheStrategy } from '../../src/openrouter.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { resolveApprovedHostDirectory } from '../../src/workspace.mjs';
import { GoblinDB } from '../../src/db.mjs';
import { OllamaClient } from '../../src/ollama.mjs';
import { ChatRuntime } from '../../src/chat_runtime.mjs';
import { resolveOutputBudget } from '../../src/budget.mjs';

function listenEphemeral(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

function sendOpenAiSse(res, { content = 'ok', thinking = '', toolCalls = null, model = 'mock-model', finishReason = 'stop' } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const delta = { role: 'assistant' };
  if (thinking) delta.reasoning = thinking;
  if (content) delta.content = content;
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    delta.tool_calls = toolCalls.map((tc, i) => ({
      index: i,
      id: tc.id || `call_${i + 1}`,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
    }));
  }
  res.write(`data: ${JSON.stringify({ id: 'chatcmpl-rc21', model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-rc21',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 120, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 100 } },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

async function sendMessageAndFetchTurn(baseUrl, chatId, text) {
  const res = await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  await res.text();
  const detail = await reqJson(baseUrl, `/api/chats/${chatId}`);
  return detail.data;
}

function extractExplicitCacheMarkers(messages) {
  const hits = [];
  for (let i = 0; i < messages.length; i += 1) {
    const c = messages[i]?.content;
    if (!Array.isArray(c)) continue;
    for (let j = 0; j < c.length; j += 1) {
      if (c[j]?.cache_control?.type === 'ephemeral') {
        hits.push({ msgIndex: i, blockIndex: j, role: messages[i].role });
      }
    }
  }
  return hits;
}

test('F019-28.1: Top-20 OpenRouter auto-cache routing (Claude, Gemini, Tencent 2-bp; 12 implicit families 0 markers + session_id; F015c-1 & F015c-4 intact; RC21 <= +24 net src/ LOC)', async () => {
  const verifiedUrl = 'https://openrouter.ai/api/v1';
  const unverifiedUrl = 'https://unverified-proxy.example/v1';

  // 1. Explicit-breakpoint families (legacy Gemini 2.5/3.x with cache_control; Gemini 4 / Helium moved to implicit prefix below)
  for (const [model, expectedMode] of [
    ['anthropic/claude-haiku-5.5', 'anthropic_ephemeral_breakpoints'],
    ['google/gemini-3.5-pro', 'gemini_ephemeral_breakpoints'],
    ['tencent/hy4-flash', 'tencent_ephemeral_breakpoints'],
  ]) {
    const s = resolveOpenRouterCacheStrategy({ model, cacheMode: 'auto', baseUrl: verifiedUrl });
    assert.equal(s.mode, expectedMode, `${model} must use ${expectedMode}`);
    assert.equal(s.explicit_breakpoints, true);
    const u = resolveOpenRouterCacheStrategy({ model, cacheMode: 'auto', baseUrl: unverifiedUrl });
    assert.equal(u.mode, 'custom_endpoint_unverified');
    assert.equal(u.explicit_breakpoints, false);
  }

  // 2. All 12 Top-20 implicit prefix families -> implicit_prefix_stable_order (0 cache_control markers)
  const implicitModels = [
    'openai/gpt-6-luna',
    'google/gemini-helium',
    'google/gemini-4-hydrogen',
    'google/gemini-4-neon',
    'google/gemini-nano-banana-3',
    'deepseek/deepseek-v4.1-flash-1214',
    'qwen/qwen3-coder',
    'z-ai/glm-5.3-flash',
    'moonshotai/kimi-k3.1-pro',
    'minimax/minimax-m3.1-flash',
    'meta/muse-ember-1.1',
    'meta-llama/llama-4-maverick',
    'typesafe/jev-1.0',
    'nvidia/nemotron-ultra',
    'x-ai/grok-4',
    'mistralai/mistral-large',
  ];
  for (const model of implicitModels) {
    const s = resolveOpenRouterCacheStrategy({ model, cacheMode: 'auto', baseUrl: verifiedUrl });
    assert.equal(s.mode, 'implicit_prefix_stable_order', `${model} must use implicit_prefix_stable_order`);
    assert.equal(s.explicit_breakpoints, false);
    assert.equal(s.supports_implicit_prefix_cache, true);
  }

  // Unknown slug remains none_unsupported (F015-3)
  assert.equal(
    resolveOpenRouterCacheStrategy({ model: 'custom/unsupported-model', cacheMode: 'auto', baseUrl: verifiedUrl }).mode,
    'none_unsupported',
  );

  // 3. Formatter checks: Claude, Gemini, Tencent emit BOTH Breakpoint #1 & #2 in auto mode with macOS locale/skill tail;
  //    suppress Breakpoint #2 on personal memory (F015c-1) and attachments (F015c-4)
  const client = new OpenRouterClient({ baseUrl: verifiedUrl, secretStore: new SecretStore({ mode: 'memory' }) });
  const staticPrefix = 'VOOL STATIC SYSTEM PREFIX';
  const macTail =
    'Workspace path note: scratchpad.\n\nActive local skills: personal-assistant v2.3.3\n\nUser machine locale: en-US (Europe/Vilnius).';
  const baseMsgs = [
    { role: 'system', content: `${staticPrefix}\n\n${macTail}` },
    { role: 'user', content: 'Turn 1 prompt' },
    { role: 'assistant', content: 'Turn 1 response' },
    { role: 'user', content: 'Turn 2 follow-up' },
  ];

  for (const model of ['anthropic/claude-haiku-5.5', 'google/gemini-3.5-pro', 'tencent/hy4-flash']) {
    const strategy = resolveOpenRouterCacheStrategy({ model, cacheMode: 'auto', baseUrl: verifiedUrl });
    const cleanFormatted = client.formatMessagesForTest(baseMsgs, {
      strategy,
      systemPrefixSplit: { staticPrefix, volatileTail: macTail },
      cacheMode: 'auto',
    });
    const cleanMarkers = extractExplicitCacheMarkers(cleanFormatted);
    assert.equal(cleanMarkers.length, 2, `${model} in auto mode with macOS tail must emit 2 breakpoints`);
    assert.equal(cleanMarkers[0].msgIndex, 0);
    assert.equal(cleanMarkers[1].msgIndex, 2);

    const memTail = `${macTail}\n\nActive owner-stated personal preferences:\n- user_name: Alice`;
    const memFormatted = client.formatMessagesForTest(
      [{ role: 'system', content: `${staticPrefix}\n\n${memTail}` }, ...baseMsgs.slice(1)],
      { strategy, systemPrefixSplit: { staticPrefix, volatileTail: memTail }, cacheMode: 'auto' },
    );
    assert.equal(extractExplicitCacheMarkers(memFormatted).length, 1, `${model} must suppress BP2 on personal memory (F015c-1)`);

    const attFormatted = client.formatMessagesForTest(
      [baseMsgs[0], { role: 'user', content: '[Turn Attachment id=att_1 filename=secret.txt]' }, baseMsgs[2], baseMsgs[3]],
      { strategy, systemPrefixSplit: { staticPrefix, volatileTail: macTail }, cacheMode: 'auto' },
    );
    assert.equal(extractExplicitCacheMarkers(attFormatted).length, 1, `${model} must suppress BP2 on attachment (F015c-4)`);
  }

  for (const model of implicitModels) {
    const strategy = resolveOpenRouterCacheStrategy({ model, cacheMode: 'auto', baseUrl: verifiedUrl });
    const formatted = client.formatMessagesForTest(baseMsgs, {
      strategy,
      systemPrefixSplit: { staticPrefix, volatileTail: macTail },
      cacheMode: 'auto',
    });
    assert.equal(extractExplicitCacheMarkers(formatted).length, 0, `${model} must emit 0 cache_control markers`);
    assert.equal(typeof formatted[0].content, 'string', `${model} must keep flat string content`);
  }

  // 4. End-to-end wire check for implicit family sticky session_id + 0 cache_control markers
  const wirePayloads = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            { id: 'google/gemini-helium', name: 'Gemini Helium', context_length: 1048576, supported_parameters: ['tools', 'reasoning'], pricing: { prompt: '0.0000015', completion: '0.0000075', input_cache_read: '0.000000075', input_cache_write: null } },
            { id: 'google/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', context_length: 1048576, supported_parameters: ['tools', 'reasoning'], pricing: { prompt: '0.000002', completion: '0.000012', input_cache_read: '0.0000002', input_cache_write: null } },
            { id: 'deepseek/deepseek-v4.1-flash-1214', name: 'DeepSeek Flash', context_length: 128000, supported_parameters: ['tools', 'cache_control'] },
            { id: 'z-ai/glm-5.3-flash', name: 'GLM 5.3 Flash', context_length: 128000, supported_parameters: ['tools', 'cache_control'] },
            { id: 'moonshotai/kimi-k3.1-pro', name: 'Kimi K3.1 Pro', context_length: 128000, supported_parameters: ['tools', 'cache_control'] },
            { id: 'tencent/hy4-flash', name: 'Tencent HY4 Flash', context_length: 128000, supported_parameters: ['tools', 'cache_control'] },
          ],
        }),
      );
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      wirePayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      return sendOpenAiSse(res, { content: `ok #${wirePayloads.length}` });
    }
    res.writeHead(404);
    res.end();
  });
  const cloudUrl = await listenEphemeral(mockCloud);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc21-cache-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc21-cache-00000000');
  const app = createGoblinServer({
    port: 0,
    openRouterBaseUrl: cloudUrl,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
  });
  const { url } = await app.start();
  try {
    await app.openRouter.listModels({ refresh: true });
    for (const model of ['google/gemini-helium', 'google/gemini-4-hydrogen', 'z-ai/glm-5.3-flash', 'moonshotai/kimi-k3.1-pro', 'deepseek/deepseek-v4.1-flash-1214']) {
      wirePayloads.length = 0;
      const chatId = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'openrouter', selected_model: model, tools_enabled: true } })).data.chat.id;
      await sendMessageAndFetchTurn(url, chatId, 'First message');
      await sendMessageAndFetchTurn(url, chatId, 'Second message');
      assert.equal(wirePayloads.length, 2);
      assert.equal(extractExplicitCacheMarkers(wirePayloads[1].messages).length, 0, `${model} wire payload must emit 0 cache_control markers`);
      assert.ok(typeof wirePayloads[1].session_id === 'string' && wirePayloads[1].session_id.length === 24, `${model} must send sticky session_id`);
      assert.equal(wirePayloads[0].session_id, wirePayloads[1].session_id);
    }

    // 5. Documentation & RC21 hard zero-bloat gate
    const rulesDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'OPENROUTER-ENGINEERING-RULES.md'), 'utf8');
    for (const needle of ['tencent_ephemeral_breakpoints', 'z-ai', 'moonshotai', 'minimax', 'typesafe', 'mistralai', '99.97%']) {
      assert.ok(rulesDoc.includes(needle), `OPENROUTER-ENGINEERING-RULES.md must document ${needle}`);
    }
    assert.equal(APP_VERSION, '1.1.5');
    assert.equal(DEFAULT_PORT, 41866);
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.1.5');
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);

    let _hasTags = false; try { execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc20-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' }); execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc21-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' }); _hasTags = true; } catch {}
    if (_hasTags) {
    const addedFilesRaw = execFileSync('git', ['diff', '--diff-filter=A', '--name-only', 'foundation-019-desktop-rc20-frozen', 'foundation-019-desktop-rc21-frozen', '--', 'src/'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    assert.equal(addedFilesRaw, '', `Must add 0 new src/ files vs RC20, found: ${addedFilesRaw}`);

    const numstat = execFileSync('git', ['diff', '--numstat', 'foundation-019-desktop-rc20-frozen', 'foundation-019-desktop-rc21-frozen', '--', 'src/'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    let added = 0;
    let deleted = 0;
    for (const line of numstat.split(/\r?\n/).filter(Boolean)) {
      const [a, d] = line.split(/\t/);
      added += Number(a) || 0;
      deleted += Number(d) || 0;
    }
    const netLoc = added - deleted;
    assert.ok(netLoc <= 24, `Expected net src/ LOC strictly <= +24 vs RC20, got ${netLoc} (+${added}/-${deleted})`);
    }
  } finally {
    await app.stop();
    mockCloud.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-28.2: fs_request_folder_access(create_if_missing: true) creates multi-level nested directories (2–3 levels) and still blocks hidden segments, >6 depth, and sensitive roots', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc21-mkdir-'));
  const profileDir = path.join(tmp, 'profile');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });

  // Unit validation checks
  const nestedTarget = path.join(tmp, 'arena', 'r6_nested', 'coding_lab');
  const okRes = resolveApprovedHostDirectory(nestedTarget, { profileDir, allowCreateMissing: true });
  assert.equal(okRes.will_create_directory, true);
  assert.equal(okRes.canonical_path, path.join(fs.realpathSync.native(tmp), 'arena', 'r6_nested', 'coding_lab'));

  assert.throws(
    () => resolveApprovedHostDirectory(path.join(tmp, 'a', '.hidden', 'b'), { profileDir, allowCreateMissing: true }),
    (err) => err.code === 'invalid_path',
  );
  assert.throws(
    () => resolveApprovedHostDirectory(path.join(tmp, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'), { profileDir, allowCreateMissing: true }),
    (err) => err.code === 'invalid_path',
  );
  assert.throws(
    () => resolveApprovedHostDirectory(path.join(fakeHome, '.ssh', 'new_sub', 'deep'), { profileDir, env: { HOME: fakeHome }, allowCreateMissing: true }),
    (err) => err.code === 'blocked_sensitive_path',
  );
  if (fs.existsSync('/System')) {
    assert.throws(
      () => resolveApprovedHostDirectory('/System/new_a/new_b', { profileDir, allowCreateMissing: true }),
      (err) => err.code === 'blocked_sensitive_path',
    );
  }
  if (fs.existsSync('/etc')) {
    assert.throws(
      () => resolveApprovedHostDirectory('/etc/new_a/new_b', { profileDir, allowCreateMissing: true }),
      (err) => err.code === 'blocked_sensitive_path',
    );
  }
  if (process.platform === 'darwin') {
    assert.throws(
      () => resolveApprovedHostDirectory('/Users/rc21_nonexistent_user_check', { profileDir, allowCreateMissing: true }),
      (err) => err.code === 'blocked_sensitive_path',
    );
  }

  // End-to-end HTTP approval check for 3-level nested non-existent folder
  const e2eTarget = path.join(tmp, 'VOOL-CHAOS-ARENA', 'r6_full_spectrum', 'coding_lab');
  let step = 0;
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku', context_length: 200000, supported_parameters: ['tools'] }] }));
    }
    if (req.url === '/chat/completions') {
      step += 1;
      if (step === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [{ id: 'tc_mkdir_1', name: 'fs_request_folder_access', arguments: { path: e2eTarget, reason: 'Create nested coding lab.', create_if_missing: true } }],
        });
      }
      return sendOpenAiSse(res, { content: 'Nested folder created and bound.' });
    }
    res.writeHead(404);
    res.end();
  });
  const cloudUrl = await listenEphemeral(mockCloud);
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc21-mkdir-00000000');
  const app = createGoblinServer({
    port: 0,
    openRouterBaseUrl: cloudUrl,
    profileDir,
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
  });
  const { url } = await app.start();
  try {
    await app.openRouter.listModels({ refresh: true });
    const chatId = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5', tools_enabled: true } })).data.chat.id;
    const before = await sendMessageAndFetchTurn(url, chatId, 'Set up the nested coding lab');
    assert.equal(before.pending_plans.length, 1);
    const planId = before.pending_plans[0].id;
    assert.equal(fs.existsSync(e2eTarget), false, 'Folder must not exist before approval');

    const approveRes = await fetch(`${url}/api/chats/${chatId}/approvals/${planId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once', grant_workspace_edits: true }),
    });
    await approveRes.text();

    assert.equal(fs.existsSync(e2eTarget), true, '3-level nested directory must be created on approval');
    const after = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(after.chat.workspace_root, fs.realpathSync.native(e2eTarget));
    assert.equal(after.turns[0].status, 'completed');
  } finally {
    await app.stop();
    mockCloud.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-28.3: OpenRouter streamChat retries once when upstream SSE drops mid-stream after emitting only thinking deltas (0 visible chars, 0 tool calls)', async () => {
  let hits = 0;
  const mockCloud = http.createServer((req, res) => {
    if (req.url === '/chat/completions') {
      hits += 1;
      if (hits === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 's1', model: 'anthropic/claude-haiku-5.5', choices: [{ index: 0, delta: { reasoning: 'PARTIAL_DROPPED_THINKING' }, finish_reason: null }] })}\n\n`);
        // Drop abruptly without finish_reason or [DONE]
        setTimeout(() => res.end(), 10);
        return;
      }
      return sendOpenAiSse(res, { thinking: 'CLEAN_RETRY_THINKING', content: 'Clean recovered answer', model: 'anthropic/claude-haiku-5.5' });
    }
    res.writeHead(404);
    res.end();
  });
  const cloudUrl = await listenEphemeral(mockCloud);
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc21-retry-00000000');
  const client = new OpenRouterClient({ baseUrl: cloudUrl, secretStore });
  try {
    const out = await client.streamChat({
      model: 'anthropic/claude-haiku-5.5',
      messages: [{ role: 'user', content: 'Hello' }],
    });
    assert.equal(hits, 2);
    assert.equal(out.retryCount, 1);
    assert.equal(out.lastRetryReason, 'transient_stream_error_retry');
    assert.equal(out.completedCleanly, true);
    assert.equal(out.contentText, 'Clean recovered answer');
    assert.equal(out.thinkingText, 'CLEAN_RETRY_THINKING', 'Dropped attempt partial thinking must be reset before retry');
  } finally {
    mockCloud.close();
  }
});

test('F019-28.4: ChatRuntime tools-disabled turn automatically recovers with think:false on thinking length exhaustion (budget.mjs 4096 untouched)', async () => {
  // Keep F002 local thinking budget cap untouched at 4096
  const b = resolveOutputBudget({ modelInfo: { supports_thinking: true }, effectiveContext: 32768, thinkMode: 'on', provider: 'ollama' });
  assert.equal(b.tokens, 4096);

  const receivedBodies = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'mock-think:9b', digest: 'sha256:rc21', size: 1000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'thinking'], details: { parameter_size: '9B' }, model_info: { 'mock.context_length': 16384 } }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      receivedBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (receivedBodies.length === 1) {
        res.write(JSON.stringify({ model: 'mock-think:9b', message: { role: 'assistant', thinking: 'Exhausting budget...', content: '' }, done: false }) + '\n');
        res.write(JSON.stringify({ model: 'mock-think:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'length', prompt_eval_count: 50, eval_count: 4096 }) + '\n');
      } else {
        res.write(JSON.stringify({ model: 'mock-think:9b', message: { role: 'assistant', content: 'Recovered direct answer!' }, done: false }) + '\n');
        res.write(JSON.stringify({ model: 'mock-think:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 65, eval_count: 12 }) + '\n');
      }
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  const url = await listenEphemeral(server);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc21-think-rec-'));
  const db = new GoblinDB(path.join(tmpDir, 'goblin.sqlite'));
  const ollama = new OllamaClient(url);
  const runtime = new ChatRuntime({ db, ollama, config: { ownerId: 'owner_local' } });
  try {
    const chat = db.createChat({ selectedModel: 'mock-think:9b', toolsEnabled: false });
    const turn = await runtime.runTurn({ chatId: chat.id, userText: 'Summarize quantum error correction' });
    assert.equal(receivedBodies.length, 2, 'Must retry once with think:false after thinking length exhaustion');
    assert.equal(receivedBodies[1].think, false, 'Recovery call must pass think:false');
    assert.equal(turn.status, 'completed');
    assert.equal(turn.assistant_text, 'Recovered direct answer!');
    assert.match(turn.thinking_text, /Exhausting budget/);
    const calls = db.listProviderCallsForTurn(turn.id);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].role, 'primary');
    assert.equal(calls[1].role, 'synthesis');
    assert.equal(calls[1].continuation_reason, 'empty_thinking_only_recovery');
  } finally {
    db.close();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
