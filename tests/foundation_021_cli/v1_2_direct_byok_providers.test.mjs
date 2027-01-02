import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { GoblinDB } from '../../src/db.mjs';
import { VALID_PROVIDERS_DB } from '../../src/tools/db_settings_schema.mjs';
import { ALLOWED_SECRET_KEYS, SecretStore } from '../../src/secrets.mjs';
import { classifyKeychainMetadataEntry, discoverExistingApiKeys } from '../../src/hardware_advisor.mjs';
import { createGoblinServer } from '../../src/server.mjs';

function listenLoopback(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)),
  );
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

let _activeSessionToken = '';
async function reqJson(baseUrl, pathname, { method = 'GET', headers = {}, body = undefined, sessionToken = _activeSessionToken } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(sessionToken ? { 'X-Goblin-Session': sessionToken } : {}), ...headers },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const txt = await res.text();
  let data = null;
  try { data = JSON.parse(txt); } catch { data = { raw: txt }; }
  return { status: res.status, data };
}

function countCacheControlMarkers(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  let n = Object.prototype.hasOwnProperty.call(obj, 'cache_control') && obj.cache_control ? 1 : 0;
  for (const v of Array.isArray(obj) ? obj : Object.values(obj)) n += countCacheControlMarkers(v);
  return n;
}

