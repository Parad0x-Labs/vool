import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const BEFORE_PATH = path.resolve('evidence/foundation_014_closure/repro_f014_r1_r2.json');
const OUT_PATH = path.resolve('evidence/foundation_014_closure/mock_cloud_wire_closure_evidence.json');

const PRIVATE_CANARY_LOCAL_SHORT = 'PRIVATE_LOCAL_SHORT_QUERY_774';
const PRIVATE_CANARY_INFLIGHT = 'PRIVATE_INFLIGHT_RECALL_QUERY_885';
const PRIVATE_CANARY_FASTPATH = 'PRIVATE_FASTPATH_RECALL_QUERY_996';
const FAKE_CRED = 'test-fake-wire-evidence-cred-0001';

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
}

async function waitFor(fn, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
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
      usage: { prompt_tokens: 40, completion_tokens: 10 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

let ollamaHandler = null;
let cloudHandler = null;
const cloudWires = [];

const ollamaSrv = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyStr = Buffer.concat(chunks).toString('utf8');
  if (req.url === '/api/tags') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ models: [{ name: 'local-mock:latest', digest: 'sha256:loc', size: 100 }] }));
  }
  if (req.url === '/api/show') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
  }
  if (ollamaHandler) return ollamaHandler(req, res, bodyStr);
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  res.end(`${JSON.stringify({ model: 'local-mock:latest', message: { role: 'assistant', content: 'local ok' }, done: true, done_reason: 'stop' })}\n`);
});

const cloudSrv = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyStr = Buffer.concat(chunks).toString('utf8');
  if (req.url === '/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'mock/cloud', name: 'Mock Cloud', context_length: 64000, supported_parameters: ['tools'] }] }));
  }
  cloudWires.push(bodyStr);
  if (cloudHandler) return cloudHandler(req, res, bodyStr);
  return sendOpenAiSse(res, { content: 'cloud ok' });
});

await Promise.all([
  new Promise((r) => ollamaSrv.listen(0, '127.0.0.1', r)),
  new Promise((r) => cloudSrv.listen(0, '127.0.0.1', r)),
]);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f014c-wire-'));
const secrets = new SecretStore({ mode: 'memory' });
secrets.setSecret('openrouter_api_key', FAKE_CRED);

const app = createGoblinServer({
  port: 0,
  profileDir: path.join(tmpDir, 'profile'),
  workspaceBase: path.join(tmpDir, 'workspace'),
  ollamaUrl: `http://127.0.0.1:${ollamaSrv.address().port}`,
  secretStore: secrets,
  labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
});

