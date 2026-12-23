import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { APP_VERSION, resolveRuntimeConfig } from '../../src/config.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { estimateCloudScenarios, PRICING_AS_OF_DATE } from '../../src/cost.mjs';
import { createGoblinServer } from '../../src/server.mjs';

test('Foundation isolated identity defaults (semver, dedicated port, dedicated Keychain service)', () => {
  assert.match(APP_VERSION, /^(?:[1-9]\d*\.\d+\.\d+|0\.\d+\.\d+-goblin\.\d{3})$/);
  const prevPort = process.env.GOBLIN_PORT;
  delete process.env.GOBLIN_PORT;
  try {
    const cfg = resolveRuntimeConfig({});
    assert.ok(cfg.port >= 41822 && cfg.port <= 41899);
    assert.equal(cfg.host, '127.0.0.1');
  } finally {
    if (prevPort !== undefined) process.env.GOBLIN_PORT = prevPort;
  }
  const store = new SecretStore({ mode: 'memory' });
  assert.match(store.serviceName, /^(?:vool-desktop|vool-goblin-foundation-\d{3})$/);
});

test('Cloud Cost Estimator models dated no-cache vs hypothetical cached scenarios cleanly without inventing billing', () => {
  const est = estimateCloudScenarios({
    promptTokens: 1_000_000,
    outputTokens: 50_000,
    assumedCacheHitRatio: 0.7,
    assumedCacheWriteRatio: 0.15,
    toolFeeUsd: 0,
  });
  assert.equal(est.pricing_as_of, PRICING_AS_OF_DATE);
  assert.equal(est.simulated_estimate_only, true);
  assert.equal(est.models.length, 3);
  for (const m of est.models) {
    assert.ok(m.no_cache_usd > 0);
    assert.ok(m.hypothetical_cached_usd > 0 && m.hypothetical_cached_usd < m.no_cache_usd);
    assert.ok(m.hypothetical_savings_pct > 20 && m.hypothetical_savings_pct < 90);
  }
});

test('Simulated OpenRouter transport validates SSE streaming, usage accounting, auth redaction, and HTTP error surfacing ($0 spend)', async () => {
  let seenAuth = null;
  let reqCount = 0;
  const mockOR = http.createServer(async (req, res) => {
    seenAuth = req.headers.authorization || null;
    reqCount += 1;
    for await (const _ of req) { /* drain */ }
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'mock/cloud-fast', context_length: 65536 }] }));
    }
    if (req.url === '/chat/completions') {
      if (reqCount === 2) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"id":"cmpl_1","model":"mock/cloud-fast","choices":[{"delta":{"content":"Simulated cloud OK."}}]}\n\n');
        res.write('data: {"id":"cmpl_1","model":"mock/cloud-fast","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":320,"completion_tokens":18}}\n\n');
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.writeHead(429, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Rate limit hit for sk-or-v1-secret999999999999' } }));
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOR.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-006-or-sim-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-secret999999999999');
  const orBase = `http://127.0.0.1:${mockOR.address().port}`;
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: 'http://127.0.0.1:1',
    openRouterBaseUrl: orBase,
    secretStore,
  });

  try {
    const { url } = await app.start();
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openrouter_base_url: orBase }),
    });
    const chat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud-fast', tools_enabled: false }),
    })).json()).chat;

    // Turn 1: successful simulated SSE stream + usage accounting
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello simulated cloud' }),
    })).text();
    let st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st.turns[0].status, 'completed');
    assert.equal(st.turns[0].assistant_text, 'Simulated cloud OK.');
    assert.equal(st.turns[0].metrics.prompt_eval_count, 320);
    assert.equal(st.turns[0].metrics.eval_count, 18);
    assert.equal(seenAuth, 'Bearer sk-or-v1-secret999999999999');

    // Turn 2: HTTP 429 error MUST redact key cleanly
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Trigger rate limit' }),
    })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st.turns[1].status, 'failed');
    assert.equal(st.turns[1].error_message.includes('sk-or-v1-secret999999999999'), false, 'API key must be redacted in stored error');
  } finally {
    await app.stop();
    await new Promise((r) => mockOR.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