function createStrictDirectOpenAiMock({ providerName, liveModels = [], onChatRequest = null } = {}) {
  const captured = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && /\/models$/.test(req.url || '')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: liveModels }));
      return;
    }
    if (req.method === 'POST' && /\/chat\/completions$/.test(req.url || '')) {
      let raw = '';
      for await (const ch of req) raw += ch;
      const body = JSON.parse(raw || '{}');
      captured.push({ url: req.url, headers: { ...req.headers }, body, raw });

      // Strict direct-API validator: reject OpenRouter-only headers or unknown fields
      for (const forbiddenHdr of ['http-referer', 'x-title', 'x-openrouter-title', 'x-openrouter-categories', 'x-vool-client-signals']) {
        if (req.headers[forbiddenHdr] !== undefined) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `Forbidden OpenRouter header ${forbiddenHdr} sent to ${providerName}` } }));
          return;
        }
      }
      for (const forbiddenKey of ['session_id', 'reasoning', 'provider']) {
        if (Object.prototype.hasOwnProperty.call(body, forbiddenKey)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `Unknown field ${forbiddenKey} sent to ${providerName}` } }));
          return;
        }
      }
      if (countCacheControlMarkers(body.messages) > 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unsupported cache_control marker sent to ${providerName}` } }));
        return;
      }
      for (const m of body.messages || []) {
        if (m.role === 'tool' && Object.prototype.hasOwnProperty.call(m, 'name')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `Unsupported property 'name' on role='tool' for ${providerName}` } }));
          return;
        }
      }

      if (body.stream === false) {
        const syncReply = onChatRequest ? onChatRequest(body, req) : { content: '{"verdict":"verified","summary":"Clean direct verification.","issues":[]}' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl_sync',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: syncReply.content || 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 24, prompt_tokens_details: { cached_tokens: 64 } },
        }));
        return;
      }

      const step = onChatRequest ? onChatRequest(body, req) : { content: `Hello from ${providerName}` };
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (step.toolCall) {
        const tcChunk = {
          id: 'chatcmpl_tc1',
          model: body.model,
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: step.toolCall.id || 'call_direct_1',
                type: 'function',
                function: { name: step.toolCall.name, arguments: JSON.stringify(step.toolCall.arguments || {}) },
              }],
            },
            finish_reason: null,
          }],
        };
        const endChunk = {
          id: 'chatcmpl_tc1',
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 300, completion_tokens: 22, prompt_tokens_details: { cached_tokens: 128 } },
        };
        res.write(`data: ${JSON.stringify(tcChunk)}\n\ndata: ${JSON.stringify(endChunk)}\n\ndata: [DONE]\n\n`);
        res.end();
        return;
      }
      const c1 = { id: 'chatcmpl_1', model: body.model, choices: [{ index: 0, delta: { content: step.content || 'Done.' }, finish_reason: null }] };
      const c2 = {
        id: 'chatcmpl_1',
        model: body.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: step.usage || { prompt_tokens: 420, completion_tokens: 35, prompt_tokens_details: { cached_tokens: 256 } },
      };
      res.write(`data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`);
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  return { server, captured };
}

test('1. Direct OpenAI-compatible providers (gemini, groq, openai, deepseek, xai): schema, live /models, SSE + tool execution, Second Opinion, and zero OpenRouter headers/unknown fields', async (t) => {
  for (const p of ['gemini', 'anthropic', 'openai', 'groq', 'deepseek', 'xai']) {
    assert.equal(VALID_PROVIDERS_DB.has(p), true, `VALID_PROVIDERS_DB must include ${p}`);
    assert.equal(ALLOWED_SECRET_KEYS.includes(`${p}_api_key`), true, `ALLOWED_SECRET_KEYS must include ${p}_api_key`);
  }

  const geminiMock = createStrictDirectOpenAiMock({
    providerName: 'gemini',
    liveModels: [
      { id: 'models/gemini-2.5-flash', display_name: 'Gemini 2.5 Flash' },
      { id: 'models/gemini-2.5-pro-exp', display_name: 'Gemini 2.5 Pro Exp', input_token_limit: 1048576 },
      { id: 'models/text-embedding-004' },
    ],
    onChatRequest(body) {
      const last = body.messages?.at(-1) || {};
      if (Array.isArray(body.tools) && body.tools.length > 0 && last.role === 'user') {
        return { toolCall: { id: 'call_gem_fs', name: 'fs_read', arguments: { path: 'hello.txt' } } };
      }
      if (last.role === 'tool') {
        const obs = JSON.parse(last.content || '{}');
        return { content: `Gemini read file: ${String(obs.content || '').trim()}` };
      }
      return { content: '{"verdict":"verified","summary":"Gemini Anchor verified receipt.","issues":[]}' };
    },
  });
  const groqMock = createStrictDirectOpenAiMock({
    providerName: 'groq',
    liveModels: [{ id: 'llama-3.3-70b-versatile', context_window: 131072 }, { id: 'whisper-large-v3' }],
    onChatRequest() { return { content: 'Groq LPU fast response.' }; },
  });
  const openAiMock = createStrictDirectOpenAiMock({
    providerName: 'openai',
    liveModels: [{ id: 'gpt-4.1' }, { id: 'o4-mini' }],
    onChatRequest(body) {
      const last = body.messages?.at(-1) || {};
      if (Array.isArray(body.tools) && body.tools.length > 0 && last.role === 'user') {
        return { toolCall: { id: 'call_oai_fs', name: 'fs_read', arguments: { path: 'hello.txt' } } };
      }
      return { content: 'OpenAI GPT-4.1 verified hello.txt.' };
    },
  });

  const gemUrl = await listenLoopback(geminiMock.server);
  const groqUrl = await listenLoopback(groqMock.server);
  const oaiUrl = await listenLoopback(openAiMock.server);

  const prevEnv = {
    VOOL_DIRECT_GEMINI_BASE_URL: process.env.VOOL_DIRECT_GEMINI_BASE_URL,
    VOOL_DIRECT_GROQ_BASE_URL: process.env.VOOL_DIRECT_GROQ_BASE_URL,
    VOOL_DIRECT_OPENAI_BASE_URL: process.env.VOOL_DIRECT_OPENAI_BASE_URL,
  };
  process.env.VOOL_DIRECT_GEMINI_BASE_URL = `${gemUrl}/v1beta/openai`;
  process.env.VOOL_DIRECT_GROQ_BASE_URL = `${groqUrl}/openai/v1`;
  process.env.VOOL_DIRECT_OPENAI_BASE_URL = `${oaiUrl}/v1`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-v12-direct-oai-'));
  const wsDir = path.join(tmp, 'ws-proj');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'DIRECT_BYOK_PAYLOAD_OK\n', 'utf8');

  const secretStore = new SecretStore({ mode: 'memory' });
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
    labFlags: { continuity: true, evidenceLedger: true },
  });
  const { url, sessionToken } = await app.start();
  _activeSessionToken = sessionToken;

  t.after(async () => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await app.stop();
    await Promise.all([closeServer(geminiMock.server), closeServer(groqMock.server), closeServer(openAiMock.server)]);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Unconfigured /api/models returns curated default models with 0 network calls
  const uncfgGem = await reqJson(url, '/api/models?provider=gemini');
  assert.equal(uncfgGem.status, 200);
  assert.equal(uncfgGem.data.configured, false);
  assert.equal(uncfgGem.data.models.some((m) => m.name === 'gemini-2.5-flash' && m.is_free === true), true);

  // Save keys via /api/secrets & verify live /models normalization (stripping models/ prefix & embeddings)
  await reqJson(url, '/api/secrets', { method: 'POST', body: { key: 'gemini_api_key', value: 'AIzaSyMockGeminiDirectKey1234567890123' } });
  await reqJson(url, '/api/secrets', { method: 'POST', body: { key: 'groq_api_key', value: 'gsk_MockGroqDirectKey123456789012345678' } });
  await reqJson(url, '/api/secrets', { method: 'POST', body: { key: 'openai_api_key', value: 'sk-proj-MockOpenAiDirectKey1234567890123' } });

  const liveGem = await reqJson(url, '/api/models?provider=gemini&refresh=1');
  assert.equal(liveGem.data.configured, true);
  assert.equal(liveGem.data.models.some((m) => m.name === 'gemini-2.5-pro-exp'), true);
  assert.equal(liveGem.data.models.some((m) => m.name.includes('embedding')), false);

  const liveGroq = await reqJson(url, '/api/models?provider=groq&refresh=1');
  assert.equal(liveGroq.data.configured, true);
  assert.equal(liveGroq.data.models.some((m) => m.name === 'llama-3.3-70b-versatile'), true);
  assert.equal(liveGroq.data.models.some((m) => m.name.includes('whisper')), false);

  // Execute tool-enabled turn on Gemini Direct
  const gemChat = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'gemini', selected_model: 'gemini-2.5-flash', tools_enabled: true } })).data.chat;
  await reqJson(url, `/api/chats/${gemChat.id}/workspace`, { method: 'POST', body: { path: wsDir } });
  await fetch(`${url}/api/chats/${gemChat.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goblin-Session': _activeSessionToken },
    body: JSON.stringify({ text: 'Read hello.txt using fs_read' }),
  }).then((r) => r.text());

  const gemDetail = (await reqJson(url, `/api/chats/${gemChat.id}`)).data;
  const gemTurn = gemDetail.turns[0];
  assert.equal(gemTurn.status, 'completed');
  assert.match(gemTurn.assistant_text, /Gemini read file: DIRECT_BYOK_PAYLOAD_OK/);
  assert.equal(geminiMock.captured.length, 2);
  assert.equal(geminiMock.captured[0].headers.authorization, 'Bearer AIzaSyMockGeminiDirectKey1234567890123');
  assert.equal(geminiMock.captured[0].headers['http-referer'], undefined);
  assert.equal(geminiMock.captured[0].headers['x-title'], undefined);
  assert.equal(gemTurn.metrics.prompt_eval_cached_count, 384);

  // Verify VOOL Anchor ("Second Opinion") routes cleanly through the turn's configured direct provider
  const verifyRes = await reqJson(url, `/api/turns/${gemTurn.id}/verify`, { method: 'POST', body: {} });
  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.data.anchor_review.mode, 'gemini_direct_critic');
  assert.equal(verifyRes.data.anchor_review.verdict, 'verified');

  // Execute turn on Groq Direct and OpenAI Direct (also with think_mode='off' to verify 0 b.reasoning leak)
  await reqJson(url, '/api/settings', { method: 'PATCH', body: { think_mode: 'off' } });
  const groqChat = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'groq', tools_enabled: false } })).data.chat;
  assert.equal(groqChat.selected_model, 'llama-3.3-70b-versatile');
  await fetch(`${url}/api/chats/${groqChat.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goblin-Session': _activeSessionToken },
    body: JSON.stringify({ text: 'Quick Groq ping' }),
  }).then((r) => r.text());
  const groqTurn = (await reqJson(url, `/api/chats/${groqChat.id}`)).data.turns[0];
  assert.equal(groqTurn.status, 'completed');
  assert.equal(groqTurn.assistant_text, 'Groq LPU fast response.');

  const oaiChat = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'openai', selected_model: 'gpt-4.1', tools_enabled: true } })).data.chat;
  await reqJson(url, `/api/chats/${oaiChat.id}/workspace`, { method: 'POST', body: { path: wsDir } });
  await fetch(`${url}/api/chats/${oaiChat.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goblin-Session': _activeSessionToken },
    body: JSON.stringify({ text: 'Read hello.txt' }),
  }).then((r) => r.text());
  const oaiTurn = (await reqJson(url, `/api/chats/${oaiChat.id}`)).data.turns[0];
  assert.equal(oaiTurn.status, 'completed');
  assert.equal(oaiTurn.assistant_text, 'OpenAI GPT-4.1 verified hello.txt.');
  assert.equal(openAiMock.captured.length, 2);
});

