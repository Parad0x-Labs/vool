import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import {
  checkForSignedUpdate,
  downloadAndVerifySignedUpdate,
  signUpdateManifest,
} from '../../src/updater.mjs';
import {
  detectOsLocalePreferences,
  SUPPORTED_UI_LANGUAGES as SERVER_SUPPORTED_UI_LANGUAGES,
} from '../../src/system_info.mjs';
import {
  stageBundledNodeBinary,
  verifyMacOsNodeArch,
} from '../../desktop/scripts/stage_desktop_runtime.mjs';
import {
  BILINGUAL_DETECT_PROMPTS,
  SUPPORTED_UI_LANGUAGES,
  UI_DICTIONARIES,
  t,
  setActiveUiLanguage,
} from '../../public/i18n.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

async function reqJson(baseUrl, pathname, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, headers: res.headers, data };
}

async function postSse(baseUrl, pathname, bodyObj, extraHeaders = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(bodyObj),
  });
  const raw = await res.text();
  const events = [];
  let curEvent = 'message';
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      curEvent = 'message';
      continue;
    }
    if (trimmed.startsWith('event:')) {
      curEvent = trimmed.slice(6).trim();
    } else if (trimmed.startsWith('data:')) {
      try {
        events.push({ event: curEvent, data: JSON.parse(trimmed.slice(5).trim()) });
      } catch {
        events.push({ event: curEvent, data: trimmed.slice(5).trim() });
      }
    }
  }
  return { status: res.status, events, raw };
}

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

