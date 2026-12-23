#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const OUT_PATH = path.resolve('evidence/foundation_015_closure/mock_cloud_cache_and_privacy_wire.json');
const FAKE_KEY_A = 'test-fake-f015-wire-key-a-0001';
const FAKE_KEY_B = 'test-fake-f015-wire-key-b-0002';

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
}

function sendOpenAiSse(res, { content = 'ok', model = 'anthropic/claude-3.5-haiku', usage = null } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id: 'cmpl', model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'cmpl', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: usage || { prompt_tokens: 2600, completion_tokens: 18 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const wiresA = [];
const wiresB = [];
let handlerA = null;

const mkCloudSrv = (wires, getHandler, { advertisesExplicitCache = true } = {}) =>
  http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'anthropic/claude-3.5-haiku',
              name: 'Claude 3.5 Haiku',
              context_length: 200000,
              supported_parameters: advertisesExplicitCache ? ['tools', 'cache_control'] : ['tools'],
              ...(advertisesExplicitCache
                ? { pricing: { input_cache_read: '0.00000008', input_cache_write: '0.000001' } }
                : {}),
            },
            { id: 'openai/gpt-4o-mini', name: 'GPT-4o Mini', context_length: 128000, supported_parameters: ['tools'] },
            { id: 'custom/no-cache-model', name: 'Custom Model', context_length: 64000, supported_parameters: ['tools'] },
          ],
        }),
      );
    }
    wires.push({ auth_redacted: req.headers.authorization === `Bearer ${FAKE_KEY_A}` ? 'FAKE_KEY_A' : req.headers.authorization === `Bearer ${FAKE_KEY_B}` ? 'FAKE_KEY_B' : 'OTHER', json: JSON.parse(bodyStr), raw: bodyStr });
    const h = getHandler?.();
    if (h) return h(req, res, bodyStr);
    return sendOpenAiSse(res, { content: 'mock ok' });
  });

const srvA = mkCloudSrv(wiresA, () => handlerA, { advertisesExplicitCache: true });
const srvB = mkCloudSrv(wiresB, () => null, { advertisesExplicitCache: false });
const ollamaSrv = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (req.url === '/api/tags') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ models: [{ name: 'local-mock:latest', digest: 'sha256:lm', size: 100 }] }));
  }
  if (req.url === '/api/show') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
  }
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  res.end(`${JSON.stringify({ model: 'local-mock:latest', message: { role: 'assistant', content: 'local ok' }, done: true, done_reason: 'stop' })}\n`);
});

