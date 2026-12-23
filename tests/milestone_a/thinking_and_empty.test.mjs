import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StreamingThinkScrubber, OllamaClient } from '../../src/ollama.mjs';
import { GoblinDB } from '../../src/db.mjs';
import { ChatRuntime } from '../../src/chat_runtime.mjs';

test('StreamingThinkScrubber splits <think> across chunks without eating inline prose mentions', () => {
  const scrubber = new StreamingThinkScrubber();
  const chunks = ['<thi', 'nk>step 1\nstep 2</th', 'ink>\nFinal answer mentions <think> inline.'];
  let vis = '';
  let thk = '';
  for (const c of chunks) {
    const out = scrubber.feed(c);
    vis += out.visible;
    thk += out.thinking;
  }
  const fl = scrubber.flush();
  vis += fl.visible;
  thk += fl.thinking;

  assert.equal(thk, 'step 1\nstep 2');
  assert.equal(vis, 'Final answer mentions <think> inline.');
});

async function withMockOllama(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-test-'));
  const db = new GoblinDB(path.join(tmpDir, 'goblin.sqlite'));
  const ollama = new OllamaClient(`http://127.0.0.1:${port}`);
  const runtime = new ChatRuntime({ db, ollama, config: { ownerId: 'owner_local' } });
  try {
    await fn({ port, db, ollama, runtime, tmpDir });
  } finally {
    db.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('thinking-only empty completion never renders a blank completed turn', async () => {
  await withMockOllama(
    (req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            models: [{ name: 'mock-think:9b', digest: 'sha256:abc123', size: 1000 }],
          }),
        );
      }
      if (req.url === '/api/show') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            capabilities: ['completion', 'thinking'],
            details: { parameter_size: '9B' },
            model_info: { 'mock.context_length': 16384 },
          }),
        );
      }
      if (req.url === '/api/chat') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ model: 'mock-think:9b', message: { role: 'assistant', thinking: 'Reasoning silently...', content: '' }, done: false }) + '\n');
        res.write(JSON.stringify({ model: 'mock-think:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 42, eval_count: 15 }) + '\n');
        return res.end();
      }
      res.writeHead(404);
      res.end();
    },
    async ({ db, runtime }) => {
      const chat = db.createChat({ selectedModel: 'mock-think:9b' });
      const events = [];
      const turn = await runtime.runTurn({
        chatId: chat.id,
        userText: 'Explain gravity',
        onEvent: (name, payload) => events.push({ name, payload }),
      });
      assert.equal(turn.status, 'failed');
      assert.equal(turn.error_code, 'empty_thinking_only');
      assert.equal(turn.thinking_text, 'Reasoning silently...');
      assert.equal(turn.assistant_text, '');
      assert.ok(events.some((e) => e.name === 'turn_error'));
      // Provider call telemetry still captured accurately
      const calls = db.listProviderCallsForTurn(turn.id);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].prompt_eval_count, 42);
      assert.equal(calls[0].eval_count, 15);
    },
  );
});

test('unexpected stream disconnect surfaces recoverable failed turn and missing metrics stay null', async () => {
  await withMockOllama(
    (req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ models: [{ name: 'mock-drop:7b', digest: 'sha256:def456', size: 1000 }] }));
      }
      if (req.url === '/api/show') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Omit context_length intentionally to verify unverified capacity handling
        return res.end(JSON.stringify({ capabilities: ['completion'], details: {} }));
      }
      if (req.url === '/api/chat') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ model: 'mock-drop:7b', message: { role: 'assistant', content: 'Halfway ' }, done: false }) + '\n');
        return res.end(); // EOF without done: true
      }
      res.writeHead(404);
      res.end();
    },
    async ({ db, runtime }) => {
      const chat = db.createChat({ selectedModel: 'mock-drop:7b' });
      const turn = await runtime.runTurn({ chatId: chat.id, userText: 'Hello' });
      assert.equal(turn.status, 'failed');
      assert.equal(turn.error_code, 'stream_disconnected');
      assert.equal(turn.assistant_text, 'Halfway ');
      assert.equal(turn.budget.capacity_verified, false);
      const calls = db.listProviderCallsForTurn(turn.id);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].prompt_eval_count, null);
      assert.equal(calls[0].eval_count, null);
    },
  );
});
