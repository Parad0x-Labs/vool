#!/usr/bin/env node
/**
 * Reproduces R1 (internal memory_recall argument egress on cloud wire) and
 * R2 (ambiguous generic PATCH /api/settings consent transitions) on UNTOUCHED
 * frozen FOUNDATION-014 code (68d1d9d8ad5047c920aac3ca1502b6e247b995ca) BEFORE any edits.
 * Synthetic mock endpoints & fake credentials only ($0.00 spend).
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const OUT_PATH =
  `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-014-CLOSURE/evidence/foundation_014_closure/repro_f014_r1_r2.json`;

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
}

async function waitFor(fn, timeoutMs = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timeout waiting for condition');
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
      usage: { prompt_tokens: 30, completion_tokens: 6 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

let ollamaHandler = null;
const cloudWires = [];
let cloudHandler = null;

const ollamaSrv = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('utf8');
  if (req.url === '/api/tags') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ models: [{ name: 'local-mock:latest', digest: 'sha256:l1', size: 100 }] }));
  }
  if (req.url === '/api/show') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
  }
  if (ollamaHandler) return ollamaHandler(req, res, body);
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  res.end(`${JSON.stringify({ model: 'local-mock:latest', message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' })}\n`);
});

const cloudSrv = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('utf8');
  if (req.url === '/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'mock/cloud', name: 'Mock Cloud', context_length: 64000, supported_parameters: ['tools'] }] }));
  }
  cloudWires.push(body);
  if (cloudHandler) return cloudHandler(req, res, body, cloudWires.length);
  return sendOpenAiSse(res, { content: 'cloud ok' });
});

await Promise.all([new Promise((r) => ollamaSrv.listen(0, '127.0.0.1', r)), new Promise((r) => cloudSrv.listen(0, '127.0.0.1', r))]);
const ollamaUrl = `http://127.0.0.1:${ollamaSrv.address().port}`;
const cloudUrl = `http://127.0.0.1:${cloudSrv.address().port}`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f014c-repro-'));
const secrets = new SecretStore({ mode: 'memory' });
secrets.setSecret('openrouter_api_key', 'sk-or-fake-repro-closure-0001');

const app = createGoblinServer({
  port: 0,
  profileDir: path.join(tmpDir, 'profile'),
  workspaceBase: path.join(tmpDir, 'workspace'),
  ollamaUrl,
  secretStore: secrets,
  labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
});
const { url } = await app.start();

const report = {
  baseline_commit: '68d1d9d8ad5047c920aac3ca1502b6e247b995ca',
  reproduced_at: new Date().toISOString(),
  cloud_spend_usd: 0,
  R1_memory_recall_argument_egress: {},
  R2_ambiguous_generic_settings_consent: {},
};

try {
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: cloudUrl }) });
  app.openRouter.retryOptions.baseBackoffMs = 40;
  app.openRouter.retryOptions.maxBackoffMs = 300;

  const PRIVATE_CANARY_LOCAL = 'PRIVATE_LOCAL_QUERY_CANARY_771';
  const PRIVATE_CANARY_LOCAL_SHORT = 'PRIVATE_LOCAL_SHORT_QUERY_774';
  const PRIVATE_CANARY_INFLIGHT = 'PRIVATE_INFLIGHT_QUERY_CANARY_772';
  const PRIVATE_CANARY_FASTPATH = 'PRIVATE_FASTPATH_QUERY_CANARY_773';

  // Seed private memory (local only)
  await reqJson(url, '/api/continuity/memory', {
    method: 'POST',
    body: JSON.stringify({ key: 'user_name', value: PRIVATE_CANARY_LOCAL, category: 'core_preference', sensitivity: 'ordinary' }),
  });

  // --- R1a: Local turn emits memory_recall({ query: PRIVATE_CANARY_LOCAL_SHORT }) with compact <=420 char obs (saved to wire_tool_history!) -> switch SAME chat to cloud exclude_all ---
  const chatR1a = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'ReproR1a', provider: 'ollama', selected_model: 'local-mock:latest', tools_enabled: true }),
    })
  ).data.chat;
  let locStep = 0;
  ollamaHandler = (req, res, bodyStr) => {
    locStep += 1;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    if (locStep === 1) {
      // Model echoes private canary from locally injected memory into memory_recall query!
      // Compact 0-match recall result is <=420 chars so buildImmutableWireToolHistory persists exact wire_tool_history!
      return res.end(
        `${JSON.stringify({
          model: 'local-mock:latest',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ function: { name: 'memory_recall', arguments: { query: PRIVATE_CANARY_LOCAL_SHORT } } }],
          },
          done: true,
          done_reason: 'stop',
        })}\n`,
      );
    }
    return res.end(
      `${JSON.stringify({
        model: 'local-mock:latest',
        message: { role: 'assistant', content: 'Checked your saved profile.' },
        done: true,
        done_reason: 'stop',
      })}\n`,
    );
  };
  await reqJson(url, `/api/chats/${chatR1a.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Check my saved notes please.', mode: 'async' }),
  });
  await waitFor(async () => (await reqJson(url, `/api/chats/${chatR1a.id}`)).data.turns[0]?.status === 'completed');

  // Switch SAME chat to cloud exclude_all and send neutral follow-up!
  await reqJson(url, `/api/chats/${chatR1a.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud' }),
  });
  cloudWires.length = 0;
  cloudHandler = (req, res) => sendOpenAiSse(res, { content: 'Cloud reply' });
  await reqJson(url, `/api/chats/${chatR1a.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Now explain HTTP 200 briefly.', mode: 'async' }),
  });
  await waitFor(async () => (await reqJson(url, `/api/chats/${chatR1a.id}`)).data.turns[1]?.status === 'completed');
  const wireR1a = cloudWires[0] || '';
  const wireR1aMsgs = JSON.parse(wireR1a).messages || [];
  report.R1_memory_recall_argument_egress.local_to_cloud_switch_wire_tool_history = {
    defect_private_query_leaked_in_tool_args: wireR1a.includes(PRIVATE_CANARY_LOCAL_SHORT),
    tool_call_messages_on_wire: wireR1aMsgs.filter((m) => m.tool_calls || m.role === 'tool'),
  };

  // --- R1b: Cloud ordinary_only -> memory_recall(PRIVATE_CANARY_INFLIGHT) + fs_write parked -> revoke while parked -> resume ---
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }) });
  const chatR1b = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'ReproR1b', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
    })
  ).data.chat;
  cloudWires.length = 0;
  let r1bCall = 0;
  cloudHandler = (req, res) => {
    r1bCall += 1;
    if (r1bCall === 1) {
      return sendOpenAiSse(res, {
        content: '',
        toolCalls: [
          { id: 'c_mem', name: 'memory_recall', arguments: { query: PRIVATE_CANARY_INFLIGHT } },
          { id: 'c_wr', name: 'fs_write', arguments: { path: 'r1b.txt', content: 'ok', require_approval: true } },
        ],
      });
    }
    return sendOpenAiSse(res, { content: 'Done R1b' });
  };
  await reqJson(url, `/api/chats/${chatR1b.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Check profile and write r1b.txt with approval.', mode: 'async' }),
  });
  const planR1b = await waitFor(async () => (await reqJson(url, `/api/chats/${chatR1b.id}`)).data.pending_plans[0]);
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
  await reqJson(url, `/api/chats/${chatR1b.id}/approvals/${planR1b.id}`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'allow_once', mode: 'async' }),
  });
  await waitFor(async () => (await reqJson(url, `/api/chats/${chatR1b.id}`)).data.turns[0]?.status === 'completed');
  const wireR1bResume = cloudWires[1] || '';
  report.R1_memory_recall_argument_egress.parked_resume_after_revoke = {
    defect_private_query_leaked_on_resume: wireR1bResume.includes(PRIVATE_CANARY_INFLIGHT),
  };

  // --- R1c: already-withheld fast path under exclude_all when model emits memory_recall({ query: PRIVATE_CANARY_FASTPATH }) ---
  const chatR1c = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'ReproR1c', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
    })
  ).data.chat;
  cloudWires.length = 0;
  let r1cCall = 0;
  cloudHandler = (req, res) => {
    r1cCall += 1;
    if (r1cCall === 1) {
      return sendOpenAiSse(res, {
        content: '',
        toolCalls: [{ id: 'c_fp', name: 'memory_recall', arguments: { query: PRIVATE_CANARY_FASTPATH } }],
      });
    }
    return sendOpenAiSse(res, { content: 'Done R1c' });
  };
  await reqJson(url, `/api/chats/${chatR1c.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Check profile.', mode: 'async' }),
  });
  await waitFor(async () => (await reqJson(url, `/api/chats/${chatR1c.id}`)).data.turns[0]?.status === 'completed');
  const wireR1cRound2 = cloudWires[1] || '';
  report.R1_memory_recall_argument_egress.already_withheld_fast_path = {
    defect_query_retained_in_already_withheld_tool_call_args: wireR1cRound2.includes(PRIVATE_CANARY_FASTPATH),
  };

  // --- R2: Ambiguous generic PATCH /api/settings consent transitions ---
  // R2a: bounded ordinary_only -> PATCH expires_at: null / ""
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 120_000 }) });
  const beforeNull = (await reqJson(url, '/api/settings')).data.settings;
  const patchNull = await reqJson(url, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ cloud_memory_consent_expires_at: null }),
  });
  const afterNull = (await reqJson(url, '/api/settings')).data.settings;

  // Reset to bounded, test empty string ""
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 120_000 }) });
  const patchEmpty = await reqJson(url, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ cloud_memory_consent_expires_at: '' }),
  });
  const afterEmpty = (await reqJson(url, '/api/settings')).data.settings;

  // R2b: exclude_all -> PATCH cloud_memory_policy: 'ordinary_only' WITHOUT duration
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
  const patchGrantNoDur = await reqJson(url, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ cloud_memory_policy: 'ordinary_only' }),
  });
  const afterGrantNoDur = (await reqJson(url, '/api/settings')).data.settings;

  // R2c: Malformed mixed patch (unrelated temperature + ambiguous null expiry on bounded ordinary_only)
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ temperature: 0.7 }) });
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 120_000 }) });
  const patchMixed = await reqJson(url, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ temperature: 0.15, cloud_memory_consent_expires_at: null }),
  });
  const afterMixed = (await reqJson(url, '/api/settings')).data.settings;

  report.R2_ambiguous_generic_settings_consent = {
    bounded_to_null_status: patchNull.status,
    defect_bounded_silently_became_indefinite_on_null:
      beforeNull.cloud_memory_consent_expires_at !== null &&
      afterNull.cloud_memory_policy === 'ordinary_only' &&
      afterNull.cloud_memory_consent_expires_at === null,
    bounded_to_empty_status: patchEmpty.status,
    defect_bounded_silently_became_indefinite_on_empty:
      afterEmpty.cloud_memory_policy === 'ordinary_only' && afterEmpty.cloud_memory_consent_expires_at === null,
    exclude_to_ordinary_no_duration_status: patchGrantNoDur.status,
    defect_exclude_silently_granted_indefinite_via_settings:
      afterGrantNoDur.cloud_memory_policy === 'ordinary_only' && afterGrantNoDur.cloud_memory_consent_expires_at === null,
    mixed_patch_status: patchMixed.status,
    defect_mixed_patch_mutated_temperature_and_consent:
      afterMixed.temperature === 0.15 && afterMixed.cloud_memory_consent_expires_at === null,
  };

  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await app.stop();
  ollamaSrv.close();
  cloudSrv.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
