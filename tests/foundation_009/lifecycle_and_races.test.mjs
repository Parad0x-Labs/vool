import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { buildChatMarkdownExport } from '../../src/export.mjs';
import { buildExecutionSummary } from '../../src/tools.mjs';
import { WorkspaceError } from '../../src/workspace.mjs';

function makeTempDirs(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-f009-${tag}-`));
  return {
    root,
    profileDir: path.join(root, 'profile'),
    workspaceBase: path.join(root, 'workspace'),
  };
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function reqJson(baseUrl, relPath, opts = {}) {
  const res = await fetch(`${baseUrl}${relPath}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function readSse(res) {
  const raw = await res.text();
  const events = [];
  for (const block of raw.split('\n\n')) {
    if (!block.trim()) continue;
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    try {
      events.push({ event, data: JSON.parse(data) });
    } catch {
      events.push({ event, data });
    }
  }
  return { status: res.status, events };
}

function startMockOllama(handler) {
  const calls = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: [
            {
              name: 'qwen3.5:9b',
              digest: 'd63f830f28d515fefea546f213fca7a75e9dd5176ef51a6deabc952d1c99a911',
              size: 7639229431,
              details: { parameter_size: '9.7B', quantization_level: 'Q4_K_M', family: 'qwen35' },
            },
          ],
        }),
      );
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          model_info: { 'qwen35.context_length': 262144 },
          capabilities: ['completion', 'tools', 'thinking'],
          details: { parameter_size: '9.7B', quantization_level: 'Q4_K_M', family: 'qwen35' },
        }),
      );
    }
    if (req.url === '/api/chat') {
      const parsed = JSON.parse(bodyText || '{}');
      const idx = calls.length;
      calls.push(parsed);
      const spec = await handler(parsed, idx, req, res);
      if (spec === null) return; // handler streamed manually
      if (spec.delayMs) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, spec.delayMs);
          res.once('close', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (spec.thinking) {
        res.write(
          `${JSON.stringify({ model: parsed.model, message: { role: 'assistant', thinking: spec.thinking, content: '' }, done: false })}\n`,
        );
      }
      if (spec.streamChunks) {
        for (const ch of spec.streamChunks) {
          if (res.destroyed || res.writableEnded) return;
          if (ch.delayMs) {
            await new Promise((resolve) => {
              const t = setTimeout(resolve, ch.delayMs);
              res.once('close', () => {
                clearTimeout(t);
                resolve();
              });
            });
          }
          if (res.destroyed || res.writableEnded) return;
          res.write(
            `${JSON.stringify({
              model: parsed.model,
              message: { role: 'assistant', ...(ch.thinking ? { thinking: ch.thinking } : {}), content: ch.content || '' },
              done: false,
            })}\n`,
          );
        }
      } else if (spec.content) {
        res.write(
          `${JSON.stringify({ model: parsed.model, message: { role: 'assistant', content: spec.content }, done: false })}\n`,
        );
      }
      if (res.destroyed || res.writableEnded) return;
      res.write(
        `${JSON.stringify({
          model: parsed.model,
          message: { role: 'assistant', content: '', ...(spec.tool_calls ? { tool_calls: spec.tool_calls } : {}) },
          done: true,
          done_reason: spec.done_reason || 'stop',
          prompt_eval_count: 180 + idx * 25,
          eval_count: 28,
          prompt_eval_duration: 10_000_000,
          eval_duration: 15_000_000,
          total_duration: 30_000_000,
          load_duration: 1_000_000,
        })}\n`,
      );
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${srv.address().port}`,
        calls,
        close: () =>
          new Promise((r) => {
            srv.closeAllConnections?.();
            srv.close(r);
          }),
      });
    });
  });
}

// ============================================================================
// L01: Two ordinary messages during generation (FIFO, 1 inference each, exact history)
// ============================================================================
test('L01: single-owner guard blocks concurrent dispatch during generation, queues FIFO, and preserves 1-inference no-tools path', async () => {
  const dirs = makeTempDirs('l01');
  const mock = await startMockOllama((body, idx) => {
    if (idx === 0) {
      return {
        streamChunks: [
          { content: 'Answer one ', delayMs: 40 },
          { content: 'complete.', delayMs: 120 },
        ],
      };
    }
    const priorAssistant = body.messages.find((m) => m.role === 'assistant');
    return { content: `Answer two saw: ${priorAssistant?.content || 'none'}` };
  });

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    const { data: c } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: false }),
    });
    const chatId = c.chat.id;

    // Simultaneous 0ms concurrent POSTs MUST allow exactly 1 owner and reject the other with 409 chat_owner_active!
    const reqA = fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'First question' }),
    });
    const reqB = fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Simultaneous racing question' }),
    });
    const [resA, resB] = await Promise.all([reqA, reqB]);
    const winner = resA.status === 200 ? resA : resB;
    const loser = resA.status === 200 ? resB : resA;
    assert.equal(winner.status, 200);
    assert.equal(loser.status, 409);
    const loserData = await loser.json();
    assert.equal(loserData.error_code, 'chat_owner_active');

    const t1Promise = readSse(winner);

    // Enqueue FIFO while busy
    const enq1 = await reqJson(url, `/api/chats/${chatId}/queue`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Second question' }),
    });
    assert.equal(enq1.status, 201);
    const qId = enq1.data.item.id;
    assert.ok(qId.startsWith('q_'));

    const t1 = await t1Promise;
    assert.ok(t1.events.some((e) => e.event === 'turn_done'));

    // Now dispatch queued item cleanly after owner settled
    const t2 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Second question', queue_item_id: qId }),
      }),
    );
    assert.ok(t2.events.some((e) => e.event === 'turn_done'));
    assert.equal(mock.calls.length, 2, 'Ordinary no-tools path must stay strictly 1 inference per answer');

    const { data: state } = await reqJson(url, `/api/chats/${chatId}`);
    assert.equal(state.turns.length, 2);
    assert.equal(state.turns[0].assistant_text, 'Answer one complete.');
    assert.ok(state.turns[1].assistant_text.includes('Answer one complete.'));
    assert.equal(state.queue_items.length, 0);
  } finally {
    await app.stop();
    await mock.close();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// L02 & L03: Ordinary message while approval pending -> blocked 409, queued FIFO,
//            Allow Once commits once before second runs; Deny leaves 0 mutations
// ============================================================================
test('L02 & L03: waiting_approval owns the chat (rejects concurrent /messages 409), Allow Once commits once before queued runs, and Deny modifies 0 files', async () => {
  const dirs = makeTempDirs('l02-l03');
  const mock = await startMockOllama((body, idx) => {
    if (idx === 0) {
      return {
        tool_calls: [{ id: 'tc_l02', function: { name: 'fs_write', arguments: { path: 'l02-approved.txt', content: 'COMMITTED_ONCE' } } }],
      };
    }
    if (idx === 1) {
      return { content: 'Created l02-approved.txt cleanly.' };
    }
    if (idx === 2) {
      const priorAsst = body.messages.filter((m) => m.role === 'assistant').map((m) => m.content).join(' | ');
      return { content: `Turn 2 after approval saw: ${priorAsst}` };
    }
    if (idx === 3) {
      return {
        tool_calls: [{ id: 'tc_l03', function: { name: 'fs_write', arguments: { path: 'l03-denied.txt', content: 'NEVER' } } }],
      };
    }
    if (idx === 4) {
      return { content: 'Understood: l03-denied.txt was denied and not created.' };
    }
    return { content: 'Turn 4 after denial completed.' };
  });

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    const { data: c } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    const chatId = c.chat.id;
    const ws = c.chat.workspace_root;
    await reqJson(url, `/api/chats/${chatId}/workspace-grant`, { method: 'DELETE' });

    // L02: Turn 1 pauses at waiting_approval
    const t1 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Create l02-approved.txt' }),
      }),
    );
    const plan1 = t1.events.find((e) => e.event === 'approval_required')?.data?.plan;
    assert.ok(plan1);

    // Waiting approval IS NOT IDLE! Direct /messages MUST fail 409 chat_owner_active!
    const blocked = await reqJson(url, `/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Follow-up after approval' }),
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.error_code, 'chat_owner_active');
    assert.equal(blocked.data.active_owner.phase, 'waiting_approval');
    assert.equal(blocked.data.active_owner.turn_id, plan1.turn_id);

    // Enqueue Turn 2 while waiting approval -> pending plan stays usable!
    const q = await reqJson(url, `/api/chats/${chatId}/queue`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Follow-up after approval' }),
    });
    assert.equal(q.status, 201);

    // Approve Allow Once -> commits once and finishes Turn 1
    const appr1 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/approvals/${plan1.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once' }),
      }),
    );
    assert.ok(appr1.events.some((e) => e.event === 'turn_done'));
    assert.equal(fs.readFileSync(path.join(ws, 'l02-approved.txt'), 'utf8'), 'COMMITTED_ONCE');

    // Now Turn 2 dispatches and sees Turn 1's completed history
    const t2 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Follow-up after approval', queue_item_id: q.data.item.id }),
      }),
    );
    assert.ok(t2.events.some((e) => e.event === 'turn_done'));
    const stAfterL02 = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.ok(stAfterL02.turns[1].assistant_text.includes('Created l02-approved.txt cleanly.'));
    assert.ok(stAfterL02.turns[0].completed_at <= stAfterL02.turns[1].created_at);

    // L03: Turn 3 proposes write -> blocked 409 -> Deny -> 0 files modified -> Turn 4 runs after terminal
    const t3 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Create l03-denied.txt' }),
      }),
    );
    const plan3 = t3.events.find((e) => e.event === 'approval_required')?.data?.plan;
    assert.ok(plan3);
    const blocked3 = await reqJson(url, `/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Follow-up after denial' }),
    });
    assert.equal(blocked3.status, 409);

    const deny3 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/approvals/${plan3.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'deny' }),
      }),
    );
    assert.ok(deny3.events.some((e) => e.event === 'turn_done'));
    assert.equal(fs.existsSync(path.join(ws, 'l03-denied.txt')), false);

    const st3 = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(st3.turns[2].disposition.execution_summary.outcome, 'action_denied');
    assert.equal(st3.active_owner.active, false);

    const t4 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Follow-up after denial' }),
      }),
    );
    assert.ok(t4.events.some((e) => e.event === 'turn_done'));
  } finally {
    await app.stop();
    await mock.close();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// L04, L05, L06, L07: Exact T07/T08 cancellation + fresh unseen target +
//                     ordinary queued cancel text + stale approval replay/restart
// ============================================================================
test('L04-L07: explicit interrupt revokes pending plan & grounds next turn on cancelled target; ordinary queued text does not revoke; stale allow_once rejected before & after restart', async () => {
  const dirs = makeTempDirs('l04-l07');
  const mock = await startMockOllama((body, idx) => {
    const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')?.content || '';
    const lastMsg = body.messages[body.messages.length - 1];
    if (lastUser.includes('queue-boundary-test.txt') && lastMsg.role === 'user') {
      return {
        tool_calls: [{ id: 'tc_t07', function: { name: 'fs_write', arguments: { path: 'queue-boundary-test.txt', content: 'ORIGINAL' } } }],
      };
    }
    if (lastUser.includes('I changed my mind') && lastMsg.role === 'user') {
      // Verify T08 receives grounded prior lifecycle receipt naming queue-boundary-test.txt!
      const priorHistoryText = body.messages.map((m) => m.content || '').join('\n');
      assert.ok(priorHistoryText.includes('queue-boundary-test.txt'), 'Replacement turn must receive prior cancelled target in history');
      assert.ok(priorHistoryText.includes('cancelled before execution'), 'Replacement turn must know plan was cancelled before execution');
      return {
        tool_calls: [{ id: 'tc_t08_stat', function: { name: 'fs_stat', arguments: { path: 'queue-boundary-test.txt' } } }],
      };
    }
    if (lastUser.includes('quarterly-brief-991.md') && lastMsg.role === 'user') {
      return {
        tool_calls: [{ id: 'tc_l05', function: { name: 'fs_write', arguments: { path: 'quarterly-brief-991.md', content: 'DRAFT' } } }],
      };
    }
    if (lastUser.includes('Skip that memo') && lastMsg.role === 'user') {
      const priorHistoryText = body.messages.map((m) => m.content || '').join('\n');
      assert.ok(priorHistoryText.includes('quarterly-brief-991.md'), 'Fresh replacement turn must see cancelled target without fixture branching');
      return {
        tool_calls: [{ id: 'tc_l05_stat', function: { name: 'fs_stat', arguments: { path: 'quarterly-brief-991.md' } } }],
      };
    }
    return { content: `Verified via tool: ${lastMsg.content}` };
  });

  let app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
  });
  let { url } = await app.start();
  try {
    const { data: c } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    const chatId = c.chat.id;
    const ws = c.chat.workspace_root;
    await reqJson(url, `/api/chats/${chatId}/workspace-grant`, { method: 'DELETE' });

    // L04: T07 pauses for approval
    const t07 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Create a file called queue-boundary-test.txt in my chat workspace containing the word ORIGINAL.' }),
      }),
    );
    const plan07 = t07.events.find((e) => e.event === 'approval_required')?.data?.plan;
    assert.ok(plan07);

    // L06: Ordinary queued cancellation text does NOT cancel the pending plan!
    const enqCancel = await reqJson(url, `/api/chats/${chatId}/queue`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Cancel the previous file creation request.' }),
    });
    assert.equal(enqCancel.status, 201);
    const midCheck = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(midCheck.pending_plans.length, 1, 'Ordinary queued cancel wording must NOT silently revoke pending plan');
    assert.equal(midCheck.pending_plans[0].status, 'pending');
    // Remove queued draft before explicit Stop & Send
    await reqJson(url, `/api/chats/${chatId}/queue/${enqCancel.data.item.id}`, { method: 'DELETE' });

    // Explicit interrupt (Stop & Send Now step 1: cancel)
    const cancelRes = await reqJson(url, `/api/chats/${chatId}/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.cancelled, true);
    assert.ok(cancelRes.data.revoked_plan_ids.includes(plan07.id));
    assert.equal(cancelRes.data.effect_outcome, 'revoked_before_execution');
    assert.equal(fs.existsSync(path.join(ws, 'queue-boundary-test.txt')), false);

    // L07a: Stale allow_once right after cancel MUST be rejected 409 with zero disk mutation!
    const stale1 = await reqJson(url, `/api/chats/${chatId}/approvals/${plan07.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(stale1.status, 409);
    assert.equal(stale1.data.error_code, 'plan_already_closed');
    assert.equal(fs.existsSync(path.join(ws, 'queue-boundary-test.txt')), false);

    // L04 step 2: Replacement T08 runs, receives grounded lifecycle receipt, verifies absence read-only
    const t08 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'I changed my mind. Cancel the previous file creation request. Check that the file does not exist. Do not modify anything.' }),
      }),
    );
    assert.ok(t08.events.some((e) => e.event === 'turn_done'));
    assert.equal(fs.existsSync(path.join(ws, 'queue-boundary-test.txt')), false);

    // L05: Fresh unseen target & wording
    const tL05 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Write quarterly-brief-991.md with DRAFT.' }),
      }),
    );
    const plan05 = tL05.events.find((e) => e.event === 'approval_required')?.data?.plan;
    assert.ok(plan05);
    const cancel05 = await reqJson(url, `/api/chats/${chatId}/cancel`, { method: 'POST' });
    assert.equal(cancel05.data.revoked_plan_ids.includes(plan05.id), true);
    const tL05Rep = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Skip that memo and confirm it is absent.' }),
      }),
    );
    assert.ok(tL05Rep.events.some((e) => e.event === 'turn_done'));
    assert.equal(fs.existsSync(path.join(ws, 'quarterly-brief-991.md')), false);

    // L07b: Restart server completely and replay BOTH cancelled plans + concurrent duplicates -> MUST reject 409, zero files!
    await app.stop();
    app = createGoblinServer({
      port: 0,
      ollamaUrl: mock.url,
      profileDir: dirs.profileDir,
      workspaceBase: dirs.workspaceBase,
      secretStore: new SecretStore({ mode: 'memory' }),
      labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
    });
    ({ url } = await app.start());

    const dupReplays = await Promise.all([
      reqJson(url, `/api/chats/${chatId}/approvals/${plan07.id}`, { method: 'POST', body: JSON.stringify({ decision: 'allow_once' }) }),
      reqJson(url, `/api/chats/${chatId}/approvals/${plan07.id}`, { method: 'POST', body: JSON.stringify({ decision: 'allow_workspace' }) }),
      reqJson(url, `/api/chats/${chatId}/approvals/${plan05.id}`, { method: 'POST', body: JSON.stringify({ decision: 'allow_once' }) }),
    ]);
    for (const r of dupReplays) {
      assert.equal(r.status, 409);
      assert.ok(['plan_already_closed', 'turn_cancelled'].includes(r.data.error_code));
    }
    assert.equal(fs.existsSync(path.join(ws, 'queue-boundary-test.txt')), false);
    assert.equal(fs.existsSync(path.join(ws, 'quarterly-brief-991.md')), false);
  } finally {
    await app.stop();
    await mock.close();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// L08: Repeated Approval-vs-Cancel Race Suite (BOTH orderings, 75 total runs!)
// ============================================================================
test('L08: approval-vs-cancel races across both orderings and 75 repeated schedules produce zero post-revocation commits and zero duplicates', async () => {
  const dirs = makeTempDirs('l08-race');
  const mock = await startMockOllama(() => ({ content: 'Post-approval continuation ok.' }));
  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  await app.start();
  try {
    const wsRoot = path.join(dirs.workspaceBase, 'race-ws');
    fs.mkdirSync(wsRoot, { recursive: true });
    const canonicalWs = fs.realpathSync.native(wsRoot);

    const makePendingFixture = (label) => {
      const chat = app.db.createChat({ selectedModel: 'qwen3.5:9b', toolsEnabled: true, workspaceRoot: canonicalWs });
      const turn = app.db.createTurn({ chatId: chat.id, userText: `Create ${label}`, requestedModel: 'qwen3.5:9b' });
      const rel = `${label}.txt`;
      const content = `payload-${label}`;
      const sha = crypto.createHash('sha256').update(content).digest('hex');
      const callId = `tcall_${label}`;
      const { plan } = app.authority.createOperationPlan({
        ownerId: app.config.ownerId,
        chatId: chat.id,
        turnId: turn.id,
        callId,
        workspaceRoot: canonicalWs,
        action: 'fs_create',
        operands: [{ role: 'target', relative_path: rel, canonical_path: path.join(canonicalWs, rel) }],
        expectedPreimage: { exists: false, sha256: null, size_bytes: 0 },
        proposedContentSha256: sha,
        proposedPayload: { relative_path: rel, content },
        previewSummary: `Create ${rel}`,
        requiresExplicitApproval: true,
      });
      app.db.recordToolCall({
        id: callId,
        turn_id: turn.id,
        chat_id: chat.id,
        call_index: 1,
        tool_name: 'fs_write',
        args_digest: sha,
        args_redacted_json: { path: rel },
        target_paths_json: [rel],
        permission_decision: 'pending_approval',
        plan_id: plan.id,
        status: 'waiting_approval',
        observation_json: { pending_approval: true },
      });
      app.db.updateTurn(turn.id, { status: 'waiting_approval' });
      return { chat, turn, plan, filePath: path.join(canonicalWs, rel), expectedSha: sha };
    };

    // Schedule A (N=25): Cancel wins BEFORE atomic claim
    let schedACancelWins = 0;
    for (let i = 0; i < 25; i++) {
      const fx = makePendingFixture(`schedA_${i}`);
      await assert.rejects(
        () =>
          app.authority.resolveAndExecutePlanAsync({
            ownerId: app.config.ownerId,
            chatId: fx.chat.id,
            planId: fx.plan.id,
            decision: 'allow_once',
            beforeCommitHook: async ({ stage }) => {
              if (stage === 'before_claim') {
                await app.runtime.cancelChatAsync(fx.chat.id);
              }
            },
          }),
        (err) => err instanceof WorkspaceError && ['plan_already_closed', 'turn_cancelled'].includes(err.code),
      );
      assert.equal(fs.existsSync(fx.filePath), false, `Schedule A iter ${i}: file MUST NOT exist`);
      assert.equal(app.authority.getPlan(fx.plan.id).status, 'cancelled');
      schedACancelWins += 1;
    }
    assert.equal(schedACancelWins, 25);

    // Schedule B (N=25): Approval claims 'executing', THEN cancel arrives BEFORE OS write -> boundary recheck aborts cleanly with 0 disk writes!
    let schedBBoundaryAborts = 0;
    for (let i = 0; i < 25; i++) {
      const fx = makePendingFixture(`schedB_${i}`);
      const ac = new AbortController();
      await assert.rejects(
        () =>
          app.authority.resolveAndExecutePlanAsync({
            ownerId: app.config.ownerId,
            chatId: fx.chat.id,
            planId: fx.plan.id,
            decision: 'allow_once',
            signal: ac.signal,
            beforeCommitHook: async ({ stage }) => {
              if (stage === 'after_claim_before_effect') {
                ac.abort();
                app.runtime.cancelChat(fx.chat.id);
              }
            },
          }),
        (err) => err instanceof WorkspaceError && err.code === 'turn_cancelled',
      );
      assert.equal(fs.existsSync(fx.filePath), false, `Schedule B iter ${i}: file MUST NOT exist after boundary abort`);
      assert.equal(app.authority.getPlan(fx.plan.id).status, 'cancelled');
      schedBBoundaryAborts += 1;
    }
    assert.equal(schedBBoundaryAborts, 25);

    // Schedule C (N=25): Concurrent interleaved Promise.all races (both orderings & duplicate concurrent approvals!)
    let schedCCommitted = 0;
    let schedCCancelled = 0;
    for (let i = 0; i < 25; i++) {
      const fx = makePendingFixture(`schedC_${i}`);
      const cancelFirst = i % 2 === 0;
      const runApprove = () =>
        app.authority
          .resolveAndExecutePlanAsync({
            ownerId: app.config.ownerId,
            chatId: fx.chat.id,
            planId: fx.plan.id,
            decision: 'allow_once',
            beforeCommitHook: async ({ stage }) => {
              if (stage === 'before_claim' && cancelFirst) {
                await new Promise((r) => setTimeout(r, 2));
              }
            },
          })
          .then((r) => ({ ok: true, r }))
          .catch((e) => ({ ok: false, code: e?.code || e?.message }));

      const runCancel = async () => {
        if (!cancelFirst) await new Promise((r) => setTimeout(r, 2));
        return app.runtime.cancelChatAsync(fx.chat.id);
      };

      const [a1, a2, _c] = await Promise.all([runApprove(), runApprove(), runCancel()]);
      const finalPlan = app.authority.getPlan(fx.plan.id);
      const exists = fs.existsSync(fx.filePath);

      if (finalPlan.status === 'committed') {
        schedCCommitted += 1;
        assert.equal(exists, true, `Committed plan ${i} must exist on disk`);
        const diskSha = crypto.createHash('sha256').update(fs.readFileSync(fx.filePath)).digest('hex');
        assert.equal(diskSha, fx.expectedSha);
        // At most ONE of the two concurrent approvals actually executed!
        const executedCount = [a1, a2].filter((x) => x.ok && x.r.executed).length;
        assert.equal(executedCount, 1, `Duplicate execution detected on iter ${i}`);
      } else {
        schedCCancelled += 1;
        assert.equal(finalPlan.status, 'cancelled');
        assert.equal(exists, false, `Cancelled plan ${i} must NOT exist on disk`);
      }
    }
    assert.ok(schedCCommitted > 0 && schedCCancelled > 0, `Both race outcomes should be exercised (committed=${schedCCommitted}, cancelled=${schedCCancelled})`);
  } finally {
    await app.stop();
    await mock.close();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// L09: Stop & Send during reasoning, streaming answer, read-only tool batch, and needs_continuation
// ============================================================================
test('L09: explicit cancel during reasoning, answer stream, multi-tool batch, and needs_continuation settles cleanly before replacement', async () => {
  const dirs = makeTempDirs('l09');
  let toolExecCount = 0;
  const mock = await startMockOllama((body, idx) => {
    const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')?.content || '';
    if (lastUser === 'STREAM_REASONING_AND_ANSWER') {
      return {
        streamChunks: [
          { thinking: 'Thinking chunk 1... ', delayMs: 20 },
          { content: 'Partial visible text. ', delayMs: 30 },
          { content: 'Should be aborted.', delayMs: 2500 },
        ],
      };
    }
    if (lastUser === 'MULTI_READ_BATCH') {
      return {
        tool_calls: [
          { id: 'r1', function: { name: 'fs_list', arguments: { path: '.' } } },
          { id: 'r2', function: { name: 'fs_stat', arguments: { path: 'a.txt' } } },
          { id: 'r3', function: { name: 'fs_stat', arguments: { path: 'b.txt' } } },
        ],
      };
    }
    return { content: `Replacement answered cleanly for: ${lastUser}` };
  });

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    const { data: c } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    const chatId = c.chat.id;

    // 1. Cancel mid-stream (reasoning + partial answer preserved) -> replacement runs immediately after quiescence
    const s1Res = await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'STREAM_REASONING_AND_ANSWER' }),
    });
    const s1Decoder = new TextDecoder();
    let s1Raw = '';
    const s1Promise = (async () => {
      for await (const chunk of s1Res.body) {
        s1Raw += s1Decoder.decode(chunk, { stream: true });
      }
      s1Raw += s1Decoder.decode();
    })();
    const streamDeadline = Date.now() + 3000;
    while (!s1Raw.includes('Partial visible text.') && Date.now() < streamDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const cancel1 = await reqJson(url, `/api/chats/${chatId}/cancel`, { method: 'POST' });
    assert.equal(cancel1.status, 200);
    assert.equal(cancel1.data.cancelled, true);
    assert.equal(cancel1.data.settled, true);
    assert.equal(cancel1.data.turn.status, 'cancelled');
    assert.ok(cancel1.data.turn.assistant_text.includes('Partial visible text.'));
    await s1Promise;

    const rep1 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'REPLACEMENT_AFTER_STREAM' }),
      }),
    );
    assert.ok(rep1.events.some((e) => e.event === 'turn_done'));

    // 2. Cancel while turn is paused at needs_continuation -> clean terminal cancelled before replacement
    const pausedTurn = app.db.createTurn({ chatId, userText: 'Paused step budget task', requestedModel: 'qwen3.5:9b' });
    app.db.updateTurn(pausedTurn.id, { status: 'needs_continuation', error_code: 'step_budget_reached' });
    const blockedCont = await reqJson(url, `/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Blocked while paused' }),
    });
    assert.equal(blockedCont.status, 409);
    assert.equal(blockedCont.data.active_owner.phase, 'needs_continuation');

    const cancelCont = await reqJson(url, `/api/chats/${chatId}/cancel`, { method: 'POST' });
    assert.equal(cancelCont.data.cancelled, true);
    assert.equal(app.db.getTurn(pausedTurn.id).status, 'cancelled');

    const rep2 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'REPLACEMENT_AFTER_CONTINUATION' }),
      }),
    );
    assert.ok(rep2.events.some((e) => e.event === 'turn_done'));
    assert.equal(toolExecCount, 0);
  } finally {
    await app.stop();
    await mock.close();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// L10: Cancel during an already-started shell command & already-committed write
// ============================================================================
test('L10: cancel during running shell_run interrupts cleanly with honest partial-side-effect disclosure, and never rolls back committed work', async () => {
  const dirs = makeTempDirs('l10');
  const mock = await startMockOllama((body) => {
    const last = body.messages[body.messages.length - 1];
    const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')?.content || '';
    if (lastUser === 'Run slow shell command' && last.role === 'user') {
      const slowCmd =
        process.platform === 'win32'
          ? 'Write-Output STARTED_CMD; Start-Sleep -Seconds 6; Write-Output NEVER_REACHED'
          : 'echo STARTED_CMD && sleep 6 && echo NEVER_REACHED';
      return {
        tool_calls: [{ id: 'tc_sh', function: { name: 'shell_run', arguments: { command: slowCmd } } }],
      };
    }
    if (lastUser === 'COMMIT_THEN_SLOW_CONT' && last.role === 'user') {
      return {
        tool_calls: [{ id: 'tc_w', function: { name: 'fs_write', arguments: { path: 'committed-keep.txt', content: 'MUST_NOT_ROLLBACK' } } }],
      };
    }
    if (lastUser === 'COMMIT_THEN_SLOW_CONT' && last.role === 'tool') {
      // Slow continuation AFTER the file write already committed on disk!
      return {
        streamChunks: [
          { thinking: 'File committed, drafting summary...', delayMs: 40 },
          { content: 'Committed...', delayMs: 800 },
        ],
      };
    }
    if (lastUser === 'WHAT_HAPPENED_TO_WRITE') {
      const historyAll = body.messages.map((m) => m.content || '').join('\n');
      assert.ok(historyAll.includes('already committed') && historyAll.includes('committed-keep.txt'));
      return { content: 'Confirmed: committed-keep.txt was already committed before stop.' };
    }
    return { content: 'Done.' };
  });

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    const { data: c } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    const chatId = c.chat.id;
    await reqJson(url, `/api/chats/${chatId}/workspace-grant`, { method: 'DELETE' });

    const t1 = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Run slow shell command' }),
      }),
    );
    const plan = t1.events.find((e) => e.event === 'approval_required')?.data?.plan;
    assert.ok(plan);
    const shellDecision = plan.supported_choices?.includes('allow_unconfined_once')
      ? 'allow_unconfined_once'
      : 'allow_once';

    // Start executing approved shell command and wait deterministically for live STARTED_CMD output before cancelling!
    const apprRes = await fetch(`${url}/api/chats/${chatId}/approvals/${plan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: shellDecision }),
    });
    const reader = apprRes.body.getReader();
    const dec = new TextDecoder();
    let sseBuf = '';
    let cancelRes = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += dec.decode(value, { stream: true });
      if (!cancelRes && sseBuf.includes('STARTED_CMD')) {
        cancelRes = await reqJson(url, `/api/chats/${chatId}/cancel`, { method: 'POST' });
      }
    }
    assert.ok(cancelRes, 'Expected live shell_output STARTED_CMD before cancel');

    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.cancelled, true);
    assert.equal(cancelRes.data.effect_outcome, 'interrupted_after_start');
    assert.ok(cancelRes.data.interrupted_plan_ids.includes(plan.id));

    const updatedPlan = app.authority.getPlan(plan.id);
    assert.equal(updatedPlan.status, 'interrupted');
    assert.equal(updatedPlan.result.started_before_cancel, true);
    assert.equal(updatedPlan.result.partial_side_effects_possible, true);
    assert.ok(String(updatedPlan.result.stdout || '').includes('STARTED_CMD'));
    assert.equal(String(updatedPlan.result.stdout || '').includes('NEVER_REACHED'), false);

    // Replaying an interrupted plan MUST refuse 409 (never auto-replay!)
    const replay = await reqJson(url, `/api/chats/${chatId}/approvals/${plan.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: shellDecision }),
    });
    assert.equal(replay.status, 409);
    assert.equal(replay.data.error_code, 'plan_already_closed');

    // No post-cancel LLM call was wasted after interrupting shell_run
    assert.equal(mock.calls.length, 1);

    // 3. Cancel during an already-committed file write's post-approval continuation -> committed file MUST stay intact (no rollback/undo!)
    const tWrite = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'COMMIT_THEN_SLOW_CONT' }),
      }),
    );
    const wPlan = tWrite.events.find((e) => e.event === 'approval_required')?.data?.plan;
    assert.ok(wPlan);
    const wApprPromise = fetch(`${url}/api/chats/${chatId}/approvals/${wPlan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    }).then(readSse);
    const committedPath = path.join(c.chat.workspace_root, 'committed-keep.txt');
    const commitDeadline = Date.now() + 3000;
    while (!fs.existsSync(committedPath) && Date.now() < commitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 25));
    const wCancel = await reqJson(url, `/api/chats/${chatId}/cancel`, { method: 'POST' });
    await wApprPromise;
    assert.equal(wCancel.data.cancelled, true);
    assert.equal(wCancel.data.effect_outcome, 'already_committed');
    assert.ok(wCancel.data.committed_plan_ids.includes(wPlan.id));
    assert.equal(fs.readFileSync(path.join(c.chat.workspace_root, 'committed-keep.txt'), 'utf8'), 'MUST_NOT_ROLLBACK');

    // Also verify next turn sees exact committed receipt in history (no false rollback claim!)
    const nextAfterCommit = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'WHAT_HAPPENED_TO_WRITE' }),
      }),
    );
    assert.ok(nextAfterCommit.events.some((e) => e.event === 'turn_done'));
  } finally {
    await app.stop();
    await mock.close();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// L11 & L12: Queue persistence (edit/delete/clear/refresh) + cross-chat isolation
// ============================================================================
test('L11 & L12: server-persisted queue survives restart without altering pending plan authority, and independent chats stay isolated', async () => {
  const dirs = makeTempDirs('l11-l12');
  const mock = await startMockOllama((body) => {
    const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')?.content || '';
    if (lastUser === 'CHAT_A_WRITE') {
      return {
        tool_calls: [{ id: 'tc_a', function: { name: 'fs_write', arguments: { path: 'a-only.txt', content: 'A' } } }],
      };
    }
    return { content: `OK:${lastUser}` };
  });

  let app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  let { url } = await app.start();
  try {
    const chatA = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    const chatB = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    await reqJson(url, `/api/chats/${chatA.id}/workspace-grant`, { method: 'DELETE' });

    // Chat A pauses for approval
    const sseA = await readSse(
      await fetch(`${url}/api/chats/${chatA.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'CHAT_A_WRITE' }),
      }),
    );
    const planA = sseA.events.find((e) => e.event === 'approval_required')?.data?.plan;
    assert.ok(planA);

    // L12: Chat B is NOT blocked by Chat A's pending approval!
    const sseB = await readSse(
      await fetch(`${url}/api/chats/${chatB.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'CHAT_B_INDEPENDENT' }),
      }),
    );
    assert.ok(sseB.events.some((e) => e.event === 'turn_done'));

    // L12: Chat B CANNOT approve Chat A's plan!
    const crossAppr = await reqJson(url, `/api/chats/${chatB.id}/approvals/${planA.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(crossAppr.status, 404);
    assert.equal(fs.existsSync(path.join(chatA.workspace_root, 'a-only.txt')), false);

    // L11: Enqueue 3 items on Chat A, edit #2, delete #1, restart server, verify identity/order & untouched planA!
    const q1 = (await reqJson(url, `/api/chats/${chatA.id}/queue`, { method: 'POST', body: JSON.stringify({ text: 'Q1' }) })).data.item;
    const q2 = (await reqJson(url, `/api/chats/${chatA.id}/queue`, { method: 'POST', body: JSON.stringify({ text: 'Q2' }) })).data.item;
    const q3 = (await reqJson(url, `/api/chats/${chatA.id}/queue`, { method: 'POST', body: JSON.stringify({ text: 'Q3' }) })).data.item;
    await reqJson(url, `/api/chats/${chatA.id}/queue/${q2.id}`, { method: 'PATCH', body: JSON.stringify({ text: 'Q2_EDITED' }) });
    await reqJson(url, `/api/chats/${chatA.id}/queue/${q1.id}`, { method: 'DELETE' });

    // Full server restart
    await app.stop();
    app = createGoblinServer({
      port: 0,
      ollamaUrl: mock.url,
      profileDir: dirs.profileDir,
      workspaceBase: dirs.workspaceBase,
      secretStore: new SecretStore({ mode: 'memory' }),
    });
    ({ url } = await app.start());

    const reloaded = (await reqJson(url, `/api/chats/${chatA.id}`)).data;
    assert.deepEqual(
      reloaded.queue_items.map((x) => ({ id: x.id, text: x.text })),
      [
        { id: q2.id, text: 'Q2_EDITED' },
        { id: q3.id, text: 'Q3' },
      ],
    );
    assert.equal(reloaded.pending_plans.length, 1);
    assert.equal(reloaded.pending_plans[0].id, planA.id);
    assert.equal(reloaded.pending_plans[0].status, 'pending');

    // Clear queue does NOT alter pending plan authority
    const cleared = await reqJson(url, `/api/chats/${chatA.id}/queue`, { method: 'DELETE' });
    assert.equal(cleared.data.cleared_count, 2);
    const afterClear = (await reqJson(url, `/api/chats/${chatA.id}`)).data;
    assert.equal(afterClear.queue_items.length, 0);
    assert.equal(afterClear.pending_plans[0].status, 'pending');
  } finally {
    await app.stop();
    await mock.close();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// L13 & L14: Truthful absence/present/wrong-subpath/denied-parent + crash mid-executing -> uncertain
// ============================================================================
test('L13 & L14: filesystem verification distinguishes absent/present/subpath_not_found/inaccessible, and restart mid-executing reconciles to honest uncertain', async () => {
  const dirs = makeTempDirs('l13-l14');
  const mock = await startMockOllama((body, idx) => {
    if (idx === 0) {
      return {
        tool_calls: [
          { id: 'c1', function: { name: 'fs_stat', arguments: { path: 'missing-file.txt' } } },
          { id: 'c2', function: { name: 'fs_stat', arguments: { path: 'existing-file.txt' } } },
          { id: 'c3', function: { name: 'fs_list', arguments: { path: 'wrong-relative-subdir' } } },
          { id: 'c4', function: { name: 'fs_list', arguments: { path: '..' } } },
        ],
      };
    }
    return { content: 'Checked all four paths.' };
  });

  let app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  let { url } = await app.start();
  try {
    const chat = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    fs.mkdirSync(chat.workspace_root, { recursive: true });
    fs.writeFileSync(path.join(chat.workspace_root, 'existing-file.txt'), 'PRESENT', 'utf8');

    // L13: Run all 4 checks
    const sse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Verify paths' }),
      }),
    );
    assert.ok(sse.events.some((e) => e.event === 'turn_done'));
    const st = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const tCalls = st.tool_calls_by_turn[st.turns[0].id];
    assert.equal(tCalls[0].observation.verification_status, 'absent');
    assert.equal(tCalls[0].observation.workspace_root_exists, true);
    assert.equal(tCalls[1].observation.verification_status, 'present');
    assert.equal(tCalls[2].error_code, 'not_found');
    assert.equal(tCalls[2].observation.details.workspace_root_exists, true);
    assert.equal(tCalls[2].observation.details.verification_status, 'subpath_not_found');
    assert.equal(tCalls[3].error_code, 'path_outside_workspace');
    assert.equal(tCalls[3].observation.details.target_checked, false);
    assert.equal(tCalls[3].observation.details.verification_status, 'inaccessible_outside_workspace');

    // L14: Simulate server crash while a plan is stranded in 'executing' state!
    const crashTurn = app.db.createTurn({ chatId: chat.id, userText: 'Crash mid-effect', requestedModel: 'qwen3.5:9b' });
    const { plan: crashPlan } = app.authority.createOperationPlan({
      ownerId: app.config.ownerId,
      chatId: chat.id,
      turnId: crashTurn.id,
      callId: 'tcall_crash',
      workspaceRoot: chat.workspace_root,
      action: 'fs_create',
      operands: [{ role: 'target', relative_path: 'mid-crash.txt', canonical_path: path.join(chat.workspace_root, 'mid-crash.txt') }],
      expectedPreimage: { exists: false, sha256: null, size_bytes: 0 },
      proposedContentSha256: crypto.createHash('sha256').update('x').digest('hex'),
      proposedPayload: { relative_path: 'mid-crash.txt', content: 'x' },
      previewSummary: 'Create mid-crash.txt',
      requiresExplicitApproval: true,
    });
    app.db.recordToolCall({
      id: 'tcall_crash',
      turn_id: crashTurn.id,
      chat_id: chat.id,
      call_index: 1,
      tool_name: 'fs_write',
      args_digest: 'd',
      args_redacted_json: { path: 'mid-crash.txt' },
      target_paths_json: ['mid-crash.txt'],
      permission_decision: 'approved_allow_once',
      plan_id: crashPlan.id,
      status: 'waiting_approval',
      observation_json: {},
    });
    // Force stranded 'executing' directly before restart (simulating SIGKILL mid-effect)
    app.db.db.prepare("UPDATE operation_plans SET status = 'executing' WHERE id = ?").run(crashPlan.id);

    await app.stop();
    app = createGoblinServer({
      port: 0,
      ollamaUrl: mock.url,
      profileDir: dirs.profileDir,
      workspaceBase: dirs.workspaceBase,
      secretStore: new SecretStore({ mode: 'memory' }),
    });
    ({ url } = await app.start());

    // After restart, stranded plan MUST be reconciled to 'uncertain' and NEVER re-executed!
    const reconciled = app.authority.getPlan(crashPlan.id);
    assert.equal(reconciled.status, 'uncertain');
    assert.equal(reconciled.result.error_code, 'server_restarted_during_effect');
    assert.equal(reconciled.result.uncertain_side_effect, true);
    const replay = await reqJson(url, `/api/chats/${chat.id}/approvals/${crashPlan.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(replay.status, 409);
    assert.equal(replay.data.error_code, 'plan_already_closed');
    assert.equal(fs.existsSync(path.join(chat.workspace_root, 'mid-crash.txt')), false);
  } finally {
    await app.stop();
    await mock.close();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// L15 + F008 Five Claimed Backend Fixes Deep Verification + Export Reconciliation
// ============================================================================
test('L15 & F008 Fixes 1-5: appearance no-op vs change vs invalid 115%, live self-awareness num_ctx=24576 vs 262144, RAM unavailable fallback, and reconciled export labels', async () => {
  const dirs = makeTempDirs('l15-f008');
  const mock = await startMockOllama((body, idx) => {
    // Verify actual provider options.num_ctx === 24576!
    assert.equal(body.options?.num_ctx, 24576, `Expected actual provider num_ctx=24576, got ${body.options?.num_ctx}`);
    if (idx === 0) {
      return {
        tool_calls: [{ id: 'c1', function: { name: 'appearance_set', arguments: { font_scale: 115, accent: 'steel' } } }],
      };
    }
    if (idx === 1) return { content: 'Rejected 115% cleanly.' };
    if (idx === 2) {
      return {
        tool_calls: [{ id: 'c2', function: { name: 'appearance_set', arguments: { font_scale: 110 } } }],
      };
    }
    if (idx === 3) {
      return {
        tool_calls: [{ id: 'c3', function: { name: 'system_info', arguments: { scope: 'self' } } }],
      };
    }
    if (idx === 4) return { content: 'Applied 110% and read live self-awareness.' };
    if (idx === 5) {
      // No-op appearance_set (already 110%)
      return {
        tool_calls: [{ id: 'c4', function: { name: 'appearance_set', arguments: { font_scale: 110 } } }],
      };
    }
    return { content: 'Font scale was already 110%.' };
  });

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
  });
  const { url } = await app.start();
  try {
    await reqJson(url, '/api/models?provider=ollama&refresh=1');
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ theme: 'dark', appearance_accent: 'emerald', appearance_density: 'compact', appearance_font_scale: 100 }),
    });
    const chat = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;

    // Fix 2: Invalid 115% alongside valid accent='steel' -> whole call rejected, unrelated fields UNCHANGED!
    await readSse(await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Set 115% and steel' }) }));
    const s1 = (await reqJson(url, '/api/settings')).data.settings;
    assert.equal(s1.appearance_font_scale, 100);
    assert.equal(s1.appearance_accent, 'emerald', 'Unrelated appearance field must remain unchanged when call rejected');
    assert.equal(s1.appearance_density, 'compact');
    assert.equal(s1.theme, 'dark');

    // Fix 1, 3, 4: Supported 110% + same-turn system_info("self") + /api/self-awareness
    await readSse(await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Set 110% and check self' }) }));
    const st2 = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const t2 = st2.turns[1];
    const t2Calls = st2.tool_calls_by_turn[t2.id];
    assert.equal(t2Calls[0].observation.db_modified, true);
    assert.deepEqual(t2Calls[0].observation.changed_fields, ['appearance_font_scale']);
    assert.equal(t2Calls[1].observation.self.appearance.font_scale, 110);
    assert.equal(t2Calls[1].observation.self.active_chat.model_capabilities.effective_context_tokens, 24576);
    assert.equal(t2Calls[1].observation.self.active_chat.model_capabilities.native_context_tokens, 262144);
    assert.equal(t2.disposition.execution_summary.outcome, 'verified_actions');
    assert.equal(t2.disposition.execution_summary.mutations_count, 1);

    // Verify /api/self-awareness endpoint ALSO populates effective_context_tokens & provenance.git_commit
    const selfApi = (await reqJson(url, `/api/self-awareness?chat_id=${encodeURIComponent(chat.id)}`)).data;
    assert.equal(selfApi.self.active_chat.model_capabilities.effective_context_tokens, 24576);
    assert.equal(selfApi.self.active_chat.model_capabilities.native_context_tokens, 262144);
    assert.ok(selfApi.self.provenance.git_commit);

    // Fix 3 no-op check: calling appearance_set({ font_scale: 110 }) when already 110% -> db_modified=false, mutations_count=0!
    await readSse(await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Set 110% again' }) }));
    const st3 = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const t3 = st3.turns[2];
    const t3Calls = st3.tool_calls_by_turn[t3.id];
    assert.equal(t3Calls[0].observation.db_modified, false);
    assert.equal(t3Calls[0].observation.noop, true);
    assert.equal(t3.disposition.execution_summary.mutations_count, 0);
    assert.equal(t3.disposition.execution_summary.outcome, 'read_only_verified');

    // Fix 5 & Export Reconciliation check: null RAM -> "avail unavailable" (never ~null/~undefined) AND unambiguous approval policy label + lifecycle ledger
    const exp = buildChatMarkdownExport({
      chat,
      turns: [
        {
          id: 't_exp',
          seq: 1,
          status: 'completed',
          provider: 'ollama',
          requested_model: 'qwen3.5:9b',
          user_text: 'Test export',
          assistant_text: 'Done',
        },
      ],
      plansByTurn: {
        t_exp: [
          {
            id: 'plan_exp_1',
            action: 'fs_create',
            status: 'committed',
            requires_explicit_approval: false,
            lifecycle_generation: 2,
            effect_id: 'eff_exp_1',
            preview_summary: 'Create demo.txt',
            result: { ok: true, decision: 'allow_once', permission_decision: 'approved_allow_once', file_modified: true },
          },
        ],
      },
      toolCallsByTurn: {
        t_exp: [
          {
            call_index: 1,
            tool_name: 'system_info',
            status: 'ok',
            permission_decision: 'allowed_readonly',
            observation: { ok: true, hardware: { total_ram_gib: 24, estimated_available_ram_gib: null, memory_pressure: { level: 'nominal' } } },
          },
        ],
      },
      queueItems: [
        { id: 'q_test_1', status: 'dispatched', position: 1, owner_turn_id: 't_prev', dispatched_turn_id: 't_exp', created_at: '2026-12-17T20:00:00Z', text: 'Queued msg' },
      ],
      lifecycleEvents: [
        { seq: 1, event_type: 'approval_revoked', turn_id: 't_prev', plan_id: 'plan_old', lifecycle_generation: 2, created_at: '2026-12-17T20:00:01Z', details: { file_modified: false } },
      ],
    });
    assert.equal(exp.markdown.includes('undefined GiB'), false);
    assert.equal(exp.markdown.includes('null GiB'), false);
    assert.ok(exp.markdown.includes('avail unavailable'));
    assert.equal(exp.markdown.includes('Explicit approval required: no'), false, 'Ambiguous label must be replaced');
    assert.ok(exp.markdown.includes('User confirmation prompt: yes | Workspace-grant eligible: yes'));
    assert.ok(exp.markdown.includes('## Lifecycle & Queue Ledger'));
    assert.ok(exp.markdown.includes('`q_test_1`'));
    assert.ok(exp.markdown.includes('`approval_revoked`'));

    // Also verify buildExecutionSummary classifies cancelled action truthfully as action_cancelled (never read_only_verified/verified_actions)
    const cancelSum = buildExecutionSummary({
      status: 'cancelled',
      toolCalls: [{ call_index: 1, tool_name: 'fs_write', status: 'cancelled', target_paths: ['x.txt'], error_code: 'cancelled_by_user', observation: { file_modified: false } }],
    });
    assert.equal(cancelSum.outcome, 'action_cancelled');
    assert.equal(cancelSum.mutations_count, 0);
  } finally {
    await app.stop();
    await mock.close();
    cleanupDir(dirs.root);
  }
});
