import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { OpenRouterClient } from '../../src/openrouter.mjs';
import { clearWebFetchCache, classifyContentFreshness, fetchPublicUrl } from '../../src/web.mjs';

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

function sendOpenAiSse(res, { content = 'OK', toolCalls = null, model = 'mock/cloud' } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const delta = {};
  if (content) delta.content = content;
  if (toolCalls) {
    delta.tool_calls = toolCalls.map((tc, idx) => ({
      index: idx,
      id: tc.id || `call_${idx + 1}`,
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
      usage: { prompt_tokens: 42, completion_tokens: 9 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

async function createMockStack() {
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
      return res.end(JSON.stringify({ models: [{ name: 'local-test:latest', digest: 'sha256:loc1', size: 1000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    if (ollamaHandler) return ollamaHandler(req, res, bodyStr);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.end(`${JSON.stringify({ model: 'local-test:latest', message: { role: 'assistant', content: 'local ok' }, done: true, done_reason: 'stop' })}\n`);
  });

  const endpointAServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'mock/cloud', name: 'Mock Cloud', context_length: 64000, supported_parameters: ['tools'] }] }));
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
      return res.end(JSON.stringify({ data: [{ id: 'mock/cloud', name: 'Mock Cloud', context_length: 64000, supported_parameters: ['tools'] }] }));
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f014-test-'));
  const secrets = new SecretStore({ mode: 'memory' });
  secrets.setSecret('openrouter_api_key', 'sk-or-fake-f014-synthetic-key-0001');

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
    tmpDir,
    secrets,
    ollamaUrl,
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
    async close() {
      await app.stop();
      ollamaServer.close();
      endpointAServer.close();
      endpointBServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('F014-B1: cloud consent revalidates automatic Tier-1, multiline Tier-2, and memory tool observations across same-chat, queued, parked approval, tool continuation, 429 retry, expiry, memory_policy=off, and local->cloud switch', async () => {
  const env = await createMockStack();
  const T1 = 'NORA_TIER1_ORD_311';
  const T2_L1 = 'ORBITAL_MULTILINE_LINE1_512';
  const T2_L2 = 'ORBITAL_MULTILINE_LINE2_513 [bracket]';
  const SENS = 'PRIVATE_CLINIC_SENS_999';
  const VISIBLE_USER = 'VISIBLE_HISTORY_USER_SENTENCE_404';

  const assertZeroAutoMemory = (wireBody, label) => {
    assert.equal(wireBody.includes(T1), false, `${label}: must NOT leak Tier-1 canary`);
    assert.equal(wireBody.includes(T2_L1), false, `${label}: must NOT leak multiline Tier-2 line 1`);
    assert.equal(wireBody.includes(T2_L2), false, `${label}: must NOT leak multiline Tier-2 line 2`);
    assert.equal(wireBody.includes(SENS), false, `${label}: must NOT leak sensitive canary`);
    assert.equal(wireBody.includes('Relevant local profile notes'), false, `${label}: must NOT include Tier-2 header`);
  };

  try {
    // Seed ordinary Tier-1, ordinary multiline Tier-2, and sensitive memory
    await reqJson(env.url, '/api/continuity/memory', {
      method: 'POST',
      body: JSON.stringify({ key: 'user_name', value: T1, category: 'core_preference', sensitivity: 'ordinary' }),
    });
    await reqJson(env.url, '/api/continuity/memory', {
      method: 'POST',
      body: JSON.stringify({ key: 'project_orbital', value: `${T2_L1}\n${T2_L2}`, category: 'project', sensitivity: 'ordinary' }),
    });
    await reqJson(env.url, '/api/continuity/memory', {
      method: 'POST',
      body: JSON.stringify({ key: 'medical_note', value: SENS, category: 'user_fact', sensitivity: 'sensitive' }),
    });

    // 1. Positive control under valid scoped consent -> ordinary Tier-1 & multiline Tier-2 injected, sensitive excluded!
    const g1 = await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
    });
    assert.equal(g1.status, 200);
    const sameChat = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'SameChatCloud', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;

    env.endpointARequests.length = 0;
    env.setEndpointAHandler((req, res) => sendOpenAiSse(res, { content: 'Positive control reply.' }));
    await reqJson(env.url, `/api/chats/${sameChat.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: `${VISIBLE_USER} Please summarize orbital project status.`, mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(env.url, `/api/chats/${sameChat.id}`)).data.turns[0]?.status === 'completed');
    const posWire = env.endpointARequests[0].body;
    assert.ok(posWire.includes(T1), 'Positive control must inject ordinary Tier-1');
    assert.ok(posWire.includes(T2_L1) && posWire.includes(T2_L2), 'Positive control must inject ordinary multiline Tier-2');
    assert.equal(posWire.includes(SENS), false, 'Sensitive memory must NEVER inject on cloud');

    // 2. Same existing chat after revocation -> ZERO automatic memory, while deliberately visible Turn-1 user text remains!
    await reqJson(env.url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
    env.endpointARequests.length = 0;
    await reqJson(env.url, `/api/chats/${sameChat.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Follow up on orbital project next steps.', mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(env.url, `/api/chats/${sameChat.id}`)).data.turns[1]?.status === 'completed');
    const sameChatAfterRevoke = env.endpointARequests[0].body;
    assertZeroAutoMemory(sameChatAfterRevoke, 'same-chat post-revoke');
    assert.ok(sameChatAfterRevoke.includes(VISIBLE_USER), 'Deliberately visible conversation history remains distinct from automatic private injection');

    // 2b. Queued dispatch revocation: chat A holds cloud slot (cap=1 temporarily), chat B queues under ordinary_only,
    // consent is revoked BEFORE chat B dispatches -> chat B wire MUST have ZERO automatic memory!
    await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ cloud_max_concurrency: 1 }) });
    await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
    });
    const chatQHold = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'QueueHoldCloud', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: false }),
      })
    ).data.chat;
    const chatQWait = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'QueueWaitCloud', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;
    env.endpointARequests.length = 0;
    let releaseHold = null;
    const holdPromise = new Promise((r) => {
      releaseHold = r;
    });
    let qHoldEntered = false;
    env.setEndpointAHandler(async (req, res, bodyStr) => {
      if (bodyStr.includes('HOLD_CLOUD_SLOT_Q1')) {
        qHoldEntered = true;
        await holdPromise;
        return sendOpenAiSse(res, { content: 'Hold released.' });
      }
      return sendOpenAiSse(res, { content: 'Queued turn finished.' });
    });
    await reqJson(env.url, `/api/chats/${chatQHold.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'HOLD_CLOUD_SLOT_Q1', mode: 'async' }),
    });
    await waitFor(() => qHoldEntered, { label: 'cloud slot held' });
    const qSub = await reqJson(env.url, `/api/chats/${chatQWait.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Queued orbital project summary.', mode: 'async' }),
    });
    assert.equal(qSub.data.action, 'queued_for_slot');
    // Revoke consent while chatQWait is queued waiting for cloud slot!
    await reqJson(env.url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
    releaseHold();
    await waitFor(async () => (await reqJson(env.url, `/api/chats/${chatQWait.id}`)).data.turns[0]?.status === 'completed');
    const qWaitWire = env.endpointARequests.find((r) => r.body.includes('Queued orbital project summary.'))?.body || '';
    assert.ok(qWaitWire.length > 0);
    assertZeroAutoMemory(qWaitWire, 'queued dispatch after revoke');
    await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ cloud_max_concurrency: 2 }) });

    // 3. Parked approval resume revocation (multiline Tier-2 + Tier-1)
    await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
    });
    const chatPark = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'ParkedCloud', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;
    await reqJson(env.url, `/api/chats/${chatPark.id}/workspace-grant`, { method: 'DELETE' });
    env.endpointARequests.length = 0;
    let parkCalls = 0;
    env.setEndpointAHandler((req, res) => {
      parkCalls += 1;
      if (parkCalls === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [{ id: 'call_park_1', name: 'fs_write', arguments: { path: 'orbital.txt', content: 'ok', mode: 'create' } }],
        });
      }
      return sendOpenAiSse(res, { content: 'Written orbital.txt' });
    });
    await reqJson(env.url, `/api/chats/${chatPark.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Create orbital project file orbital.txt.', mode: 'async' }),
    });
    const planPark = await waitFor(async () => (await reqJson(env.url, `/api/chats/${chatPark.id}`)).data.pending_plans[0]);
    assert.ok(env.endpointARequests[0].body.includes(T2_L2), 'Pre-park call had multiline Tier-2');
    await reqJson(env.url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
    await reqJson(env.url, `/api/chats/${chatPark.id}/approvals/${planPark.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once', mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(env.url, `/api/chats/${chatPark.id}`)).data.turns[0]?.status === 'completed');
    assertZeroAutoMemory(env.endpointARequests[1].body, 'parked approval resume after revoke');

    // 4. In-flight tool continuation revocation (including in-flight memory_recall tool observation!)
    await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
    });
    const chatCont = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'InFlightToolCloud', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;
    env.endpointARequests.length = 0;
    let contCalls = 0;
    env.setEndpointAHandler((req, res) => {
      contCalls += 1;
      if (contCalls === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [{ id: 'call_mem_1', name: 'memory_recall', arguments: { query: 'orbital' } }],
        });
      }
      if (contCalls === 2) {
        // Revoke consent between round 2 tool call and round 3 continuation!
        env.app.db.updateSettings({ cloud_memory_policy: 'exclude_all' });
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [{ id: 'call_ls_2', name: 'fs_list', arguments: { path: '.' } }],
        });
      }
      return sendOpenAiSse(res, { content: 'In-flight tool done' });
    });
    await reqJson(env.url, `/api/chats/${chatCont.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Check orbital project details and list files.', mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(env.url, `/api/chats/${chatCont.id}`)).data.turns[0]?.status === 'completed');
    assert.ok(env.endpointARequests[1].body.includes(T2_L1), 'Round 2 before revoke saw memory_recall result');
    assertZeroAutoMemory(env.endpointARequests[2].body, 'in-flight tool round 3 after revoke');

    // 5. 429 backoff revocation (rebuilt dynamically before attempt 2!)
    await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
    });
    const chat429 = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'Backoff429Cloud', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
      })
    ).data.chat;
    env.endpointARequests.length = 0;
    let calls429 = 0;
    env.setEndpointAHandler((req, res) => {
      calls429 += 1;
      if (calls429 === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.15' });
        res.end(JSON.stringify({ error: 'rate limit' }));
        setTimeout(() => {
          env.app.db.updateSettings({ cloud_memory_policy: 'exclude_all' });
        }, 25);
        return;
      }
      return sendOpenAiSse(res, { content: 'Recovered after 429' });
    });
    await reqJson(env.url, `/api/chats/${chat429.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Brief orbital project update.', mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(env.url, `/api/chats/${chat429.id}`)).data.turns[0]?.status === 'completed');
    assert.ok(env.endpointARequests[0].body.includes(T1) && env.endpointARequests[0].body.includes(T2_L2), 'Attempt 1 had allowed ordinary memory');
    assertZeroAutoMemory(env.endpointARequests[1].body, '429 retry attempt 2 after revoke');

    // 6. Expiry + memory_policy=off -> ZERO automatic memory on wire!
    await reqJson(env.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ cloud_memory_policy: 'ordinary_only', cloud_memory_consent_expires_at: '2020-01-01T00:00:00.000Z' }),
    });
    env.endpointARequests.length = 0;
    env.setEndpointAHandler((req, res) => sendOpenAiSse(res, { content: 'Expired check ok' }));
    await reqJson(env.url, `/api/chats/${chat429.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Orbital project expiry test.', mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(env.url, `/api/chats/${chat429.id}`)).data.turns[1]?.status === 'completed');
    assertZeroAutoMemory(env.endpointARequests[0].body, 'expired cloud consent');

    await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
    });
    await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ memory_policy: 'off' }) });
    env.endpointARequests.length = 0;
    await reqJson(env.url, `/api/chats/${chat429.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Orbital project with memory off.', mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(env.url, `/api/chats/${chat429.id}`)).data.turns[2]?.status === 'completed');
    assertZeroAutoMemory(env.endpointARequests[0].body, 'memory_policy=off');
    await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ memory_policy: 'explicit_only' }) });

    // 7. Provider switch local Ollama -> cloud OpenRouter in SAME chat under exclude_all -> ZERO prior memory_recall values/keys/counts!
    await reqJson(env.url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
    const chatSwitch = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'LocalToCloudSwitch', provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }),
      })
    ).data.chat;
    let locCalls = 0;
    env.setOllamaHandler((req, res) => {
      locCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (locCalls === 1) {
        return res.end(
          `${JSON.stringify({
            model: 'local-test:latest',
            message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'memory_recall', arguments: { query: 'orbital' } } }] },
            done: true,
            done_reason: 'stop',
          })}\n`,
        );
      }
      return res.end(`${JSON.stringify({ model: 'local-test:latest', message: { role: 'assistant', content: 'Local recall finished.' }, done: true, done_reason: 'stop' })}\n`);
    });
    await reqJson(env.url, `/api/chats/${chatSwitch.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Inspect local notes.', mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(env.url, `/api/chats/${chatSwitch.id}`)).data.turns[0]?.status === 'completed');

    await reqJson(env.url, `/api/chats/${chatSwitch.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud' }),
    });
    env.endpointARequests.length = 0;
    env.setEndpointAHandler((req, res) => sendOpenAiSse(res, { content: 'Cloud switched ok' }));
    await reqJson(env.url, `/api/chats/${chatSwitch.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'General question after switching to cloud.', mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(env.url, `/api/chats/${chatSwitch.id}`)).data.turns[1]?.status === 'completed');
    const switchWire = env.endpointARequests[0].body;
    assertZeroAutoMemory(switchWire, 'local->cloud switch under exclude_all');
    assert.equal(switchWire.includes('entries_count'), false, 'Must NOT leak prior memory_recall entries_count to cloud');
    assert.equal(switchWire.includes('project_orbital'), false, 'Must NOT leak prior memory key names to cloud');
  } finally {
    await env.close();
  }
});

test('F014-B2: malformed cloud-consent requests fail with 400 without mutating prior state; indefinite consent requires explicit opt-in', async () => {
  const env = await createMockStack();
  try {
    // Baseline: exclude_all
    const beforeAll = (await reqJson(env.url, '/api/settings')).data.settings;
    assert.equal(beforeAll.cloud_memory_policy, 'exclude_all');

    const badPayloads = [
      { action: 'bogus_action' },
      { action: '' },
      { action: 'grant' }, // implicit indefinite forbidden!
      { action: 'grant', expires_at: null }, // null without indefinite: true forbidden!
      { action: 'grant', ttl_ms: -500 },
      { action: 'grant', ttl_ms: 0 },
      { action: 'grant', ttl_ms: '3600000' },
      { action: 'grant', expires_at: 'not-a-date' },
      { action: 'grant', expires_at: '2020-01-01T00:00:00.000Z' },
      { action: 'grant', ttl_ms: 60000, expires_at: new Date(Date.now() + 60000).toISOString() },
      { action: 'grant', indefinite: true, ttl_ms: 60000 },
      { action: 'grant', cloud_memory_policy: 'include_sensitive', ttl_ms: 60000 },
      { action: 'revoke', cloud_memory_policy: 'ordinary_only' },
    ];
    for (const payload of badPayloads) {
      const r = await reqJson(env.url, '/api/continuity/cloud-consent', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 400, `Expected 400 for malformed consent payload ${JSON.stringify(payload)}, got ${r.status}`);
      const cur = (await reqJson(env.url, '/api/settings')).data.settings;
      assert.equal(cur.cloud_memory_policy, 'exclude_all', `Prior state mutated by ${JSON.stringify(payload)}`);
      assert.equal(cur.cloud_memory_consent_expires_at, null);
    }

    // Valid bounded grant
    const okTtl = await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 120_000 }),
    });
    assert.equal(okTtl.status, 200);
    assert.equal(okTtl.data.policies.cloud_memory_policy, 'ordinary_only');
    assert.ok(okTtl.data.policies.cloud_memory_consent_expires_at);
    const savedExpiry = okTtl.data.policies.cloud_memory_consent_expires_at;

    // Malformed PATCH /api/settings must also fail 400 WITHOUT overwriting active bounded expiry with indefinite null!
    const badPatchDate = await reqJson(env.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ cloud_memory_policy: 'ordinary_only', cloud_memory_consent_expires_at: 'not-a-valid-date' }),
    });
    assert.equal(badPatchDate.status, 400);
    const badPatchPol = await reqJson(env.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ cloud_memory_policy: 'all_secrets' }),
    });
    assert.equal(badPatchPol.status, 400);
    const afterBadPatch = (await reqJson(env.url, '/api/settings')).data.settings;
    assert.equal(afterBadPatch.cloud_memory_consent_expires_at, savedExpiry, 'Malformed PATCH must not mutate existing consent expiry');

    // Explicit indefinite consent works ONLY with indefinite: true
    const okIndef = await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', indefinite: true }),
    });
    assert.equal(okIndef.status, 200);
    assert.equal(okIndef.data.indefinite, true);
    assert.equal(okIndef.data.policies.cloud_memory_policy, 'ordinary_only');
    assert.equal(okIndef.data.policies.cloud_memory_consent_expires_at, null);

    // Explicit revoke clears cleanly
    const rev = await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'revoke' }),
    });
    assert.equal(rev.status, 200);
    assert.equal(rev.data.policies.cloud_memory_policy, 'exclude_all');
  } finally {
    await env.close();
  }
});

test('F014-C1: pinned cloud endpoint prevents 429 retry leak to newly configured host B, keeps scheduler identity consistent, honors Retry-After without early retry, and stops if key removed', async () => {
  const env = await createMockStack();
  try {
    const chatA = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'PinHostA', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: false }),
      })
    ).data.chat;
    const chatB = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'PinHostB', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: false }),
      })
    ).data.chat;

    env.endpointARequests.length = 0;
    env.endpointBRequests.length = 0;
    let hitA = 0;
    env.setEndpointAHandler((req, res) => {
      hitA += 1;
      if (hitA === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.18' });
        res.end(JSON.stringify({ error: 'busy on A' }));
        // While Chat A sleeps in 429 backoff on Endpoint A, user changes openrouter_base_url to Endpoint B and sends Chat B!
        setTimeout(async () => {
          await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: env.endpointBUrl }) });
          await reqJson(env.url, `/api/chats/${chatB.id}/messages`, {
            method: 'POST',
            body: JSON.stringify({ text: 'PAYLOAD_ONLY_FOR_HOST_B', mode: 'async' }),
          });
        }, 30);
        return;
      }
      return sendOpenAiSse(res, { content: 'Completed on A' });
    });

    await reqJson(env.url, `/api/chats/${chatA.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'CONFIDENTIAL_PAYLOAD_ONLY_FOR_HOST_A', mode: 'async' }),
    });
    await waitFor(async () => {
      const a = (await reqJson(env.url, `/api/chats/${chatA.id}`)).data.turns[0];
      const b = (await reqJson(env.url, `/api/chats/${chatB.id}`)).data.turns[0];
      return a?.status === 'completed' && b?.status === 'completed';
    });

    assert.equal(env.endpointARequests.length, 2, 'Chat A must retry on pinned Endpoint A');
    assert.equal(env.endpointBRequests.length, 1, 'Endpoint B must only receive Chat B');
    assert.equal(
      env.endpointBRequests.some((r) => r.body.includes('CONFIDENTIAL_PAYLOAD_ONLY_FOR_HOST_A')),
      false,
      'Endpoint A payload/key must NEVER leak to Endpoint B on retry',
    );
    assert.ok(env.endpointBRequests[0].body.includes('PAYLOAD_ONLY_FOR_HOST_B'));

    // Verify scheduler dispatch ledger recorded distinct, consistent resource keys for A and B
    const sched = (await reqJson(env.url, '/api/scheduler')).data;
    const entryA = sched.dispatch_ledger.find((e) => e.chat_id === chatA.id);
    const entryB = sched.dispatch_ledger.find((e) => e.chat_id === chatB.id);
    assert.ok(entryA.resource_key.includes(env.endpointAUrl.toLowerCase()));
    assert.ok(entryB.resource_key.includes(env.endpointBUrl.toLowerCase()));

    // Long Retry-After (> maxBackoffMs) MUST terminate honestly without retrying early!
    const strictClient = new OpenRouterClient({
      baseUrl: env.endpointAUrl,
      secretStore: env.secrets,
      retryOptions: { maxRetries: 2, baseBackoffMs: 40, maxBackoffMs: 120 },
    });
    env.endpointARequests.length = 0;
    env.setEndpointAHandler((req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
      res.end(JSON.stringify({ error: 'wait 60s' }));
    });
    let caught = null;
    try {
      await strictClient.streamChat({ model: 'mock/cloud', messages: [{ role: 'user', content: 'hi' }] });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, 'Expected honest 429 termination');
    assert.equal(caught.errorCode, 'rate_limited');
    assert.equal(caught.retryAfterMs, 60_000);
    assert.equal(env.endpointARequests.length, 1, 'Must NOT retry early when Retry-After exceeds bounded retry window');
    assert.match(caught.message, /without retrying early/i);

    // Removing API key during 429 backoff stops honestly before retry attempt 2!
    env.endpointARequests.length = 0;
    env.setEndpointAHandler((req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.08' });
      res.end(JSON.stringify({ error: 'retry soon' }));
      setTimeout(() => env.secrets.deleteSecret('openrouter_api_key'), 15);
    });
    let keyRemovedErr = null;
    try {
      await strictClient.streamChat({ model: 'mock/cloud', messages: [{ role: 'user', content: 'hi' }] });
    } catch (e) {
      keyRemovedErr = e;
    }
    assert.ok(keyRemovedErr);
    assert.equal(keyRemovedErr.errorCode, 'provider_not_configured');
    assert.equal(env.endpointARequests.length, 1, 'Must NOT retry after API key was removed');
  } finally {
    await env.close();
  }
});

