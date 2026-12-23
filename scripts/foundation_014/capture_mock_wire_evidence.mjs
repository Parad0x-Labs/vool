#!/usr/bin/env node
/**
 * Captures redacted mock cloud wire evidence for Workstreams B & C on FOUNDATION-014
 * (synthetic canaries & fake credentials only; $0.00 paid cloud spend).
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const OUT_PATH = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-014/evidence/foundation_014/mock_cloud_wire_evidence.json`;

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
}

async function waitFor(fn, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timeout');
}

function sendOpenAiSse(res, content = 'OK') {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id: 'c', model: 'mock/cloud', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'c', model: 'mock/cloud', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 5 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const wireA = [];
const wireB = [];
let handlerA = null;

const srvA = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('utf8');
  if (req.url === '/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'mock/cloud', name: 'Mock Cloud', context_length: 64000, supported_parameters: ['tools'] }] }));
  }
  wireA.push({ host: 'mock-endpoint-A', auth_present: Boolean(req.headers.authorization), auth_redacted: 'Bearer [REDACTED_FAKE_KEY]', body: JSON.parse(body) });
  if (handlerA) return handlerA(req, res, body, wireA.length);
  return sendOpenAiSse(res, 'ok A');
});

const srvB = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('utf8');
  if (req.url === '/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'mock/cloud', name: 'Mock Cloud', context_length: 64000, supported_parameters: ['tools'] }] }));
  }
  wireB.push({ host: 'mock-endpoint-B', auth_present: Boolean(req.headers.authorization), auth_redacted: 'Bearer [REDACTED_FAKE_KEY]', body: JSON.parse(body) });
  return sendOpenAiSse(res, 'ok B');
});

await Promise.all([new Promise((r) => srvA.listen(0, '127.0.0.1', r)), new Promise((r) => srvB.listen(0, '127.0.0.1', r))]);
const urlA = `http://127.0.0.1:${srvA.address().port}`;
const urlB = `http://127.0.0.1:${srvB.address().port}`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f014-wire-'));
const secrets = new SecretStore({ mode: 'memory' });
secrets.setSecret('openrouter_api_key', 'sk-or-fake-wire-capture-only-0001');

const app = createGoblinServer({
  port: 0,
  profileDir: path.join(tmpDir, 'profile'),
  workspaceBase: path.join(tmpDir, 'workspace'),
  ollamaUrl: 'http://127.0.0.1:1',
  secretStore: secrets,
  labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
});
const { url } = await app.start();
app.openRouter.retryOptions.baseBackoffMs = 40;
app.openRouter.retryOptions.maxBackoffMs = 400;

try {
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: urlA }) });
  await reqJson(url, '/api/continuity/memory', {
    method: 'POST',
    body: JSON.stringify({ key: 'user_name', value: 'NORA_ORD_CANARY', category: 'core_preference', sensitivity: 'ordinary' }),
  });
  await reqJson(url, '/api/continuity/memory', {
    method: 'POST',
    body: JSON.stringify({ key: 'project_orbital', value: 'ORBITAL_L1\nORBITAL_L2 [note]', category: 'project', sensitivity: 'ordinary' }),
  });
  await reqJson(url, '/api/continuity/memory', {
    method: 'POST',
    body: JSON.stringify({ key: 'medical_note', value: 'SENSITIVE_CANARY_NEVER_CLOUD', category: 'user_fact', sensitivity: 'sensitive' }),
  });
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }) });

  const chatA = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'WireA', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }) })).data.chat;
  const chatB = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'WireB', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: false }) })).data.chat;

  let callsA = 0;
  handlerA = (req, res) => {
    callsA += 1;
    if (callsA === 1) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.18' });
      res.end(JSON.stringify({ error: 'rate limit' }));
      setTimeout(async () => {
        // Simultaneously revoke cloud consent AND switch settings openrouter_base_url to Endpoint B while Chat A sleeps in 429!
        await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
        await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: urlB }) });
        await reqJson(url, `/api/chats/${chatB.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'HOST_B_TURN', mode: 'async' }) });
      }, 30);
      return;
    }
    return sendOpenAiSse(res, 'Retried cleanly on A without revoked memory.');
  };

  await reqJson(url, `/api/chats/${chatA.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Summarize orbital project status for Host A.', mode: 'async' }),
  });
  await waitFor(async () => {
    const a = (await reqJson(url, `/api/chats/${chatA.id}`)).data.turns[0];
    const b = (await reqJson(url, `/api/chats/${chatB.id}`)).data.turns[0];
    return a?.status === 'completed' && b?.status === 'completed';
  });

  const a1 = JSON.stringify(wireA[0].body);
  const a2 = JSON.stringify(wireA[1].body);
  const b1 = JSON.stringify(wireB[0].body);
  assert.ok(a1.includes('NORA_ORD_CANARY') && a1.includes('ORBITAL_L1') && a1.includes('ORBITAL_L2 [note]'));
  assert.equal(a1.includes('SENSITIVE_CANARY_NEVER_CLOUD'), false);
  assert.equal(a2.includes('NORA_ORD_CANARY'), false);
  assert.equal(a2.includes('ORBITAL_L1'), false);
  assert.equal(a2.includes('ORBITAL_L2 [note]'), false);
  assert.equal(wireB.length, 1);
  assert.equal(b1.includes('Host A'), false);

  const evidence = {
    build: 'FOUNDATION-014 (0.17.0-goblin.017)',
    captured_at: new Date().toISOString(),
    cloud_spend_usd: 0,
    credentials: 'synthetic_memory_only_redacted',
    assertions: {
      attempt1_on_host_a_had_ordinary_t1_and_multiline_t2: true,
      attempt1_excluded_sensitive_canary: true,
      attempt2_after_429_revoke_stayed_pinned_on_host_a: wireA.length === 2,
      attempt2_stripped_revoked_t1_and_multiline_t2: true,
      host_b_received_zero_host_a_payloads: wireB.length === 1 && !b1.includes('Host A'),
    },
    redacted_wire_captures: {
      endpoint_a_attempt_1_before_revoke: {
        host: wireA[0].host,
        auth: wireA[0].auth_redacted,
        system_has_t1: wireA[0].body.messages[0].content.includes('NORA_ORD_CANARY'),
        user_msg_excerpt: wireA[0].body.messages[1].content,
      },
      endpoint_a_attempt_2_after_revoke_and_endpoint_change: {
        host: wireA[1].host,
        auth: wireA[1].auth_redacted,
        system_has_t1: wireA[1].body.messages[0].content.includes('NORA_ORD_CANARY'),
        user_msg_excerpt: wireA[1].body.messages[1].content,
      },
      endpoint_b_concurrent_chat: {
        host: wireB[0].host,
        auth: wireB[0].auth_redacted,
        messages: wireB[0].body.messages,
      },
    },
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await app.stop();
  srvA.close();
  srvB.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