test('F019-20.1: Long-Thinking Ollama KV Continuity retains full >3,400-char in-turn thinking across tool steps and strips thinking across completed turns', async () => {
  const longThinking = `REASONING_START_${'K'.repeat(3370)}_REASONING_END`;
  assert.equal(longThinking.length, 3400);

  const chatCalls = [];
  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : {};

    if (req.method === 'GET' && req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [{ name: 'qwen3.5:9b', digest: 'sha256:rc12kv001', size: 6_000_000_000 }],
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size_vram: 6_000_000_000 }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools', 'thinking'],
          model_info: { 'general.context_length': 32768 },
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/api/chat') {
      chatCalls.push(body);
      const msgs = body.messages || [];
      const lastMsg = msgs[msgs.length - 1] || {};
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (chatCalls.length === 1) {
        // Turn 1 Step 1: emit 3,400 chars of thinking + a safe auto-allowed sys_info tool call
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: { role: 'assistant', content: '', thinking: longThinking.slice(0, 1800) },
            done: false,
          })}\n`,
        );
        res.end(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              thinking: longThinking.slice(1800),
              tool_calls: [{ id: 'tc_kv_1', function: { name: 'sys_info', arguments: { scope: 'time' } } }],
            },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 210,
            eval_count: 95,
          })}\n`,
        );
        return;
      }
      if (chatCalls.length === 2) {
        // Turn 1 Step 2 (after tool result)
        assert.equal(lastMsg.role, 'tool');
        res.end(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: { role: 'assistant', content: 'Turn 1 complete with full KV prefix intact.' },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 340,
            eval_count: 14,
          })}\n`,
        );
        return;
      }
      // Turn 2 Step 1
      res.end(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: 'Turn 2 complete.' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 360,
          eval_count: 8,
        })}\n`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc12-kv-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: false,
  });
  const { url } = await app.start();
  try {
    const created = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'KV Continuity', provider: 'ollama', selected_model: 'qwen3.5:9b' }),
    });
    assert.equal(created.status, 201);
    const chatId = created.data.chat.id;

    const turn1 = await postSse(url, `/api/chats/${chatId}/messages`, {
      text: 'Check current local time using sys_info.',
    });
    assert.equal(turn1.status, 200);
    assert.equal(chatCalls.length, 2);

    // Step 2 wire messages MUST retain all 3,400 chars of in-turn thinking without truncation!
    const step2Msgs = chatCalls[1].messages;
    const step2Assistant = step2Msgs.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.ok(step2Assistant, 'Expected assistant tool-call message in Step 2 wire history');
    assert.equal(step2Assistant.thinking, longThinking);
    assert.equal(step2Assistant.thinking.length, 3400);
    assert.equal(step2Assistant.thinking.includes('truncated'), false);

    // Turn 2: completed cross-turn wireToolHistory MUST strip thinking so past turns do not bloat prompt context
    const turn2 = await postSse(url, `/api/chats/${chatId}/messages`, {
      text: 'Follow-up turn check.',
    });
    assert.equal(turn2.status, 200);
    assert.equal(chatCalls.length, 3);
    const turn2Msgs = chatCalls[2].messages;
    const historicalToolAssistants = turn2Msgs.filter(
      (m) => m.role === 'assistant' && Array.isArray(m.tool_calls),
    );
    assert.equal(historicalToolAssistants.length, 1);
    assert.equal(
      Object.prototype.hasOwnProperty.call(historicalToolAssistants[0], 'thinking'),
      false,
      'Completed cross-turn wireToolHistory must strip thinking blocks',
    );
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-20.2: Single-Warm-Local-Model Enforcer unloads other resident Ollama models with keep_alive=0 before /api/chat without unloading active model', async () => {
  const wireEvents = [];
  const unloadPayloads = [];

  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : {};

    if (req.method === 'GET' && req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            { name: 'qwen3.5:9b', digest: 'sha256:qwen9b', size: 6_000_000_000 },
            { name: 'gpt-oss:20b', digest: 'sha256:gptoss20b', size: 13_500_000_000 },
            { name: 'phi4:latest', digest: 'sha256:phi4', size: 9_000_000_000 },
          ],
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/api/ps') {
      wireEvents.push('GET /api/ps');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            { name: 'gpt-oss:20b', size_vram: 13_500_000_000 },
            { name: 'qwen3.5:9b', size_vram: 6_000_000_000 },
          ],
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/api/generate') {
      wireEvents.push(`POST /api/generate:${body.model}:keep_alive=${body.keep_alive}`);
      unloadPayloads.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, response: '', done: true, done_reason: 'unload' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools'],
          model_info: { 'general.context_length': 32768 },
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/api/chat') {
      wireEvents.push(`POST /api/chat:${body.model}`);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(
        `${JSON.stringify({
          model: body.model,
          message: { role: 'assistant', content: 'Single warm model turn done.' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 100,
          eval_count: 10,
        })}\n`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc12-warm-ram-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: false,
  });
  const { url } = await app.start();
  try {
    const created = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'Warm RAM Enforcer', provider: 'ollama', selected_model: 'qwen3.5:9b' }),
    });
    const chatId = created.data.chat.id;

    wireEvents.length = 0;
    unloadPayloads.length = 0;
    const turnRes = await postSse(url, `/api/chats/${chatId}/messages`, {
      text: 'Hello active local model.',
    });
    assert.equal(turnRes.status, 200);

    // 1. Exactly gpt-oss:20b unloaded with keep_alive: 0, and qwen3.5:9b NOT unloaded
    assert.equal(unloadPayloads.length, 1);
    assert.deepEqual(unloadPayloads[0], {
      model: 'gpt-oss:20b',
      prompt: '',
      keep_alive: 0,
    });
    assert.equal(
      unloadPayloads.some((p) => p.model.startsWith('qwen3.5:9b')),
      false,
      'Active model must never be unloaded',
    );

    // 2. Unload MUST fire strictly BEFORE POST /api/chat
    const unloadIdx = wireEvents.indexOf('POST /api/generate:gpt-oss:20b:keep_alive=0');
    const chatIdx = wireEvents.indexOf('POST /api/chat:qwen3.5:9b');
    assert.ok(unloadIdx !== -1, `Expected unload event in [${wireEvents.join(', ')}]`);
    assert.ok(chatIdx !== -1, `Expected chat event in [${wireEvents.join(', ')}]`);
    assert.ok(unloadIdx < chatIdx, `Expected unload (${unloadIdx}) before /api/chat (${chatIdx})`);

    // 3. Also verify :latest tag equivalence (`phi4` vs `phi4:latest` must NOT unload `phi4:latest`)
    await app.ollama.unloadOtherLoadedModels('qwen3.5:9b');
    // Test direct `:latest` equivalence on OllamaClient
    unloadPayloads.length = 0;
    const psLatestMock = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const b = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.url === '/api/ps') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'phi4:latest' }, { name: 'gpt-oss:20b' }] }));
        return;
      }
      if (req.url === '/api/generate') {
        unloadPayloads.push(b);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ done: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const psLatestUrl = await listenEphemeral(psLatestMock);
    try {
      const { OllamaClient } = await import('../../src/ollama.mjs');
      const client = new OllamaClient(psLatestUrl);
      const resLatest = await client.unloadOtherLoadedModels('phi4');
      assert.deepEqual(resLatest.unloaded, ['gpt-oss:20b']);
      assert.equal(unloadPayloads.length, 1);
      assert.equal(unloadPayloads[0].model, 'gpt-oss:20b');
    } finally {
      await closeServer(psLatestMock);
    }
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-20.3: Real-Time Multi-Chat Local PA + Cloud Coding Isolation runs concurrently with 0 private memory leak to cloud and isolated scratchpads', async () => {
  const PRIVATE_SECRET = 'PRIVATE_PA_MEMORY_TOKEN_SAPPHIRE_9941';
  const ollamaBodies = [];
  const cloudBodies = [];
  const spans = {
    ollamaStart: 0,
    ollamaEnd: 0,
    cloudStart: 0,
    cloudEnd: 0,
  };

  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:locpa', size: 4096 }] }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b' }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
      return;
    }
    if (req.url === '/api/chat') {
      ollamaBodies.push(body);
      const msgs = body.messages || [];
      const last = msgs[msgs.length - 1] || {};
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (last.role !== 'tool') {
        spans.ollamaStart = Date.now();
        await new Promise((r) => setTimeout(r, 150));
        spans.ollamaEnd = Date.now();
        res.end(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'tc_local_scratch',
                  function: {
                    name: 'fs_write',
                    arguments: { path: 'marker.txt', content: 'LOCAL_ONLY' },
                  },
                },
              ],
            },
            done: true,
            done_reason: 'stop',
          })}\n`,
        );
        return;
      }
      const obs = JSON.parse(last.content || '{}');
      res.end(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: `Local PA scratchpad: ${String(obs.stdout || '').trim()}` },
          done: true,
          done_reason: 'stop',
        })}\n`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mockOpenRouter = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'anthropic/claude-haiku-4.5',
              name: 'Claude Haiku 4.5',
              context_length: 200000,
              supported_parameters: ['tools'],
              pricing: { prompt: '0.000001', completion: '0.000005' },
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/chat/completions') {
      cloudBodies.push(body);
      const msgs = body.messages || [];
      const last = msgs[msgs.length - 1] || {};
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (last.role !== 'tool') {
        spans.cloudStart = Date.now();
        await new Promise((r) => setTimeout(r, 150));
        spans.cloudEnd = Date.now();
        const chunk1 = JSON.stringify({
          id: 'cmpl_cloud_1',
          model: 'anthropic/claude-haiku-4.5',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'tc_cloud_scratch',
                    type: 'function',
                    function: {
                      name: 'fs_write',
                      arguments: JSON.stringify({ path: 'marker.txt', content: 'CLOUD_ONLY' }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        const chunk2 = JSON.stringify({
          id: 'cmpl_cloud_1',
          model: 'anthropic/claude-haiku-4.5',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 300, completion_tokens: 25, total_tokens: 325 },
        });
        res.end(`data: ${chunk1}\n\ndata: ${chunk2}\n\ndata: [DONE]\n\n`);
        return;
      }
      const obs = JSON.parse(last.content || '{}');
      const doneChunk = JSON.stringify({
        id: 'cmpl_cloud_2',
        model: 'anthropic/claude-haiku-4.5',
        choices: [
          {
            index: 0,
            delta: { content: `Cloud coding scratchpad: ${String(obs.stdout || '').trim()}` },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 360, completion_tokens: 15, total_tokens: 375 },
      });
      res.end(`data: ${doneChunk}\n\ndata: [DONE]\n\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const openRouterUrl = await listenEphemeral(mockOpenRouter);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc12-multichat-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc12-test-key');

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    openRouterBaseUrl: openRouterUrl,
    secretStore,
    requireSessionAuth: false,
  });
  const { url } = await app.start();
  try {
    // Store private personal memory and enforce cloud_memory_policy: 'exclude_all'
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ cloud_memory_policy: 'exclude_all' }),
    });
    const memRes = await reqJson(url, '/api/memory', {
      method: 'POST',
      body: JSON.stringify({
        key: 'pa_vault_codeword',
        value: `Personal assistant vault codeword: ${PRIVATE_SECRET}`,
      }),
    });
    assert.equal(memRes.status, 201);

    const localChat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'Local PA', provider: 'ollama', selected_model: 'qwen3.5:9b' }),
      })
    ).data.chat;
    const cloudChat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'Cloud Coding',
          provider: 'openrouter',
          selected_model: 'anthropic/claude-haiku-4.5',
        }),
      })
    ).data.chat;

    // Fire BOTH turns simultaneously!
    const [localTurn, cloudTurn] = await Promise.all([
      postSse(url, `/api/chats/${localChat.id}/messages`, { text: 'Run quick scratchpad check locally.' }),
      postSse(url, `/api/chats/${cloudChat.id}/messages`, { text: 'Run quick scratchpad check in cloud chat.' }),
    ]);
    assert.equal(localTurn.status, 200);
    assert.equal(cloudTurn.status, 200);

    // 1. Overlapping execution across separate ollamaPool and cloudPool
    assert.ok(spans.ollamaStart > 0 && spans.cloudStart > 0);
    assert.ok(
      spans.ollamaStart < spans.cloudEnd && spans.cloudStart < spans.ollamaEnd,
      `Expected simultaneous overlap between local (${spans.ollamaStart}..${spans.ollamaEnd}) and cloud (${spans.cloudStart}..${spans.cloudEnd})`,
    );

    // 2. Private memory available locally, 0 bytes leaked to cloud wire payloads
    const localWireRaw = JSON.stringify(ollamaBodies);
    const cloudWireRaw = JSON.stringify(cloudBodies);
    assert.equal(localWireRaw.includes(PRIVATE_SECRET), true, 'Local Ollama PA chat must receive personal memory');
    assert.equal(cloudWireRaw.includes(PRIVATE_SECRET), false, 'Cloud OpenRouter wire calls must contain 0 private memory bytes');

    // 3. Per-chat scratchpads are strictly isolated on disk
    const scratchLocal = localChat.workspace_root;
    const scratchCloud = cloudChat.workspace_root;
    assert.ok(scratchLocal && scratchCloud);
    assert.notEqual(scratchLocal, scratchCloud);
    assert.equal(fs.readFileSync(path.join(scratchLocal, 'marker.txt'), 'utf8'), 'LOCAL_ONLY');
    assert.equal(fs.readFileSync(path.join(scratchCloud, 'marker.txt'), 'utf8'), 'CLOUD_ONLY');
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    await closeServer(mockOpenRouter);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-20.4: Dual-Arch Sidecar Guard rejects mismatched Mach-O arch & Updater blocks HTTPS->HTTP redirect downgrades and leading-dot filenames', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc12-arch-updater-'));
  try {
    // 1. Dual-Arch Mach-O Sidecar Guard on macOS
    if (process.platform === 'darwin' && process.arch === 'arm64') {
      const arm64Check = verifyMacOsNodeArch(process.execPath, 'aarch64-apple-darwin');
      assert.ok(arm64Check.archs.includes('arm64'));
      assert.throws(
        () =>
          stageBundledNodeBinary({
            targetTriple: 'x86_64-apple-darwin',
            nodeBin: process.execPath,
            binariesDir: path.join(tmp, 'bins'),
          }),
        /Mach-O CPU architecture mismatch.*x86_64-apple-darwin.*expected x86_64/i,
      );
    }

    // 2. Signed Update Manifest resolves distinct darwin-arm64 and darwin-x64 packages
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const armBytes = Buffer.from('VOOL-RC12-ARM64-DMG-BINARY');
    const x64Bytes = Buffer.from('VOOL-RC12-X64-DMG-BINARY');
    const armSha = crypto.createHash('sha256').update(armBytes).digest('hex');
    const x64Sha = crypto.createHash('sha256').update(x64Bytes).digest('hex');

    const dualManifest = signUpdateManifest(
      {
        version: '0.40.0-goblin.040',
        published_at: '2026-12-21T18:00:00Z',
        notes_summary: 'Dual-arch Apple Silicon + Intel macOS signed release.',
        platforms: {
          'darwin-arm64': {
            url: 'https://updates.vool.example/releases/VOOL_0.40.0_aarch64.dmg',
            sha256: armSha,
            size_bytes: armBytes.length,
            filename: 'VOOL_0.40.0_aarch64.dmg',
          },
          'darwin-x64': {
            url: 'https://updates.vool.example/releases/VOOL_0.40.0_x64.dmg',
            sha256: x64Sha,
            size_bytes: x64Bytes.length,
            filename: 'VOOL_0.40.0_x64.dmg',
          },
        },
      },
      privPem,
    );

    const httpsManifestFetch = async (reqUrl) => ({
      ok: true,
      status: 200,
      url: String(reqUrl),
      json: async () => dualManifest,
    });

    const checkArm = await checkForSignedUpdate({
      manifestUrl: 'https://updates.vool.example/latest.json',
      publicKeyPem: pubPem,
      currentVersion: '0.39.0-goblin.039',
      platformKey: 'darwin-arm64',
      fetchImpl: httpsManifestFetch,
    });
    assert.equal(checkArm.ok, true);
    assert.equal(checkArm.update_available, true);
    assert.equal(checkArm.platform_asset.filename, 'VOOL_0.40.0_aarch64.dmg');
    assert.equal(checkArm.platform_asset.sha256, armSha);

    const checkX64 = await checkForSignedUpdate({
      manifestUrl: 'https://updates.vool.example/latest.json',
      publicKeyPem: pubPem,
      currentVersion: '0.39.0-goblin.039',
      platformKey: 'darwin-x64',
      fetchImpl: httpsManifestFetch,
    });
    assert.equal(checkX64.ok, true);
    assert.equal(checkX64.update_available, true);
    assert.equal(checkX64.platform_asset.filename, 'VOOL_0.40.0_x64.dmg');
    assert.equal(checkX64.platform_asset.sha256, x64Sha);

    // 3. Leading-dot filename rejection
    const dotFileManifest = signUpdateManifest(
      {
        version: '0.40.0-goblin.040',
        platforms: {
          'darwin-arm64': {
            url: 'https://updates.vool.example/releases/.hidden.dmg',
            sha256: armSha,
            size_bytes: armBytes.length,
            filename: '.hidden.dmg',
          },
        },
      },
      privPem,
    );
    const dotCheck = await checkForSignedUpdate({
      manifestUrl: 'https://updates.vool.example/latest.json',
      publicKeyPem: pubPem,
      currentVersion: '0.39.0-goblin.039',
      platformKey: 'darwin-arm64',
      fetchImpl: async (reqUrl) => ({
        ok: true,
        status: 200,
        url: String(reqUrl),
        json: async () => dotFileManifest,
      }),
    });
    assert.equal(dotCheck.ok, false);
    assert.equal(dotCheck.error_code, 'invalid_filename');

    // 4. HTTPS -> HTTP redirect downgrade on manifest fetch MUST return insecure_redirect_blocked
    const downgradedManifestCheck = await checkForSignedUpdate({
      manifestUrl: 'https://updates.vool.example/latest.json',
      publicKeyPem: pubPem,
      currentVersion: '0.39.0-goblin.039',
      platformKey: 'darwin-arm64',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        url: 'http://cdn-downgrade.insecure.example/latest.json',
        json: async () => dualManifest,
      }),
    });
    assert.equal(downgradedManifestCheck.ok, false);
    assert.equal(downgradedManifestCheck.error_code, 'insecure_redirect_blocked');

    // 5. HTTPS -> HTTP redirect downgrade on binary package download MUST return insecure_redirect_blocked
    const profileDir = path.join(tmp, 'profile');
    const downgradedBinaryDl = await downloadAndVerifySignedUpdate({
      manifestUrl: 'https://updates.vool.example/latest.json',
      publicKeyPem: pubPem,
      currentVersion: '0.39.0-goblin.039',
      profileDir,
      platformKey: 'darwin-arm64',
      fetchImpl: async (reqUrl) => {
        if (String(reqUrl).endsWith('/latest.json')) {
          return {
            ok: true,
            status: 200,
            url: String(reqUrl),
            json: async () => dualManifest,
          };
        }
        return {
          ok: true,
          status: 200,
          url: 'http://mirror-downgrade.insecure.example/VOOL_0.40.0_aarch64.dmg',
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(armBytes);
              controller.close();
            },
          }),
        };
      },
    });
    assert.equal(downgradedBinaryDl.ok, false);
    assert.equal(downgradedBinaryDl.error_code, 'insecure_redirect_blocked');
    assert.equal(
      fs.existsSync(path.join(profileDir, 'updates', 'VOOL_0.40.0_aarch64.dmg')),
      false,
      'Insecure redirected update download must never be saved to disk',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-20.5: 8-Language Pack, AppleLanguages bilingual detection, strict CSP, and zero LLM system-prompt token bloat', async () => {
  // 1. Dictionary completeness, non-empty strings, < 35 KB budget, and strict CSP
  assert.deepEqual(SUPPORTED_UI_LANGUAGES, ['en', 'es', 'zh', 'pt', 'de', 'fr', 'ja', 'ko']);
  assert.deepEqual(SERVER_SUPPORTED_UI_LANGUAGES, SUPPORTED_UI_LANGUAGES);

  const i18nPath = path.join(PUBLIC_DIR, 'i18n.js');
  const i18nStat = fs.statSync(i18nPath);
  assert.ok(
    i18nStat.size < 35 * 1024,
    `Expected public/i18n.js < 35 KiB (35840 bytes), got ${i18nStat.size} bytes`,
  );

  const enKeys = Object.keys(UI_DICTIONARIES.en);
  assert.ok(enKeys.length >= 75, `Expected comprehensive UI dictionary keys, got ${enKeys.length}`);
  for (const lang of SUPPORTED_UI_LANGUAGES) {
    const dict = UI_DICTIONARIES[lang];
    assert.ok(dict, `Missing UI dictionary for ${lang}`);
    for (const key of enKeys) {
      assert.equal(typeof dict[key], 'string', `Missing key "${key}" in language "${lang}"`);
      assert.ok(dict[key].trim().length > 0, `Empty translation for "${key}" in language "${lang}"`);
    }
    if (lang !== 'en') {
      const prompt = BILINGUAL_DETECT_PROMPTS[lang];
      assert.ok(prompt, `Missing bilingual auto-detect prompt for ${lang}`);
      assert.ok(prompt.nativeLine.length > 10);
      assert.match(prompt.englishLine, /^We detected .+ on your machine\. Switch VOOL to .+\? You can change this anytime in Settings\.$/);
      assert.match(prompt.acceptLabel, /· Yes$/);
      assert.equal(prompt.declineLabel, 'English · No');
    }
  }

  // Interpolation & graceful English fallback check
  setActiveUiLanguage('es');
  assert.equal(t('explorer.new_chat'), '+ Nuevo chat');
  assert.equal(t('topbar.update_pill', { ver: '0.40' }), 'Actualizar v0.40');
  assert.equal(t('unknown.nonexistent.key'), 'unknown.nonexistent.key');
  setActiveUiLanguage('en');

  // Strict CSP scan on public/i18n.js, public/app.js, public/index.html
  for (const rel of ['i18n.js', 'app.js', 'index.html']) {
    const src = fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');
    assert.equal(/\.(innerHTML|outerHTML)\b|insertAdjacentHTML\s*\(/.test(src), false, `CSP DOM HTML violation in public/${rel}`);
    assert.equal(/\bstyle\s*=\s*["']|setAttribute\s*\(\s*['"]style['"]/.test(src), false, `CSP inline style violation in public/${rel}`);
  }

  // 2. macOS AppleLanguages -> suggested_ui_language mapping
  const esLoc = detectOsLocalePreferences({
    appleLanguagesRawOverride: '(\n    "es-ES",\n    "en-LT"\n)',
  });
  assert.equal(esLoc.preferred_language_raw, 'es-ES');
  assert.equal(esLoc.suggested_ui_language, 'es');

  const zhLoc = detectOsLocalePreferences({
    appleLanguagesRawOverride: '(\n    "zh-Hans-CN",\n    "en-US"\n)',
  });
  assert.equal(zhLoc.preferred_language_raw, 'zh-Hans-CN');
  assert.equal(zhLoc.suggested_ui_language, 'zh');

  const fallbackLoc = detectOsLocalePreferences({
    appleLanguagesRawOverride: '(\n    "lt-LT"\n)',
  });
  assert.equal(fallbackLoc.preferred_language_raw, 'lt-LT');
  assert.equal(fallbackLoc.suggested_ui_language, 'en');

  // 3. Server settings validation (400 on invalid ui_language) + Zero LLM System-Prompt Token Bloat Gate
  const capturedPrompts = [];
  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:i18n0', size: 4096 }] }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b' }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
      return;
    }
    if (req.url === '/api/chat') {
      const sysMsg = (body.messages || []).find((m) => m.role === 'system');
      capturedPrompts.push(sysMsg?.content || '');
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: 'OK' },
          done: true,
          done_reason: 'stop',
        })}\n`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc12-i18n-srv-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: false,
  });
  const { url } = await app.start();
  try {
    const getInitial = await reqJson(url, '/api/settings');
    assert.equal(getInitial.status, 200);
    assert.equal(getInitial.data.settings.ui_language, 'en');
    assert.equal(getInitial.data.settings.ui_language_prompted, false);
    assert.ok(getInitial.data.locale_preferences, 'GET /api/settings must expose locale_preferences');
    assert.ok(
      SUPPORTED_UI_LANGUAGES.includes(getInitial.data.locale_preferences.suggested_ui_language),
    );

    // Invalid ui_language MUST return HTTP 400
    const badPatch = await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ ui_language: 'klingon' }),
    });
    assert.equal(badPatch.status, 400);

    // Run identical prompt under ui_language='en' vs ui_language='ja' -> system prompt MUST be byte-for-byte identical (0 extra tokens!)
    const chatEn = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'Lang Token Parity EN', provider: 'ollama', selected_model: 'qwen3.5:9b' }),
      })
    ).data.chat;
    await postSse(url, `/api/chats/${chatEn.id}/messages`, { text: 'Ping.' });

    const goodPatch = await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ ui_language: 'ja', ui_language_prompted: true }),
    });
    assert.equal(goodPatch.status, 200);
    assert.equal(goodPatch.data.settings.ui_language, 'ja');
    assert.equal(goodPatch.data.settings.ui_language_prompted, true);

    const chatJa = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'Lang Token Parity JA', provider: 'ollama', selected_model: 'qwen3.5:9b' }),
      })
    ).data.chat;
    await postSse(url, `/api/chats/${chatJa.id}/messages`, { text: 'Ping.' });

    assert.equal(capturedPrompts.length, 2);
    const normPrompt = (s) => s.replace(/chat-[a-f0-9-]+/g, '<CHAT_ID>');
    assert.equal(
      normPrompt(capturedPrompts[1]),
      normPrompt(capturedPrompts[0]),
      'UI language switch must add 0 extra characters/tokens to the LLM system prompt',
    );
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