test('F014-D1: web provenance matches body offsets (not TOC duplicates), rejects nonexistent sections/anchors cleanly, preserves cached focused fetches, handles unavailable bodies, and distinguishes historical vs live freshness', async () => {
  clearWebFetchCache();
  const sqliteHtml = `<!doctype html><html><head><title>SQLite WAL Mode</title><meta property="article:published_time" content="2024-05-01T00:00:00Z"></head><body>
    <h1>Write-Ahead Logging</h1>
    <div id="toc">
      <h2>Table of Contents</h2>
      <ul>
        <li><a href="#overview">1. Overview</a></li>
        <li><a href="#wal_mode">2. How WAL Works</a></li>
        <li><a href="#ckpt">3. Checkpointing</a></li>
        <li><a href="#limitations">4. Disadvantages</a></li>
      </ul>
      <h3>2. How WAL Works</h3>
      <h3>3. Checkpointing</h3>
    </div>
    <h2 id="overview">1. Overview</h2>
    <p>SQLite supports write-ahead logging for concurrent readers and a single writer. ${'Background context sentence about journal modes. '.repeat(20)}</p>
    <h2 id="wal_mode">2. How WAL Works</h2>
    <p>In WAL mode, changes are appended to a separate WAL file instead of overwriting the original database file directly. ${'Detailed WAL commit mechanics and shared memory index. '.repeat(25)}</p>
    <a name="ckpt"></a>
    <h2>3. Checkpointing</h2>
    <p>A checkpoint transfers transactions from the WAL file back into the main database file. By default SQLite runs an automatic PASSIVE checkpoint when the WAL reaches 1000 pages, controlled via PRAGMA wal_autocheckpoint. ${'Checkpoint starvation occurs when long-running read transactions pin older frames. '.repeat(25)}</p>
    <h2 id="limitations">4. Disadvantages</h2>
    <p>All processes using a WAL database must be on the same host computer; WAL does not work over a network filesystem. ${'Additional caveats about read-only media and shared memory files. '.repeat(20)}</p>
    <section id="section-15.5.22"><h4>15.5.22. 426 Upgrade Required</h4><p>The 426 (Upgrade Required) status code indicates that the server refuses to perform the request using the current protocol but might be willing to do so after the client upgrades to a different protocol.</p></section>
  </body></html>`;

  const webServer = http.createServer((req, res) => {
    if (req.url === '/wal.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(sqliteHtml);
    }
    if (req.url === '/missing.html') {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      return res.end('Not Found');
    }
    if (req.url === '/js-shell.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<html><body><div id="root"></div><noscript>Please enable JavaScript to continue.</noscript></body></html>');
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => webServer.listen(0, '127.0.0.1', r));
  const webBase = `http://127.0.0.1:${webServer.address().port}`;

  try {
    // 1. Find inside section 3 -> MUST report enclosing body section "3. Checkpointing" (anchor "ckpt"), NOT "4. Disadvantages"!
    const found = await fetchPublicUrl(`${webBase}/wal.html`, {
      find: 'PRAGMA wal_autocheckpoint',
      maxChars: 1200,
      allowLoopbackForTest: true,
    });
    assert.equal(found.ok, true);
    assert.equal(found.matched_section, '3. Checkpointing');
    assert.equal(found.matched_anchor, 'ckpt');
    assert.equal(found.anchor_verified, true);
    assert.ok(found.source_url.endsWith('#ckpt'));
    assert.equal(found.freshness.freshness_status, 'stale_dated');
    assert.match(found.freshness.freshness_note, /historical|dated|current live/i);

    // 2. Cached focused fetch by exact SQLite anchor #ckpt -> body offset (> 2000), NOT TOC duplicate (95)!
    const byAnchor = await fetchPublicUrl(`${webBase}/wal.html#ckpt`, {
      maxChars: 1200,
      allowLoopbackForTest: true,
    });
    assert.equal(byAnchor.ok, true);
    assert.equal(byAnchor.cache_hit, true);
    assert.equal(byAnchor.section_matched, true);
    assert.equal(byAnchor.anchor_verified, true);
    assert.equal(byAnchor.matched_section, '3. Checkpointing');
    assert.equal(byAnchor.matched_anchor, 'ckpt');
    assert.ok(byAnchor.returned_range.start_char > 1500, `Expected body offset > 1500, got ${byAnchor.returned_range.start_char}`);
    assert.ok(byAnchor.text.includes('PRAGMA wal_autocheckpoint'));

    // 3. Exact RFC anchor #section-15.5.22 on cached page
    const byRfc = await fetchPublicUrl(`${webBase}/wal.html#section-15.5.22`, {
      maxChars: 1200,
      allowLoopbackForTest: true,
    });
    assert.equal(byRfc.ok, true);
    assert.equal(byRfc.cache_hit, true);
    assert.equal(byRfc.section_matched, true);
    assert.equal(byRfc.anchor_verified, true);
    assert.equal(byRfc.matched_section, '15.5.22. 426 Upgrade Required');
    assert.equal(byRfc.matched_anchor, 'section-15.5.22');

    // 4. Nonexistent section (with partial token overlap "wal") -> MUST NOT falsely match!
    const badSec = await fetchPublicUrl(`${webBase}/wal.html`, {
      section: 'section-99.9 wal nonexistent',
      maxChars: 1200,
      allowLoopbackForTest: true,
    });
    assert.equal(badSec.ok, true);
    assert.equal(badSec.section_matched, false);
    assert.equal(badSec.anchor_verified, false);
    assert.equal(badSec.matched_section, null);
    assert.equal(badSec.matched_anchor, null);
    assert.equal(badSec.match_mode, 'section_not_found');

    // 5. Nonexistent URL #anchor -> MUST NOT present unverified anchor in source_url!
    const badAnchor = await fetchPublicUrl(`${webBase}/wal.html#does_not_exist`, {
      maxChars: 1200,
      allowLoopbackForTest: true,
    });
    assert.equal(badAnchor.ok, true);
    assert.equal(badAnchor.section_matched, false);
    assert.equal(badAnchor.anchor_verified, false);
    assert.equal(badAnchor.matched_section, null);
    assert.equal(badAnchor.matched_anchor, null);
    assert.equal(badAnchor.match_mode, 'anchor_not_found');
    assert.equal(badAnchor.source_url.includes('#does_not_exist'), false, 'Unverified anchor must not appear in source_url');

    // 6. Unavailable bodies (HTTP 404 & JS-only shell) -> usable_content=false, anchor_verified=false
    const miss404 = await fetchPublicUrl(`${webBase}/missing.html#ckpt`, { allowLoopbackForTest: true });
    assert.equal(miss404.ok, false);
    assert.equal(miss404.error_code, 'http_error');
    const jsShell = await fetchPublicUrl(`${webBase}/js-shell.html#ckpt`, { allowLoopbackForTest: true });
    assert.equal(jsShell.ok, false);
    assert.equal(jsShell.usable_content, false);
    assert.equal(jsShell.anchor_verified, false);
    assert.equal(jsShell.matched_anchor, null);

    // 7. Freshness notes distinguish retrieval vs factual correctness & historical vs current
    const freshNote = classifyContentFreshness({
      publishedAt: '2026-12-18T08:00:00Z',
      retrievedAt: '2026-12-18T09:00:00Z',
    });
    assert.equal(freshNote.freshness_status, 'fresh_dated');
    assert.match(freshNote.freshness_note, /factual correctness/i);
  } finally {
    webServer.close();
  }
});

test('F014-E1: denial is terminal with distinct denial metrics (not failure), Copy All stays intact, and system_info(self) accurately reports local SQLite persistence, egress, and workspace grant policy', async () => {
  const env = await createMockStack();
  try {
    const chat = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'DenialAndSelf', provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }),
      })
    ).data.chat;
    const targetFile = path.join(chat.workspace_root, 'deny_target.txt');
    fs.mkdirSync(chat.workspace_root, { recursive: true });
    fs.writeFileSync(targetFile, 'ORIGINAL_BYTES\n', 'utf8');

    let turn1Calls = 0;
    const seenToolResults = [];
    env.setOllamaHandler((req, res, bodyStr) => {
      turn1Calls += 1;
      const parsed = JSON.parse(bodyStr);
      const toolMsgs = (parsed.messages || []).filter((m) => m.role === 'tool');
      if (toolMsgs.length > 0) seenToolResults.push(...toolMsgs);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (turn1Calls === 1) {
        return res.end(
          `${JSON.stringify({
            model: 'local-test:latest',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ function: { name: 'fs_read', arguments: { path: 'deny_target.txt' } } }],
            },
            done: true,
            done_reason: 'stop',
          })}\n`,
        );
      }
      if (turn1Calls === 2) {
        return res.end(
          `${JSON.stringify({
            model: 'local-test:latest',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ function: { name: 'fs_write', arguments: { path: 'deny_target.txt', content: 'MUTATED', overwrite: true, require_approval: true } } }],
            },
            done: true,
            done_reason: 'stop',
          })}\n`,
        );
      }
      return res.end(
        `${JSON.stringify({
          model: 'local-test:latest',
          message: { role: 'assistant', content: 'Understood — the write was denied and deny_target.txt was not modified.' },
          done: true,
          done_reason: 'stop',
        })}\n`,
      );
    });

    await reqJson(env.url, `/api/chats/${chat.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Overwrite deny_target.txt with explicit approval.', mode: 'async' }),
    });
    const plan = await waitFor(async () => (await reqJson(env.url, `/api/chats/${chat.id}`)).data.pending_plans[0]);
    await reqJson(env.url, `/api/chats/${chat.id}/approvals/${plan.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'deny', mode: 'async' }),
    });
    const settledTurn = await waitFor(async () => {
      const t = (await reqJson(env.url, `/api/chats/${chat.id}`)).data.turns[0];
      return t?.status === 'completed' ? t : null;
    });

    // File completely untouched, replay 409, terminal denial guidance sent to model, denial distinguished from failure!
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'ORIGINAL_BYTES\n');
    const replay = await reqJson(env.url, `/api/chats/${chat.id}/approvals/${plan.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(replay.status, 409);
    assert.equal(settledTurn.disposition.execution_summary.outcome, 'action_denied');
    assert.equal(settledTurn.metrics.tool_calls_denied, 1);
    assert.equal(settledTurn.metrics.tool_calls_failed, 0, 'Intentional user denial must be distinct from runtime failure');
    assert.ok(seenToolResults.some((m) => String(m.content).includes('final for this plan')), 'Model must receive explicit terminal-denial guidance');

    // Copy All export preserves full denial receipt
    const exp = await reqJson(env.url, `/api/chats/${chat.id}/export`);
    assert.equal(exp.status, 200);
    assert.ok(exp.data.markdown.includes('denied_by_user'));
    assert.ok(exp.data.markdown.includes('action_denied'));

    // Self-awareness snapshot accurately discloses local SQLite persistence, egress boundaries, and workspace grant policy
    const selfRes = await reqJson(env.url, `/api/self-awareness?chat_id=${encodeURIComponent(chat.id)}`);
    assert.equal(selfRes.status, 200);
    const self = selfRes.data.self;
    assert.equal(self.storage.local_sqlite_persistence, true);
    assert.ok(self.storage.persists.includes('chat_transcripts'));
    assert.ok(self.storage.persists.includes('approval_and_lifecycle_events'));
    assert.equal(self.permissions.workspace_writes_default_policy, 'approval_required_by_default_unless_active_chat_workspace_grant');
    assert.equal(self.permissions.explicit_approval_overrides_workspace_grant, true);
    assert.ok(self.known_limitations.some((l) => l.includes('enabling web search/fetch') && l.includes('cloud endpoint')));
  } finally {
    await env.close();
  }
});
