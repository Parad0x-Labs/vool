import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoblinDB } from '../../src/db.mjs';
import { OllamaClient } from '../../src/ollama.mjs';
import { ChatRuntime, deriveDeterministicTitle } from '../../src/chat_runtime.mjs';

test('separate chats isolate history and models, mid-flight model change does not alter active turn, and state survives restart', async () => {
  const receivedBodies = [];
  let releaseFirstTurn = null;
  const firstTurnStarted = new Promise((resolve) => {
    releaseFirstTurn = resolve;
  });
  let unblockStream = null;
  const streamGate = new Promise((resolve) => {
    unblockStream = resolve;
  });

  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: [
            { name: 'model-a:7b', digest: 'sha256:aaa111', size: 4000 },
            { name: 'model-b:9b', digest: 'sha256:bbb222', size: 7000 },
          ],
        }),
      );
    }
    if (req.url === '/api/show') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const { name } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools'],
          details: { parameter_size: name.includes('9b') ? '9B' : '7B' },
          model_info: { 'qwen.context_length': 32768 },
        }),
      );
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      receivedBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(
        JSON.stringify({
          model: body.model,
          message: { role: 'assistant', content: `Reply from ${body.model}: ` },
          done: false,
        }) + '\n',
      );
      if (receivedBodies.length === 1) {
        releaseFirstTurn();
        await streamGate;
      }
      res.write(
        JSON.stringify({
          model: body.model,
          message: { role: 'assistant', content: 'complete.' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 25,
          eval_count: 10,
          total_duration: 120_000_000,
          load_duration: 0,
        }) + '\n',
      );
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const { port } = mockOllama.address();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-persist-'));
  const dbPath = path.join(tmpDir, 'goblin.sqlite');

  try {
    let db = new GoblinDB(dbPath);
    let ollama = new OllamaClient(`http://127.0.0.1:${port}`);
    let runtime = new ChatRuntime({ db, ollama, config: { ownerId: 'owner_local' } });

    const chatA = db.createChat({ selectedModel: 'model-a:7b' });
    const chatB = db.createChat({ selectedModel: 'model-b:9b' });

    // Start Chat A turn 1 on model-a:7b; while in-flight, switch Chat A to model-b:9b
    const turnA1Promise = runtime.runTurn({
      chatId: chatA.id,
      userText: 'Secret phrase for Chat A: cobalt-falcon',
    });
    await firstTurnStarted;
    db.updateChat(chatA.id, { selected_model: 'model-b:9b' });
    unblockStream();
    const turnA1 = await turnA1Promise;

    // Active turn stayed pinned to model-a:7b!
    assert.equal(turnA1.requested_model, 'model-a:7b');
    assert.equal(turnA1.reported_model, 'model-a:7b');
    assert.equal(turnA1.assistant_text, 'Reply from model-a:7b: complete.');
    assert.equal(db.listModelChanges(chatA.id).length, 1);

    // Ordinary chat sent zero tool schemas and exactly 1 provider call
    assert.equal(receivedBodies[0].tools, undefined);
    assert.equal(db.listProviderCallsForTurn(turnA1.id).length, 1);
    assert.equal(db.listProviderCallsForTurn(turnA1.id)[0].chat_id, chatA.id);

    // Next turn in Chat A uses the newly selected model-b:9b
    const turnA2 = await runtime.runTurn({ chatId: chatA.id, userText: 'Follow up in A' });
    assert.equal(turnA2.requested_model, 'model-b:9b');
    assert.equal(receivedBodies[1].model, 'model-b:9b');
    assert.equal(receivedBodies[1].messages.length, 3); // user1, asst1, user2

    // Chat B must NEVER receive Chat A's history ("cobalt-falcon")
    const turnB1 = await runtime.runTurn({ chatId: chatB.id, userText: 'Hello in Chat B' });
    assert.equal(turnB1.requested_model, 'model-b:9b');
    assert.equal(receivedBodies[2].messages.length, 1);
    assert.ok(!JSON.stringify(receivedBodies[2].messages).includes('cobalt-falcon'));

    // Deterministic title derived without extra model calls, and user rename is never overwritten
    const refreshedA = db.getChat(chatA.id);
    assert.equal(refreshedA.title_source, 'derived');
    assert.ok(refreshedA.title.startsWith('Secret phrase for Chat A'));
    db.updateChat(chatA.id, { title: 'My Custom Title' });
    assert.equal(db.getChat(chatA.id).title_source, 'user');
    assert.equal(receivedBodies.length, 3); // strictly 1 call per turn, 0 title LLM calls!

    // Simulate abrupt restart while a turn was left in 'streaming'
    const stranded = db.createTurn({ chatId: chatB.id, userText: 'Mid-crash turn', requestedModel: 'model-b:9b' });
    assert.equal(stranded.status, 'streaming');

    // Close DB and reopen to verify full restart persistence + crash reconciliation
    db.close();
    db = new GoblinDB(dbPath);

    assert.equal(db.getChat(chatA.id).title, 'My Custom Title');
    assert.equal(db.listTurns(chatA.id).length, 2);
    assert.equal(db.listTurns(chatB.id).length, 2);
    assert.equal(db.getTurn(stranded.id).status, 'failed');
    assert.equal(db.getTurn(stranded.id).error_code, 'server_restarted');

    // Deleting Chat A leaves Chat B untouched
    assert.equal(db.deleteChat(chatA.id), true);
    assert.equal(db.getChat(chatA.id), null);
    assert.equal(db.listTurns(chatB.id).length, 2);
    db.close();
  } finally {
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deriveDeterministicTitle handles markdown and long text cleanly', () => {
  assert.equal(deriveDeterministicTitle('   # Hello **world**   '), 'Hello world');
  const long = deriveDeterministicTitle('Please explain how memory management works across modern operating systems in detail');
  assert.ok(long.length <= 50);
  assert.ok(long.endsWith('…'));
});
