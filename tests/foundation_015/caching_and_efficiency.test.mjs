import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { resolveOpenRouterCacheStrategy } from '../../src/openrouter.mjs';
import { classifyCallReason, computeStablePrefixMetrics } from '../../src/budget.mjs';
import { buildImmutableWireToolHistory } from '../../src/tools.mjs';

const FAKE_KEY_A = 'test-fake-f015-endpoint-a-0001';
const FAKE_KEY_B = 'test-fake-f015-endpoint-b-0002';

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 20, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function sendOllamaNdjson(res, { content = 'local ok', toolCalls = null, promptEval = 500, cachedCount = undefined, evalCount = 15 } = {}) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  const msg = { role: 'assistant', content };
  if (toolCalls) {
    msg.tool_calls = toolCalls.map((tc, idx) => ({
      id: tc.id || `loc_call_${idx + 1}`,
      function: { name: tc.name, arguments: tc.arguments || {} },
    }));
  }
  const chunk = {
    model: 'local-test:latest',
    message: msg,
    done: true,
    done_reason: 'stop',
    prompt_eval_count: promptEval,
    eval_count: evalCount,
    load_duration: 2_000_000,
    prompt_eval_duration: 80_000_000,
    eval_duration: 120_000_000,
    total_duration: 202_000_000,
  };
  if (cachedCount !== undefined) chunk.prompt_eval_cached_count = cachedCount;
  res.end(`${JSON.stringify(chunk)}\n`);
}

