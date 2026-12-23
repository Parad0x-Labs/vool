import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { safeWriteBytes } from '../../src/workspace.mjs';

test('lossless receipts preserve distinct and repeated reads, failed turns NEVER age to verified after 200/201/2500 events, circuit breaker stops repeat loops, and zero mailbox/wallet rewrites occur', async () => {
  let chatSeq = 0;
  const sentPayloads = [];

  const mockOllama = http.createServer(async (req, res) => {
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
      return res.end(JSON.stringify({ models: [{ name: 'mock-tool:7b', digest: 'sha256:t7b', size: 1000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], details: { parameter_size: '7B' }, model_info: { 'm.context_length': 16384 } }));
    }
    if (req.url === '/api/chat') {
      chatSeq += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      sentPayloads.push(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')?.content || '';
      const lastMsg = body.messages[body.messages.length - 1];

      // Scenario 1: Two distinct reads + one repeated identical read in ONE turn
      if (lastUser.includes('READ_THREE') && lastMsg.role === 'user') {
        res.write(
          JSON.stringify({
            model: 'mock-tool:7b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'c1', function: { name: 'fs_read', arguments: { path: 'one.txt' } } },
                { id: 'c2', function: { name: 'fs_read', arguments: { path: 'two.txt' } } },
                { id: 'c3', function: { name: 'fs_read', arguments: { path: 'one.txt' } } },
              ],
            },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 100,
            eval_count: 30,
          }) + '\n',
        );
        return res.end();
      }
      if (lastUser.includes('READ_THREE') && lastMsg.role === 'tool') {
        res.write(
          JSON.stringify({
            model: 'mock-tool:7b',
            message: { role: 'assistant', content: 'Read one.txt twice and two.txt once cleanly.' },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 160,
            eval_count: 12,
          }) + '\n',
        );
        return res.end();
      }

      // Scenario 2: Duplicate failing call loop -> circuit breaker must stop it cleanly!
      if (lastUser.includes('LOOP_FAIL')) {
        if (body.tools) {
          res.write(
            JSON.stringify({
              model: 'mock-tool:7b',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: `loop_${chatSeq}`, function: { name: 'fs_read', arguments: { path: 'missing.toml' } } }],
              },
              done: true,
              done_reason: 'stop',
            }) + '\n',
          );
          return res.end();
        }
        // Forced final text-only synthesis after circuit breaker trips
        res.write(
          JSON.stringify({
            model: 'mock-tool:7b',
            message: { role: 'assistant', content: 'missing.toml does not exist on disk.' },
            done: true,
            done_reason: 'stop',
          }) + '\n',
        );
        return res.end();
      }

      // Scenario 3: Historical VOOL Carbon mailbox/wallet regex hijack triggers!
      if (lastUser.includes('Delete message.txt') || lastUser.includes('Restore message.txt')) {
        res.write(
          JSON.stringify({
            model: 'mock-tool:7b',
            message: { role: 'assistant', content: 'File larch.txt is still present and message.txt was checked locally.' },
            done: true,
            done_reason: 'stop',
          }) + '\n',
        );
        return res.end();
      }

      // Scenario 4: Ordinary Milestone A chat with tools disabled
      res.write(
        JSON.stringify({
          model: 'mock-tool:7b',
          message: { role: 'assistant', content: 'Plain ordinary chat reply.' },
          done: true,
          done_reason: 'stop',
        }) + '\n',
      );
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const mockPort = mockOllama.address().port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-proof-'));
  const profileDir = path.join(tmp, 'profile');
  const workspaceBase = path.join(tmp, 'workspace');

  let app = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase,
    ollamaUrl: `http://127.0.0.1:${mockPort}`,
  });

  try {
    let { url } = await app.start();

    // 1. Ordinary chat with tools_enabled=false STILL sends 0 tool schemas and 1 provider call
    const plainChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: 'mock-tool:7b', tools_enabled: false }),
    })).json()).chat;
    await (await fetch(`${url}/api/chats/${plainChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello plain chat' }),
    })).text();
    assert.equal(sentPayloads[0].tools, undefined);

    // 2. Tool-enabled chat with stable workspace
    const toolChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: 'mock-tool:7b', tools_enabled: true }),
    })).json()).chat;
    const wsRes = await (await fetch(`${url}/api/chats/${toolChat.id}/workspace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder_name: 'proof-ws' }),
    })).json();
    const wsRoot = wsRes.chat.workspace_root;
    safeWriteBytes(wsRoot, 'one.txt', 'alpha', { mode: 'create_only' });
    safeWriteBytes(wsRoot, 'two.txt', 'beta', { mode: 'create_only' });

    // Turn 1: 3 reads (2 distinct + 1 repeat) -> MUST store 3 distinct call_id rows!
    await (await fetch(`${url}/api/chats/${toolChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'READ_THREE' }),
    })).text();
    const state1 = await (await fetch(`${url}/api/chats/${toolChat.id}`)).json();
    const turn1 = state1.turns[0];
    const details1 = await (await fetch(`${url}/api/turns/${turn1.id}/details`)).json();
    assert.equal(details1.tool_calls.length, 3);
    const ids = new Set(details1.tool_calls.map((c) => c.id));
    assert.equal(ids.size, 3); // ZERO receipt collisions!
    assert.deepEqual(
      details1.tool_calls.map((c) => c.target_paths[0]),
      ['one.txt', 'two.txt', 'one.txt'],
    );

    // Turn 2: Circuit breaker stops identical failing loop after 2 tool executions (<= 4 provider calls including cache-preserving forced-final + 1 fallback, not 8!)
    const beforeLoopCalls = sentPayloads.length;
    await (await fetch(`${url}/api/chats/${toolChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'LOOP_FAIL' }),
    })).text();
    const loopCalls = sentPayloads.length - beforeLoopCalls;
    assert.ok(loopCalls <= 4, `Circuit breaker should have stopped duplicate failure loop in <=4 calls, took ${loopCalls}`);
    const state2 = await (await fetch(`${url}/api/chats/${toolChat.id}`)).json();
    const details2 = await (await fetch(`${url}/api/turns/${state2.turns[1].id}/details`)).json();
    assert.equal(details2.tool_calls.length, 2, 'Circuit breaker must execute at most 2 identical failing tool calls');

    // Turn 3: Zero mailbox/wallet prose hijack on "Delete message.txt" + "larch.txt is still present"!
    await (await fetch(`${url}/api/chats/${toolChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Delete message.txt and Restore message.txt' }),
    })).text();
    const state3 = await (await fetch(`${url}/api/chats/${toolChat.id}`)).json();
    const turn3 = state3.turns[2];
    assert.equal(turn3.assistant_text, 'File larch.txt is still present and message.txt was checked locally.');
    assert.ok(!/email|wallet|payment/i.test(turn3.assistant_text));

    // 3. Proof non-aging test: create a FAILED turn, then add 200, 201, and 2,500 unrelated turns!
    const failedTurn = app.db.createTurn({
      chatId: toolChat.id,
      userText: 'Intentionally failed turn',
      requestedModel: 'mock-tool:7b',
    });
    app.db.updateTurn(failedTurn.id, {
      status: 'failed',
      error_code: 'provider_error',
      error_message: 'Simulated failure',
      disposition_json: { record_integrity: 'intact', fulfillment: 'failed', reason: 'provider_error' },
      completed_at: new Date().toISOString(),
    });

    const bulkInsert = (count) => {
      app.db.db.exec('BEGIN IMMEDIATE');
      const maxSeq = app.db.db.prepare('SELECT MAX(seq) AS m FROM turns WHERE chat_id = ?').get(toolChat.id).m;
      const stmt = app.db.db.prepare(
        `INSERT INTO turns (id, chat_id, seq, user_text, assistant_text, thinking_text, requested_model, status, created_at, completed_at)
         VALUES (?, ?, ?, 'filler', 'ok', '', 'mock-tool:7b', 'completed', ?, ?)`,
      );
      const ts = new Date().toISOString();
      for (let i = 1; i <= count; i++) {
        stmt.run(`turn_bulk_${maxSeq + i}`, toolChat.id, maxSeq + i, ts, ts);
      }
      app.db.db.exec('COMMIT');
    };

    for (const batch of [200, 1, 2300]) {
      bulkInsert(batch);
      const d = await (await fetch(`${url}/api/turns/${failedTurn.id}/details`)).json();
      assert.equal(d.turn.status, 'failed');
      assert.equal(d.turn.error_code, 'provider_error');
      assert.equal(d.turn.disposition.fulfillment, 'failed');
    }

    // Restart server after 2,501 unrelated turns and verify failed turn STILL stays failed!
    await app.stop();
    app = createGoblinServer({ port: 0, profileDir, workspaceBase, ollamaUrl: `http://127.0.0.1:${mockPort}` });
    ({ url } = await app.start());
    const afterRestart = await (await fetch(`${url}/api/turns/${failedTurn.id}/details`)).json();
    assert.equal(afterRestart.turn.status, 'failed');
    assert.equal(afterRestart.turn.error_code, 'provider_error');
    // Original Turn 1's 3 distinct tool receipts STILL completely intact after 2,501 newer turns!
    const afterRestartT1 = await (await fetch(`${url}/api/turns/${turn1.id}/details`)).json();
    assert.equal(afterRestartT1.tool_calls.length, 3);
  } finally {
    await app.stop();
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runaway single-response tool-call repetition spam is capped cleanly at 8 executed calls per batch', async () => {
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'spam:7b', digest: 'sha256:s', size: 1 }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], details: { parameter_size: '7B' }, model_info: { 'm.context_length': 16384 } }));
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const lastMsg = body.messages[body.messages.length - 1];
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (lastMsg.role === 'user') {
        const spamCalls = Array.from({ length: 20 }, (_, i) => ({
          id: `sp_${i}`,
          function: { name: 'fs_stat', arguments: { path: 'one.txt' } },
        }));
        res.write(JSON.stringify({ model: 'spam:7b', message: { role: 'assistant', content: '', tool_calls: spamCalls }, done: true, done_reason: 'stop' }) + '\n');
        return res.end();
      }
      res.write(JSON.stringify({ model: 'spam:7b', message: { role: 'assistant', content: 'Done after cap.' }, done: true, done_reason: 'stop' }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-spam-'));
  const app = createGoblinServer({ port: 0, profileDir: path.join(tmp, 'p'), workspaceBase: path.join(tmp, 'w'), ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}` });
  try {
    const { url } = await app.start();
    const chat = (await (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ selected_model: 'spam:7b', tools_enabled: true }) })).json()).chat;
    const ws = (await (await fetch(`${url}/api/chats/${chat.id}/workspace`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folder_name: 'spam-ws' }) })).json()).chat.workspace_root;
    safeWriteBytes(ws, 'one.txt', 'ok', { mode: 'create_only' });
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'stat one.txt' }) })).text();
    const state = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const det = await (await fetch(`${url}/api/turns/${state.turns[0].id}/details`)).json();
    assert.equal(det.tool_calls.length, 8);
    assert.equal(det.turn.status, 'completed');
  } finally {
    await app.stop();
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