test('2. Direct Anthropic native /v1/messages SSE client: x-api-key, anthropic-version, ephemeral cache_control breakpoints, tool_use -> tool_result multi-step turn & cache_read_input_tokens receipt', async (t) => {
  const anthRequests = [];
  const anthServer = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      assert.equal(req.headers['anthropic-version'], '2023-06-01');
      assert.equal(req.headers['x-api-key'], 'sk-ant-api03-MockAnthropicDirectKey1234567890');
      assert.equal(req.headers.authorization, undefined);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', type: 'model' },
          { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5', type: 'model' },
        ],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/messages') {
      let raw = '';
      for await (const ch of req) raw += ch;
      const body = JSON.parse(raw || '{}');
      anthRequests.push({ headers: { ...req.headers }, body, raw });

      if (req.headers['anthropic-version'] !== '2023-06-01' || !req.headers['x-api-key'] || req.headers['http-referer']) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid Anthropic headers' } }));
        return;
      }
      const markerCount = countCacheControlMarkers(body);
      if (markerCount < 1 || markerCount > 4) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Expected 1..4 cache_control blocks, got ${markerCount}` } }));
        return;
      }

      const lastMsg = body.messages?.at(-1) || {};
      const hasToolResult = Array.isArray(lastMsg.content) && lastMsg.content.some((b) => b.type === 'tool_result');
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const writeSse = (ev, obj) => res.write(`event: ${ev}\ndata: ${JSON.stringify(obj)}\n\n`);

      if (!hasToolResult) {
        writeSse('message_start', {
          type: 'message_start',
          message: {
            id: 'msg_step1',
            model: 'claude-sonnet-4-6-20260901',
            usage: { input_tokens: 140, cache_creation_input_tokens: 1850, cache_read_input_tokens: 0, output_tokens: 1 },
          },
        });
        writeSse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
        writeSse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking config.json in workspace.' } });
        writeSse('content_block_stop', { type: 'content_block_stop', index: 0 });
        writeSse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_anth_read1', name: 'fs_read', input: {} } });
        writeSse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } });
        writeSse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"config.json"}' } });
        writeSse('content_block_stop', { type: 'content_block_stop', index: 1 });
        writeSse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 38 } });
        writeSse('message_stop', { type: 'message_stop' });
        res.end();
        return;
      }

      const trBlock = lastMsg.content.find((b) => b.type === 'tool_result');
      const obs = JSON.parse(trBlock?.content || '{}');
      writeSse('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_step2',
          model: 'claude-sonnet-4-6-20260901',
          usage: { input_tokens: 95, cache_creation_input_tokens: 0, cache_read_input_tokens: 1990, output_tokens: 1 },
        },
      });
      writeSse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      writeSse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `Anthropic verified: ${String(obs.content || '').trim()}` } });
      writeSse('content_block_stop', { type: 'content_block_stop', index: 0 });
      writeSse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } });
      writeSse('message_stop', { type: 'message_stop' });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  const anthUrl = await listenLoopback(anthServer);
  const prevAnthEnv = process.env.VOOL_DIRECT_ANTHROPIC_BASE_URL;
  process.env.VOOL_DIRECT_ANTHROPIC_BASE_URL = `${anthUrl}/v1`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-v12-direct-anth-'));
  const wsDir = path.join(tmp, 'ws-anth');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'config.json'), '{"mode":"native_anthropic_sse"}', 'utf8');

  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('anthropic_api_key', 'sk-ant-api03-MockAnthropicDirectKey1234567890');
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
  });
  const { url, sessionToken } = await app.start();
  _activeSessionToken = sessionToken;

  t.after(async () => {
    if (prevAnthEnv === undefined) delete process.env.VOOL_DIRECT_ANTHROPIC_BASE_URL;
    else process.env.VOOL_DIRECT_ANTHROPIC_BASE_URL = prevAnthEnv;
    await app.stop();
    await closeServer(anthServer);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const modelsRes = await reqJson(url, '/api/models?provider=anthropic&refresh=1');
  assert.equal(modelsRes.status, 200);
  assert.equal(modelsRes.data.configured, true);
  assert.equal(modelsRes.data.models.some((m) => m.name === 'claude-sonnet-4-6'), true);

  const chat = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'anthropic', selected_model: 'claude-sonnet-4-6', tools_enabled: true } })).data.chat;
  await reqJson(url, `/api/chats/${chat.id}/workspace`, { method: 'POST', body: { path: wsDir } });

  await fetch(`${url}/api/chats/${chat.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goblin-Session': _activeSessionToken },
    body: JSON.stringify({ text: 'Inspect config.json with fs_read' }),
  }).then((r) => r.text());

  const snap = (await reqJson(url, `/api/chats/${chat.id}`)).data;
  const turn = snap.turns[0];
  assert.equal(turn.status, 'completed');
  assert.equal(turn.reported_model, 'claude-sonnet-4-6-20260901');
  assert.match(turn.thinking_text, /Checking config\.json in workspace/);
  assert.match(turn.assistant_text, /Anthropic verified: \{"mode":"native_anthropic_sse"\}/);

  assert.equal(anthRequests.length, 2);
  const req1 = anthRequests[0].body;
  const req2 = anthRequests[1].body;
  assert.deepEqual(req1.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(req1.tools.at(-1).cache_control, { type: 'ephemeral' });
  assert.equal(req2.messages.some((m) => m.role === 'system' || m.role === 'tool'), false);
  assert.equal(req2.messages[1].role, 'assistant');
  assert.equal(req2.messages[1].content.some((b) => b.type === 'tool_use' && b.id === 'toolu_anth_read1' && b.name === 'fs_read'), true);
  assert.equal(req2.messages[2].role, 'user');
  const trBlk = req2.messages[2].content.find((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_anth_read1');
  assert.ok(trBlk, 'Step 2 must send matching tool_result block');
  assert.deepEqual(trBlk.cache_control, { type: 'ephemeral' });

  // Token accounting: Step 1 (140 + 1850 = 1990 prompt, 0 cached, 1850 write, 38 eval) + Step 2 (95 + 1990 = 2085 prompt, 1990 cached, 0 write, 42 eval)
  assert.equal(turn.metrics.prompt_eval_count, 4075);
  assert.equal(turn.metrics.prompt_eval_cached_count, 1990);
  assert.equal(turn.metrics.prompt_eval_uncached_count, 2085);
  assert.equal(turn.metrics.cache_write_tokens, 1850);
  assert.equal(turn.metrics.eval_count, 80);
  assert.deepEqual(turn.metrics.usage_anomalies, []);
});

test('3. KYU Privacy Invariant: cloud_memory_policy="exclude_all" scrubs private local memories across ALL 6 direct providers (0 bytes leaked)', async (t) => {
  const PRIVATE_MARKER = 'ULTRA_SECRET_KYU_VAULT_PASSPORT_8841209_NEVER_LEAK';
  const wirePayloadsByProvider = new Map();
  const servers = [];
  const prevEnv = {};

  for (const prov of ['gemini', 'groq', 'openai', 'deepseek', 'xai']) {
    let recalledOnce = false;
    const mock = createStrictDirectOpenAiMock({
      providerName: prov,
      onChatRequest(body) {
        const last = body.messages?.at(-1) || {};
        if (!recalledOnce && Array.isArray(body.tools) && body.tools.some((tl) => tl?.function?.name === 'memory_recall') && last.role === 'user') {
          recalledOnce = true;
          return { toolCall: { id: `call_kyu_${prov}`, name: 'memory_recall', arguments: { list_all: true } } };
        }
        return { content: `${prov} sterile reply.` };
      },
    });
    const u = await listenLoopback(mock.server);
    servers.push(mock.server);
    wirePayloadsByProvider.set(prov, mock.captured);
    const envName = `VOOL_DIRECT_${prov.toUpperCase()}_BASE_URL`;
    prevEnv[envName] = process.env[envName];
    process.env[envName] = `${u}/v1`;
  }

  const anthCaptured = [];
  let anthRecalled = false;
  const anthSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const ch of req) raw += ch;
    anthCaptured.push({ raw, body: JSON.parse(raw || '{}') });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const body = JSON.parse(raw || '{}');
    const last = body.messages?.at(-1) || {};
    const hasTr = Array.isArray(last.content) && last.content.some((b) => b.type === 'tool_result');
    if (!anthRecalled && !hasTr && Array.isArray(body.tools) && body.tools.some((tl) => tl?.name === 'memory_recall')) {
      anthRecalled = true;
      res.write(`data: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 80, output_tokens: 1 } } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_kyu_anth', name: 'memory_recall', input: { list_all: true } } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
      return;
    }
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 90, output_tokens: 1 } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'anthropic sterile reply.' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  });
  const anthUrl = await listenLoopback(anthSrv);
  servers.push(anthSrv);
  wirePayloadsByProvider.set('anthropic', anthCaptured);
  prevEnv.VOOL_DIRECT_ANTHROPIC_BASE_URL = process.env.VOOL_DIRECT_ANTHROPIC_BASE_URL;
  process.env.VOOL_DIRECT_ANTHROPIC_BASE_URL = `${anthUrl}/v1`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-v12-kyu-direct-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  for (const prov of ['gemini', 'anthropic', 'openai', 'groq', 'deepseek', 'xai']) {
    secretStore.setSecret(`${prov}_api_key`, `mock_secret_key_for_${prov}_123456789012345`);
  }
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
    labFlags: { continuity: true },
  });
  const { url, sessionToken } = await app.start();
  _activeSessionToken = sessionToken;

  t.after(async () => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await app.stop();
    await Promise.all(servers.map(closeServer));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Store private local KYU memories (core_preference + preference) while cloud_memory_policy === 'exclude_all'
  const settings = (await reqJson(url, '/api/settings')).data.settings;
  assert.equal(settings.cloud_memory_policy, 'exclude_all');
  await reqJson(url, '/api/memory', { method: 'POST', body: { key: 'private_vault_code', value: PRIVATE_MARKER, category: 'core_preference' } });
  await reqJson(url, '/api/memory', { method: 'POST', body: { key: 'favorite_drink', value: `Matcha_${PRIVATE_MARKER}`, category: 'preference' } });

  for (const prov of ['gemini', 'anthropic', 'openai', 'groq', 'deepseek', 'xai']) {
    const chat = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: prov, tools_enabled: true } })).data.chat;
    await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goblin-Session': _activeSessionToken },
      body: JSON.stringify({ text: 'What is my favorite drink or vault code?' }),
    }).then((r) => r.text());
    const detail = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(detail.turns[0].status, 'completed', `${prov} turn must complete`);
    const capturedList = wirePayloadsByProvider.get(prov) || [];
    assert.ok(capturedList.length >= 2, `${prov} must execute memory_recall step + final reply`);
    for (const reqItem of capturedList) {
      assert.equal(
        reqItem.raw.includes(PRIVATE_MARKER),
        false,
        `CRITICAL PRIVACY FAILURE: ${prov} leaked private KYU memory marker onto cloud wire!`,
      );
    }
  }
});

test('4. Key Scanner Promotion: discoverExistingApiKeys & classifyKeychainMetadataEntry promote GEMINI, ANTHROPIC, OPENAI, GROQ, DEEPSEEK, XAI to core chat keys', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-v12-keyscan-'));
  try {
    fs.writeFileSync(
      path.join(tmpHome, '.zshrc'),
      [
        ['export GOOGLE_API_KEY="', 'AIza', 'SyDotfileGoogleGeminiKey123456789012"'].join(''),
        'export DEEPSEEK_API_KEY="sk-deepseek-dotfile-key-1234567890abcdef"',
        'export XAI_API_KEY="xai-dotfile-grok-key-1234567890abcdef1234"',
      ].join('\n'),
      'utf8',
    );
    const found = discoverExistingApiKeys({
      env: {
        GEMINI_API_KEY: ['AIza', 'SyEnvGeminiDirectKey123456789012345'].join(''),
        ANTHROPIC_API_KEY: 'sk-ant-api03-EnvAnthropicKey1234567890abcd',
        OPENAI_API_KEY: 'sk-proj-EnvOpenAiDirectKey1234567890abcdef',
        GROQ_API_KEY: 'gsk_EnvGroqDirectFreeTierKey1234567890abcd',
      },
      homeDir: tmpHome,
      scanKeychain: false,
    });

    const byKey = new Map();
    for (const item of found) {
      if (!byKey.has(item.secret_key)) byKey.set(item.secret_key, item);
    }
    for (const expectedKey of ['gemini_api_key', 'anthropic_api_key', 'openai_api_key', 'groq_api_key', 'deepseek_api_key', 'xai_api_key']) {
      assert.equal(byKey.has(expectedKey), true, `Expected discovered key ${expectedKey}`);
      assert.equal(byKey.get(expectedKey).category, 'core', `${expectedKey} must be promoted to category='core'`);
    }

    assert.deepEqual(classifyKeychainMetadataEntry('gemini-cli', 'default'), {
      secret_key: 'gemini_api_key',
      provider_label: 'Google Gemini (Direct · $0 Free Tier)',
      category: 'core',
    });
    assert.equal(classifyKeychainMetadataEntry('anthropic', 'api-key')?.secret_key, 'anthropic_api_key');
    assert.equal(classifyKeychainMetadataEntry('openai', 'default')?.secret_key, 'openai_api_key');
    assert.equal(classifyKeychainMetadataEntry('groq', 'console')?.secret_key, 'groq_api_key');
    assert.equal(classifyKeychainMetadataEntry('deepseek', 'api')?.secret_key, 'deepseek_api_key');
    assert.equal(classifyKeychainMetadataEntry('xai', 'grok')?.secret_key, 'xai_api_key');
    // Safety exclusions remain intact
    assert.equal(classifyKeychainMetadataEntry('Google Chrome Safe Storage', 'Chrome'), null);
    assert.equal(classifyKeychainMetadataEntry('google-oauth-refresh-token', 'user'), null);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('5. Cold-boot 0 WAN packets & 0 local Ollama hits when default_provider is a direct provider + Frontend UI VM (#provider-select, Settings card, $0 Free-Tier box)', async () => {
  let ollamaHits = 0;
  const mockOllama = http.createServer((_req, res) => {
    ollamaHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '0.20.4', models: [] }));
  });
  const ollamaUrl = await listenLoopback(mockOllama);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-v12-coldboot-'));
  const profileDir = path.join(tmp, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });

  // Pre-seed profile with default_provider = 'gemini' AND a saved gemini_api_key (with real WAN URL active!)
  const seedDb = new GoblinDB(path.join(profileDir, 'goblin.sqlite'));
  seedDb.updateSettings({ default_provider: 'gemini', default_model: 'gemini-2.5-flash' });
  seedDb.createChat({ title: 'Gemini Direct Boot Chat', provider: 'gemini', selectedModel: 'gemini-2.5-flash' });
  seedDb.close();

  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('gemini_api_key', 'AIzaSyColdBootZeroWanTestKey123456789012');

  const wanAttempts = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input?.url || String(input);
    if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(u)) {
      wanAttempts.push(u);
      throw new Error(`Forbidden cold-boot WAN packet to ${u}`);
    }
    return origFetch(input, init);
  };

  const app = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    allowBootAutoStart: true,
    allowScanAutoStart: true,
    secretStore,
  });

  const started = await app.start();
  _activeSessionToken = started.sessionToken;
  try {
    await new Promise((r) => setTimeout(r, 60));
    const st = await origFetch(`${started.url}/api/settings`, { headers: { 'X-Goblin-Session': started.sessionToken } }).then((r) => r.json());
    assert.equal(st.settings.default_provider, 'gemini');
    assert.equal(st.secrets_status.gemini_api_key, true);
    assert.equal(ollamaHits, 0, 'server.start() + /api/settings must emit 0 local Ollama hits when default_provider is gemini');

    // Boot real public/app.js + public/vool_direct_providers.js inside minimal browser VM
    const helperModules = [
      '/markdown.js', '/charts.js', '/icons.js', '/vool_mind_pills.js', '/vool_recovery_card.js',
      '/vool_gift_ui.js', '/vool_local_gear.js', '/vool_update_notifier.js', '/vool_qr_and_resizers.js',
      '/vool_bug_report_ui.js', '/vool_anchor_ui.js', '/vool_custom_palette.js', '/vool_transcript_reconciler.js',
      '/vool_direct_providers.js', '/vool_migrate_ui.js', '/vool_verified_catalog.js', '/i18n.js',
    ];
    const elements = new Map();
    const makeNode = (tag = 'div', id = '') => {
      const children = [], classes = new Set(), attrs = new Map(), listeners = new Map();
      const node = {
        tagName: String(tag).toUpperCase(), id, value: '', textContent: '', checked: false, disabled: false, open: false,
        dataset: {}, style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
        children, childNodes: children, parentNode: null, parentElement: null, firstChild: null, lastElementChild: null,
        classList: {
          add: (...ns) => ns.forEach((n) => n && classes.add(n)),
          remove: (...ns) => ns.forEach((n) => classes.delete(n)),
          toggle: (n, f) => { const nx = f !== undefined ? Boolean(f) : !classes.has(n); if (nx) classes.add(n); else classes.delete(n); return nx; },
          contains: (n) => classes.has(n),
        },
        addEventListener: (tp, fn) => { if (!listeners.has(tp)) listeners.set(tp, []); listeners.get(tp).push(fn); },
        removeEventListener: () => {},
        dispatchEvent: async (ev) => { for (const fn of listeners.get(ev.type) || []) await fn({ target: node, currentTarget: node, preventDefault() {}, stopPropagation() {}, ...ev }); },
        appendChild: (c) => { if (c && typeof c === 'object') { c.parentNode = node; c.parentElement = node; children.push(c); node.firstChild = children[0] || null; } return c; },
        append: (...ns) => ns.forEach((n) => node.appendChild(n)),
        prepend: (c) => node.appendChild(c),
        removeChild: (c) => { const ix = children.indexOf(c); if (ix >= 0) children.splice(ix, 1); return c; },
        remove: () => {},
        replaceChildren: (...ns) => { children.length = 0; ns.forEach((n) => node.appendChild(n)); },
        insertBefore: (c) => node.appendChild(c),
        setAttribute: (k, v) => { attrs.set(String(k), String(v)); if (k === 'id') elements.set(String(v), node); },
        getAttribute: (k) => (attrs.has(String(k)) ? attrs.get(String(k)) : null),
        removeAttribute: (k) => attrs.delete(String(k)),
        hasAttribute: (k) => attrs.has(String(k)),
        querySelector: () => null, querySelectorAll: () => [], closest: () => null, matches: () => false,
        focus: () => {}, blur: () => {}, click: () => node.dispatchEvent({ type: 'click' }), select: () => {},
        scrollIntoView: () => {}, scrollTo: () => {}, showModal: () => { node.open = true; }, close: () => { node.open = false; },
        showPopover: () => {}, hidePopover: () => {},
        getBoundingClientRect: () => ({ top: 0, left: 0, right: 200, bottom: 40, width: 200, height: 40 }),
        getContext: () => ({ fillRect() {}, clearRect() {}, fillText() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, arcTo() {}, closePath() {}, fill() {}, stroke() {}, save() {}, restore() {}, scale() {}, measureText: () => ({ width: 42 }), createLinearGradient: () => ({ addColorStop() {} }) }),
      };
      return node;
    };
    const getEl = (id) => { if (!elements.has(id)) elements.set(id, makeNode('div', id)); return elements.get(id); };
    const modelPanel = makeNode('section', 'settings-model-panel');
    modelPanel.appendChild(getEl('settings-api-keys-card'));
    getEl('secret-provider-select').value = 'openrouter_api_key';
    getEl('setting-search-adapter').value = 'exa';
    getEl('setting-default-provider').value = 'gemini';
    getEl('setting-temperature').value = '0.3';
    getEl('setting-max-tool-steps').value = '18';
    getEl('setting-theme').value = 'system';
    getEl('setting-think-mode').value = 'auto';

    const mkStore = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
    const locUrl = new URL(started.url);
    const win = {
      location: { href: `${started.url}/`, origin: started.url, host: locUrl.host, hostname: locUrl.hostname, port: locUrl.port, pathname: '/', search: '', hash: '', reload() {}, replace() {} },
      history: { replaceState() {}, pushState() {} },
      navigator: { language: 'en-US', languages: ['en-US'], clipboard: { writeText: async () => {} }, userAgent: 'Mozilla/5.0 Macintosh' },
      localStorage: mkStore(), sessionStorage: mkStore(),
      document: { documentElement: makeNode('html'), body: makeNode('body'), head: makeNode('head'), activeElement: null, hidden: false, title: 'VOOL', hasFocus: () => true, getElementById: (id) => (elements.has(id) ? elements.get(id) : getEl(id)), createElement: (tg) => makeNode(tg), createElementNS: (_n, tg) => makeNode(tg), createTextNode: (tx) => ({ nodeType: 3, textContent: String(tx ?? '') }), createDocumentFragment: () => makeNode('fragment'), querySelector: (s) => (s?.startsWith('#') ? getEl(s.slice(1)) : null), querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} },
      fetch: async (input, init = {}) => {
        const u = typeof input === 'string' ? input : input?.url || '';
        return origFetch(u.startsWith('http') ? u : `${started.url}${u}`, { ...init, headers: { ...(init.headers || {}), 'X-Goblin-Session': started.sessionToken } });
      },
      EventSource: class { addEventListener() {} close() {} },
      AbortController, AbortSignal, TextDecoder, TextEncoder, URL, URLSearchParams, Blob, FormData, Headers, Request, Response,
      crypto: globalThis.crypto, performance: globalThis.performance,
      CSS: { escape: (s) => String(s) }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      requestAnimationFrame: (cb) => setTimeout(cb, 0), cancelAnimationFrame: clearTimeout,
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      IntersectionObserver: class { observe() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      focus() {}, open: () => null, confirm: () => true, alert() {}, addEventListener() {}, removeEventListener() {},
      setTimeout: (fn, ms, ...args) => { const tm = setTimeout(fn, ms, ...args); tm.unref?.(); return tm; },
      clearTimeout, setInterval: () => ({ unref() {} }), clearInterval() {}, console,
    };
    win.window = win; win.globalThis = win; win.self = win;
    const ctx = vm.createContext(win);
    win.__httpModules = {};
    for (const modPath of helperModules) {
      const rawMod = await origFetch(`${started.url}${modPath}`).then((r) => r.text());
      const exported = [];
      const tr = rawMod.replace(/^\s*export\s+(const|let|var|async\s+function|function)\s+([A-Za-z0-9_$]+)/gm, (_m, kw, nm) => { exported.push(nm); return `${kw} ${nm}`; });
      win.__httpModules[modPath] = vm.runInContext(`(function(){\n${tr}\nreturn { ${exported.join(', ')} };\n})()`, ctx);
    }
    const rawApp = await origFetch(`${started.url}/app.js`).then((r) => r.text());
    const trApp = rawApp.replace(/^\s*import\s*\{([^}]+)\}\s*from\s*['"](\/[A-Za-z0-9_.-]+\.js)['"];?\s*$/gm, (_m, sp, mp) => {
      const ds = sp.split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/\s+as\s+/g, ': ')).join(', ');
      return `const { ${ds} } = globalThis.__httpModules['${mp}'];`;
    });
    vm.runInContext(`${trApp}\nthis.__directHooks = { getState: () => state, buildDirectFreeTierOnboardingBox };`, ctx);

    for (let i = 0; i < 80 && !ctx.__directHooks.getState().bootCompleted; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(ctx.__directHooks.getState().bootCompleted, true);
    assert.deepEqual(wanAttempts, [], 'Cold boot with configured direct provider must emit 0 WAN packets');
    assert.equal(ollamaHits, 0, 'Cold boot + UI boot with direct default_provider must emit 0 local Ollama hits');

    const hz = await origFetch(`${started.url}/healthz`).then((r) => r.json());
    assert.equal(hz.ok, true);
    assert.deepEqual(wanAttempts, [], '/healthz with configured direct provider must emit 0 WAN packets');

    // Verify all 6 direct options exist in #provider-select + Settings card + Free $0 onboarding box
    const provOptLabels = getEl('provider-select').children.map((o) => `${o.value}:${o.textContent}`);
    for (const expected of [
      'gemini:Google Gemini (Direct · $0 Free Tier)',
      'groq:Groq (Direct · $0 Free Tier)',
      'anthropic:Anthropic (Direct)',
      'openai:OpenAI (Direct)',
      'deepseek:DeepSeek (Direct)',
      'xai:xAI Grok (Direct)',
    ]) {
      assert.equal(provOptLabels.some((l) => l.startsWith(expected)), true, `Missing #provider-select option ${expected}`);
    }
    assert.equal(elements.has('direct-byok-keys-card'), true, 'Settings Direct API Keys card must mount');
    const freeBox = ctx.__directHooks.buildDirectFreeTierOnboardingBox();
    assert.equal(freeBox?.getAttribute('id'), 'setup-free-direct-cloud-box');
  } finally {
    globalThis.fetch = origFetch;
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
