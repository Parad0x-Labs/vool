import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

test('OpenRouter provider streams text/reasoning/tool-calls through the same runtime, redacts keys, and NEVER silently falls back from local Ollama', async () => {
  const TEST_KEY = 'sk-or-v1-testsecret998877665544332211';
  let openRouterCalls = 0;
  let lastAuthHeader = null;

  const mockOpenRouter = http.createServer(async (req, res) => {
    lastAuthHeader = req.headers.authorization || null;
    if (req.url === '/api/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'anthropic/claude-mock',
              name: 'Claude Mock',
              context_length: 128000,
              supported_parameters: ['tools', 'reasoning'],
              architecture: { input_modalities: ['text', 'image'] },
            },
          ],
        }),
      );
    }
    if (req.url === '/api/v1/chat/completions') {
      openRouterCalls += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const lastMsg = body.messages[body.messages.length - 1];

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (lastMsg.role === 'user' && body.tools && body.tools.length > 0 && lastMsg.content.includes('CHECK_SYS')) {
        // Stream reasoning + incremental tool_call delta
        res.write(`data: ${JSON.stringify({ model: 'anthropic/claude-mock', choices: [{ index: 0, delta: { reasoning: 'Checking system info. ' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ model: 'anthropic/claude-mock', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_or_1', type: 'function', function: { name: 'system_info', arguments: '{"scope":' } }] } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ model: 'anthropic/claude-mock', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"time"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 210, completion_tokens: 18 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.write(`data: ${JSON.stringify({ model: 'anthropic/claude-mock', choices: [{ index: 0, delta: { content: 'Cloud streamed answer OK.' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ model: 'anthropic/claude-mock', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 240, completion_tokens: 6 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOpenRouter.listen(0, '127.0.0.1', r));
  const orBase = `http://127.0.0.1:${mockOpenRouter.address().port}/api/v1`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-002-or-'));
  const secretStore = new SecretStore({ mode: 'memory' });

  // Point Ollama to an intentionally unreachable port to verify ZERO silent fallback!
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

    // Save OpenRouter API key via /api/secrets & point base URL to local mock
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openrouter_base_url: orBase }),
    });
    const secRes = await (await fetch(`${url}/api/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'openrouter_api_key', value: TEST_KEY }),
    })).json();
    assert.equal(secRes.secrets_status.openrouter_api_key, true);

    // 1. Discover OpenRouter models
    const modelsRes = await (await fetch(`${url}/api/models?provider=openrouter`)).json();
    assert.equal(modelsRes.ok, true);
    assert.equal(modelsRes.models.length, 1);
    assert.equal(modelsRes.models[0].name, 'anthropic/claude-mock');
    assert.equal(modelsRes.models[0].supports_vision, true);
    assert.equal(lastAuthHeader, `Bearer ${TEST_KEY}`);

    // 2. Cloud chat executes native tool call + continuation through the EXACT SAME runtime
    const cloudChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'anthropic/claude-mock', tools_enabled: true }),
    })).json()).chat;
    const sseText = await (await fetch(`${url}/api/chats/${cloudChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'CHECK_SYS time please' }),
    })).text();
    assert.ok(sseText.includes('event: turn_done'));
    const cloudState = await (await fetch(`${url}/api/chats/${cloudChat.id}`)).json();
    assert.equal(cloudState.turns[0].status, 'completed');
    assert.equal(cloudState.turns[0].provider, 'openrouter');
    assert.equal(cloudState.turns[0].assistant_text, 'Cloud streamed answer OK.');
    assert.ok(cloudState.turns[0].thinking_text.includes('Checking system info.'));
    assert.equal(cloudState.turns[0].metrics.prompt_eval_count, 450);
    assert.equal(cloudState.tool_calls_by_turn[cloudState.turns[0].id][0].tool_name, 'system_info');

    // 3. Local Ollama chat when Ollama is offline MUST fail honestly with ZERO silent fallback to OpenRouter!
    const callsBeforeLocal = openRouterCalls;
    const localChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen2.5:7b', tools_enabled: false }),
    })).json()).chat;
    await (await fetch(`${url}/api/chats/${localChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Local only prompt' }),
    })).text();
    assert.equal(openRouterCalls, callsBeforeLocal, 'MUST NOT silently fall back to OpenRouter when Ollama fails');
    const localState = await (await fetch(`${url}/api/chats/${localChat.id}`)).json();
    assert.equal(localState.turns[0].status, 'failed');
    assert.equal(localState.turns[0].error_code, 'provider_error');

    // 4. Secret key MUST NEVER appear in diagnostic bundle, settings API, or SQLite DB!
    const bundleText = await (await fetch(`${url}/api/diagnostics/bundle`)).text();
    const settingsText = await (await fetch(`${url}/api/settings`)).text();
    const dbBytes = fs.readFileSync(path.join(tmp, 'profile/goblin.sqlite')).toString('latin1');
    assert.ok(!bundleText.includes(TEST_KEY), 'API key leaked in diagnostic bundle!');
    assert.ok(!settingsText.includes(TEST_KEY), 'API key leaked in /api/settings!');
    assert.ok(!dbBytes.includes(TEST_KEY), 'API key leaked in SQLite database!');
    assert.equal(secretStore.redactText(`Error with Bearer ${TEST_KEY}`), 'Error with Bearer [REDACTED_SECRET]');
  } finally {
    await app.stop();
    await new Promise((r) => mockOpenRouter.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
