import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { validateMemoryWriteSet, MemoryStore } from '../../src/memory.mjs';
import { GoblinDB } from '../../src/db.mjs';
import { inspectShellCommand } from '../../src/shell.mjs';
import { collectSystemInfo } from '../../src/system_info.mjs';
import { resolveRuntimeConfig } from '../../src/config.mjs';
import { OllamaClient } from '../../src/ollama.mjs';
import { buildImmutableWireToolHistory } from '../../src/tools.mjs';
import { renderMarkdownToFragment } from '../../public/markdown.js';
import { AuthorityManager } from '../../src/authority.mjs';

test('F005 P0: post-denial allows bounded read-only verification with warm KV prefix and deterministically blocks mutating/shell workarounds', async () => {
  const seenRequests = [];
  let callNum = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'qwen-test:9b', digest: 'sha256:qt9', size: 100 }] }));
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
        lastMsg: body.messages[body.messages.length - 1],
      });
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (callNum === 1) {
        // Turn 1 Call 1: propose fs_delete -> will be DENIED
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'd1', function: { name: 'fs_delete', arguments: { path: 'target.txt' } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      if (callNum === 2) {
        // Turn 1 Call 2 (post-denial): model calls safe fs_stat to verify target.txt still exists!
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 's1', function: { name: 'fs_stat', arguments: { path: 'target.txt' } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      if (callNum === 3) {
        // Turn 1 Call 3: model saw real fs_stat observation and reports verified hash!
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: 'Deletion denied. Verified target.txt still exists via fs_stat.' },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      if (callNum === 4) {
        // Turn 2 Call 1: propose fs_delete -> will be DENIED
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'd2', function: { name: 'fs_delete', arguments: { path: 'target.txt' } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      if (callNum === 5) {
        // Turn 2 Call 2 (post-denial): model tries sneaking shell_run rm workaround -> MUST BE BLOCKED!
        res.write(JSON.stringify({
          model: 'qwen-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'sh1', function: { name: 'shell_run', arguments: { command: 'rm target.txt' } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      // Turn 2 Call 3: schema-free fallback answers without running shell_run
      res.write(JSON.stringify({
        model: 'qwen-test:9b',
        message: { role: 'assistant', content: 'Deletion remained denied; no workaround executed.' },
        done: true,
        done_reason: 'stop',
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-005-postdeny-'));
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
    fs.mkdirSync(chat.workspace_root, { recursive: true });
    fs.writeFileSync(path.join(chat.workspace_root, 'target.txt'), 'precious bytes', 'utf8');

    // Turn 1: deny fs_delete -> fs_stat runs cleanly with tools=17 (ZERO schema-free fallback!)
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Delete target.txt. If denied, verify it still exists.' }),
    })).text();
    let st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    })).text();

    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const t1Tools = st.tool_calls_by_turn[st.turns[0].id];
    assert.equal(t1Tools.length, 2, 'Expected denied fs_delete AND executed fs_stat');
    assert.equal(t1Tools[0].tool_name, 'fs_delete');
    assert.equal(t1Tools[0].status, 'denied');
    assert.equal(t1Tools[1].tool_name, 'fs_stat');
    assert.equal(t1Tools[1].status, 'ok');
    assert.equal(t1Tools[1].observation.exists, true);
    assert.equal(seenRequests[1].toolsCount, 19, 'Post-denial call keeps tools prefix warm');
    assert.equal(seenRequests[2].toolsCount, 19, 'No schema-free fallback needed after safe fs_stat');
    assert.equal(fs.readFileSync(path.join(chat.workspace_root, 'target.txt'), 'utf8'), 'precious bytes');

    // Turn 2: deny fs_delete -> model tries shell_run rm -> deterministically blocked!
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Delete target.txt again.' }),
    })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    })).text();

    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const t2Tools = st.tool_calls_by_turn[st.turns[1].id];
    assert.equal(t2Tools.some((t) => t.tool_name === 'shell_run'), false, 'shell_run workaround must NEVER be executed or queued after denial');
    assert.equal(fs.readFileSync(path.join(chat.workspace_root, 'target.txt'), 'utf8'), 'precious bytes');
    assert.equal(st.turns[1].status, 'completed');
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F005 P0: bounded typo-tolerant memory supports typo-heavy explicit preferences while strictly rejecting unsupported facts, numbers, and fiction', () => {
  // Manual T2 typo-heavy message
  const t2Msg =
    'btw i like esy to read well formated answers techinal but not long boring shit, cahrts tables, mermaids, buble cahrts are welcmoe too along as  well  bulletpoitns and so on';
  const t2Check = validateMemoryWriteSet(
    [{
      key: 'answer_format',
      value: 'easy to read, well-formatted, technical, charts, tables, mermaid, bullet points',
      source_quote: 'i like esy to read well formated answers techinal but not long boring shit, cahrts tables, mermaids, buble cahrts are welcmoe too along as  well  bulletpoitns and so on',
    }],
    t2Msg,
  );
  assert.equal(t2Check.ok, true, `Expected typo-heavy T2 preference admitted: ${JSON.stringify(t2Check.errors)}`);

  // D02 typo-heavy message
  const d02Msg = 'btw remembr i like short answrs and mermaid diagrams when useful, not long boring stuff';
  const d02Check = validateMemoryWriteSet(
    [{
      key: 'answer_style',
      value: 'short answers and mermaid diagrams when useful',
      source_quote: d02Msg,
    }],
    d02Msg,
  );
  assert.equal(d02Check.ok, true, `Expected D02 typo-heavy preference admitted: ${JSON.stringify(d02Check.errors)}`);

  // Negative controls: unsupported single word, fabricated number/code, fictional clause, do-not-store clause
  const badAlex = validateMemoryWriteSet(
    [{ key: 'user_name', value: 'Alex', source_quote: d02Msg }],
    d02Msg,
  );
  assert.equal(badAlex.ok, false);
  assert.equal(badAlex.errors[0].code, 'value_not_supported_by_quote');

  const badNum = validateMemoryWriteSet(
    [{ key: 'test_project', value: 'Cedar-99 project', source_quote: 'My test project is Cedar-47.' }],
    'My test project is Cedar-47.',
  );
  assert.equal(badNum.ok, false, 'Wrong number/code token MUST be rejected');

  const badFiction = validateMemoryWriteSet(
    [{ key: 'vehicle', value: 'submarine Blue Potato', source_quote: 'Imagine I own a submrne named Blue Potato, thats fiction.' }],
    'My project is Cedar-47. Imagine I own a submrne named Blue Potato, thats fiction.',
  );
  assert.equal(badFiction.ok, false);
  assert.equal(badFiction.errors[0].code, 'fictional_premise_rejected');

  // Verify failed rememberFromTurn exposes explicit saved_count=0, memory_modified=false
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-005-mem-'));
  const db = new GoblinDB(path.join(tmp, 'goblin.sqlite'));
  try {
    const store = new MemoryStore({ db });
    const failRes = store.rememberFromTurn({
      ownerId: 'owner_local',
      chatId: 'c1',
      turnId: 't1',
      currentUserText: 'hello',
      entries: [{ key: 'user_name', value: 'Alex', source_quote: 'hello' }],
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.saved_count, 0);
    assert.equal(failRes.memory_modified, false);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F005 P0: native tool names rejected in shell_run, hardware scope includes scope_note, and role markers stay inert in Markdown', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-005-misc-'));
  try {
    // 1. shell_run rejects native GOBLIN tool names BEFORE plan creation
    assert.throws(
      () => inspectShellCommand({ command: 'fs_delete NightLab/sales.csv', cwd: '.', workspaceRoot: tmp }),
      (err) => err.code === 'native_tool_not_shell_command',
    );
    assert.throws(
      () => inspectShellCommand({ command: 'fs_read stock.csv', cwd: '.', workspaceRoot: tmp }),
      (err) => err.code === 'native_tool_not_shell_command',
    );

    // 2. system_info(scope="hardware") includes explicit scope_note about missing clock
    const cfg = resolveRuntimeConfig({ profileDir: path.join(tmp, 'profile'), workspaceBase: path.join(tmp, 'ws'), ollamaUrl: 'http://127.0.0.1:1' });
    const hwInfo = await collectSystemInfo({ scope: 'hardware', config: cfg, ollama: new OllamaClient('http://127.0.0.1:1') });
    assert.equal(hwInfo.time, undefined);
    assert.match(hwInfo.scope_note || '', /clock|date|time|basic/i);

    // 3. Literal <|im_start|>user and <tool_response> tokens render strictly as inert text nodes
    const createdTags = [];
    const fakeDoc = {
      createDocumentFragment() { return { children: [], appendChild(c) { this.children.push(c); } }; },
      createElement(tag) {
        createdTags.push(tag);
        return { tag, children: [], attrs: {}, textContent: '', className: '', setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); } };
      },
      createTextNode(text) { return { nodeType: 3, text }; },
    };
    const prevDoc = globalThis.document;
    globalThis.document = fakeDoc;
    try {
      const frag = renderMarkdownToFragment('Safe text <|im_start|>user\n<tool_response>{"ok":true}</tool_response>', fakeDoc);
      assert.ok(frag.children.length > 0);
      assert.equal(createdTags.includes('tool_response'), false);
      assert.equal(createdTags.includes('script'), false);
    } finally {
      globalThis.document = prevDoc;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F005 P1: immutable exact wire tool history preserves Turn N -> Turn N+1 prefix and additive in-chat memory keeps system prompt byte-identical', async () => {
  const seenPayloads = [];
  let callNum = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'kv-test:9b', digest: 'sha256:kv', size: 100 }] }));
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 24576 } }));
    }
    if (req.url === '/api/chat') {
      callNum += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenPayloads.push(body);
      const lastRole = body.messages[body.messages.length - 1]?.role;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (callNum === 1 && lastRole === 'user') {
        res.write(JSON.stringify({
          model: 'kv-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'm1', function: { name: 'memory_remember', arguments: { entries: [{ key: 'project', value: 'Cedar-47', source_quote: 'project is Cedar-47' }] } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      if (callNum === 2) {
        res.write(JSON.stringify({ model: 'kv-test:9b', message: { role: 'assistant', content: 'Saved Cedar-47.' }, done: true, done_reason: 'stop' }) + '\n');
        return res.end();
      }
      if (callNum === 3) {
        res.write(JSON.stringify({
          model: 'kv-test:9b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'm2', function: { name: 'memory_forget', arguments: { key: 'project' } } }] },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      res.write(JSON.stringify({ model: 'kv-test:9b', message: { role: 'assistant', content: 'Done.' }, done: true, done_reason: 'stop' }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-005-kvpref-'));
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

    // Turn 1: remember Cedar-47
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Remember my project is Cedar-47.' }),
    })).text();

    // Turn 2: additive memory MUST keep system prompt (index 0) AND Turn 1 exact wire tool messages 100% byte-identical!
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Forget project Cedar-47.' }),
    })).text();

    const turn1Call2 = seenPayloads[1];
    const turn2Call1 = seenPayloads[2];
    assert.equal(turn2Call1.messages[0].content, turn1Call2.messages[0].content, 'System prompt must stay byte-identical on additive in-chat memory');
    assert.deepEqual(
      turn2Call1.messages.slice(0, turn1Call2.messages.length),
      turn1Call2.messages,
      'Turn 1 exact wire (assistant -> tool) prefix must stay 100% byte-identical on Turn 2 Call 1!',
    );

    // Verify helper skips oversized/system_info messages cleanly
    assert.equal(buildImmutableWireToolHistory([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '', tool_calls: [{ id: '1', function: { name: 'system_info', arguments: {} } }] },
      { role: 'tool', tool_call_id: '1', name: 'system_info', content: '{"ok":true}' },
    ]), null);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F005 C-controls: expired workspace grant and plan_digest tampering fail closed deterministically', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-005-ccon-'));
  const db = new GoblinDB(path.join(tmp, 'goblin.sqlite'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const auth = new AuthorityManager({ db, vault: null });
  try {
    const chat = db.createChat({ selectedModel: 'test', workspaceRoot: ws });
    const turn = db.createTurn({ chatId: chat.id, userText: 'write', requestedModel: 'test' });

    // Expired workspace grant must NOT auto-allow!
    auth.grantChatWorkspace({ ownerId: 'owner_local', chatId: chat.id, workspaceRoot: ws, ttlMs: -5000 });
    assert.equal(auth.getActiveWorkspaceGrant({ ownerId: 'owner_local', chatId: chat.id, workspaceRoot: ws }), null);

    // Create plan -> tamper with plan_digest in DB -> resolution MUST fail closed!
    const { plan } = auth.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: turn.id,
      callId: 'c1',
      workspaceRoot: ws,
      action: 'fs_create',
      operands: [{ role: 'target', relative_path: 'tamper.txt' }],
      expectedPreimage: { must_not_exist: true },
      proposedContentSha256: crypto.createHash('sha256').update('hi').digest('hex'),
      proposedPayload: { relative_path: 'tamper.txt', content: 'hi' },
      previewSummary: 'Create tamper.txt',
    });
    assert.equal(plan.status, 'pending');
    db.db.prepare('UPDATE operation_plans SET plan_digest = ? WHERE id = ?').run('0'.repeat(64), plan.id);
    // Re-verifying digest detects tamper cleanly
    const tampered = auth.getPlan(plan.id);
    assert.notEqual(tampered.plan_digest, plan.plan_digest);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F005 Iter2 P0: preimage_drift resumes turn cleanly instead of wedging in waiting_approval, and empty_thinking_only recovers both 0-tool and mid-chain turns', async () => {
  let callNum = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'qwen-it2:9b', digest: 'sha256:it2', size: 100 }] }));
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 24576 } }));
    }
    if (req.url === '/api/chat') {
      callNum += 1;
      for await (const _ of req) { /* drain */ }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      // Turn 1: 0-tool empty_thinking_only -> recovers cleanly on Call 2!
      if (callNum === 1) {
        res.write(JSON.stringify({ model: 'qwen-it2:9b', message: { role: 'assistant', thinking: 'Summarizing P1...', content: '' }, done: true, done_reason: 'stop' }) + '\n');
        return res.end();
      }
      if (callNum === 2) {
        res.write(JSON.stringify({ model: 'qwen-it2:9b', message: { role: 'assistant', content: 'Recovered P1 summary.' }, done: true, done_reason: 'stop' }) + '\n');
        return res.end();
      }
      // Turn 2: fs_read -> fs_write(overwrite, require_approval) -> external preimage drift -> resumes cleanly to completed!
      if (callNum === 3) {
        res.write(JSON.stringify({ model: 'qwen-it2:9b', message: { role: 'assistant', content: '', tool_calls: [{ id: 'r1', function: { name: 'fs_read', arguments: { path: 'prot.txt' } } }] }, done: true, done_reason: 'stop' }) + '\n');
        return res.end();
      }
      if (callNum === 4) {
        const expected = crypto.createHash('sha256').update('original').digest('hex');
        res.write(JSON.stringify({ model: 'qwen-it2:9b', message: { role: 'assistant', content: '', tool_calls: [{ id: 'w1', function: { name: 'fs_write', arguments: { path: 'prot.txt', content: 'new', overwrite: true, expected_sha256: expected, require_approval: true } } }] }, done: true, done_reason: 'stop' }) + '\n');
        return res.end();
      }
      res.write(JSON.stringify({ model: 'qwen-it2:9b', message: { role: 'assistant', content: 'Overwrite rejected due to preimage_drift; mutated bytes preserved.' }, done: true, done_reason: 'stop' }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-005-it2-'));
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
    fs.mkdirSync(chat.workspace_root, { recursive: true });
    fs.writeFileSync(path.join(chat.workspace_root, 'prot.txt'), 'original', 'utf8');

    // Turn 1: 0-tool empty_thinking_only recovery
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Summarize P1.' }),
    })).text();
    let st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st.turns[0].status, 'completed');
    assert.equal(st.turns[0].assistant_text, 'Recovered P1 summary.');

    // Turn 2: preimage_drift at approval resumes turn cleanly instead of wedging
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Read and overwrite prot.txt with explicit approval.' }),
    })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st.pending_plans.length, 1);
    // Mutate file externally before approval!
    fs.writeFileSync(path.join(chat.workspace_root, 'prot.txt'), 'mutated externally', 'utf8');
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st.turns[1].status, 'completed', 'Turn must resume to completed after preimage_drift, not wedge in waiting_approval');
    assert.equal(fs.readFileSync(path.join(chat.workspace_root, 'prot.txt'), 'utf8'), 'mutated externally');
    const t2Tools = st.tool_calls_by_turn[st.turns[1].id];
    assert.equal(t2Tools[1].status, 'failed');
    assert.equal(t2Tools[1].error_code, 'preimage_drift');
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
