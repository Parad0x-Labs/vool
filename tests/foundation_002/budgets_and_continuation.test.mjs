import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveOutputBudget } from '../../src/budget.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { safeWriteBytes } from '../../src/workspace.mjs';

test('resolveOutputBudget uses model-aware auto budgets for thinking vs standard models and honors user override', () => {
  const std = resolveOutputBudget({
    modelInfo: { supports_thinking: false, capabilities: ['completion', 'tools'] },
    effectiveContext: 16384,
    maxOutputOverride: null,
    thinkMode: 'auto',
  });
  assert.equal(std.tokens, 2048);
  assert.equal(std.source, 'model_aware_standard_auto');

  const thinkLarge = resolveOutputBudget({
    modelInfo: { supports_thinking: true, capabilities: ['completion', 'tools', 'thinking'] },
    effectiveContext: 24576,
    maxOutputOverride: null,
    thinkMode: 'auto',
  });
  assert.equal(thinkLarge.tokens, 4096);
  assert.equal(thinkLarge.source, 'model_aware_thinking_auto');

  const think8k = resolveOutputBudget({
    modelInfo: { supports_thinking: true, capabilities: ['completion', 'tools', 'thinking'] },
    effectiveContext: 8192,
    maxOutputOverride: null,
    thinkMode: 'auto',
  });
  assert.equal(think8k.tokens, 2867); // floor(8192 * 0.35)

  const thinkOff = resolveOutputBudget({
    modelInfo: { supports_thinking: true, capabilities: ['completion', 'tools', 'thinking'] },
    effectiveContext: 24576,
    maxOutputOverride: null,
    thinkMode: 'off',
  });
  assert.equal(thinkOff.tokens, 2048);

  const override = resolveOutputBudget({
    modelInfo: { supports_thinking: true },
    effectiveContext: 16384,
    maxOutputOverride: 4096,
    thinkMode: 'auto',
  });
  assert.equal(override.tokens, 4096);
  assert.equal(override.source, 'user_override');
});

test('long progressive tool task pauses cleanly as needs_continuation at step budget and finishes via user Continue', async () => {
  let stepCounter = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'coder:9b', digest: 'sha256:c', size: 100 }] }));
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 16384 } }));
    }
    if (req.url === '/api/chat') {
      stepCounter += 1;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (stepCounter <= 4) {
        // Perform 4 distinct successful file reads across 4 steps
        res.write(JSON.stringify({
          model: 'coder:9b',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: `step_${stepCounter}`, function: { name: 'fs_read', arguments: { path: `f${stepCounter}.txt` } } }],
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 100 + stepCounter * 20,
          eval_count: 12,
        }) + '\n');
        return res.end();
      }
      res.write(JSON.stringify({
        model: 'coder:9b',
        message: { role: 'assistant', content: 'All 4 files inspected cleanly after continuation.' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 260,
        eval_count: 10,
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-002-cont-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  try {
    const { url } = await app.start();
    // Set step budget to 2 so the 4-step progressive task pauses cleanly after 2 steps
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ max_tool_steps: 2 }),
    });
    const chat = (await (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).chat;
    const ws = (await (await fetch(`${url}/api/chats/${chat.id}/workspace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder_name: 'cont-ws' }),
    })).json()).chat.workspace_root;
    for (let i = 1; i <= 4; i++) safeWriteBytes(ws, `f${i}.txt`, `value=${i}`, { mode: 'create_only' });

    const sse1 = await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Inspect all 4 files.' }),
    })).text();
    assert.ok(sse1.includes('event: turn_needs_continuation'));
    const st1 = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st1.turns[0].status, 'needs_continuation');
    assert.equal(st1.tool_calls_by_turn[st1.turns[0].id].length, 2);

    // User clicks Continue (+8 steps) -> finishes remaining 2 reads + final summary cleanly!
    const sse2 = await (await fetch(`${url}/api/chats/${chat.id}/turns/${st1.turns[0].id}/continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extra_steps: 8 }),
    })).text();
    assert.ok(sse2.includes('event: turn_done'));
    const st2 = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st2.turns[0].status, 'completed');
    assert.equal(st2.turns[0].assistant_text, 'All 4 files inspected cleanly after continuation.');
    assert.equal(st2.tool_calls_by_turn[st2.turns[0].id].length, 4);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bounded single empty_thinking_only recovery flips think=false once after completed tool work while keeping KV-prefix tools stable', async () => {
  const seenThinkFlags = [];
  let callNum = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'think-mlx:9b', digest: 'sha256:tm', size: 100 }] }));
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 16384 } }));
    }
    if (req.url === '/api/chat') {
      callNum += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenThinkFlags.push({ callNum, think: body.think, tools: body.tools ? body.tools.length : 0 });
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (callNum === 1) {
        res.write(JSON.stringify({
          model: 'think-mlx:9b',
          message: { role: 'assistant', thinking: 'Checking time.', content: '', tool_calls: [{ id: 't1', function: { name: 'system_info', arguments: { scope: 'time' } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      if (callNum === 2) {
        // Simulate Ollama MLX stopping with thinking only and empty content!
        res.write(JSON.stringify({
          model: 'think-mlx:9b',
          message: { role: 'assistant', thinking: 'I got the time and will present it.', content: '' },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      // Call 3: recovery call with think=false and tools=null succeeds cleanly
      res.write(JSON.stringify({
        model: 'think-mlx:9b',
        message: { role: 'assistant', content: 'Verified local time reported cleanly.' },
        done: true,
        done_reason: 'stop',
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-002-think-rec-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  try {
    const { url } = await app.start();
    const chat = (await (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).chat;
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'What time is it?' }),
    })).text();
    const st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const det = await (await fetch(`${url}/api/turns/${st.turns[0].id}/details`)).json();
    assert.equal(det.turn.status, 'completed');
    assert.equal(det.turn.assistant_text, 'Verified local time reported cleanly.');
    assert.equal(det.provider_calls.length, 3);
    assert.equal(det.provider_calls[2].retry_reason, 'empty_thinking_only_recovery');
    assert.equal(seenThinkFlags[2].think, false);
    // Foundation 004: keep tools stable in prompt prefix to preserve Ollama KV cache (measured 30-60x faster
    // prompt_eval_ms on qwen3.5:9b); client-side forced-final still blocks any extra tool executions.
    assert.equal(seenThinkFlags[2].tools, seenThinkFlags[0].tools);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