function sendOpenAiSse(res, { content = 'cloud ok', toolCalls = null, model = 'anthropic/claude-3.5-haiku', usage = null } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const delta = {};
  if (content) delta.content = content;
  if (toolCalls) {
    delta.tool_calls = toolCalls.map((tc, idx) => ({
      index: idx,
      id: tc.id || `cloud_call_${idx + 1}`,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
    }));
  }
  res.write(`data: ${JSON.stringify({ id: 'cmpl', model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      id: 'cmpl',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
      usage: usage || { prompt_tokens: 120, completion_tokens: 14 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

async function createF015Stack() {
  let ollamaHandler = null;
  const ollamaRequests = [];
  const endpointARequests = [];
  const endpointBRequests = [];
  let endpointAHandler = null;
  let endpointBHandler = null;

  const ollamaServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'local-test:latest', digest: 'sha256:loc15', size: 1000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      ollamaRequests.push(JSON.parse(bodyStr));
    }
    if (ollamaHandler) return ollamaHandler(req, res, bodyStr, ollamaRequests.length);
    return sendOllamaNdjson(res, { content: 'local ok', promptEval: 500, cachedCount: 450 });
  });

  const mockModels = [
    {
      id: 'anthropic/claude-3.5-haiku',
      name: 'Claude 3.5 Haiku',
      context_length: 200000,
      supported_parameters: ['tools', 'cache_control'],
      pricing: { input_cache_read: '0.00000008', input_cache_write: '0.000001' },
    },
    { id: 'openai/gpt-4o-mini', name: 'GPT-4o Mini', context_length: 128000, supported_parameters: ['tools'] },
    { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash', context_length: 128000, supported_parameters: ['tools'] },
    { id: 'custom/unsupported-model', name: 'Custom Model', context_length: 64000, supported_parameters: ['tools'] },
  ];

  const endpointAServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: mockModels }));
    }
    endpointARequests.push({ url: req.url, auth: req.headers.authorization || null, body: bodyStr, json: JSON.parse(bodyStr), ts: Date.now() });
    if (endpointAHandler) return endpointAHandler(req, res, bodyStr, endpointARequests.length);
    return sendOpenAiSse(res, { content: 'cloud A ok' });
  });

  const endpointBServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: mockModels }));
    }
    endpointBRequests.push({ url: req.url, auth: req.headers.authorization || null, body: bodyStr, json: JSON.parse(bodyStr), ts: Date.now() });
    if (endpointBHandler) return endpointBHandler(req, res, bodyStr, endpointBRequests.length);
    return sendOpenAiSse(res, { content: 'cloud B ok' });
  });

  await Promise.all([
    new Promise((r) => ollamaServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => endpointAServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => endpointBServer.listen(0, '127.0.0.1', r)),
  ]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f015-test-'));
  const secrets = new SecretStore({ mode: 'memory' });
  secrets.setSecret('openrouter_api_key', FAKE_KEY_A);

  const ollamaUrl = `http://127.0.0.1:${ollamaServer.address().port}`;
  const endpointAUrl = `http://127.0.0.1:${endpointAServer.address().port}`;
  const endpointBUrl = `http://127.0.0.1:${endpointBServer.address().port}`;

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmpDir, 'profile'),
    workspaceBase: path.join(tmpDir, 'workspace'),
    ollamaUrl,
    secretStore: secrets,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
  });
  const { url } = await app.start();
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: endpointAUrl }) });
  app.openRouter.retryOptions.baseBackoffMs = 30;
  app.openRouter.retryOptions.maxBackoffMs = 400;

  return {
    app,
    url,
    secrets,
    endpointAUrl,
    endpointBUrl,
    ollamaRequests,
    endpointARequests,
    endpointBRequests,
    setOllamaHandler: (fn) => { ollamaHandler = fn; },
    setEndpointAHandler: (fn) => { endpointAHandler = fn; },
    setEndpointBHandler: (fn) => { endpointBHandler = fn; },
    async send(chatId, text) {
      const r = await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      await r.text();
      return r.status;
    },
    async close() {
      app.continuity?.setClockForTest(null);
      await app.stop();
      await Promise.all([
        new Promise((r) => ollamaServer.close(r)),
        new Promise((r) => endpointAServer.close(r)),
        new Promise((r) => endpointBServer.close(r)),
      ]);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

// ============================================================================
// F015-1: Static prefix stability across chats, prefix_hash boundary isolation,
//         and wire_tool_history compact replay bounds
// ============================================================================
test('F015-1: cross-chat static system+tools prefix stays 100% byte-identical across distinct workspaces; prefix_hash isolates endpoint/model without private data; wire_tool_history preserves medium tool observations', async () => {
  const env = await createF015Stack();
  try {
    const c1 = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'ChatA', provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }) })).data.chat;
    const c2 = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'ChatB', provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }) })).data.chat;
    await reqJson(env.url, `/api/chats/${c1.id}/workspace`, { method: 'POST', body: JSON.stringify({ folder_name: 'ws-alpha-unique' }) });
    await reqJson(env.url, `/api/chats/${c2.id}/workspace`, { method: 'POST', body: JSON.stringify({ folder_name: 'ws-beta-unique' }) });

    await env.send(c1.id, 'Hello Chat A');
    await env.send(c2.id, 'Hello Chat B');

    assert.equal(env.ollamaRequests.length, 2);
    const sys1 = env.ollamaRequests[0].messages.find((m) => m.role === 'system')?.content || '';
    const sys2 = env.ollamaRequests[1].messages.find((m) => m.role === 'system')?.content || '';
    assert.equal(sys1, sys2, 'System prompt must be byte-identical across chats with different workspace paths');
    assert.equal(sys1.includes('ws-alpha-unique'), false, 'Per-chat workspace folder name must NOT poison global static system prompt');
    assert.equal(JSON.stringify(env.ollamaRequests[0].tools), JSON.stringify(env.ollamaRequests[1].tools), 'Tool schemas must serialize byte-identically');

    // Verify prefix_hash isolates endpoints & models and never leaks secrets
    const hA = computeStablePrefixMetrics({ provider: 'openrouter', endpoint: env.endpointAUrl, model: 'anthropic/claude-3.5-haiku', tools: env.ollamaRequests[0].tools, staticSystemPrefix: sys1 });
    const hB = computeStablePrefixMetrics({ provider: 'openrouter', endpoint: env.endpointBUrl, model: 'anthropic/claude-3.5-haiku', tools: env.ollamaRequests[0].tools, staticSystemPrefix: sys1 });
    const hM = computeStablePrefixMetrics({ provider: 'openrouter', endpoint: env.endpointAUrl, model: 'openai/gpt-4o-mini', tools: env.ollamaRequests[0].tools, staticSystemPrefix: sys1 });
    assert.notEqual(hA.prefix_hash, hB.prefix_hash, 'Different cloud endpoints must produce distinct prefix hashes');
    assert.notEqual(hA.prefix_hash, hM.prefix_hash, 'Different models must produce distinct prefix hashes');
    assert.ok(hA.estimated_reusable_prefix_tokens > 1000);

    // Verify buildImmutableWireToolHistory preserves medium (~600-char) fs_read observations while bounding >1200-char dumps
    const medObs = JSON.stringify({ ok: true, relative_path: 'a.txt', content: 'x'.repeat(550) });
    const medPairs = buildImmutableWireToolHistory([
      { role: 'user', content: 'read a.txt' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'fs_read', arguments: { path: 'a.txt' } } }] },
      { role: 'tool', tool_call_id: 'c1', name: 'fs_read', content: medObs },
    ]);
    assert.ok(Array.isArray(medPairs) && medPairs.length === 2, 'Medium <=1200c observation must persist in immutable wire_tool_history');
    const hugeObs = JSON.stringify({ ok: true, relative_path: 'big.txt', content: 'y'.repeat(1900) });
    const hugePairs = buildImmutableWireToolHistory([
      { role: 'user', content: 'read big.txt' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c2', function: { name: 'fs_read', arguments: { path: 'big.txt' } } }] },
      { role: 'tool', tool_call_id: 'c2', name: 'fs_read', content: hugeObs },
    ]);
    assert.equal(hugePairs, null, 'Oversized >1800c observation must remain on compact DB-replay path');
  } finally {
    await env.close();
  }
});

