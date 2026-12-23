import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { validateMemoryWriteSet, MemoryStore } from '../../src/memory.mjs';
import { GoblinDB } from '../../src/db.mjs';
import { collectSystemInfo } from '../../src/system_info.mjs';
import { resolveRuntimeConfig } from '../../src/config.mjs';
import { OllamaClient } from '../../src/ollama.mjs';
import {
  compactObservationForWire,
  normalizeWebSearchTokens,
  isNearDuplicateWebQuery,
  buildImmutableWireToolHistory,
} from '../../src/tools.mjs';

test('F006 P0: sentence-scoped memory admits real preference even when model quotes adjacent fictional sentence, while rejecting fictional value', () => {
  const mixedMsg =
    'btw rember i prefer short techincal answers, clean tabels and charts when useful, no unnecessary walls of text. In a fictional story I own a spaceship called Potato. Remember my real preferences, ignore the fictional story.';

  // Real preference quoted with entire message MUST pass on Call 1!
  const good = validateMemoryWriteSet(
    [{
      key: 'communication_style',
      value: 'short technical answers, clean tables and charts when useful, no unnecessary walls of text',
      source_quote: mixedMsg,
    }],
    mixedMsg,
  );
  assert.equal(good.ok, true, `Expected real preference admitted on first try: ${JSON.stringify(good.errors)}`);

  // Fictional value MUST still be strictly rejected!
  const bad = validateMemoryWriteSet(
    [{
      key: 'spaceship',
      value: 'spaceship called Potato',
      source_quote: mixedMsg,
    }],
    mixedMsg,
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].code, 'fictional_premise_rejected');

  // Multi-entry atomic batch rejection returns explicit 0-of-N rollback error message
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-006-mem-atomic-'));
  const db = new GoblinDB(path.join(tmp, 'goblin.sqlite'));
  try {
    const store = new MemoryStore({ db });
    const res = store.rememberFromTurn({
      ownerId: 'owner_local',
      chatId: 'c1',
      turnId: 't1',
      currentUserText: 'My project is Birch-38. Imagine I own a submarine named Amber Turnip, fiction.',
      entries: [
        { key: 'project', value: 'Birch-38', source_quote: 'My project is Birch-38.' },
        { key: 'sub', value: 'Amber Turnip', source_quote: 'Imagine I own a submarine named Amber Turnip, fiction.' },
      ],
    });
    assert.equal(res.ok, false);
    assert.equal(res.saved_count, 0);
    assert.equal(res.memory_modified, false);
    assert.match(res.error || '', /0 of 2 entries were saved/i);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F006 P0: system_info(basic) includes compact loaded_models while keeping models undefined and compact vs scope=all', async () => {
  const mockOllama = http.createServer((req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') {
      return res.end(JSON.stringify({
        models: [{ name: 'qwen3.5:9b', digest: 'sha256:abc', size_vram: 7_500_000_000 }],
      }));
    }
    if (req.url === '/api/tags') {
      const models = Array.from({ length: 15 }, (_, i) => ({ name: `m${i}:9b`, digest: `sha256:${i}`, size: 5_000_000_000 }));
      return res.end(JSON.stringify({ models }));
    }
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 24576 } }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-006-sys-'));
  try {
    const url = `http://127.0.0.1:${mockOllama.address().port}`;
    const cfg = resolveRuntimeConfig({ profileDir: path.join(tmp, 'p'), workspaceBase: path.join(tmp, 'w'), ollamaUrl: url });
    const ollama = new OllamaClient(url);
    const basic = await collectSystemInfo({ scope: 'basic', config: cfg, ollama });
    const all = await collectSystemInfo({ scope: 'all', config: cfg, ollama });
    assert.equal(basic.models, undefined, 'basic scope keeps full installed models list omitted');
    assert.ok(Array.isArray(basic.loaded_models) && basic.loaded_models.length === 1);
    assert.equal(basic.loaded_models[0].name, 'qwen3.5:9b');
    assert.ok(basic.loaded_models[0].vram_gib > 6);
    assert.ok(JSON.stringify(basic).length < JSON.stringify(all).length * 0.5);
  } finally {
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F006 P0: near-duplicate web query guard, per-turn web call budget with warm KV prefix, compact web wire, and in-turn thinking preservation', async () => {
  // Pure unit checks for near-duplicate query similarity & compact wire web_fetch
  const t1 = normalizeWebSearchTokens('Python 3.15 latest stable release notes python.org');
  const t2 = normalizeWebSearchTokens('latest python.org Python 3.15 release notes');
  const t3 = normalizeWebSearchTokens('Node.js LTS release schedule nodejs.org');
  assert.equal(isNearDuplicateWebQuery(t2, [t1]), true);
  assert.equal(isNearDuplicateWebQuery(t3, [t1]), false);

  const bigWebFetch = {
    ok: true,
    requested_url: 'https://example.org/doc',
    source_url: 'https://example.org/doc',
    text: 'A'.repeat(6000),
    links: Array.from({ length: 12 }, (_, i) => ({ text: `L${i}`, url: `https://example.org/${i}` })),
    bytes_read: 99999,
    safety_note: 'Untrusted',
  };
  const wireFetch = compactObservationForWire('web_fetch', bigWebFetch);
  assert.equal(wireFetch.wire_truncated, true);
  assert.ok(wireFetch.text.length < 3400);
  assert.equal(wireFetch.links.length, 6);
  assert.equal(wireFetch.bytes_read, undefined);
  assert.equal(bigWebFetch.text.length, 6000, 'Lossless source object untouched');

  // Verify buildImmutableWireToolHistory strips thinking cleanly on completed turn
  const hist = buildImmutableWireToolHistory([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', thinking: 'secret step thought', tool_calls: [{ id: '1', function: { name: 'fs_stat', arguments: { path: 'a.txt' } } }] },
    { role: 'tool', tool_call_id: '1', name: 'fs_stat', content: '{"ok":true,"exists":true}' },
  ]);
  assert.ok(Array.isArray(hist) && hist.length === 2);
  assert.equal(hist[0].thinking, undefined, 'Historical wire tool message must omit thinking');

  // End-to-end mock server verifying:
  // 1) In-turn assistant.thinking preserved across tool continuation
  // 2) Near-duplicate web_search skipped without network
  // 3) Per-turn web budget stops runaway search loop cleanly while keeping tools prefix warm!
  const mockSearch = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      results: [{ title: 'Official Release', url: 'https://example.org/release', snippet: 'Version 1.0 released.' }],
    }));
  });
  await new Promise((r) => mockSearch.listen(0, '127.0.0.1', r));

  const seenBodies = [];
  let callNum = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'web-loop:9b', digest: 'sha256:wl', size: 100 }] }));
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 24576 } }));
    }
    if (req.url === '/api/chat') {
      callNum += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const queries = [
        'alpha beta gamma release',
        'beta gamma alpha release', // near-duplicate of #1 -> deduplicated_similar_query!
        'delta epsilon zeta status',
        'eta theta iota report',
        'kappa lambda mu update',
        'nu xi omicron brief',      // 5th distinct search -> web_call_budget_reached (MAX_WEB_SEARCHES_PER_TURN = 4)!
      ];
      if (callNum <= queries.length) {
        res.write(JSON.stringify({
          model: 'web-loop:9b',
          message: {
            role: 'assistant',
            thinking: `Step ${callNum} reasoning trace.`,
            content: '',
            tool_calls: [{ id: `ws_${callNum}`, function: { name: 'web_search', arguments: { query: queries[callNum - 1] } } }],
          },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      res.write(JSON.stringify({
        model: 'web-loop:9b',
        message: { role: 'assistant', content: 'Synthesized final grounded answer within web budget.' },
        done: true,
        done_reason: 'stop',
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-006-webloop-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  try {
    const { url } = await app.start();
    await fetch(`${url}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        web_search_adapter: 'custom_json',
        web_search_endpoint: `http://127.0.0.1:${mockSearch.address().port}/search`,
      }),
    });
    const chat = (await (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).chat;
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Research several topics online.' }),
    })).text();

    const st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const turn = st.turns[0];
    assert.equal(turn.status, 'completed');
    assert.equal(turn.assistant_text, 'Synthesized final grounded answer within web budget.');

    const tcs = st.tool_calls_by_turn[turn.id];
    assert.equal(tcs[1].permission_decision, 'deduplicated_similar_query', 'Near-duplicate query skipped');
    assert.equal(tcs[5].error_code, 'web_call_budget_reached', '5th distinct web_search capped by per-turn budget (MAX_WEB_SEARCHES_PER_TURN=4)');

    // In-turn assistant.thinking preserved on Call 2!
    const call2Asst = seenBodies[1].messages.find((m) => m.role === 'assistant');
    assert.equal(call2Asst.thinking, 'Step 1 reasoning trace.');

    // Final synthesis call after web_call_budget_reached keeps tools prefix warm!
    const lastBody = seenBodies[seenBodies.length - 1];
    assert.equal(lastBody.tools.length, seenBodies[0].tools.length, 'KV tools prefix kept warm on web budget synthesis');
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    await new Promise((r) => mockSearch.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
