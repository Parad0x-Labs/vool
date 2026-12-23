import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';

test('approval pause survives server restart, resumes exact plan_id, and denial abandons queued dependents cleanly', async () => {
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
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const lastMsg = body.messages[body.messages.length - 1];
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')?.content || '';
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

      if (lastUser.includes('CREATE_TWO') && lastMsg.role === 'user') {
        res.write(
          JSON.stringify({
            model: 'mock-tool:7b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'c1', function: { name: 'fs_write', arguments: { path: 'first.txt', content: 'first-bytes', require_approval: true } } },
                { id: 'c2', function: { name: 'fs_write', arguments: { path: 'second.txt', content: 'second-bytes', require_approval: true } } },
              ],
            },
            done: true,
            done_reason: 'stop',
          }) + '\n',
        );
        return res.end();
      }
      if (lastUser.includes('CREATE_ONE') && lastMsg.role === 'user') {
        res.write(
          JSON.stringify({
            model: 'mock-tool:7b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'c_one', function: { name: 'fs_write', arguments: { path: 'restart_ok.txt', content: 'survived-restart' } } },
              ],
            },
            done: true,
            done_reason: 'stop',
          }) + '\n',
        );
        return res.end();
      }
      // Final answer after tool resolution
      res.write(
        JSON.stringify({
          model: 'mock-tool:7b',
          message: { role: 'assistant', content: `Continuation complete. Last tool content: ${lastMsg.content}` },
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-resume-'));
  const profileDir = path.join(tmp, 'profile');
  const workspaceBase = path.join(tmp, 'workspace');

  let app = createGoblinServer({ port: 0, profileDir, workspaceBase, ollamaUrl: `http://127.0.0.1:${mockPort}` });
  try {
    let { url } = await app.start();
    const chat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: 'mock-tool:7b', tools_enabled: true }),
    })).json()).chat;
    const ws = (await (await fetch(`${url}/api/chats/${chat.id}/workspace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder_name: 'resume-ws' }),
    })).json()).chat.workspace_root;

    // 1. Trigger CREATE_ONE -> pauses for approval
    const sse1 = await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'CREATE_ONE' }),
    })).text();
    assert.ok(sse1.includes('event: approval_required'));
    assert.equal(fs.existsSync(path.join(ws, 'restart_ok.txt')), false);

    const beforeRestart = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(beforeRestart.pending_plans.length, 1);
    const plan1Id = beforeRestart.pending_plans[0].id;

    // Full server restart while plan is pending!
    await app.stop();
    app = createGoblinServer({ port: 0, profileDir, workspaceBase, ollamaUrl: `http://127.0.0.1:${mockPort}` });
    ({ url } = await app.start());

    // Approve exact plan1Id AFTER restart -> creates file and resumes turn to completion!
    const approveSse = await (await fetch(`${url}/api/chats/${chat.id}/approvals/${plan1Id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    })).text();
    assert.ok(approveSse.includes('event: approval_resolved'));
    assert.ok(approveSse.includes('event: turn_done'));
    assert.equal(fs.readFileSync(path.join(ws, 'restart_ok.txt'), 'utf8'), 'survived-restart');

    // 2. Trigger CREATE_TWO (two queued writes) -> deny first -> second dependent MUST be abandoned!
    const sse2 = await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'CREATE_TWO' }),
    })).text();
    assert.ok(sse2.includes('event: approval_required'));
    const chatState2 = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const plan2 = chatState2.pending_plans[0];
    assert.deepEqual(plan2.supported_choices, ['allow_once', 'deny']); // explicit approval hides allow_workspace!

    const denySse = await (await fetch(`${url}/api/chats/${chat.id}/approvals/${plan2.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    })).text();
    assert.ok(denySse.includes('event: approval_resolved'));
    assert.ok(denySse.includes('event: turn_done'));
    // Neither first.txt nor queued second.txt was created!
    assert.equal(fs.existsSync(path.join(ws, 'first.txt')), false);
    assert.equal(fs.existsSync(path.join(ws, 'second.txt')), false);
    const afterDeny = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(afterDeny.pending_plans.length, 0);
  } finally {
    await app.stop();
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
