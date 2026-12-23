import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';

test('cancelling an active generation aborts upstream Ollama stream, keeps partial text, and allows subsequent turns', async () => {
  let upstreamAborted = false;
  let chatCallCount = 0;
  const activeTimers = new Set();

  const mockOllama = http.createServer((req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'slow-model:7b', digest: 'sha256:999', size: 1000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion'], details: { parameter_size: '7B' }, model_info: { 'm.context_length': 16384 } }));
    }
    if (req.url === '/api/chat') {
      chatCallCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (chatCallCount === 1) {
        res.write(JSON.stringify({ model: 'slow-model:7b', message: { role: 'assistant', content: 'Partial chunk 1. ' }, done: false }) + '\n');
        const timer = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(JSON.stringify({ model: 'slow-model:7b', message: { role: 'assistant', content: 'more ' }, done: false }) + '\n');
          }
        }, 80);
        activeTimers.add(timer);
        const onAbort = () => {
          upstreamAborted = true;
          clearInterval(timer);
          activeTimers.delete(timer);
        };
        req.on('close', onAbort);
        res.on('close', onAbort);
        return;
      }
      // Second turn finishes cleanly
      res.write(JSON.stringify({ model: 'slow-model:7b', message: { role: 'assistant', content: 'Recovered cleanly!' }, done: false }) + '\n');
      res.write(JSON.stringify({ model: 'slow-model:7b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 18, eval_count: 4 }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const mockPort = mockOllama.address().port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-cancel-'));

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmpDir, 'profile'),
    workspaceBase: path.join(tmpDir, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${mockPort}`,
  });

  try {
    const { url } = await app.start();
    const created = await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: 'slow-model:7b' }),
    })).json();
    const chatId = created.chat.id;

    // Start streaming SSE turn 1
    const sseRes = await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Write a very long story' }),
    });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let seenDelta = false;
    let sseText = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
      if (!seenDelta && sseText.includes('Partial chunk 1.')) {
        seenDelta = true;
        const cancelRes = await (await fetch(`${url}/api/chats/${chatId}/cancel`, { method: 'POST' })).json();
        assert.equal(cancelRes.cancelled, true);
      }
    }

    assert.equal(seenDelta, true);
    assert.ok(sseText.includes('event: turn_cancelled'));
    for (let i = 0; i < 20 && !upstreamAborted; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(upstreamAborted, true);

    // Check persisted partial turn
    const chatState = await (await fetch(`${url}/api/chats/${chatId}`)).json();
    assert.equal(chatState.turns.length, 1);
    assert.equal(chatState.turns[0].status, 'cancelled');
    assert.ok(chatState.turns[0].assistant_text.startsWith('Partial chunk 1.'));
    assert.equal(chatState.is_running, false);

    // Next turn recovers cleanly
    const sseRes2 = await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Are you still responsive?' }),
    });
    const text2 = await sseRes2.text();
    assert.ok(text2.includes('event: turn_done'));
    assert.ok(text2.includes('Recovered cleanly!'));
  } finally {
    for (const tm of activeTimers) clearInterval(tm);
    activeTimers.clear();
    await app.stop();
    mockOllama.closeAllConnections?.();
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
