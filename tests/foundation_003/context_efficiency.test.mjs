import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { collectSystemInfo, compactObservationForWire } from '../../src/tools.mjs';
import { resolveRuntimeConfig } from '../../src/config.mjs';
import { OllamaClient } from '../../src/ollama.mjs';

test('Package C: system_info defaults to compact basic scope, wire compaction strips redundant paths, and multi-turn tool history window bounds context growth', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-003-ctx-'));
  const seenPayloads = [];
  let turnNum = 0;

  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') {
      // Simulate 15 installed models like a real host
      const models = Array.from({ length: 15 }, (_, i) => ({
        name: `model-${i}:7b`,
        digest: `sha256:m${i}`,
        size: 4_000_000_000,
      }));
      return res.end(JSON.stringify({ models }));
    }
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], details: { parameter_size: '7B' }, model_info: { 'm.context_length': 16384 } }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenPayloads.push(body);
      const lastRole = body.messages[body.messages.length - 1]?.role;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (lastRole === 'user') {
        turnNum += 1;
        res.write(JSON.stringify({
          model: 'model-0:7b',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: `tc_${turnNum}`, function: { name: 'system_info', arguments: {} } }],
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 1000,
          eval_count: 20,
        }) + '\n');
        return res.end();
      }
      res.write(JSON.stringify({
        model: 'model-0:7b',
        message: { role: 'assistant', content: `Turn ${turnNum} verified fact alpha_${turnNum}.` },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 1100,
        eval_count: 15,
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaUrl = `http://127.0.0.1:${mockOllama.address().port}`;
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  try {
    // Direct check: system_info(basic) is dramatically smaller than system_info(all) and includes time + RAM
    const cfg = resolveRuntimeConfig({ profileDir: path.join(tmp, 'profile'), workspaceBase: path.join(tmp, 'workspace'), ollamaUrl });
    const ollama = new OllamaClient(ollamaUrl);
    const basicInfo = await collectSystemInfo({ scope: 'basic', config: cfg, ollama });
    const allInfo = await collectSystemInfo({ scope: 'all', config: cfg, ollama });
    const timeInfo = await collectSystemInfo({ scope: 'time', config: cfg, ollama });
    assert.ok(basicInfo.time?.local_iso && basicInfo.hardware?.total_ram_gib > 0);
    assert.equal(basicInfo.models, undefined, 'basic scope must not dump 15 installed models');
    assert.ok(JSON.stringify(basicInfo).length < JSON.stringify(allInfo).length * 0.5);
    assert.match(timeInfo.scope_note || '', /basic|hardware/i);

    // Wire compaction strips canonical_path / workspace_root without mutating source object
    const fullObs = {
      ok: true,
      relative_path: 'a.txt',
      canonical_path: '/Users/example/long/path/a.txt',
      workspace_root: '/Users/example/long/path',
      size_bytes: 12,
      sha256: 'abc',
    };
    const wire = compactObservationForWire('fs_write', fullObs);
    assert.equal(wire.canonical_path, undefined);
    assert.equal(wire.workspace_root, undefined);
    assert.equal(wire.relative_path, 'a.txt');
    assert.equal(fullObs.canonical_path, '/Users/example/long/path/a.txt', 'Original lossless record untouched');

    // Run 6 tool-using turns and verify KV-prefix immutability + compact paired history across turns!
    const { url } = await app.start();
    const chat = (await (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).chat;
    for (let i = 1; i <= 6; i++) {
      await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `Check system step ${i} (early_code_${i})` }),
      })).text();
    }

    // Compare Turn 5 Call 1 (index 8) vs Turn 6 Call 1 (index 10):
    // Prefix messages for turns 1..4 MUST be 100% byte-identical so Ollama's prompt KV cache stays warm!
    const turn5Call1 = seenPayloads[8];
    const turn6Call1 = seenPayloads[10];
    const stablePrefixLen = turn5Call1.messages.length - 1; // everything before Turn 5's user message
    assert.deepEqual(
      turn6Call1.messages.slice(0, stablePrefixLen),
      turn5Call1.messages.slice(0, stablePrefixLen),
      'Historical turn messages must remain byte-identical across subsequent turns to preserve prompt KV cache',
    );
    const toolMsgsInHistory = turn6Call1.messages.filter((m) => m.role === 'tool');
    const asstToolCallsInHistory = turn6Call1.messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.equal(toolMsgsInHistory.length, 5, 'All 5 prior turns retain paired compact tool history');
    assert.equal(asstToolCallsInHistory.length, 5, 'Native tool_calls and tool results remain strictly paired');
    for (const tm of toolMsgsInHistory) {
      assert.ok(tm.content.length <= 240, `Expected compact historical observation <=240 chars, got ${tm.content.length}`);
    }

    // Early Turn 1 user/assistant text MUST still be preserved in conversation history!
    const allText = turn6Call1.messages.map((m) => m.content || '').join('\n');
    assert.ok(allText.includes('early_code_1'), 'Early turn user fact preserved');
    assert.ok(allText.includes('alpha_1'), 'Early turn assistant fact preserved');
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