try {
  const { url } = await app.start();
  await reqJson(url, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ openrouter_base_url: `http://127.0.0.1:${cloudSrv.address().port}` }),
  });

  app.continuity.saveExplicitFromUi({
    ownerId: app.config.ownerId,
    key: 'project_secret_note',
    value: 'SYNTHETIC_LOCAL_PROJECT_CANARY_551',
    category: 'project',
  });

  const before = JSON.parse(fs.readFileSync(BEFORE_PATH, 'utf8'));
  const after = {
    captured_at: new Date().toISOString(),
    target: 'FOUNDATION-014-CLOSURE (repaired 0.18.0-goblin.018)',
    R1_memory_recall_argument_egress: {},
    R2_ambiguous_generic_settings_consent: {},
  };

  // --- R1a ---
  const chatR1a = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'AfterR1a', provider: 'ollama', selected_model: 'local-mock:latest', tools_enabled: true }),
    })
  ).data.chat;
  let locStep = 0;
  ollamaHandler = (req, res) => {
    locStep += 1;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    if (locStep === 1) {
      return res.end(
        `${JSON.stringify({
          model: 'local-mock:latest',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'call_r1a_mem', function: { name: 'memory_recall', arguments: { query: PRIVATE_CANARY_LOCAL_SHORT } } }],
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
  after.R1_memory_recall_argument_egress.local_to_cloud_switch_wire_tool_history = {
    defect_private_query_leaked_in_tool_args: wireR1a.includes(PRIVATE_CANARY_LOCAL_SHORT),
    visible_user_history_preserved:
      wireR1a.includes('Check my saved notes please.') && wireR1a.includes('Now explain HTTP 200 briefly.'),
    tool_call_messages_on_wire: wireR1aMsgs.filter((m) => m.tool_calls || m.role === 'tool'),
  };

  // --- R1b ---
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }) });
  const chatR1b = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'AfterR1b', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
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
  const wireR1bResumeMsgs = JSON.parse(wireR1bResume).messages || [];
  after.R1_memory_recall_argument_egress.parked_resume_after_revoke = {
    defect_private_query_leaked_on_resume: wireR1bResume.includes(PRIVATE_CANARY_INFLIGHT),
    tool_call_messages_on_wire: wireR1bResumeMsgs.filter((m) => m.tool_calls || m.role === 'tool'),
  };

  // --- R1c ---
  const chatR1c = (
    await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'AfterR1c', provider: 'openrouter', selected_model: 'mock/cloud', tools_enabled: true }),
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
  const wireR1cMsgs = JSON.parse(wireR1cRound2).messages || [];
  after.R1_memory_recall_argument_egress.already_withheld_fast_path = {
    defect_query_retained_in_already_withheld_tool_call_args: wireR1cRound2.includes(PRIVATE_CANARY_FASTPATH),
    tool_call_messages_on_wire: wireR1cMsgs.filter((m) => m.tool_calls || m.role === 'tool'),
  };

  // --- R2 ---
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 120_000 }) });
  const beforeNull = (await reqJson(url, '/api/settings')).data.settings;
  const patchNull = await reqJson(url, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ cloud_memory_consent_expires_at: null }),
  });
  const afterNull = (await reqJson(url, '/api/settings')).data.settings;

  const patchEmpty = await reqJson(url, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ cloud_memory_consent_expires_at: '' }),
  });
  const afterEmpty = (await reqJson(url, '/api/settings')).data.settings;

  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
  const patchGrantNoDur = await reqJson(url, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ cloud_memory_policy: 'ordinary_only' }),
  });
  const afterGrantNoDur = (await reqJson(url, '/api/settings')).data.settings;

  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ temperature: 0.7 }) });
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 120_000 }) });
  const beforeMixed = (await reqJson(url, '/api/settings')).data.settings;
  const patchMixed = await reqJson(url, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ temperature: 0.15, cloud_memory_consent_expires_at: null }),
  });
  const afterMixed = (await reqJson(url, '/api/settings')).data.settings;

  after.R2_ambiguous_generic_settings_consent = {
    bounded_to_null_status: patchNull.status,
    defect_bounded_silently_became_indefinite_on_null:
      afterNull.cloud_memory_consent_expires_at !== beforeNull.cloud_memory_consent_expires_at,
    bounded_to_empty_status: patchEmpty.status,
    defect_bounded_silently_became_indefinite_on_empty:
      afterEmpty.cloud_memory_consent_expires_at !== beforeNull.cloud_memory_consent_expires_at,
    exclude_to_ordinary_no_duration_status: patchGrantNoDur.status,
    defect_exclude_silently_granted_indefinite_via_settings: afterGrantNoDur.cloud_memory_policy !== 'exclude_all',
    mixed_patch_status: patchMixed.status,
    defect_mixed_patch_mutated_temperature_and_consent:
      afterMixed.temperature !== 0.7 || afterMixed.cloud_memory_consent_expires_at !== beforeMixed.cloud_memory_consent_expires_at,
  };

  assert.equal(after.R1_memory_recall_argument_egress.local_to_cloud_switch_wire_tool_history.defect_private_query_leaked_in_tool_args, false);
  assert.equal(after.R1_memory_recall_argument_egress.parked_resume_after_revoke.defect_private_query_leaked_on_resume, false);
  assert.equal(after.R1_memory_recall_argument_egress.already_withheld_fast_path.defect_query_retained_in_already_withheld_tool_call_args, false);
  assert.equal(after.R2_ambiguous_generic_settings_consent.bounded_to_null_status, 400);
  assert.equal(after.R2_ambiguous_generic_settings_consent.bounded_to_empty_status, 400);
  assert.equal(after.R2_ambiguous_generic_settings_consent.exclude_to_ordinary_no_duration_status, 400);
  assert.equal(after.R2_ambiguous_generic_settings_consent.mixed_patch_status, 400);
  assert.equal(after.R2_ambiguous_generic_settings_consent.defect_mixed_patch_mutated_temperature_and_consent, false);

  const combined = {
    schema: 'vool-goblin-f014-closure-before-after-wire-evidence-v1',
    synthetic_canaries_only: true,
    zero_real_credentials: true,
    before_untouched_f014: before,
    after_repaired_f014_closure: after,
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(combined, null, 2));
  console.log('WIRE_EVIDENCE_CAPTURED_OK');
} finally {
  await app.stop();
  ollamaSrv.close();
  cloudSrv.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
