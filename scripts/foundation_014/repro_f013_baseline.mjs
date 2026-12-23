#!/usr/bin/env node
/**
 * Reproduces Workstreams B, C, D, and E against the UNTOUCHED FOUNDATION-013 baseline
 * BEFORE any F014 runtime edits are made. Uses synthetic mock servers & fake credentials only ($0.00 spend).
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { OpenRouterClient } from '../../src/openrouter.mjs';
import { extractReadableHtml, selectDocumentExcerpt } from '../../src/web.mjs';
import { buildSelfAwarenessSnapshot } from '../../src/system_info.mjs';

const EVIDENCE_OUT = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-014/evidence/foundation_014/repro_f013_baseline.json`;

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 25, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout waiting for ${label}`);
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
      usage: { prompt_tokens: 40, completion_tokens: 8 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

const report = {
  baseline_commit: 'd71d6bade4c4ea4587f1c98b00281b6f8ccc1c3a',
  reproduced_at: new Date().toISOString(),
  cloud_spend_usd: 0,
  findings: {},
};

// ---- Mock Ollama & Mock Cloud Endpoint A & Endpoint B ----
let ollamaHandler = null;
const ollamaServer = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyStr = Buffer.concat(chunks).toString('utf8');
  if (req.url === '/api/tags') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ models: [{ name: 'local-test:latest', digest: 'sha256:local1', size: 1000 }] }));
  }
  if (req.url === '/api/show') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
  }
  if (ollamaHandler) return ollamaHandler(req, res, bodyStr);
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  res.end(`${JSON.stringify({ model: 'local-test:latest', message: { role: 'assistant', content: 'local ok' }, done: true, done_reason: 'stop' })}\n`);
});

const endpointARequests = [];
const endpointBRequests = [];
let endpointAHandler = null;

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
  return sendOpenAiSse(res, { content: 'cloud B ok' });
});

await Promise.all([
  new Promise((r) => ollamaServer.listen(0, '127.0.0.1', r)),
  new Promise((r) => endpointAServer.listen(0, '127.0.0.1', r)),
  new Promise((r) => endpointBServer.listen(0, '127.0.0.1', r)),
]);
const ollamaUrl = `http://127.0.0.1:${ollamaServer.address().port}`;
const endpointAUrl = `http://127.0.0.1:${endpointAServer.address().port}`;
const endpointBUrl = `http://127.0.0.1:${endpointBServer.address().port}`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f014-repro-'));
const secrets = new SecretStore({ mode: 'memory' });
secrets.setSecret('openrouter_api_key', 'sk-or-fake-synthetic-canary-key-0001');

// NOTE: Do NOT set openRouterBaseUrl override on createGoblinServer so settings.openrouter_base_url controls routing
const app = createGoblinServer({
  port: 0,
  profileDir: path.join(tmpDir, 'profile'),
  workspaceBase: path.join(tmpDir, 'workspace'),
  ollamaUrl,
  secretStore: secrets,
  labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
});
const { url } = await app.start();

try {
  // Configure mock Endpoint A via settings (matching real user behavior!)
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: endpointAUrl }) });
  app.openRouter.retryOptions.baseBackoffMs = 50;
  app.openRouter.retryOptions.maxBackoffMs = 300;

  // Seed ordinary Tier-1, ordinary multiline Tier-2, and sensitive memory
  const T1_CANARY = 'NORA_TIER1_ORD_311';
  const T2_CANARY_LINE1 = 'ORBITAL_MULTILINE_LINE1_512';
  const T2_CANARY_LINE2 = 'ORBITAL_MULTILINE_LINE2_513';
  const SENS_CANARY = 'PRIVATE_CLINIC_SENS_999';

  await reqJson(url, '/api/continuity/memory', {
    method: 'POST',
    body: JSON.stringify({ key: 'user_name', value: T1_CANARY, category: 'core_preference', sensitivity: 'ordinary' }),
  });
  await reqJson(url, '/api/continuity/memory', {
    method: 'POST',
    body: JSON.stringify({
      key: 'project_orbital',
      value: `${T2_CANARY_LINE1}\n${T2_CANARY_LINE2}`,
      category: 'project',
      sensitivity: 'ordinary',
    }),
  });
  await reqJson(url, '/api/continuity/memory', {
    method: 'POST',
    body: JSON.stringify({ key: 'medical_note', value: SENS_CANARY, category: 'user_fact', sensitivity: 'sensitive' }),
  });

  // -------------------------------------------------------------------------
  // WORKSTREAM B1: Parked approval resume — revoke while parked -> check Tier-1 & Tier-2 wire
  // -------------------------------------------------------------------------
  await reqJson(url, '/api/continuity/cloud-consent', {
    method: 'POST',
    body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
  });
  const chatB1 = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'ReproB1', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
    })
  ).data.chat;
  endpointARequests.length = 0;
  let b1Call = 0;
  endpointAHandler = (req, res) => {
    b1Call += 1;
    if (b1Call === 1) {
      return sendOpenAiSse(res, {
        content: '',
        toolCalls: [{ id: 'c_b1', name: 'fs_write', arguments: { path: 'b1.txt', content: 'hi', mode: 'create' } }],
      });
    }
    return sendOpenAiSse(res, { content: 'Done B1' });
  };

  await reqJson(url, `/api/chats/${chatB1.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Update my orbital project file b1.txt now.', mode: 'async' }),
  });
  const b1Parked = await waitFor(async () => {
    const s = (await reqJson(url, `/api/chats/${chatB1.id}`)).data;
    return s.pending_plans.length > 0 ? s.pending_plans[0] : null;
  }, { label: 'B1 parked' });

  const b1BeforeRevokeWire = endpointARequests[0]?.body || '';
  // Revoke consent while parked!
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
  await reqJson(url, `/api/chats/${chatB1.id}/approvals/${b1Parked.id}`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'allow_once', mode: 'async' }),
  });
  await waitFor(async () => (await reqJson(url, `/api/chats/${chatB1.id}`)).data.turns[0]?.status === 'completed', { label: 'B1 done' });
  const b1AfterRevokeWire = endpointARequests[1]?.body || '';

  report.findings.B1_parked_approval_resume_revocation = {
    positive_control_t1_before_revoke: b1BeforeRevokeWire.includes(T1_CANARY),
    positive_control_t2_before_revoke: b1BeforeRevokeWire.includes(T2_CANARY_LINE1) && b1BeforeRevokeWire.includes(T2_CANARY_LINE2),
    sensitive_excluded_before_revoke: !b1BeforeRevokeWire.includes(SENS_CANARY),
    defect_t1_leaked_after_revoke: b1AfterRevokeWire.includes(T1_CANARY),
    defect_t2_line1_leaked_after_revoke: b1AfterRevokeWire.includes(T2_CANARY_LINE1),
    defect_t2_line2_leaked_after_revoke: b1AfterRevokeWire.includes(T2_CANARY_LINE2),
  };

  // -------------------------------------------------------------------------
  // WORKSTREAM B2: In-flight tool continuation — revoke between tool round 1 and round 2
  // -------------------------------------------------------------------------
  await reqJson(url, '/api/continuity/cloud-consent', {
    method: 'POST',
    body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
  });
  const chatB2 = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'ReproB2', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
    })
  ).data.chat;
  endpointARequests.length = 0;
  let b2Call = 0;
  endpointAHandler = async (req, res) => {
    b2Call += 1;
    if (b2Call === 1) {
      // Revoke consent right as round 1 returns a read-only tool call (before round 2 continuation!)
      app.db.updateSettings({ cloud_memory_policy: 'exclude_all' });
      return sendOpenAiSse(res, {
        content: '',
        toolCalls: [{ id: 'c_b2', name: 'fs_list', arguments: { path: '.' } }],
      });
    }
    return sendOpenAiSse(res, { content: 'Done B2' });
  };
  await reqJson(url, `/api/chats/${chatB2.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Inspect orbital project workspace files.', mode: 'async' }),
  });
  await waitFor(async () => (await reqJson(url, `/api/chats/${chatB2.id}`)).data.turns[0]?.status === 'completed', { label: 'B2 done' });
  const b2Round2Wire = endpointARequests[1]?.body || '';
  report.findings.B2_inflight_tool_continuation_revocation = {
    defect_t1_leaked_round2_after_revoke: b2Round2Wire.includes(T1_CANARY),
    defect_t2_leaked_round2_after_revoke: b2Round2Wire.includes(T2_CANARY_LINE1) || b2Round2Wire.includes(T2_CANARY_LINE2),
  };

  // -------------------------------------------------------------------------
  // WORKSTREAM B3: 429 backoff retransmission — revoke DURING 429 backoff sleep!
  // -------------------------------------------------------------------------
  await reqJson(url, '/api/continuity/cloud-consent', {
    method: 'POST',
    body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
  });
  const chatB3 = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'ReproB3', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
    })
  ).data.chat;
  endpointARequests.length = 0;
  let b3Call = 0;
  endpointAHandler = async (req, res) => {
    b3Call += 1;
    if (b3Call === 1) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.2' });
      res.end(JSON.stringify({ error: 'rate limited' }));
      // Revoke cloud consent while client is sleeping in 429 backoff!
      setTimeout(() => {
        app.db.updateSettings({ cloud_memory_policy: 'exclude_all' });
      }, 30);
      return;
    }
    return sendOpenAiSse(res, { content: 'Done B3 after 429' });
  };
  await reqJson(url, `/api/chats/${chatB3.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Summarize orbital project status.', mode: 'async' }),
  });
  await waitFor(async () => (await reqJson(url, `/api/chats/${chatB3.id}`)).data.turns[0]?.status === 'completed', { label: 'B3 done' });
  const b3RetryWire = endpointARequests[1]?.body || '';
  report.findings.B3_429_backoff_revocation = {
    attempt1_had_t1: (endpointARequests[0]?.body || '').includes(T1_CANARY),
    attempt1_had_t2: (endpointARequests[0]?.body || '').includes(T2_CANARY_LINE1),
    defect_retry_leaked_t1_after_revoke: b3RetryWire.includes(T1_CANARY),
    defect_retry_leaked_t2_after_revoke: b3RetryWire.includes(T2_CANARY_LINE1) || b3RetryWire.includes(T2_CANARY_LINE2),
  };

  // -------------------------------------------------------------------------
  // WORKSTREAM B4: Provider switch local -> cloud in same existing chat (prior memory_recall observation)
  // -------------------------------------------------------------------------
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
  const chatB4 = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'ReproB4', provider: 'ollama', selected_model: 'local-test:latest', tools_enabled: true }),
    })
  ).data.chat;
  let b4OllamaCalls = 0;
  ollamaHandler = (req, res) => {
    b4OllamaCalls += 1;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    if (b4OllamaCalls === 1) {
      return res.end(
        `${JSON.stringify({
          model: 'local-test:latest',
          message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'memory_recall', arguments: { query: 'orbital' } } }] },
          done: true,
          done_reason: 'stop',
        })}\n`,
      );
    }
    return res.end(`${JSON.stringify({ model: 'local-test:latest', message: { role: 'assistant', content: 'Checked local profile.' }, done: true, done_reason: 'stop' })}\n`);
  };
  await reqJson(url, `/api/chats/${chatB4.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Check my local notes.', mode: 'async' }),
  });
  await waitFor(async () => (await reqJson(url, `/api/chats/${chatB4.id}`)).data.turns[0]?.status === 'completed', { label: 'B4 local turn done' });

  // Switch SAME chat to cloud OpenRouter under exclude_all!
  await reqJson(url, `/api/chats/${chatB4.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud' }),
  });
  endpointARequests.length = 0;
  endpointAHandler = (req, res) => sendOpenAiSse(res, { content: 'Cloud follow-up ok' });
  await reqJson(url, `/api/chats/${chatB4.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Now answer a general question.', mode: 'async' }),
  });
  await waitFor(async () => (await reqJson(url, `/api/chats/${chatB4.id}`)).data.turns[1]?.status === 'completed', { label: 'B4 cloud turn done' });
  const b4CloudWire = endpointARequests[0]?.body || '';
  // Also test short-entry memory_recall (<=420 chars) where wire_tool_history is replayed verbatim AND compactObservationForHistory key/count leak
  report.findings.B4_local_to_cloud_prior_memory_tool_obs = {
    defect_prior_memory_tool_obs_values_leaked_to_cloud:
      b4CloudWire.includes(T2_CANARY_LINE1) || b4CloudWire.includes(T1_CANARY) || b4CloudWire.includes(SENS_CANARY),
    defect_prior_memory_tool_obs_count_or_keys_leaked_to_cloud:
      b4CloudWire.includes('entries_count') || b4CloudWire.includes('memory_recall'),
    wire_excerpt_tool_role: JSON.parse(b4CloudWire).messages?.filter((m) => m.role === 'tool').map((m) => m.content) || [],
  };

  // -------------------------------------------------------------------------
  // WORKSTREAM B5: Malformed cloud-consent API validation
  // -------------------------------------------------------------------------
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
  const bogusAction = await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'bogus_typo' }) });
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
  const negTtl = await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: -500 }) });
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
  const badDate = await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', expires_at: 'not-a-date' }) });
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
  const implicitIndef = await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant' }) });

  report.findings.B5_malformed_consent_validation = {
    bogus_action_status: bogusAction.status,
    bogus_action_silently_granted: bogusAction.data?.policies?.cloud_memory_policy === 'ordinary_only',
    neg_ttl_status: negTtl.status,
    neg_ttl_silently_granted_indefinite: negTtl.data?.policies?.cloud_memory_policy === 'ordinary_only' && negTtl.data?.policies?.cloud_memory_consent_expires_at === null,
    bad_date_status: badDate.status,
    bad_date_silently_granted_indefinite: badDate.data?.policies?.cloud_memory_policy === 'ordinary_only' && badDate.data?.policies?.cloud_memory_consent_expires_at === null,
    implicit_indefinite_status: implicitIndef.status,
    implicit_indefinite_granted: implicitIndef.data?.policies?.cloud_memory_policy === 'ordinary_only' && implicitIndef.data?.policies?.cloud_memory_consent_expires_at === null,
  };
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });

  // -------------------------------------------------------------------------
  // WORKSTREAM C1: Mutable this.baseUrl leaks held 429 retry from Endpoint A to Endpoint B!
  // -------------------------------------------------------------------------
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: endpointAUrl }) });
  const chatC1A = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'ReproC1A', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: false }),
    })
  ).data.chat;
  const chatC1B = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'ReproC1B', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: false }),
    })
  ).data.chat;

  endpointARequests.length = 0;
  endpointBRequests.length = 0;
  let c1HitA = 0;
  endpointAHandler = (req, res) => {
    c1HitA += 1;
    if (c1HitA === 1) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.25' });
      res.end(JSON.stringify({ error: '429 on A' }));
      // While Chat C1A sleeps in 429 backoff, user changes openrouter_base_url to B and dispatches Chat C1B!
      setTimeout(async () => {
        await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: endpointBUrl }) });
        await reqJson(url, `/api/chats/${chatC1B.id}/messages`, {
          method: 'POST',
          body: JSON.stringify({ text: 'PAYLOAD_FOR_ENDPOINT_B_ONLY', mode: 'async' }),
        });
      }, 40);
      return;
    }
    return sendOpenAiSse(res, { content: 'A retry ok' });
  };

  await reqJson(url, `/api/chats/${chatC1A.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'SECRET_PAYLOAD_INTENDED_ONLY_FOR_ENDPOINT_A', mode: 'async' }),
  });
  await waitFor(async () => {
    const a = (await reqJson(url, `/api/chats/${chatC1A.id}`)).data.turns[0];
    const b = (await reqJson(url, `/api/chats/${chatC1B.id}`)).data.turns[0];
    return a && ['completed', 'failed', 'cancelled'].includes(a.status) && b && ['completed', 'failed', 'cancelled'].includes(b.status);
  }, { label: 'C1A & C1B settled' });

  const endpointBReceivedAPayload = endpointBRequests.some((r) => r.body.includes('SECRET_PAYLOAD_INTENDED_ONLY_FOR_ENDPOINT_A'));
  report.findings.C1_mutable_baseUrl_cross_endpoint_leak = {
    endpoint_a_request_count: endpointARequests.length,
    endpoint_b_request_count: endpointBRequests.length,
    defect_endpoint_a_payload_leaked_to_endpoint_b: endpointBReceivedAPayload,
  };

  // -------------------------------------------------------------------------
  // WORKSTREAM C2: Long Retry-After clamped down & retried EARLY instead of terminating honestly!
  // -------------------------------------------------------------------------
  const c2Client = new OpenRouterClient({
    baseUrl: endpointAUrl,
    secretStore: secrets,
    retryOptions: { maxRetries: 2, baseBackoffMs: 50, maxBackoffMs: 120 },
  });
  endpointARequests.length = 0;
  endpointAHandler = (req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
    res.end(JSON.stringify({ error: 'wait 60s' }));
  };
  const c2Start = Date.now();
  let c2Err = null;
  try {
    await c2Client.streamChat({ model: 'mock/cloud', messages: [{ role: 'user', content: 'hi' }] });
  } catch (e) {
    c2Err = e.message;
  }
  const c2Elapsed = Date.now() - c2Start;
  report.findings.C2_long_retry_after_early_retry = {
    retry_after_header_sec: 60,
    max_backoff_ms: 120,
    attempts_made: endpointARequests.length,
    elapsed_ms: c2Elapsed,
    defect_retried_early_violating_retry_after: endpointARequests.length > 1 && c2Elapsed < 5000,
    error: c2Err,
  };

  // -------------------------------------------------------------------------
  // WORKSTREAM D: Web provenance — SQLite duplicate TOC headings, body offsets, nonexistent fuzzy match
  // -------------------------------------------------------------------------
  const sqliteStyleHtml = `<!doctype html><html><head><title>SQLite WAL Mode</title></head><body>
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
  </body></html>`;

  const parsedDoc = extractReadableHtml(sqliteStyleHtml, 'https://sqlite.org/wal.html');
  const findCkpt = selectDocumentExcerpt(parsedDoc, { find: 'PRAGMA wal_autocheckpoint', maxChars: 1200 });
  const secCkpt = selectDocumentExcerpt(parsedDoc, { anchor: 'ckpt', maxChars: 1200 });
  const secNonExistent = selectDocumentExcerpt(parsedDoc, { section: 'section-99.9 wal nonexistent', maxChars: 1200 });
  const firstHeadingPosInText = parsedDoc.text.indexOf('3. Checkpointing');
  const lastHeadingPosInText = parsedDoc.text.lastIndexOf('3. Checkpointing');

  report.findings.D_web_provenance = {
    first_3_checkpointing_offset: firstHeadingPosInText,
    body_3_checkpointing_offset: lastHeadingPosInText,
    find_ckpt_matched_section: findCkpt.matched_section,
    find_ckpt_matched_anchor: findCkpt.matched_anchor,
    sec_ckpt_matched_section: secCkpt.matched_section,
    sec_ckpt_returned_start_char: secCkpt.returned_range?.start_char,
    defect_sec_ckpt_offset_points_to_toc_duplicate:
      secCkpt.returned_range?.start_char === firstHeadingPosInText && firstHeadingPosInText !== lastHeadingPosInText,
    nonexistent_section_match_mode: secNonExistent.match_mode,
    defect_nonexistent_falsely_matched: Boolean(secNonExistent.section_matched),
    nonexistent_matched_section: secNonExistent.matched_section,
  };

  // -------------------------------------------------------------------------
  // WORKSTREAM E: Denial message & self-awareness snapshot audit
  // -------------------------------------------------------------------------
  const selfSnap = buildSelfAwarenessSnapshot({ config: app.config, selfContext: { settings: app.db.getSettings() } });
  report.findings.E_self_awareness_and_denial = {
    self_permissions_has_write_default_clarification: Boolean(selfSnap.permissions?.workspace_writes_default_policy),
    self_has_local_storage_disclosure: Boolean(selfSnap.storage),
    self_known_limitations_count: selfSnap.known_limitations.length,
  };

  fs.writeFileSync(EVIDENCE_OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await app.stop();
  ollamaServer.close();
  endpointAServer.close();
  endpointBServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
