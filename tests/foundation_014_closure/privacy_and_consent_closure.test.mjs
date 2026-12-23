import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { validateCloudConsentTransition } from '../../src/db.mjs';

const FAKE_KEY_A = 'test-fake-endpoint-a-cred-0001';
const FAKE_KEY_B = 'test-fake-endpoint-b-cred-0002';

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

function sendOllamaNdjson(res, { content = 'local ok', toolCalls = null } = {}) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  const msg = { role: 'assistant', content };
  if (toolCalls) {
    msg.tool_calls = toolCalls.map((tc, idx) => ({
      id: tc.id || `loc_call_${idx + 1}`,
      function: { name: tc.name, arguments: tc.arguments || {} },
    }));
  }
  res.end(
    `${JSON.stringify({
      model: 'local-test:latest',
      message: msg,
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 30,
      eval_count: 10,
    })}\n`,
  );
}

function sendOpenAiSse(res, { content = 'cloud ok', toolCalls = null, model = 'mock/cloud' } = {}) {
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
  res.write(
    `data: ${JSON.stringify({ id: 'cmpl', model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'cmpl',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 42, completion_tokens: 9 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function assertValidToolWirePairing(payload) {
  assert.ok(Array.isArray(payload.messages), 'wire payload must contain messages array');
  const seenCallIds = new Map();
  for (let i = 0; i < payload.messages.length; i += 1) {
    const m = payload.messages[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        assert.ok(typeof tc.id === 'string' && tc.id.length > 0, 'tool_call must preserve non-empty id');
        assert.equal(tc.type, 'function');
        assert.ok(tc.function && typeof tc.function.name === 'string' && tc.function.name.length > 0);
        assert.equal(typeof tc.function.arguments, 'string', 'OpenAI tool arguments must be valid JSON string');
        assert.doesNotThrow(() => JSON.parse(tc.function.arguments), 'tool arguments must parse as JSON');
        seenCallIds.set(tc.id, tc.function.name);
      }
    }
    if (m.role === 'tool') {
      assert.ok(
        typeof m.tool_call_id === 'string' && seenCallIds.has(m.tool_call_id),
        `tool observation tool_call_id=${m.tool_call_id} must match a preceding assistant tool_call id`,
      );
    }
  }
}

async function createClosureStack() {
  let ollamaHandler = null;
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
      return res.end(
        JSON.stringify({ models: [{ name: 'local-test:latest', digest: 'sha256:loc1', size: 1000 }] }),
      );
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools'],
          model_info: { 'general.context_length': 32768 },
        }),
      );
    }
    if (ollamaHandler) return ollamaHandler(req, res, bodyStr);
    return sendOllamaNdjson(res, { content: 'local ok' });
  });

  const endpointAServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [{ id: 'mock/cloud', name: 'Mock Cloud A', context_length: 64000, supported_parameters: ['tools'] }],
        }),
      );
    }
    endpointARequests.push({ url: req.url, auth: req.headers.authorization || null, body: bodyStr, ts: Date.now() });
    if (endpointAHandler) return endpointAHandler(req, res, bodyStr, endpointARequests.length);
    return sendOpenAiSse(res, { content: 'cloud A ok' });
  });

  const endpointBServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [{ id: 'mock/cloud', name: 'Mock Cloud B', context_length: 64000, supported_parameters: ['tools'] }],
        }),
      );
    }
    endpointBRequests.push({ url: req.url, auth: req.headers.authorization || null, body: bodyStr, ts: Date.now() });
    if (endpointBHandler) return endpointBHandler(req, res, bodyStr, endpointBRequests.length);
    return sendOpenAiSse(res, { content: 'cloud B ok' });
  });

  await Promise.all([
    new Promise((r) => ollamaServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => endpointAServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => endpointBServer.listen(0, '127.0.0.1', r)),
  ]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f014c-test-'));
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
  app.openRouter.retryOptions.baseBackoffMs = 40;
  app.openRouter.retryOptions.maxBackoffMs = 400;

  return {
    app,
    url,
    secrets,
    endpointAUrl,
    endpointBUrl,
    endpointARequests,
    endpointBRequests,
    setOllamaHandler: (fn) => {
      ollamaHandler = fn;
    },
    setEndpointAHandler: (fn) => {
      endpointAHandler = fn;
    },
    setEndpointBHandler: (fn) => {
      endpointBHandler = fn;
    },
    async sendAndWait(chatId, text) {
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
// R1-A: Local -> Cloud memory_recall argument egress (both wire_tool_history
//       compact path AND DB-fallback verbose path) + visible history intact
// ============================================================================
test('F014C-R1-A: local-to-cloud switch redacts memory_recall query arguments and observations across both wire_tool_history and DB replay while preserving visible user history and tool IDs', async () => {
  const env = await createClosureStack();
  try {
    const ownerId = env.app.config.ownerId;
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'private_project_code',
      value: 'SYNTH_CANARY_ALPHA_774',
      category: 'project',
    });
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'user_name',
      value: 'SYNTH_OWNER_ZETA_812',
      category: 'core_preference',
    });
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'medical_note',
      value: 'SYNTH_SENSITIVE_MED_991',
      category: 'user_fact',
      sensitivity: 'sensitive',
    });

    const chat = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }),
      })
    ).data.chat;

    // Local Turn 1: model reads injected local memory and emits a compact-result memory_recall (persists in wire_tool_history!)
    let localStep = 0;
    env.setOllamaHandler((req, res, bodyStr) => {
      localStep += 1;
      const body = JSON.parse(bodyStr);
      if (localStep === 1) {
        assert.ok(bodyStr.includes('SYNTH_OWNER_ZETA_812'), 'Local model should see Tier-1 core preference');
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [
            {
              id: 'call_local_compact_recall',
              name: 'memory_recall',
              arguments: { query: 'SYNTH_PRIVATE_QUERY_COMPACT_774' },
            },
          ],
        });
      }
      if (localStep === 2) {
        return sendOllamaNdjson(res, { content: 'Checked compact local recall.' });
      }
      if (localStep === 3) {
        // Local Turn 2: emits a verbose-result memory_recall (exceeds wire_tool_history 420-char budget -> DB fallback!)
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [
            {
              id: 'call_local_verbose_recall',
              name: 'memory_recall',
              arguments: { query: 'SYNTH_PRIVATE_QUERY_VERBOSE_882', list_all: true },
            },
          ],
        });
      }
      return sendOllamaNdjson(res, { content: 'Checked verbose local recall.' });
    });

    await env.sendAndWait(chat.id, 'PUBLIC_VISIBLE_TURN1_TOKEN_101 Check notes');
    await env.sendAndWait(chat.id, 'PUBLIC_VISIBLE_TURN2_TOKEN_202 Check full inventory');

    const localDetail = (await reqJson(env.url, `/api/chats/${chat.id}`)).data;
    assert.ok(
      Array.isArray(localDetail.turns[0].disposition?.wire_tool_history),
      'Turn 1 must exercise wire_tool_history path',
    );
    assert.equal(
      localDetail.turns[1].disposition?.wire_tool_history,
      undefined,
      'Turn 2 verbose recall must exercise DB fallback path',
    );

    // Switch SAME chat to cloud (exclude_all default!)
    await reqJson(env.url, `/api/chats/${chat.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud' }),
    });

    await env.sendAndWait(chat.id, 'PUBLIC_VISIBLE_TURN3_TOKEN_303 Summarize status');
    assert.equal(env.endpointARequests.length, 1);
    const wireStr = env.endpointARequests[0].body;
    const wireJson = JSON.parse(wireStr);

    // 1. ZERO private queries, keys, values, or counts anywhere on outbound cloud wire!
    for (const forbidden of [
      'SYNTH_PRIVATE_QUERY_COMPACT_774',
      'SYNTH_PRIVATE_QUERY_VERBOSE_882',
      'SYNTH_CANARY_ALPHA_774',
      'SYNTH_OWNER_ZETA_812',
      'SYNTH_SENSITIVE_MED_991',
      'private_project_code',
      'medical_note',
      '"total_active":3',
      '"total_active": 3',
      '"entries_count":',
    ]) {
      assert.equal(wireStr.includes(forbidden), false, `Outbound cloud wire leaked forbidden token: ${forbidden}`);
    }

    // 2. Deliberately visible user history MUST remain intact!
    assert.ok(wireStr.includes('PUBLIC_VISIBLE_TURN1_TOKEN_101'), 'Visible Turn 1 user prompt must be preserved');
    assert.ok(wireStr.includes('PUBLIC_VISIBLE_TURN2_TOKEN_202'), 'Visible Turn 2 user prompt must be preserved');
    assert.ok(wireStr.includes('PUBLIC_VISIBLE_TURN3_TOKEN_303'), 'Visible Turn 3 user prompt must be preserved');

    // 3. Valid wire shape, preserved tool IDs, redacted arguments
    assertValidToolWirePairing(wireJson);
    const allToolCalls = wireJson.messages
      .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
      .flatMap((m) => m.tool_calls);
    assert.equal(allToolCalls.length, 2, 'Both prior memory_recall tool calls must remain paired');
    assert.equal(allToolCalls[0].id, 'call_local_compact_recall');
    assert.equal(allToolCalls[0].function.arguments, JSON.stringify({ policy_withheld: true }));
    assert.equal(allToolCalls[1].function.arguments, JSON.stringify({ policy_withheld: true }));
  } finally {
    await env.close();
  }
});