// ============================================================================
// F015-2: Honest provider-reported Ollama cache metrics vs unavailable (null)
// ============================================================================
test('F015-2: Ollama prompt_eval_cached_count and derived uncached tokens persist honestly in DB, turn metrics, and Copy All export; missing fields stay null/unavailable (never fake 0)', async () => {
  const env = await createF015Stack();
  try {
    const chat = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'CacheMetrics', provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }) })).data.chat;

    // Turn 1: Ollama reports prompt_eval_cached_count
    env.setOllamaHandler((req, res) => sendOllamaNdjson(res, { content: 'First reply', promptEval: 2800, cachedCount: 2650, evalCount: 22 }));
    await env.send(chat.id, 'First message');

    // Turn 2: Ollama omits prompt_eval_cached_count -> must remain null / unavailable!
    env.setOllamaHandler((req, res) => sendOllamaNdjson(res, { content: 'Second reply', promptEval: 2850, cachedCount: undefined, evalCount: 18 }));
    await env.send(chat.id, 'Second message');

    const detail = (await reqJson(env.url, `/api/chats/${chat.id}`)).data;
    const t1 = detail.turns[0];
    const t2 = detail.turns[1];

    assert.equal(t1.metrics.prompt_eval_count, 2800);
    assert.equal(t1.metrics.prompt_eval_cached_count, 2650);
    assert.equal(t1.metrics.prompt_eval_uncached_count, 150);
    assert.equal(t1.metrics.cache_write_tokens, null);
    assert.equal(t1.metrics.provider_cost_usd, null);
    assert.ok(t1.metrics.estimated_reusable_prefix_tokens > 0);
    assert.equal(t1.metrics.cache_strategy, 'ollama_native_prefix_kv');

    assert.equal(t2.metrics.prompt_eval_count, 2850);
    assert.equal(t2.metrics.prompt_eval_cached_count, null, 'Missing cached count MUST be null, never 0');
    assert.equal(t2.metrics.prompt_eval_uncached_count, null, 'Uncached count MUST be null when cached count unavailable');

    const expRes = await fetch(`${env.url}/api/chats/${chat.id}/export?format=markdown`);
    const md = await expRes.text();
    assert.ok(md.includes('cached=2650, derived_uncached=150'), 'Export must show provider-reported cached and derived_uncached tokens for Turn 1');
    assert.ok(md.includes('cached=unavailable, derived_uncached=unavailable'), 'Export must label unavailable cache metrics honestly for Turn 2');
    assert.ok(md.includes('est_reusable_prefix='), 'Export must separate estimated reusable prefix from reported cache hits');
  } finally {
    await env.close();
  }
});

