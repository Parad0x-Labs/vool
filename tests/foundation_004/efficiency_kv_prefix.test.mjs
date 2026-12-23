import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

test('post_denial_final_answer preserves tools prefix for KV reuse while strictly ignoring any model tool proposals (and falls back cleanly once if text is empty)', async () => {
  const seenRequests = [];
  let callNum = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') {
      return res.end(JSON.stringify({ models: [{ name: 'qwen-test:9b', digest: 'sha256:qt9', size: 100 }] }));
    }
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 24576 } }));
    }
    if (req.url === '/api/chat') {
      callNum += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenRequests.push({
        callNum,
        toolsCount: Array.isArray(body.tools) ? body.tools.length : 0,
        think: body.think,
        msgCount: body.messages.length,
      });
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (callNum === 1) {
        // Propose fs_write -> triggers approval card
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'fs_write', arguments: { path: 'denied-test.txt', content: 'hello' } } }] },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 500,
          eval_count: 25,
        }) + '\n');
        return res.end();
      }
      if (callNum === 2) {
        // Post-denial synthesis: verify tools are preserved (KV cache hit!) and answer cleanly
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: 'Understood — write was denied and no file was created.' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 550,
          eval_count: 18,
        }) + '\n');
        return res.end();
      }
      if (callNum === 3) {
        // Turn 2: propose another fs_write -> will be denied -> call 4 stubbornly emits tool call with empty text -> call 5 schema-free fallback succeeds
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'c2', function: { name: 'fs_write', arguments: { path: 'denied-test2.txt', content: 'hello2' } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      if (callNum === 4) {
        // Stubborn model tries calling a tool with empty text despite denial!
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'c3', function: { name: 'fs_write', arguments: { path: 'should-never-run.txt', content: 'nope' } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      // Call 5: single schema-free fallback answers cleanly!
      res.write(JSON.stringify({
        model: 'qwen-test:9b',
        message: { role: 'assistant', content: 'Fallback final answer after denial; zero extra writes executed.' },
        done: true,
        done_reason: 'stop',
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-004-kv-'));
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
    await fetch(`${url}/api/chats/${chat.id}/workspace-grant`, { method: 'DELETE' });

    // Turn 1: deny fs_write -> post-denial synthesis keeps exact tools prefix!
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Create denied-test.txt' }),
    })).text();
    let st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    })).text();

    assert.equal(seenRequests[0].toolsCount, 19);
    assert.equal(seenRequests[1].toolsCount, 19, 'post_denial_final_answer MUST keep tools prefix stable for KV cache reuse');
    assert.equal(fs.existsSync(path.join(chat.workspace_root, 'denied-test.txt')), false);

    // Turn 2: stubborn model attempts extra tool call on forced-final -> ignored, zero execution, falls back once with tools=0!
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Create denied-test2.txt' }),
    })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    })).text();

    assert.equal(seenRequests[3].toolsCount, 19, 'Initial post-denial keeps tools');
    assert.equal(seenRequests[4].toolsCount, 19, 'Local Ollama forced-final fallback preserves tools prefix for KV cache reuse');
    assert.equal(seenRequests[4].think, false);
    assert.equal(fs.existsSync(path.join(chat.workspace_root, 'should-never-run.txt')), false, 'Forced-final must NEVER execute proposed tools');
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st.turns[1].status, 'completed');
    assert.match(st.turns[1].assistant_text, /Fallback final answer/);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('multi-step tool loop approaching context ceiling gracefully synthesizes final answer instead of crashing with context_exhausted', async () => {
  let callNum = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') {
      return res.end(JSON.stringify({ models: [{ name: 'qwen-test:9b', digest: 'sha256:qt9', size: 100 }] }));
    }
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 8192 } }));
    }
    if (req.url === '/api/chat') {
      callNum += 1;
      for await (const _ of req) { /* drain */ }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (callNum === 1) {
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'r1', function: { name: 'fs_read', arguments: { path: 'part1.txt' } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      if (callNum === 2) {
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'r2', function: { name: 'fs_read', arguments: { path: 'part2.txt' } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      // Call 3: even if the model were asked to finalize after headroom guard, it emits a grounded final answer!
      res.write(JSON.stringify({
        model: 'qwen-test:9b',
        message: { role: 'assistant', content: 'Grounded synthesis from part1 and part2 without crashing.' },
        done: true,
        done_reason: 'stop',
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-004-headroom-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  try {
    const { url } = await app.start();
    // Tight 8192 context -> ~5325 input budget; two ~5KB reads will trigger context_headroom_final_synthesis
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context_cap_override: 8192 }),
    });
    const chat = (await (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).chat;
    fs.mkdirSync(chat.workspace_root, { recursive: true });
    fs.writeFileSync(path.join(chat.workspace_root, 'part1.txt'), 'ALPHA '.repeat(900), 'utf8');
    fs.writeFileSync(path.join(chat.workspace_root, 'part2.txt'), 'BETA '.repeat(900), 'utf8');

    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Read part1.txt and part2.txt and summarize.' }),
    })).text();

    const st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const turn = st.turns[0];
    assert.equal(turn.status, 'completed', 'Should synthesize cleanly instead of failing with context_exhausted');
    assert.match(turn.assistant_text, /Grounded synthesis/);
    const details = await (await fetch(`${url}/api/turns/${turn.id}/details`)).json();
    assert.ok(
      details.provider_calls.some((pc) => pc.retry_reason === 'context_headroom_final_synthesis'),
      'Expected context_headroom_final_synthesis attribution in provider_calls',
    );
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