// ============================================================================
// R1-B: Parked approval resume, already-withheld fast path, 429 retry/revoke,
//       and related internal memory tools (remember/forget/continuity_manage)
// ============================================================================
test('F014C-R1-B: parked approval resume, already-withheld fast path, in-flight continuation, 429 retry/revoke, and all memory tools redact arguments and observations under exclude_all', async () => {
  const env = await createClosureStack();
  try {
    const ownerId = env.app.config.ownerId;
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'secret_codename',
      value: 'SYNTH_CODENAME_ORION_605',
      category: 'project',
    });

    // (1) Already-withheld fast path: under exclude_all, cloud emits memory_recall with private query -> step 2 wire must redact args!
    const chatFast = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;
    let fastCalls = 0;
    env.setEndpointAHandler((req, res) => {
      fastCalls += 1;
      if (fastCalls === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [
            {
              id: 'call_fast_withheld_1',
              name: 'memory_recall',
              arguments: { query: 'SYNTH_FASTPATH_PRIVATE_QUERY_402' },
            },
          ],
        });
      }
      return sendOpenAiSse(res, { content: 'Acknowledged withheld memory.' });
    });
    await env.sendAndWait(chatFast.id, 'Check saved preferences please');
    assert.equal(env.endpointARequests.length, 2);
    const fastStep2Str = env.endpointARequests[1].body;
    const fastStep2 = JSON.parse(fastStep2Str);
    assert.equal(
      fastStep2Str.includes('SYNTH_FASTPATH_PRIVATE_QUERY_402'),
      false,
      'Already-withheld fast path MUST redact memory_recall query arguments on continuation!',
    );
    assert.equal(fastStep2Str.includes('SYNTH_CODENAME_ORION_605'), false);
    assertValidToolWirePairing(fastStep2);
    const fastRecallTc = fastStep2.messages
      .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
      .flatMap((m) => m.tool_calls)[0];
    assert.equal(fastRecallTc.id, 'call_fast_withheld_1');
    assert.equal(fastRecallTc.function.arguments, JSON.stringify({ policy_withheld: true }));

    // (2) Parked approval resume after live revocation
    env.endpointARequests.length = 0;
    const grantRes = await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 300_000 }),
    });
    assert.equal(grantRes.status, 200);

    const chatPark = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;
    let parkCalls = 0;
    env.setEndpointAHandler((req, res) => {
      parkCalls += 1;
      if (parkCalls === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [
            { id: 'call_park_mem', name: 'memory_recall', arguments: { query: 'SYNTH_PARKED_QUERY_301' } },
            {
              id: 'call_park_write',
              name: 'fs_write',
              arguments: { path: 'parked.txt', content: 'hello', require_approval: true },
            },
          ],
        });
      }
      return sendOpenAiSse(res, { content: 'Parked write finished.' });
    });

    await env.sendAndWait(chatPark.id, 'Recall Orion and write parked.txt');
    const pendingPlan = await waitFor(
      async () => (await reqJson(env.url, `/api/chats/${chatPark.id}`)).data.pending_plans?.[0],
      { label: 'pending parked fs_write plan' },
    );
    assert.ok(pendingPlan, 'Turn must park on fs_write approval');

    // Revoke consent BEFORE approving!
    await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'revoke' }),
    });

    const approveRes = await fetch(`${env.url}/api/chats/${chatPark.id}/approvals/${pendingPlan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(approveRes.status, 200);
    await approveRes.text();
    await waitFor(
      async () => (await reqJson(env.url, `/api/chats/${chatPark.id}`)).data.turns[0]?.status === 'completed',
      { label: 'parked turn completion after approve' },
    );
    assert.equal(env.endpointARequests.length, 2);
    const resumeWireStr = env.endpointARequests[1].body;
    const resumeWire = JSON.parse(resumeWireStr);
    assert.equal(resumeWireStr.includes('SYNTH_PARKED_QUERY_301'), false, 'Parked resume leaked memory_recall query!');
    assert.equal(resumeWireStr.includes('SYNTH_CODENAME_ORION_605'), false, 'Parked resume leaked recalled value!');
    assert.equal(resumeWireStr.includes('secret_codename'), false, 'Parked resume leaked memory key!');
    assertValidToolWirePairing(resumeWire);
    const resumeMemTc = resumeWire.messages
      .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
      .flatMap((m) => m.tool_calls)
      .find((tc) => tc.id === 'call_park_mem');
    assert.equal(resumeMemTc.function.arguments, JSON.stringify({ policy_withheld: true }));

    // (3) Local -> Cloud switch with memory_remember, memory_forget, and continuity_manage
    env.endpointARequests.length = 0;
    const chatAllTools = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }),
      })
    ).data.chat;
    let locAllStep = 0;
    env.setOllamaHandler((req, res) => {
      locAllStep += 1;
      if (locAllStep === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [
            {
              id: 'call_loc_rem',
              name: 'memory_remember',
              arguments: {
                entries: [
                  {
                    key: 'private_local_key_901',
                    value: 'SYNTH_REMEMBERED_LOCAL_901',
                    source_quote: 'save my local note',
                  },
                ],
              },
            },
            {
              id: 'call_loc_cont',
              name: 'continuity_manage',
              arguments: { action: 'suppress_topic', topic: 'SYNTH_SUPPRESSED_TOPIC_902' },
            },
            {
              id: 'call_loc_fgt',
              name: 'memory_forget',
              arguments: { key: 'private_local_key_901' },
            },
          ],
        });
      }
      return sendOllamaNdjson(res, { content: 'Handled memory operations locally.' });
    });
    await env.sendAndWait(chatAllTools.id, 'PUBLIC_ALLTOOLS_PROMPT_903 save my local note');

    await reqJson(env.url, `/api/chats/${chatAllTools.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud' }),
    });
    env.setEndpointAHandler((req, res) => sendOpenAiSse(res, { content: 'Cloud turn ok.' }));
    await env.sendAndWait(chatAllTools.id, 'PUBLIC_ALLTOOLS_CLOUD_904 Hello cloud');
    assert.equal(env.endpointARequests.length, 1);
    const allToolsWireStr = env.endpointARequests[0].body;
    const allToolsWire = JSON.parse(allToolsWireStr);
    for (const leaked of [
      'private_local_key_901',
      'SYNTH_REMEMBERED_LOCAL_901',
      'SYNTH_SUPPRESSED_TOPIC_902',
    ]) {
      assert.equal(allToolsWireStr.includes(leaked), false, `Related memory tool leaked ${leaked}`);
    }
    assert.ok(allToolsWireStr.includes('PUBLIC_ALLTOOLS_PROMPT_903'));
    assert.ok(allToolsWireStr.includes('PUBLIC_ALLTOOLS_CLOUD_904'));
    assertValidToolWirePairing(allToolsWire);
  } finally {
    await env.close();
  }
});