await Promise.all([
  new Promise((r) => srvA.listen(0, '127.0.0.1', r)),
  new Promise((r) => srvB.listen(0, '127.0.0.1', r)),
  new Promise((r) => ollamaSrv.listen(0, '127.0.0.1', r)),
]);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f015-wire-'));
const secrets = new SecretStore({ mode: 'memory' });
secrets.setSecret('openrouter_api_key', FAKE_KEY_A);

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
  const urlA = `http://127.0.0.1:${srvA.address().port}`;
  const urlB = `http://127.0.0.1:${srvB.address().port}`;
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: urlA }) });

  app.continuity.saveExplicitFromUi({ ownerId: app.config.ownerId, key: 'user_name', value: 'SYNTH_F015_ORDINARY_OWNER', category: 'core_preference' });
  app.continuity.saveExplicitFromUi({ ownerId: app.config.ownerId, key: 'medical_note', value: 'SYNTH_F015_SENSITIVE_MED', category: 'user_fact', sensitivity: 'sensitive' });
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'grant', ttl_ms: 300_000 }) });

  const cClaude = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'W1', provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku', tools_enabled: true }) })).data.chat;
  handlerA = (req, res) =>
    sendOpenAiSse(res, {
      content: 'Anthropic cached ok',
      model: 'anthropic/claude-3.5-haiku',
      usage: { prompt_tokens: 2700, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 2200 }, cache_creation_input_tokens: 150, cost: 0.00095 },
    });
  await (await fetch(`${url}/api/chats/${cClaude.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Hello Anthropic' }) })).text();
  const claudeConsentedWire = wiresA[0];

  // Revoke consent and send turn 2 -> volatile ordinary preference disappears immediately, cache_control only on static block!
  await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
  await (await fetch(`${url}/api/chats/${cClaude.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Hello after revoke' }) })).text();
  const claudeRevokedWire = wiresA[1];

  // OpenAI & unsupported models -> zero cache_control flags!
  const cOpenAi = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'W2', provider: 'openrouter', selected_model: 'openai/gpt-4o-mini', tools_enabled: true }) })).data.chat;
  await (await fetch(`${url}/api/chats/${cOpenAi.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Hello OpenAI' }) })).text();
  const openAiWire = wiresA[2];

  // Endpoint B with distinct key B & provider_prompt_caching='off'
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: urlB, provider_prompt_caching: 'off' }) });
  secrets.setSecret('openrouter_api_key', FAKE_KEY_B);
  const cB = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'W3', provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku', tools_enabled: true }) })).data.chat;
  await (await fetch(`${url}/api/chats/${cB.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Hello Endpoint B caching off' }) })).text();
  const endpointBOffWire = wiresB[0];

  const evidence = {
    schema: 'vool-goblin-f015-mock-cloud-cache-wire-v1',
    synthetic_canaries_only: true,
    zero_real_credentials: true,
    note: 'Mock HTTP wire verification only; NOT a real paid cloud billing measurement.',
    anthropic_consented: {
      auth_tag: claudeConsentedWire.auth_redacted,
      system_blocks_count: claudeConsentedWire.json.messages[0].content.length,
      block0_cache_control: claudeConsentedWire.json.messages[0].content[0].cache_control || null,
      block0_contains_personal_memory: claudeConsentedWire.json.messages[0].content[0].text.includes('SYNTH_F015_ORDINARY_OWNER'),
      block1_cache_control: claudeConsentedWire.json.messages[0].content[1]?.cache_control || null,
      block1_contains_ordinary_positive_control: claudeConsentedWire.json.messages[0].content[1]?.text?.includes('SYNTH_F015_ORDINARY_OWNER') || false,
      wire_contains_sensitive_canary: claudeConsentedWire.raw.includes('SYNTH_F015_SENSITIVE_MED'),
      recorded_turn_metrics: (await reqJson(url, `/api/chats/${cClaude.id}`)).data.turns[0].metrics,
    },
    anthropic_after_revoke: {
      system_blocks_count: claudeRevokedWire.json.messages[0].content.length,
      wire_contains_ordinary_canary: claudeRevokedWire.raw.includes('SYNTH_F015_ORDINARY_OWNER'),
      wire_contains_sensitive_canary: claudeRevokedWire.raw.includes('SYNTH_F015_SENSITIVE_MED'),
    },
    openai_implicit_zero_flags: {
      has_cache_control_anywhere: openAiWire.raw.includes('cache_control'),
      system_content_is_plain_string: typeof openAiWire.json.messages[0].content === 'string',
    },
    endpoint_b_distinct_key_and_caching_off: {
      auth_tag: endpointBOffWire.auth_redacted,
      has_cache_control_anywhere: endpointBOffWire.raw.includes('cache_control'),
      cache_strategy: (await reqJson(url, `/api/chats/${cB.id}`)).data.turns[0].metrics.cache_strategy,
    },
  };

  assert.equal(evidence.anthropic_consented.block0_contains_personal_memory, false);
  assert.equal(evidence.anthropic_consented.block1_contains_ordinary_positive_control, true);
  assert.equal(evidence.anthropic_consented.wire_contains_sensitive_canary, false);
  assert.equal(evidence.anthropic_after_revoke.wire_contains_ordinary_canary, false);
  assert.equal(evidence.openai_implicit_zero_flags.has_cache_control_anywhere, false);
  assert.equal(evidence.endpoint_b_distinct_key_and_caching_off.has_cache_control_anywhere, false);
  assert.equal(evidence.endpoint_b_distinct_key_and_caching_off.auth_tag, 'FAKE_KEY_B');

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(evidence, null, 2));
  console.log('F015_MOCK_CLOUD_WIRE_OK');
} finally {
  await app.stop();
  srvA.close();
  srvB.close();
  ollamaSrv.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