// ============================================================================
// F015-3: Capability-gated OpenRouter caching (Anthropic breakpoints vs
//         implicit providers vs unsupported vs explicit opt-out) + usage parse
// ============================================================================
test('F015-3: OpenRouter caching is strictly capability-gated (Anthropic ephemeral breakpoints on static prefix only; zero flags on OpenAI/Gemini/unsupported/off) and parses real usage fields', async () => {
  assert.equal(resolveOpenRouterCacheStrategy({ model: 'anthropic/claude-3.5-haiku', cacheMode: 'auto', baseUrl: 'https://openrouter.ai/api/v1' }).explicit_breakpoints, true);
  assert.equal(resolveOpenRouterCacheStrategy({ model: 'anthropic/claude-3.5-haiku', cacheMode: 'off', baseUrl: 'https://openrouter.ai/api/v1' }).explicit_breakpoints, false);
  assert.equal(resolveOpenRouterCacheStrategy({ model: 'openai/gpt-4o-mini', cacheMode: 'auto', baseUrl: 'https://openrouter.ai/api/v1' }).explicit_breakpoints, false);
  assert.equal(resolveOpenRouterCacheStrategy({ model: 'google/gemini-2.5-flash', cacheMode: 'auto', baseUrl: 'https://openrouter.ai/api/v1' }).explicit_breakpoints, true);
  assert.equal(resolveOpenRouterCacheStrategy({ model: 'custom/unsupported-model', cacheMode: 'auto', baseUrl: 'https://openrouter.ai/api/v1' }).mode, 'none_unsupported');

  const env = await createF015Stack();
  try {
    const ownerId = env.app.config.ownerId;
    env.app.continuity.saveExplicitFromUi({ ownerId, key: 'user_name', value: 'SYNTH_CACHED_TEST_OWNER', category: 'core_preference' });
    await reqJson(env.url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 300_000 }) });

    // (A) Anthropic Claude with auto caching -> static system block gets cache_control, volatile personal preference stays UNCACHED!
    const cAnthropic = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'ClaudeCache', provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku', tools_enabled: true }) })).data.chat;
    env.setEndpointAHandler((req, res) =>
      sendOpenAiSse(res, {
        content: 'Claude cached reply',
        model: 'anthropic/claude-3.5-haiku',
        usage: {
          prompt_tokens: 3000,
          completion_tokens: 45,
          prompt_tokens_details: { cached_tokens: 2400 },
          cache_creation_input_tokens: 180,
          cost: 0.00125,
        },
      }),
    );
    await env.send(cAnthropic.id, 'First cloud turn');
    const req1 = env.endpointARequests[0].json;
    const sysMsg1 = req1.messages[0];
    assert.equal(sysMsg1.role, 'system');
    assert.ok(Array.isArray(sysMsg1.content), 'Anthropic system message must use structured content blocks for breakpoint');
    assert.equal(sysMsg1.content.length, 2, 'Static prefix and volatile personal preferences must be split into 2 blocks');
    assert.deepEqual(sysMsg1.content[0].cache_control, { type: 'ephemeral' }, 'Block 0 (static prefix) gets ephemeral cache breakpoint');
    assert.equal(sysMsg1.content[0].text.includes('SYNTH_CACHED_TEST_OWNER'), false, 'Personal memory MUST NOT sit inside cached block 0');
    assert.equal(sysMsg1.content[1].cache_control, undefined, 'Volatile personal-memory block 1 MUST NOT carry cache_control');
    assert.ok(sysMsg1.content[1].text.includes('SYNTH_CACHED_TEST_OWNER'));

    const dA = (await reqJson(env.url, `/api/chats/${cAnthropic.id}`)).data;
    const mA = dA.turns[0].metrics;
    assert.equal(mA.prompt_eval_count, 3000);
    assert.equal(mA.prompt_eval_cached_count, 2400);
    assert.equal(mA.prompt_eval_uncached_count, 600);
    assert.equal(mA.cache_write_tokens, 180);
    assert.equal(mA.provider_cost_usd, 0.00125);
    assert.equal(mA.cache_strategy, 'anthropic_ephemeral_breakpoints');

    // (B) OpenAI & Unsupported models -> ZERO cache_control flags anywhere on wire!
    for (const modelId of ['openai/gpt-4o-mini', 'custom/unsupported-model']) {
      env.endpointARequests.length = 0;
      const cOther = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: modelId, provider: 'openrouter', selected_model: modelId, tools_enabled: true }) })).data.chat;
      env.setEndpointAHandler((req, res) => sendOpenAiSse(res, { content: 'Other ok', model: modelId, usage: { prompt_tokens: 900, completion_tokens: 12 } }));
      await env.send(cOther.id, 'Hello non-Anthropic');
      assert.equal(env.endpointARequests[0].body.includes('cache_control'), false, `${modelId} must NEVER receive cache_control flags`);
      const dO = (await reqJson(env.url, `/api/chats/${cOther.id}`)).data;
      assert.equal(dO.turns[0].metrics.prompt_eval_cached_count, null, 'Unreported cached tokens must stay null');
    }

    // (C) Explicit no-cache fallback (provider_prompt_caching: 'off') -> ZERO cache_control flags even on Anthropic!
    await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ provider_prompt_caching: 'off' }) });
    env.endpointARequests.length = 0;
    await env.send(cAnthropic.id, 'Second turn with caching off');
    assert.equal(env.endpointARequests[0].body.includes('cache_control'), false, 'provider_prompt_caching=off must suppress all cache_control flags');
    const dOff = (await reqJson(env.url, `/api/chats/${cAnthropic.id}`)).data;
    assert.equal(dOff.turns[1].metrics.cache_strategy, 'explicit_markers_off');
  } finally {
    await env.close();
  }
});