// ============================================================================
// R2-A: Shared cloud consent transition boundary (HTTP 400 + ZERO partial
//       mutation on ALL ambiguous/malformed transitions across BOTH routes
//       and direct db.updateSettings)
// ============================================================================
test('F014C-R2-A: single shared consent transition boundary rejects ambiguous PATCH/consent transitions with 400 and zero partial mutation while preserving explicit indefinite, bounded grants, revokes, and unrelated settings', async () => {
  const env = await createClosureStack();
  try {
    // Set known non-default temperature baseline
    const t0 = await reqJson(env.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ temperature: 0.42 }),
    });
    assert.equal(t0.status, 200);
    assert.equal(t0.data.settings.temperature, 0.42);
    assert.equal(t0.data.settings.cloud_memory_policy, 'exclude_all');

    // (1) exclude_all -> PATCH ordinary_only WITHOUT duration (pure & mixed) => 400, zero mutation!
    const badExcludePatches = [
      { cloud_memory_policy: 'ordinary_only' },
      { cloud_memory_policy: 'ordinary_only', indefinite: true },
      { cloud_memory_policy: 'ordinary_only', cloud_memory_consent_expires_at: null },
      { cloud_memory_policy: 'ordinary_only', cloud_memory_consent_expires_at: '' },
      { cloud_memory_consent_expires_at: null },
      { cloud_memory_consent_expires_at: '' },
      { cloud_memory_consent_ttl_ms: 60_000 },
      { temperature: 0.11, cloud_memory_policy: 'ordinary_only' },
      { temperature: 0.11, cloud_memory_consent_expires_at: null },
      { temperature: 0.11, cloud_memory_consent_expires_at: 'not-a-date' },
      { temperature: 0.11, cloud_memory_policy: 'all_secrets' },
    ];
    for (const bad of badExcludePatches) {
      const r = await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify(bad) });
      assert.equal(r.status, 400, `Expected 400 for exclude_all PATCH ${JSON.stringify(bad)}, got ${r.status}`);
      const cur = (await reqJson(env.url, '/api/settings')).data.settings;
      assert.equal(cur.cloud_memory_policy, 'exclude_all', `Policy mutated on rejected PATCH ${JSON.stringify(bad)}`);
      assert.equal(cur.cloud_memory_consent_expires_at, null);
      assert.equal(cur.temperature, 0.42, `Unrelated key temperature partially mutated on rejected PATCH ${JSON.stringify(bad)}`);
    }

    // (2) Valid bounded grant via POST /api/continuity/cloud-consent
    const g1 = await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
    });
    assert.equal(g1.status, 200);
    assert.equal(g1.data.policies.cloud_memory_policy, 'ordinary_only');
    const boundedExpiry = g1.data.policies.cloud_memory_consent_expires_at;
    assert.ok(boundedExpiry, 'Bounded grant must carry non-null expiry');

    // (3) Bounded ordinary_only -> PATCH expiry null/empty/omitted/malformed (pure & mixed) => 400, ZERO mutation!
    const badBoundedPatches = [
      { cloud_memory_consent_expires_at: null },
      { cloud_memory_consent_expires_at: '' },
      { cloud_memory_consent_expires_at: '   ' },
      { cloud_memory_policy: 'ordinary_only' },
      { cloud_memory_policy: 'ordinary_only', cloud_memory_consent_expires_at: null },
      { cloud_memory_policy: 'ordinary_only', cloud_memory_consent_expires_at: '' },
      { cloud_memory_policy: 'ordinary_only', indefinite: true },
      { temperature: 0.19, cloud_memory_consent_expires_at: null },
      { temperature: 0.19, cloud_memory_consent_expires_at: '' },
      { temperature: 0.19, cloud_memory_consent_expires_at: 'invalid-date' },
      { temperature: 0.19, cloud_memory_policy: 'ordinary_only' },
      { temperature: 0.19, cloud_memory_consent_ttl_ms: -100 },
      { temperature: 0.19, cloud_memory_consent_ttl_ms: 60_000, cloud_memory_consent_expires_at: '2030-01-01T00:00:00.000Z' },
    ];
    for (const bad of badBoundedPatches) {
      const r = await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify(bad) });
      assert.equal(r.status, 400, `Expected 400 for bounded PATCH ${JSON.stringify(bad)}, got ${r.status}`);
      const cur = (await reqJson(env.url, '/api/settings')).data.settings;
      assert.equal(cur.cloud_memory_policy, 'ordinary_only');
      assert.equal(cur.cloud_memory_consent_expires_at, boundedExpiry, `Bounded expiry mutated by ${JSON.stringify(bad)}`);
      assert.equal(cur.temperature, 0.42, `Unrelated key temperature partially mutated by ${JSON.stringify(bad)}`);
    }

    // (4) Unrelated settings remain freely writable while bounded consent is active!
    const okUnrelated = await reqJson(env.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ temperature: 0.55 }),
    });
    assert.equal(okUnrelated.status, 200);
    assert.equal(okUnrelated.data.settings.temperature, 0.55);
    assert.equal(okUnrelated.data.settings.cloud_memory_policy, 'ordinary_only');
    assert.equal(okUnrelated.data.settings.cloud_memory_consent_expires_at, boundedExpiry);

    // (5) Explicit indefinite: true ONLY works on POST /api/continuity/cloud-consent
    const okIndef = await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', indefinite: true }),
    });
    assert.equal(okIndef.status, 200);
    assert.equal(okIndef.data.indefinite, true);
    assert.equal(okIndef.data.policies.cloud_memory_policy, 'ordinary_only');
    assert.equal(okIndef.data.policies.cloud_memory_consent_expires_at, null);

    // (6) Valid revoke via PATCH /api/settings AND valid bounded grant via PATCH /api/settings
    const revSettings = await reqJson(env.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ cloud_memory_policy: 'exclude_all' }),
    });
    assert.equal(revSettings.status, 200);
    assert.equal(revSettings.data.settings.cloud_memory_policy, 'exclude_all');
    assert.equal(revSettings.data.settings.cloud_memory_consent_expires_at, null);

    const boundedSettings = await reqJson(env.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ cloud_memory_policy: 'ordinary_only', cloud_memory_consent_ttl_ms: 120_000 }),
    });
    assert.equal(boundedSettings.status, 200);
    assert.equal(boundedSettings.data.settings.cloud_memory_policy, 'ordinary_only');
    assert.ok(boundedSettings.data.settings.cloud_memory_consent_expires_at);

    // (7) Direct db.updateSettings and validateCloudConsentTransition enforce exact same boundary!
    assert.throws(
      () => env.app.db.updateSettings({ temperature: 0.99, cloud_memory_consent_expires_at: null }),
      (err) => err.statusCode === 400,
    );
    assert.equal(env.app.db.getSettings().temperature, 0.55, 'Direct db.updateSettings must also be atomic');
    assert.throws(
      () =>
        validateCloudConsentTransition({
          currentSettings: { cloud_memory_policy: 'exclude_all', cloud_memory_consent_expires_at: null },
          patch: { cloud_memory_policy: 'ordinary_only' },
          source: 'settings_patch',
        }),
      (err) => err.statusCode === 400,
    );
  } finally {
    await env.close();
  }
});

// ============================================================================
// R2-B: Expiry while waiting with controlled clock (queued dispatch,
//       parked approval resume, and 429 retry backoff)
// ============================================================================
test('F014C-R2-B: controlled-clock expiry while waiting revokes memory egress across queued turns, parked approval resume, and 429 retry backoff', async () => {
  const env = await createClosureStack();
  try {
    const ownerId = env.app.config.ownerId;
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'user_name',
      value: 'SYNTH_CLOCK_OWNER_515',
      category: 'core_preference',
    });
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'project_beacon',
      value: 'SYNTH_CLOCK_PROJECT_516',
      category: 'project',
    });

    // Pin controlled clock to T0 = 2026-12-18T12:00:00.000Z
    env.app.continuity.setClockForTest('2026-12-18T12:00:00.000Z');
    const g1 = await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 60_000 }),
    });
    assert.equal(g1.status, 200);
    assert.equal(g1.data.policies.cloud_memory_consent_expires_at, '2026-12-18T12:01:00.000Z');

    // (a) Queued turn expires while waiting behind an active turn!
    const chatQ = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;
    let releaseFirstTurn;
    let firstTurnStarted;
    const firstStartedP = new Promise((r) => {
      firstTurnStarted = r;
    });
    const releaseFirstP = new Promise((r) => {
      releaseFirstTurn = r;
    });
    let qCall = 0;
    env.setEndpointAHandler(async (req, res) => {
      qCall += 1;
      if (qCall === 1) {
        firstTurnStarted();
        await releaseFirstP;
        return sendOpenAiSse(res, { content: 'First active turn done.' });
      }
      return sendOpenAiSse(res, { content: 'Queued turn done.' });
    });

    const p1 = env.sendAndWait(chatQ.id, 'First turn about project beacon');
    await firstStartedP;
    // Queue second turn while consent is still active at 12:00:30Z
    env.app.continuity.setClockForTest('2026-12-18T12:00:30.000Z');
    const qEnq = await reqJson(env.url, `/api/chats/${chatQ.id}/queue`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Queued turn about project beacon', auto_dispatch: true }),
    });
    assert.equal(qEnq.status, 201);
    // Advance clock PAST 12:01:00Z while queued turn is waiting!
    env.app.continuity.setClockForTest('2026-12-18T12:01:05.000Z');
    releaseFirstTurn();
    await p1;
    await waitFor(() => env.endpointARequests.length >= 2, { label: 'queued turn dispatch' });

    assert.ok(env.endpointARequests[0].body.includes('SYNTH_CLOCK_OWNER_515'), 'Active turn at T0 had valid consent');
    assert.equal(
      env.endpointARequests[1].body.includes('SYNTH_CLOCK_OWNER_515'),
      false,
      'Queued turn MUST NOT receive expired Tier-1 memory!',
    );
    assert.equal(
      env.endpointARequests[1].body.includes('SYNTH_CLOCK_PROJECT_516'),
      false,
      'Queued turn MUST NOT receive expired Tier-2 memory!',
    );

    // (b) 429 retry backoff expires while waiting!
    env.endpointARequests.length = 0;
    env.app.continuity.setClockForTest('2026-12-18T12:02:00.000Z');
    const g2 = await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 60_000 }),
    });
    assert.equal(g2.data.policies.cloud_memory_consent_expires_at, '2026-12-18T12:03:00.000Z');

    const chat429 = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;

    let step429 = 0;
    env.setEndpointAHandler((req, res) => {
      step429 += 1;
      if (step429 === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [
            { id: 'call_429_recall', name: 'memory_recall', arguments: { query: 'SYNTH_CLOCK_429_QUERY_517' } },
          ],
        });
      }
      if (step429 === 2) {
        // Expire consent via controlled clock right when 429 occurs!
        env.app.continuity.setClockForTest('2026-12-18T12:03:05.000Z');
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        return res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      }
      return sendOpenAiSse(res, { content: 'Recovered after 429.' });
    });

    await env.sendAndWait(chat429.id, 'Check project beacon on 429');
    assert.equal(env.endpointARequests.length, 3);
    assert.ok(env.endpointARequests[0].body.includes('SYNTH_CLOCK_OWNER_515'), 'Initial consented call saw memory');
    const retryWireStr = env.endpointARequests[2].body;
    const retryWire = JSON.parse(retryWireStr);
    for (const leaked of ['SYNTH_CLOCK_OWNER_515', 'SYNTH_CLOCK_PROJECT_516', 'SYNTH_CLOCK_429_QUERY_517']) {
      assert.equal(retryWireStr.includes(leaked), false, `429 retry after controlled-clock expiry leaked ${leaked}`);
    }
    assertValidToolWirePairing(retryWire);

    // (c) Parked approval turn expires while waiting for user decision via controlled clock!
    env.endpointARequests.length = 0;
    env.app.continuity.setClockForTest('2026-12-18T12:04:00.000Z');
    const g3 = await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 60_000 }),
    });
    assert.equal(g3.data.policies.cloud_memory_consent_expires_at, '2026-12-18T12:05:00.000Z');

    const chatParkClk = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;
    let parkClkCalls = 0;
    env.setEndpointAHandler((req, res) => {
      parkClkCalls += 1;
      if (parkClkCalls === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [
            { id: 'call_clk_park_mem', name: 'memory_recall', arguments: { query: 'SYNTH_CLOCK_PARKED_QUERY_518' } },
            {
              id: 'call_clk_park_write',
              name: 'fs_write',
              arguments: { path: 'clock_parked.txt', content: 'clock ok', require_approval: true },
            },
          ],
        });
      }
      return sendOpenAiSse(res, { content: 'Parked clock turn done.' });
    });
    await env.sendAndWait(chatParkClk.id, 'Check project beacon and write clock_parked.txt');
    const clkPlan = await waitFor(
      async () => (await reqJson(env.url, `/api/chats/${chatParkClk.id}`)).data.pending_plans?.[0],
      { label: 'clock parked approval plan' },
    );
    // Advance controlled clock PAST 12:05:00Z while parked waiting for approval!
    env.app.continuity.setClockForTest('2026-12-18T12:05:05.000Z');
    const clkApprove = await fetch(`${env.url}/api/chats/${chatParkClk.id}/approvals/${clkPlan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(clkApprove.status, 200);
    await clkApprove.text();
    await waitFor(
      async () => (await reqJson(env.url, `/api/chats/${chatParkClk.id}`)).data.turns[0]?.status === 'completed',
      { label: 'clock parked turn completion after approve' },
    );
    assert.equal(env.endpointARequests.length, 2);
    const clkResumeStr = env.endpointARequests[1].body;
    const clkResumeJson = JSON.parse(clkResumeStr);
    for (const leaked of ['SYNTH_CLOCK_OWNER_515', 'SYNTH_CLOCK_PROJECT_516', 'SYNTH_CLOCK_PARKED_QUERY_518']) {
      assert.equal(clkResumeStr.includes(leaked), false, `Parked resume after clock expiry leaked ${leaked}`);
    }
    assertValidToolWirePairing(clkResumeJson);
  } finally {
    await env.close();
  }
});

// ============================================================================
// E1: Two mock endpoints (A & B) with DISTINCT fake credentials — verifies
//     endpoint & credential pinning, Retry-After compliance, and live
//     revocation with zero cross-endpoint/cross-account leakage
// ============================================================================
test('F014C-E1: two mock endpoints with distinct fake credentials preserve strict endpoint/credential pinning, Retry-After backoff, and live consent revocation', async () => {
  const env = await createClosureStack();
  try {
    const ownerId = env.app.config.ownerId;
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'user_name',
      value: 'SYNTH_ENDPOINT_OWNER_618',
      category: 'core_preference',
    });

    await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 300_000 }),
    });

    const chatA = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;

    let aAttempts = 0;
    env.setEndpointAHandler((req, res) => {
      aAttempts += 1;
      if (aAttempts === 1) {
        // Mid-backoff: switch global URL to Endpoint B, swap key to FAKE_KEY_B, AND revoke consent!
        env.app.db.updateSettings({ openrouter_base_url: env.endpointBUrl });
        env.app.openRouter.setBaseUrl(env.endpointBUrl);
        env.secrets.setSecret('openrouter_api_key', FAKE_KEY_B);
        env.app.db.updateSettings({ cloud_memory_policy: 'exclude_all' });
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.15' });
        return res.end(JSON.stringify({ error: { message: 'rate limit on A' } }));
      }
      return sendOpenAiSse(res, { content: 'Completed on pinned Endpoint A.' });
    });

    await env.sendAndWait(chatA.id, 'Run on Endpoint A');

    // Verify Turn A stayed 100% pinned to Endpoint A + FAKE_KEY_A, respected Retry-After, AND revoked memory!
    assert.equal(env.endpointARequests.length, 2, 'Both attempts of Turn A must hit pinned Endpoint A');
    assert.equal(env.endpointBRequests.length, 0, 'Endpoint B must receive 0 requests from Turn A');
    assert.equal(env.endpointARequests[0].auth, `Bearer ${FAKE_KEY_A}`);
    assert.equal(env.endpointARequests[1].auth, `Bearer ${FAKE_KEY_A}`, 'Retry must stay pinned to FAKE_KEY_A, never leaking FAKE_KEY_B to host A');
    const retryDeltaMs = env.endpointARequests[1].ts - env.endpointARequests[0].ts;
    assert.ok(retryDeltaMs >= 110, `Expected Retry-After (~150ms) wait, got ${retryDeltaMs}ms`);
    assert.ok(env.endpointARequests[0].body.includes('SYNTH_ENDPOINT_OWNER_618'));
    assert.equal(
      env.endpointARequests[1].body.includes('SYNTH_ENDPOINT_OWNER_618'),
      false,
      'Live revocation during 429 backoff must strip memory before retry #2',
    );

    // Fresh Turn B now uses Endpoint B + FAKE_KEY_B cleanly, with zero FAKE_KEY_A or revoked memory!
    const chatB = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;
    await env.sendAndWait(chatB.id, 'Run on Endpoint B');
    assert.equal(env.endpointBRequests.length, 1);
    assert.equal(env.endpointBRequests[0].auth, `Bearer ${FAKE_KEY_B}`);
    assert.equal(env.endpointBRequests[0].body.includes(FAKE_KEY_A), false);
    assert.equal(env.endpointBRequests[0].body.includes('SYNTH_ENDPOINT_OWNER_618'), false);
  } finally {
    await env.close();
  }
});