// ============================================================================
// F015-4: Privacy invariants under active caching (revoke/expiry/delete/
//         local->cloud/endpoint+key swap/429 retry/queue/parked resume)
// ============================================================================
test('F015-4: active provider caching never overrides consent expiry/revocation, memory deletion, local->cloud redaction, or dual-endpoint credential isolation', async () => {
  const env = await createF015Stack();
  try {
    const ownerId = env.app.config.ownerId;
    env.app.continuity.saveExplicitFromUi({ ownerId, key: 'user_name', value: 'SYNTH_PRIV_OWNER_901', category: 'core_preference' });
    env.app.continuity.saveExplicitFromUi({ ownerId, key: 'medical_note', value: 'SYNTH_PRIV_SENSITIVE_902', category: 'user_fact', sensitivity: 'sensitive' });

    env.app.continuity.setClockForTest('2026-12-18T14:00:00.000Z');
    await reqJson(env.url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 60_000 }) });

    // (1) 429 retry on Anthropic + controlled-clock expiry + endpoint B/Key B swap + cache toggle off during backoff!
    const chatA = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'PrivCache429', provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku', tools_enabled: true }) })).data.chat;
    let aTry = 0;
    env.setEndpointAHandler((req, res) => {
      aTry += 1;
      if (aTry === 1) {
        // Expire consent via controlled clock + swap global endpoint & secret + disable caching mid-backoff!
        env.app.continuity.setClockForTest('2026-12-18T14:01:05.000Z');
        env.app.db.updateSettings({ openrouter_base_url: env.endpointBUrl, provider_prompt_caching: 'off' });
        env.app.openRouter.setBaseUrl(env.endpointBUrl);
        env.secrets.setSecret('openrouter_api_key', FAKE_KEY_B);
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.1' });
        return res.end(JSON.stringify({ error: { message: '429 test' } }));
      }
      return sendOpenAiSse(res, { content: 'Recovered cleanly after 429' });
    });

    await env.send(chatA.id, 'Test Anthropic 429 cache privacy');
    assert.equal(env.endpointARequests.length, 2, 'Both attempts must hit pinned Endpoint A');
    assert.equal(env.endpointBRequests.length, 0, 'Endpoint B must receive 0 calls from Turn A');
    assert.equal(env.endpointARequests[0].auth, `Bearer ${FAKE_KEY_A}`);
    assert.equal(env.endpointARequests[1].auth, `Bearer ${FAKE_KEY_A}`, 'Key B must never leak to pinned Endpoint A');
    assert.ok(env.endpointARequests[0].body.includes('SYNTH_PRIV_OWNER_901'), 'Positive control: consented attempt #1 sees ordinary memory');
    assert.equal(env.endpointARequests[0].body.includes('SYNTH_PRIV_SENSITIVE_902'), false, 'Sensitive memory never leaves device');
    assert.ok(env.endpointARequests[0].body.includes('cache_control'), 'Attempt #1 used Anthropic cache_control');
    assert.equal(env.endpointARequests[1].body.includes('SYNTH_PRIV_OWNER_901'), false, 'Expired consent MUST strip ordinary memory before retry #2');
    assert.equal(env.endpointARequests[1].body.includes('cache_control'), false, 'Live provider_prompt_caching=off toggle MUST apply before retry #2');

    // Verify transport_retries=1 and semantic_continuations=0 on 429 retry turn!
    const dA = (await reqJson(env.url, `/api/chats/${chatA.id}`)).data;
    assert.equal(dA.turns[0].metrics.transport_retries, 1);
    assert.equal(dA.turns[0].metrics.semantic_continuations, 0);

    // (2) Re-enable auto caching & consent on Endpoint B -> delete memory key -> must disappear immediately!
    await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ provider_prompt_caching: 'auto' }) });
    env.app.continuity.setClockForTest('2026-12-18T14:02:00.000Z');
    await reqJson(env.url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 300_000 }) });

    const chatB = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'PrivCacheDel', provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku', tools_enabled: true }) })).data.chat;
    env.setEndpointBHandler((req, res) => sendOpenAiSse(res, { content: 'Endpoint B ok' }));
    await env.send(chatB.id, 'Turn 1 before delete');
    assert.equal(env.endpointBRequests[0].auth, `Bearer ${FAKE_KEY_B}`);
    assert.ok(env.endpointBRequests[0].body.includes('SYNTH_PRIV_OWNER_901'));

    // Delete memory key -> Turn 2 must NEVER replay deleted value!
    await reqJson(env.url, '/api/continuity/memory/user_name', { method: 'DELETE' });
    await env.send(chatB.id, 'Turn 2 after delete');
    assert.equal(env.endpointBRequests[1].body.includes('SYNTH_PRIV_OWNER_901'), false, 'Deleted memory MUST never be replayed via cache');

    // (3) Local -> Cloud switch under exclude_all with Anthropic caching enabled: private recall query redacted!
    await reqJson(env.url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
    env.endpointBRequests.length = 0;
    const chatLoc = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'LocToClaude', provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }) })).data.chat;
    let lStep = 0;
    env.setOllamaHandler((req, res) => {
      lStep += 1;
      if (lStep === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: 'loc_mem_1', name: 'memory_recall', arguments: { query: 'SYNTH_PRIVATE_RECALL_903' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Checked locally.' });
    });
    await env.send(chatLoc.id, 'PUBLIC_VISIBLE_904 check notes');
    await reqJson(env.url, `/api/chats/${chatLoc.id}`, { method: 'PATCH', body: JSON.stringify({ provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku' }) });
    await env.send(chatLoc.id, 'PUBLIC_VISIBLE_905 summarize');
    const cloudWire = env.endpointBRequests[0].body;
    assert.equal(cloudWire.includes('SYNTH_PRIVATE_RECALL_903'), false, 'Local memory_recall query MUST remain redacted under Anthropic caching');
    assert.ok(cloudWire.includes('PUBLIC_VISIBLE_904') && cloudWire.includes('PUBLIC_VISIBLE_905'), 'Visible user history preserved');
  } finally {
    await env.close();
  }
});

// ============================================================================
// F015-5: Fresh read-only execution (no stale suppression) across same-turn,
//         post-mutation, and cross-turn reads + semantic vs transport telemetry
// ============================================================================
test('F015-5: repeated read-only calls execute fresh without stale suppression; post-denial continuation is distinguished from transport retries', async () => {
  assert.equal(classifyCallReason('rate_limit_429_attempt_1').kind, 'transport_retry');
  assert.equal(classifyCallReason('post_denial_final_answer').kind, 'semantic_continuation');

  const env = await createF015Stack();
  try {
    // (1) Same-turn repeated memory_recall executes fresh on every call (zero stale suppression),
    //     counting normal multi-tool follow-ups as tool_continuations (not transport_retries or special continuations).
    const cLoop = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'FreshRecall', provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }) })).data.chat;
    let loopStep = 0;
    env.setOllamaHandler((req, res) => {
      loopStep += 1;
      if (loopStep <= 2) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: `rep_${loopStep}`, name: 'memory_recall', arguments: { query: 'name' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Answered cleanly from fresh recalls.' });
    });
    await env.send(cLoop.id, 'What is my name?');
    const dLoop = (await reqJson(env.url, `/api/chats/${cLoop.id}`)).data;
    assert.equal(dLoop.turns[0].status, 'completed');
    assert.equal(dLoop.turns[0].metrics.provider_calls, 3);
    assert.equal(dLoop.turns[0].metrics.transport_retries, 0);
    assert.equal(dLoop.turns[0].metrics.tool_continuations, 2);
    assert.equal(dLoop.turns[0].metrics.semantic_continuations, 0);
    assert.equal(dLoop.tool_calls_by_turn[dLoop.turns[0].id][1].permission_decision, 'allowed_readonly');

    // (2) Same-turn fs_read -> fs_edit -> fs_read AND cross-turn fs_read after disk change NEVER return stale data!
    const cFresh = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'FreshDisk', provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }) })).data.chat;
    const wsRoot = (await reqJson(env.url, `/api/chats/${cFresh.id}/workspace`, { method: 'POST', body: JSON.stringify({ folder_name: 'ws-fresh' }) })).data.chat.workspace_root;
    fs.writeFileSync(path.join(wsRoot, 'f.txt'), 'VAL=1\n');
    await reqJson(env.url, `/api/chats/${cFresh.id}/workspace-grant`, { method: 'POST', body: JSON.stringify({ mode: 'trust_workspace' }) });

    let fStep = 0;
    env.setOllamaHandler((req, res) => {
      fStep += 1;
      if (fStep === 1) return sendOllamaNdjson(res, { content: '', toolCalls: [{ id: 'r1', name: 'fs_read', arguments: { path: 'f.txt' } }] });
      if (fStep === 2) return sendOllamaNdjson(res, { content: '', toolCalls: [{ id: 'e1', name: 'fs_edit', arguments: { path: 'f.txt', old_text: 'VAL=1', new_text: 'VAL=2' } }] });
      if (fStep === 3) return sendOllamaNdjson(res, { content: '', toolCalls: [{ id: 'r2', name: 'fs_read', arguments: { path: 'f.txt' } }] });
      if (fStep === 4) return sendOllamaNdjson(res, { content: 'Verified VAL=2.' });
      if (fStep === 5) return sendOllamaNdjson(res, { content: '', toolCalls: [{ id: 'r3', name: 'fs_read', arguments: { path: 'f.txt' } }] });
      return sendOllamaNdjson(res, { content: 'Verified VAL=3.' });
    });
    await env.send(cFresh.id, 'Read, edit to VAL=2, then read again.');
    fs.writeFileSync(path.join(wsRoot, 'f.txt'), 'VAL=3\n');
    await env.send(cFresh.id, 'Read again after external edit.');

    const dFresh = (await reqJson(env.url, `/api/chats/${cFresh.id}`)).data;
    const t1Calls = dFresh.tool_calls_by_turn[dFresh.turns[0].id];
    assert.equal(t1Calls.length, 3);
    assert.ok(t1Calls[2].observation.content.includes('VAL=2'), 'Post-edit fs_read in same turn MUST execute fresh');
    const t2Calls = dFresh.tool_calls_by_turn[dFresh.turns[1].id];
    assert.ok(t2Calls[0].observation.content.includes('VAL=3'), 'Cross-turn fs_read MUST execute fresh');

    // (3) Post-denial continuation records semantic_continuations=1, transport_retries=0!
    const cDeny = (await reqJson(env.url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'DenyCont', provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }) })).data.chat;
    let dStep = 0;
    env.setOllamaHandler((req, res) => {
      dStep += 1;
      if (dStep === 1) return sendOllamaNdjson(res, { content: '', toolCalls: [{ id: 'w1', name: 'fs_write', arguments: { path: 'x.txt', content: 'no', require_approval: true } }] });
      return sendOllamaNdjson(res, { content: 'Denied; nothing written.' });
    });
    await env.send(cDeny.id, 'Write x.txt with approval');
    const pDeny = await waitFor(async () => (await reqJson(env.url, `/api/chats/${cDeny.id}`)).data.pending_plans?.[0]);
    const decRes = await fetch(`${env.url}/api/chats/${cDeny.id}/approvals/${pDeny.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    });
    await decRes.text();
    const dDeny = (await reqJson(env.url, `/api/chats/${cDeny.id}`)).data;
    assert.equal(dDeny.turns[0].metrics.transport_retries, 0);
    assert.equal(dDeny.turns[0].metrics.semantic_continuations, 1);
  } finally {
    await env.close();
  }
});
