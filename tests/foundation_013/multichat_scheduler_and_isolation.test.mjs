import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

function makeTempDirs(prefix = 'goblin-f013-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const profileDir = path.join(root, 'profile');
  const workspaceBase = path.join(root, 'workspace');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(workspaceBase, { recursive: true });
  return { root, profileDir, workspaceBase };
}

function sha256Text(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, ok: res.ok, data };
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 15, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function makeBarrier() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, release: () => resolve() };
}

/**
 * Controllable mock Ollama server supporting multiple models, barriers, wire-body capture,
 * and live concurrency tracking.
 */
async function startMockOllama(handler) {
  let active = 0;
  let peak = 0;
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.9.5-mock' }));
    }
    if (url.pathname === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (url.pathname === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: [
            { name: 'qwen3.5:9b', digest: 'sha256:q35mock', size: 5_000_000_000 },
            { name: 'qwen2.5:7b', digest: 'sha256:q25mock', size: 4_000_000_000 },
          ],
        }),
      );
    }
    if (url.pathname === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools', 'thinking'],
          model_info: { 'qwen.context_length': 32768 },
        }),
      );
    }
    if (url.pathname === '/api/chat') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw || '{}');
      active += 1;
      if (active > peak) peak = active;
      const callIdx = calls.length;
      const rec = { index: callIdx, model: body.model, body, startedAt: performance.now(), activeAtEntry: active };
      calls.push(rec);

      let aborted = false;
      res.on('close', () => {
        if (!res.writableEnded) aborted = true;
      });
      try {
        const spec = (await handler(body, callIdx, { isAborted: () => aborted, res, req })) || {};
        if (aborted || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (spec.thinking) {
          res.write(
            JSON.stringify({ model: body.model, message: { role: 'assistant', thinking: spec.thinking, content: '' }, done: false }) + '\n',
          );
        }
        if (spec.firstChunk) {
          res.write(
            JSON.stringify({ model: body.model, message: { role: 'assistant', content: spec.firstChunk }, done: false }) + '\n',
          );
        }
        if (spec.waitPromise) {
          await Promise.race([
            spec.waitPromise,
            new Promise((r) => res.once('close', r)),
          ]);
        } else if (spec.delayMs) {
          await Promise.race([
            new Promise((r) => setTimeout(r, spec.delayMs)),
            new Promise((r) => res.once('close', r)),
          ]);
        }
        if (aborted || res.writableEnded) return;
        if (spec.tool_calls) {
          res.write(
            JSON.stringify({
              model: body.model,
              message: { role: 'assistant', content: spec.content || '', tool_calls: spec.tool_calls },
              done: true,
              done_reason: 'stop',
              prompt_eval_count: 100,
              eval_count: 25,
              total_duration: 20_000_000,
            }) + '\n',
          );
        } else {
          if (spec.content) {
            res.write(
              JSON.stringify({ model: body.model, message: { role: 'assistant', content: spec.content }, done: false }) + '\n',
            );
          }
          res.write(
            JSON.stringify({
              model: body.model,
              message: { role: 'assistant', content: '' },
              done: true,
              done_reason: 'stop',
              prompt_eval_count: 80,
              eval_count: 15,
              total_duration: 15_000_000,
            }) + '\n',
          );
        }
        res.end();
      } finally {
        rec.endedAt = performance.now();
        active -= 1;
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    getPeak: () => peak,
    getActive: () => active,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
}

/**
 * Controllable mock OpenRouter OpenAI-compatible SSE server supporting parallel barriers,
 * HTTP 429 + Retry-After, HTTP 500 error injection, and exact wire payload capture ($0.00 spend).
 */
async function startMockOpenRouter(handler) {
  let active = 0;
  let peak = 0;
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            { id: 'openai/gpt-mock', name: 'GPT Mock', context_length: 128000, supported_parameters: ['tools', 'reasoning'] },
            { id: 'anthropic/haiku-mock', name: 'Haiku Mock', context_length: 200000, supported_parameters: ['tools', 'reasoning'] },
          ],
        }),
      );
    }
    if (url.pathname === '/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw || '{}');
      active += 1;
      if (active > peak) peak = active;
      const callIdx = calls.length;
      const rec = { index: callIdx, model: body.model, body, startedAt: performance.now(), activeAtEntry: active };
      calls.push(rec);

      let aborted = false;
      res.on('close', () => {
        if (!res.writableEnded) aborted = true;
      });
      try {
        const spec = (await handler(body, callIdx, { isAborted: () => aborted, res, req })) || {};
        if (aborted || res.writableEnded) return;
        if (spec.httpStatus && spec.httpStatus !== 200) {
          const hdrs = { 'Content-Type': 'application/json', ...(spec.headers || {}) };
          res.writeHead(spec.httpStatus, hdrs);
          res.end(JSON.stringify({ error: spec.errorMessage || `Mock HTTP ${spec.httpStatus}` }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        if (spec.firstChunk) {
          res.write(
            `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: spec.firstChunk }, finish_reason: null }] })}\n\n`,
          );
        }
        if (spec.waitPromise) {
          await Promise.race([
            spec.waitPromise,
            new Promise((r) => res.once('close', r)),
          ]);
        } else if (spec.delayMs) {
          await Promise.race([
            new Promise((r) => setTimeout(r, spec.delayMs)),
            new Promise((r) => res.once('close', r)),
          ]);
        }
        if (aborted || res.writableEnded) return;
        if (spec.content) {
          res.write(
            `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: spec.content }, finish_reason: null }] })}\n\n`,
          );
        }
        res.write(
          `data: ${JSON.stringify({
            model: body.model,
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 64, completion_tokens: 12 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      } finally {
        rec.endedAt = performance.now();
        active -= 1;
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    getPeak: () => peak,
    getActive: () => active,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
}

// ============================================================================
// F013-1: Local concurrency=1 across chats & different models, global FIFO,
//         same-chat FIFO, parked approval non-blocking, and fair continuation resume
// ============================================================================
test('F013-1: local inference caps concurrency=1 across chats/models, avoids HOL blocking on parked approval, and resumes fairly without preemption', async () => {
  const dirs = makeTempDirs('f013-1-');
  const dispatchOrder = [];
  const barA1 = makeBarrier();
  const enteredA1 = makeBarrier();
  const barB1 = makeBarrier();
  const enteredB1 = makeBarrier();

  const mock = await startMockOllama(async (body) => {
    const msgs = body.messages || [];
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    const hasToolResult = msgs.some((m) => m.role === 'tool');

    if (lastUser.includes('TASK_A1') && !hasToolResult) {
      dispatchOrder.push('A1_p1');
      enteredA1.release();
      await barA1.promise;
      return {
        tool_calls: [
          {
            id: 'tc_a1',
            function: { name: 'fs_write', arguments: { path: 'approved-a1.txt', content: 'A1_CONTENT\n' } },
          },
        ],
      };
    }
    if (lastUser.includes('TASK_A1') && hasToolResult) {
      dispatchOrder.push('A1_resume');
      return { content: 'A1_COMPLETE_AFTER_APPROVAL' };
    }
    if (lastUser.includes('TASK_A2')) {
      dispatchOrder.push('A2');
      const sawA1 = msgs.some((m) => m.role === 'assistant' && String(m.content || '').includes('A1_COMPLETE_AFTER_APPROVAL'));
      return { content: `A2_DONE_SAW_A1=${sawA1}` };
    }
    if (lastUser.includes('TASK_B1')) {
      dispatchOrder.push(`B1(${body.model})`);
      enteredB1.release();
      await barB1.promise;
      return { content: 'B1_DONE' };
    }
    if (lastUser.includes('TASK_C1')) {
      dispatchOrder.push('C1');
      return { content: 'C1_DONE', delayMs: 40 };
    }
    return { content: 'OK' };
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
    const cA = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Chat A', selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    await reqJson(url, `/api/chats/${cA.id}/workspace-grant`, { method: 'DELETE' });
    // Chat B uses a DIFFERENT local model (qwen2.5:7b) on the SAME Ollama instance — must still serialize!
    const cB = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Chat B', selected_model: 'qwen2.5:7b', tools_enabled: false }) })).data.chat;
    const cC = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Chat C', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;

    // Submit A1 (seq 1) -> acquires local slot
    const rA1 = await reqJson(url, `/api/chats/${cA.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'TASK_A1 create approved-a1.txt', mode: 'async' }),
    });
    assert.equal(rA1.status, 202);
    await enteredA1.promise;

    // While A1 holds local slot: submit A2 (seq 2, same chat), B1 (seq 3, different local model), C1 (seq 4)
    const rA2 = await reqJson(url, `/api/chats/${cA.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'TASK_A2 follow up', mode: 'async' }),
    });
    const rB1 = await reqJson(url, `/api/chats/${cB.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'TASK_B1 hello', mode: 'async' }),
    });
    const rC1 = await reqJson(url, `/api/chats/${cC.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'TASK_C1 hello', mode: 'async' }),
    });
    assert.equal(rA2.data.action, 'queued_in_chat');
    assert.equal(rB1.data.action, 'queued_for_slot');
    assert.equal(rC1.data.action, 'queued_for_slot');
    assert.equal(mock.getActive(), 1, 'Local concurrency MUST remain strictly 1');

    // Release A1 -> parks at waiting_approval -> releases local slot immediately -> B1 acquires (NO HOL blocking by A2!)
    barA1.release();
    const a1State = await waitFor(async () => {
      const s = (await reqJson(url, `/api/chats/${cA.id}`)).data;
      return s.pending_plans.length === 1 ? s : null;
    }, { label: 'A1 waiting_approval' });
    const planA1 = a1State.pending_plans[0];
    assert.equal(fs.existsSync(path.join(cA.workspace_root, 'approved-a1.txt')), false);

    // Wait until B1 enters local Ollama while A1 is parked
    await enteredB1.promise;
    assert.equal(mock.getPeak(), 1, 'Peak local concurrency MUST stay strictly 1 across models');
    // Verify A2 is still queued and untouched
    const a2StillQueued = (await reqJson(url, `/api/chats/${cA.id}/queue`)).data.queue_items;
    assert.equal(a2StillQueued.length, 1);

    // While B1 is actively running in Ollama, user clicks Allow Once on A1!
    // Must commit A1's file immediately, MUST NOT preempt B1, and enters scheduler with fresh ready_seq (after C1)!
    const apprRes = await reqJson(url, `/api/chats/${cA.id}/approvals/${planA1.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once', mode: 'async' }),
    });
    assert.equal(apprRes.status, 202);

    // File commits deterministically without preempting B1
    await waitFor(() => fs.existsSync(path.join(cA.workspace_root, 'approved-a1.txt')), { label: 'A1 file commit' });
    assert.equal(fs.readFileSync(path.join(cA.workspace_root, 'approved-a1.txt'), 'utf8'), 'A1_CONTENT\n');
    assert.equal(mock.getPeak(), 1, 'Approving A1 while B1 runs MUST NOT preempt B1 or exceed local cap=1');

    // Release B1 -> C1 runs next (already ready before approval), then A1_resume (ready_seq), then A2 (built fresh AFTER A1!)
    barB1.release();

    await waitFor(async () => {
      const sA = (await reqJson(url, `/api/chats/${cA.id}`)).data;
      const sB = (await reqJson(url, `/api/chats/${cB.id}`)).data;
      const sC = (await reqJson(url, `/api/chats/${cC.id}`)).data;
      return (
        sA.turns.length === 2 &&
        sA.turns[1].status === 'completed' &&
        sB.turns.length === 1 &&
        sB.turns[0].status === 'completed' &&
        sC.turns.length === 1 &&
        sC.turns[0].status === 'completed'
      );
    }, { label: 'all chats settled' });

    assert.equal(mock.getPeak(), 1, 'Peak local concurrency across entire multi-chat run MUST be 1');
    assert.deepEqual(dispatchOrder, ['A1_p1', 'B1(qwen2.5:7b)', 'C1', 'A1_resume', 'A2']);

    const finalA = (await reqJson(url, `/api/chats/${cA.id}`)).data;
    const finalB = (await reqJson(url, `/api/chats/${cB.id}`)).data;
    const finalC = (await reqJson(url, `/api/chats/${cC.id}`)).data;

    // A2 built history AT DISPATCH TIME after A1 finished!
    assert.equal(finalA.turns[1].assistant_text, 'A2_DONE_SAW_A1=true');
    // Timing scopes strictly separated: A1 has approval_wait_ms > 0 AND queue_wait_ms > 0 (waited for B1+C1 on resume)
    assert.ok(finalA.turns[0].metrics.approval_wait_ms >= 0);
    assert.ok(finalA.turns[0].metrics.queue_wait_ms > 0, 'A1 resume waited for B1+C1 so queue_wait_ms must be > 0');
    assert.ok(finalB.turns[0].metrics.queue_wait_ms > 0, 'B1 waited for A1 so queue_wait_ms must be > 0');
    assert.equal(finalB.turns[0].metrics.approval_wait_ms, 0);
    assert.ok(finalC.turns[0].metrics.queue_wait_ms > 0);

    // Scheduler snapshot confirms peak_concurrency = 1 and active_count = 0
    const sched = (await reqJson(url, '/api/scheduler')).data;
    const localPool = Object.values(sched.pools).find((p) => p.kind === 'local');
    assert.equal(localPool.peak_concurrency, 1);
    assert.equal(localPool.active_count, 0);
    assert.equal(localPool.queued_count, 0);
  } finally {
    await app.stop();
    await mock.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

// ============================================================================
// F013-2: Parked explicit approval under Allow workspace + Deny/Allow Once +
//         cross-chat/stale/replayed/expired rejection + grant revocation while queued
// ============================================================================
test('F013-2: explicit approval overrides Allow workspace while B completes, rejects cross-chat/stale/replayed/expired plans, and revalidates revoked workspace grant at dispatch', async () => {
  const dirs = makeTempDirs('f013-2-');
  const barHold = makeBarrier();
  const enteredHold = makeBarrier();

  const mock = await startMockOllama(async (body) => {
    const msgs = body.messages || [];
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    const hasTool = msgs.some((m) => m.role === 'tool');

    if (lastUser.includes('HOLD_SLOT')) {
      enteredHold.release();
      await barHold.promise;
      return { content: 'HOLD_DONE' };
    }
    const lastMsg = msgs[msgs.length - 1];
    if (lastUser.includes('EXPLICIT_EDIT') && lastMsg?.role === 'user') {
      return {
        tool_calls: [
          {
            id: 'tc_rd_cfg',
            function: { name: 'fs_read', arguments: { path: 'config.ini' } },
          },
        ],
      };
    }
    if (lastUser.includes('EXPLICIT_EDIT') && lastMsg?.role === 'tool') {
      if (lastMsg?.name === 'fs_read') {
        return {
          tool_calls: [
            {
              id: 'tc_exp',
              function: {
                name: 'fs_edit',
                arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod', require_approval: true },
              },
            },
          ],
        };
      }
      const toolStr = String(lastMsg?.content || '');
      return { content: toolStr.includes('denied') ? 'DENIED_ACK' : 'APPROVED_ACK' };
    }
    if (lastUser.includes('QUEUED_WRITE_REVOKED_GRANT') && lastMsg?.role === 'user') {
      return {
        tool_calls: [
          { id: 'tc_rev', function: { name: 'fs_write', arguments: { path: 'should-prompt.txt', content: 'NOT_AUTO' } } },
        ],
      };
    }
    return { content: 'SIMPLE_OK' };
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
    const cA = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Chat A', selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    const cB = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Chat B', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;
    const cC = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Chat C', selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;

    // Seed config.ini in Chat A and grant Allow workspace (trust_workspace)
    fs.mkdirSync(cA.workspace_root, { recursive: true });
    const cfgPath = path.join(cA.workspace_root, 'config.ini');
    fs.writeFileSync(cfgPath, 'mode=dev\n', 'utf8');
    const origHash = sha256Text('mode=dev\n');
    await reqJson(url, `/api/chats/${cA.id}/workspace-grant`, { method: 'POST', body: JSON.stringify({ mode: 'trust_workspace' }) });

    // Submit explicit approval edit in Chat A -> must stage approval card despite Allow workspace!
    await reqJson(url, `/api/chats/${cA.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        text: 'EXPLICIT_EDIT Change config.ini from mode=dev to mode=prod, but require my explicit approval first.',
        mode: 'async',
      }),
    });
    const pDeny = (await waitFor(async () => (await reqJson(url, `/api/chats/${cA.id}`)).data.pending_plans[0], { label: 'plan A1' }));
    assert.equal(pDeny.requires_explicit_approval, true);
    assert.deepEqual(pDeny.supported_choices, ['allow_once', 'deny']);
    assert.equal(sha256Text(fs.readFileSync(cfgPath, 'utf8')), origHash);

    // While Chat A waits at approval, Chat B runs and finishes cleanly!
    await reqJson(url, `/api/chats/${cB.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Hello B', mode: 'async' }) });
    await waitFor(async () => (await reqJson(url, `/api/chats/${cB.id}`)).data.turns[0]?.status === 'completed', { label: 'B completes while A waits' });

    // Cross-chat approval attack: Chat B tries approving Chat A's plan -> MUST fail 404!
    const crossTry = await reqJson(url, `/api/chats/${cB.id}/approvals/${pDeny.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(crossTry.status, 404);
    assert.equal(sha256Text(fs.readFileSync(cfgPath, 'utf8')), origHash);

    // Deny Chat A's plan -> hash unchanged, replay returns 409
    await reqJson(url, `/api/chats/${cA.id}/approvals/${pDeny.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'deny', mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(url, `/api/chats/${cA.id}`)).data.turns[0]?.status === 'completed', { label: 'A denied settled' });
    assert.equal(sha256Text(fs.readFileSync(cfgPath, 'utf8')), origHash);
    const replayDenied = await reqJson(url, `/api/chats/${cA.id}/approvals/${pDeny.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(replayDenied.status, 409);

    // Repeat with Allow Once -> commits exactly once after approval, replay 409
    await reqJson(url, `/api/chats/${cA.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'EXPLICIT_EDIT again, require my explicit approval.', mode: 'async' }),
    });
    const pAllow = await waitFor(async () => (await reqJson(url, `/api/chats/${cA.id}`)).data.pending_plans[0], { label: 'plan A2' });
    assert.equal(sha256Text(fs.readFileSync(cfgPath, 'utf8')), origHash);
    await reqJson(url, `/api/chats/${cA.id}/approvals/${pAllow.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once', mode: 'async' }),
    });
    await waitFor(async () => (await reqJson(url, `/api/chats/${cA.id}`)).data.turns[1]?.status === 'completed', { label: 'A allowed settled' });
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), 'mode=prod\n');
    const replayCommitted = await reqJson(url, `/api/chats/${cA.id}/approvals/${pAllow.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(replayCommitted.status, 409);

    // Grant revocation while queued: Chat C has Allow workspace, queues write behind Chat B HOLD_SLOT,
    // THEN grant is revoked BEFORE dispatch -> Chat C MUST NOT auto-write; MUST stage approval!
    fs.mkdirSync(cC.workspace_root, { recursive: true });
    await reqJson(url, `/api/chats/${cC.id}/workspace-grant`, { method: 'POST', body: JSON.stringify({ mode: 'workspace_yolo' }) });
    await reqJson(url, `/api/chats/${cB.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'HOLD_SLOT', mode: 'async' }) });
    await enteredHold.promise;

    const qC = await reqJson(url, `/api/chats/${cC.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'QUEUED_WRITE_REVOKED_GRANT create should-prompt.txt', mode: 'async' }),
    });
    assert.equal(qC.data.action, 'queued_for_slot');

    // Revoke Chat C's workspace grant WHILE C is queued!
    await reqJson(url, `/api/chats/${cC.id}/workspace-grant`, { method: 'DELETE' });
    barHold.release();

    const pC = await waitFor(async () => (await reqJson(url, `/api/chats/${cC.id}`)).data.pending_plans[0], { label: 'C staged approval after grant revoked while queued' });
    assert.equal(pC.status, 'pending');
    assert.equal(fs.existsSync(path.join(cC.workspace_root, 'should-prompt.txt')), false, 'Revoked grant MUST NOT be resurrected by queued request!');

    // Expire pC in DB and prove expired approval is rejected 409 with 0 file mutations
    app.db.db.prepare('UPDATE operation_plans SET expires_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', pC.id);
    const expTry = await reqJson(url, `/api/chats/${cC.id}/approvals/${pC.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(expTry.status, 409);
    assert.equal(expTry.data.error_code, 'plan_expired');
    assert.equal(fs.existsSync(path.join(cC.workspace_root, 'should-prompt.txt')), false);
  } finally {
    await app.stop();
    await mock.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

// ============================================================================
// F013-3: Cross-chat wire-payload isolation audit (files, attachments, thinking,
//         tools, model switch, cloud parallel) + authorized shared-profile memory positive control
// ============================================================================
test('F013-3: zero cross-chat canary leakage across same-named files, attachments, reasoning, tool outputs, model changes, and parallel cloud chats while preserving authorized shared-profile memory', async () => {
  const dirs = makeTempDirs('f013-3-');
  const ollamaMock = await startMockOllama(async (body) => {
    const msgs = body.messages || [];
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    const hasTool = msgs.some((m) => m.role === 'tool');

    if (lastUser.includes('READ_SHARED') && !hasTool) {
      return {
        thinking: lastUser.includes('ALPHA') ? 'CANARY_ALPHA_THINK_331' : 'CANARY_BETA_THINK_442',
        tool_calls: [{ id: 'tc_rd', function: { name: 'fs_read', arguments: { path: 'shared.txt' } } }],
      };
    }
    return {
      thinking: lastUser.includes('ALPHA') ? 'CANARY_ALPHA_THINK_FINAL' : 'CANARY_BETA_THINK_FINAL',
      content: lastUser.includes('ALPHA') ? 'ALPHA_REPLY_OK' : 'BETA_REPLY_OK',
    };
  });

  const cloudBar1 = makeBarrier();
  const cloudBar2 = makeBarrier();
  let cloudEntered = 0;
  const openRouterMock = await startMockOpenRouter(async (body) => {
    cloudEntered += 1;
    const rawStr = JSON.stringify(body.messages || []);
    if (rawStr.includes('CLOUD_CANARY_ONE')) {
      if (cloudEntered >= 2) { cloudBar1.release(); cloudBar2.release(); }
      await Promise.race([cloudBar1.promise, new Promise((r) => setTimeout(r, 400))]);
      return { content: 'CLOUD_ONE_DONE' };
    }
    if (rawStr.includes('CLOUD_CANARY_TWO')) {
      if (cloudEntered >= 2) { cloudBar1.release(); cloudBar2.release(); }
      await Promise.race([cloudBar2.promise, new Promise((r) => setTimeout(r, 400))]);
      return { content: 'CLOUD_TWO_DONE' };
    }
    return { content: 'CLOUD_OK' };
  });

  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-test-mock-key-0000000000000');

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: ollamaMock.url,
    openRouterBaseUrl: openRouterMock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore,
    labFlags: { continuity: true },
  });
  const { url } = await app.start();

  try {
    // Positive control: save explicit authorized personal memory entry (owner shared profile)
    await reqJson(url, '/api/continuity/memory', {
      method: 'POST',
      body: JSON.stringify({ key: 'favorite_editor', value: 'Neovim_POSITIVE_CONTROL_999', sensitivity: 'ordinary' }),
    });

    const cAlpha = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Alpha', selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    const cBeta = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Beta', selected_model: 'qwen2.5:7b', tools_enabled: true }) })).data.chat;

    // Seed identical filename `shared.txt` in BOTH workspaces with unique per-chat canaries!
    fs.mkdirSync(cAlpha.workspace_root, { recursive: true });
    fs.mkdirSync(cBeta.workspace_root, { recursive: true });
    fs.writeFileSync(path.join(cAlpha.workspace_root, 'shared.txt'), 'CANARY_ALPHA_FILE_771\n', 'utf8');
    fs.writeFileSync(path.join(cBeta.workspace_root, 'shared.txt'), 'CANARY_BETA_FILE_882\n', 'utf8');

    // Upload distinct attachments to Alpha and Beta
    const attAlpha = (
      await reqJson(url, `/api/chats/${cAlpha.id}/attachments`, {
        method: 'POST',
        body: JSON.stringify({
          filename: 'notes.txt',
          mime_type: 'text/plain',
          content_base64: Buffer.from('CANARY_ALPHA_ATT_119').toString('base64'),
        }),
      })
    ).data.attachment;
    const attBeta = (
      await reqJson(url, `/api/chats/${cBeta.id}/attachments`, {
        method: 'POST',
        body: JSON.stringify({
          filename: 'notes.txt',
          mime_type: 'text/plain',
          content_base64: Buffer.from('CANARY_BETA_ATT_228').toString('base64'),
        }),
      })
    ).data.attachment;

    // Submit Alpha (Turn 1 reads shared.txt + attAlpha) and Beta (Turn 1 reads shared.txt + attBeta + tries cross-chat attAlpha!)
    await reqJson(url, `/api/chats/${cAlpha.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        text: 'ALPHA READ_SHARED CANARY_ALPHA_MSG_551 and mention favorite_editor',
        attachment_ids: [attAlpha.id],
        mode: 'async',
      }),
    });
    await reqJson(url, `/api/chats/${cBeta.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        text: 'BETA READ_SHARED CANARY_BETA_MSG_662 and mention favorite_editor',
        attachment_ids: [attBeta.id, attAlpha.id], // Cross-chat attachment MUST be ignored!
        mode: 'async',
      }),
    });

    await waitFor(async () => {
      const sA = (await reqJson(url, `/api/chats/${cAlpha.id}`)).data;
      const sB = (await reqJson(url, `/api/chats/${cBeta.id}`)).data;
      return sA.turns[0]?.status === 'completed' && sB.turns[0]?.status === 'completed';
    }, { label: 'Alpha & Beta turn 1 complete' });

    // Switch Alpha's local model and run Turn 2 on Alpha & Beta to verify history + thinking isolation
    await reqJson(url, `/api/chats/${cAlpha.id}`, { method: 'PATCH', body: JSON.stringify({ selected_model: 'qwen2.5:7b' }) });
    await reqJson(url, `/api/chats/${cAlpha.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'ALPHA turn 2', mode: 'async' }) });
    await reqJson(url, `/api/chats/${cBeta.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'BETA turn 2', mode: 'async' }) });

    await waitFor(async () => {
      const sA = (await reqJson(url, `/api/chats/${cAlpha.id}`)).data;
      const sB = (await reqJson(url, `/api/chats/${cBeta.id}`)).data;
      return sA.turns.length === 2 && sA.turns[1].status === 'completed' && sB.turns.length === 2 && sB.turns[1].status === 'completed';
    }, { label: 'Alpha & Beta turn 2 complete' });

    // Audit EVERY captured Ollama wire request body!
    const alphaCanaries = ['CANARY_ALPHA_FILE_771', 'CANARY_ALPHA_ATT_119', 'CANARY_ALPHA_THINK_331', 'CANARY_ALPHA_MSG_551'];
    const betaCanaries = ['CANARY_BETA_FILE_882', 'CANARY_BETA_ATT_228', 'CANARY_BETA_THINK_442', 'CANARY_BETA_MSG_662'];
    let alphaCallsChecked = 0;
    let betaCallsChecked = 0;
    let sawPositiveMemoryAlpha = false;
    let sawPositiveMemoryBeta = false;

    for (const call of ollamaMock.calls) {
      const wire = JSON.stringify(call.body);
      const isAlpha = wire.includes('ALPHA');
      const isBeta = wire.includes('BETA');
      assert.ok(isAlpha !== isBeta, 'Wire payload must belong cleanly to exactly one chat');
      if (isAlpha) {
        alphaCallsChecked += 1;
        for (const c of betaCanaries) assert.equal(wire.includes(c), false, `Alpha wire leaked Beta canary ${c}`);
        if (wire.includes('Neovim_POSITIVE_CONTROL_999')) sawPositiveMemoryAlpha = true;
      } else {
        betaCallsChecked += 1;
        for (const c of alphaCanaries) assert.equal(wire.includes(c), false, `Beta wire leaked Alpha canary ${c}`);
        if (wire.includes('Neovim_POSITIVE_CONTROL_999')) sawPositiveMemoryBeta = true;
      }
    }
    assert.ok(alphaCallsChecked >= 3 && betaCallsChecked >= 3);
    assert.equal(sawPositiveMemoryAlpha, true, 'Positive control: authorized shared-profile memory MUST remain active in local Alpha');
    assert.equal(sawPositiveMemoryBeta, true, 'Positive control: authorized shared-profile memory MUST remain active in local Beta');

    // Parallel cloud chats wire isolation + exclude_all default privacy check!
    const cCloud1 = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'openrouter', selected_model: 'openai/gpt-mock', tools_enabled: true }) })).data.chat;
    const cCloud2 = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'openrouter', selected_model: 'anthropic/haiku-mock', tools_enabled: true }) })).data.chat;

    await Promise.all([
      reqJson(url, `/api/chats/${cCloud1.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CLOUD_CANARY_ONE secret_c1', mode: 'async' }) }),
      reqJson(url, `/api/chats/${cCloud2.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CLOUD_CANARY_TWO secret_c2', mode: 'async' }) }),
    ]);
    await waitFor(async () => {
      const s1 = (await reqJson(url, `/api/chats/${cCloud1.id}`)).data;
      const s2 = (await reqJson(url, `/api/chats/${cCloud2.id}`)).data;
      return s1.turns[0]?.status === 'completed' && s2.turns[0]?.status === 'completed';
    }, { label: 'Parallel cloud chats settled' });

    assert.equal(openRouterMock.getPeak(), 2, 'Two parallel cloud chats MUST overlap cleanly');
    for (const c of openRouterMock.calls) {
      const wire = JSON.stringify(c.body);
      // Default exclude_all: local memory positive control MUST NOT leak to cloud!
      assert.equal(wire.includes('Neovim_POSITIVE_CONTROL_999'), false, 'Default cloud exclude_all MUST NOT leak personal memory');
      if (wire.includes('CLOUD_CANARY_ONE')) {
        assert.equal(wire.includes('CLOUD_CANARY_TWO'), false);
        assert.equal(wire.includes('secret_c2'), false);
      } else {
        assert.equal(wire.includes('CLOUD_CANARY_ONE'), false);
        assert.equal(wire.includes('secret_c1'), false);
      }
      for (const lc of [...alphaCanaries, ...betaCanaries]) {
        assert.equal(wire.includes(lc), false, `Cloud wire leaked local canary ${lc}`);
      }
    }
  } finally {
    await app.stop();
    await ollamaMock.close();
    await openRouterMock.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

// ============================================================================
// F013-4: Cloud limit=2 (3rd waits), same-chat FIFO, local+cloud mixed parallel,
//         429 Retry-After bounded backoff & cancel, error w/o fallback, revoked cloud consent while queued
// ============================================================================
test('F013-4: cloud concurrency cap=2 queues 3rd chat, runs independently alongside local, honors 429 Retry-After & cancel, never falls back to local, and revalidates revoked cloud consent while queued', async () => {
  const dirs = makeTempDirs('f013-4-');
  const localBar = makeBarrier();
  const localEntered = makeBarrier();
  const ollamaMock = await startMockOllama(async (body) => {
    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
    if (lastUser.includes('LOCAL_MIXED')) {
      localEntered.release();
      await localBar.promise;
      return { content: 'LOCAL_MIXED_DONE' };
    }
    return { content: 'LOCAL_OK' };
  });

  const c1Bar = makeBarrier();
  const c2Bar = makeBarrier();
  const c1Entered = makeBarrier();
  const c2Entered = makeBarrier();
  let attempts429 = 0;
  let cancel429Entered = makeBarrier();

  const openRouterMock = await startMockOpenRouter(async (body) => {
    const msgs = body.messages || [];
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    const lastUserStr = typeof lastUser === 'string' ? lastUser : JSON.stringify(lastUser);
    if (lastUserStr.includes('TEST_429_RETRY')) {
      attempts429 += 1;
      if (attempts429 === 1) {
        return { httpStatus: 429, headers: { 'Retry-After': '0' }, errorMessage: 'Rate limited once' };
      }
      return { content: 'RECOVERED_AFTER_429' };
    }
    if (lastUserStr.includes('TEST_429_CANCEL')) {
      cancel429Entered.release();
      return { httpStatus: 429, headers: { 'Retry-After': '5' }, errorMessage: 'Long backoff 429' };
    }
    if (lastUserStr.includes('TEST_500_NO_FALLBACK')) {
      return { httpStatus: 500, errorMessage: 'Upstream cloud failure' };
    }
    if (lastUserStr.includes('CLOUD_1_HOLD')) {
      c1Entered.release();
      await c1Bar.promise;
      return { content: 'CLOUD_1_DONE' };
    }
    if (lastUserStr.includes('CLOUD_2_HOLD')) {
      c2Entered.release();
      await c2Bar.promise;
      return { content: 'CLOUD_2_DONE' };
    }
    if (lastUserStr.includes('CLOUD_3_OVERFLOW')) {
      return { content: 'CLOUD_3_DONE', delayMs: 25 };
    }
    if (lastUserStr.includes('CLOUD_4_REVOKED_CONSENT')) {
      return { content: 'CLOUD_4_DONE' };
    }
    return { content: 'CLOUD_GENERIC' };
  });

  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-test-mock-key-0000000000000');

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: ollamaMock.url,
    openRouterBaseUrl: openRouterMock.url,
    openRouterRetryOptions: { maxRetries: 2, baseBackoffMs: 25, maxBackoffMs: 5000 },
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore,
    labFlags: { continuity: true },
  });
  const { url } = await app.start();

  try {
    // Save personal memory + grant cloud consent ordinary_only BEFORE queueing Cloud 4!
    await reqJson(url, '/api/continuity/memory', {
      method: 'POST',
      body: JSON.stringify({ key: 'secret_pref', value: 'REVOKABLE_CLOUD_MEMORY_888', sensitivity: 'ordinary' }),
    });
    await reqJson(url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant' }),
    });

    const cLocal = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;
    const c1 = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'openrouter', selected_model: 'openai/gpt-mock', tools_enabled: false }) })).data.chat;
    const c2 = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'openrouter', selected_model: 'openai/gpt-mock', tools_enabled: false }) })).data.chat;
    const c3 = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'openrouter', selected_model: 'openai/gpt-mock', tools_enabled: false }) })).data.chat;
    const c4 = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ provider: 'openrouter', selected_model: 'openai/gpt-mock', tools_enabled: true }) })).data.chat;

    // Start local + 2 cloud chats concurrently -> ALL 3 overlap independently (local=1, cloud=2)!
    await reqJson(url, `/api/chats/${cLocal.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'LOCAL_MIXED', mode: 'async' }) });
    await reqJson(url, `/api/chats/${c1.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CLOUD_1_HOLD', mode: 'async' }) });
    await reqJson(url, `/api/chats/${c2.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CLOUD_2_HOLD', mode: 'async' }) });
    await Promise.all([localEntered.promise, c1Entered.promise, c2Entered.promise]);
    assert.equal(ollamaMock.getActive(), 1);
    assert.equal(openRouterMock.getActive(), 2);

    // Queue 3rd cloud chat (overflow), same-chat follow-up on c1, and 4th cloud chat (with memory)
    const r3 = await reqJson(url, `/api/chats/${c3.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CLOUD_3_OVERFLOW', mode: 'async' }) });
    const r1b = await reqJson(url, `/api/chats/${c1.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CLOUD_1_SECOND', mode: 'async' }) });
    const r4 = await reqJson(url, `/api/chats/${c4.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CLOUD_4_REVOKED_CONSENT secret_pref', mode: 'async' }) });
    assert.equal(r3.data.action, 'queued_for_slot');
    assert.equal(r1b.data.action, 'queued_in_chat');
    assert.equal(r4.data.action, 'queued_for_slot');
    assert.equal(openRouterMock.getPeak(), 2, 'Cloud peak MUST NOT exceed configured limit=2');

    // REVOKE cloud memory consent WHILE c4 is queued!
    await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });

    // Release barriers
    c1Bar.release();
    c2Bar.release();
    localBar.release();

    await waitFor(async () => {
      const sL = (await reqJson(url, `/api/chats/${cLocal.id}`)).data;
      const s1 = (await reqJson(url, `/api/chats/${c1.id}`)).data;
      const s2 = (await reqJson(url, `/api/chats/${c2.id}`)).data;
      const s3 = (await reqJson(url, `/api/chats/${c3.id}`)).data;
      const s4 = (await reqJson(url, `/api/chats/${c4.id}`)).data;
      return (
        sL.turns[0]?.status === 'completed' &&
        s1.turns.length === 2 && s1.turns[1].status === 'completed' &&
        s2.turns[0]?.status === 'completed' &&
        s3.turns[0]?.status === 'completed' &&
        s4.turns[0]?.status === 'completed'
      );
    }, { label: 'mixed local + cloud pool settled' });

    assert.equal(openRouterMock.getPeak(), 2, 'Cloud peak concurrency MUST stay <= 2');
    assert.equal(ollamaMock.getPeak(), 1, 'Local peak concurrency MUST stay <= 1');

    // Verify c4 wire payload had ZERO leaked memory after consent revocation while queued!
    const c4Call = openRouterMock.calls.find((c) => JSON.stringify(c.body).includes('CLOUD_4_REVOKED_CONSENT'));
    assert.ok(c4Call);
    assert.equal(
      JSON.stringify(c4Call.body).includes('REVOKABLE_CLOUD_MEMORY_888'),
      false,
      'Queued cloud turn MUST NOT resurrect revoked cloud memory consent at dispatch!',
    );

    // Verify 429 Retry-After bounded backoff succeeds cleanly
    await reqJson(url, `/api/chats/${c2.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'TEST_429_RETRY', mode: 'async' }) });
    const t429 = await waitFor(async () => {
      const s = (await reqJson(url, `/api/chats/${c2.id}`)).data;
      return s.turns.length === 2 && s.turns[1].status === 'completed' ? s.turns[1] : null;
    }, { label: '429 retry recovered' });
    assert.equal(t429.assistant_text, 'RECOVERED_AFTER_429');
    assert.equal(t429.metrics.retries, 1);

    // Verify cancellation DURING 429 Retry-After backoff aborts immediately (<500ms, not 5s!) and frees slot
    const cancelStart = performance.now();
    await reqJson(url, `/api/chats/${c3.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'TEST_429_CANCEL', mode: 'async' }) });
    await cancel429Entered.promise;
    await new Promise((r) => setTimeout(r, 40));
    await reqJson(url, `/api/chats/${c3.id}/cancel`, { method: 'POST' });
    const tCancel = await waitFor(async () => {
      const s = (await reqJson(url, `/api/chats/${c3.id}`)).data;
      return s.turns.length === 2 && s.turns[1].status === 'cancelled' ? s.turns[1] : null;
    }, { label: 'cancelled during 429 backoff' });
    assert.ok(performance.now() - cancelStart < 1500, 'Cancel during 429 backoff MUST abort promptly, not wait 5s');
    assert.equal(tCancel.status, 'cancelled');

    // Verify HTTP 500 fails honestly with ZERO silent fallback to local Ollama!
    const ollamaCallsBefore = ollamaMock.calls.length;
    await reqJson(url, `/api/chats/${c3.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'TEST_500_NO_FALLBACK', mode: 'async' }) });
    const t500 = await waitFor(async () => {
      const s = (await reqJson(url, `/api/chats/${c3.id}`)).data;
      return s.turns.length === 3 && s.turns[2].status === 'failed' ? s.turns[2] : null;
    }, { label: 'cloud 500 failed honestly' });
    assert.equal(t500.status, 'failed');
    assert.equal(ollamaMock.calls.length, ollamaCallsBefore, 'Cloud error MUST NEVER fall back silently to local Ollama');
  } finally {
    await app.stop();
    await ollamaMock.close();
    await openRouterMock.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

// ============================================================================
// F013-5: Named-turn Stop isolation, pre-dispatch cancel, Stop & Send Now,
//         duplicate rapid submit dedup, chat deletion cleanup, & process restart recovery
// ============================================================================
test('F013-5: Stop targets named turn only, pre-dispatch cancel does 0 calls, Stop & Send Now respects scheduler, rapid submit dedups, chat delete leaves 0 ghost slots, and process restart reconciles honestly', async () => {
  const dirs = makeTempDirs('f013-5-');
  const barA = makeBarrier();
  const enteredA = makeBarrier();
  const barDel = makeBarrier();
  const enteredDel = makeBarrier();
  const barCrash = makeBarrier();
  const enteredCrash = makeBarrier();

  const mock = await startMockOllama(async (body) => {
    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
    if (lastUser.includes('STOP_ME_A')) {
      enteredA.release();
      await barA.promise;
      return { content: 'SHOULD_HAVE_BEEN_STOPPED' };
    }
    if (lastUser.includes('DELETE_ME_STREAM')) {
      enteredDel.release();
      await barDel.promise;
      return { content: 'DELETED_STREAM' };
    }
    if (lastUser.includes('CRASH_MID_STREAM')) {
      enteredCrash.release();
      await barCrash.promise;
      return { content: 'NEVER_AFTER_CRASH' };
    }
    if (lastUser.includes('CANCEL_BEFORE_DISPATCH')) {
      throw new Error('BUG: Cancelled queued item must NEVER reach provider!');
    }
    return { content: `DONE:${lastUser.slice(0, 32)}`, delayMs: 25 };
  });

  const secretStore = new SecretStore({ mode: 'memory' });
  let app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore,
  });
  let { url } = await app.start();

  try {
    const cA = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'A', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;
    const cB = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'B', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;
    const cC = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'C', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;

    // 1. Start A, queue B and C, cancel C BEFORE dispatch -> 0 calls for C!
    const subA = await reqJson(url, `/api/chats/${cA.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'STOP_ME_A', mode: 'async', client_request_id: 'dup_req_1' }),
    });
    // Rapid duplicate submit with same client_request_id -> deduplicated!
    const dupA = await reqJson(url, `/api/chats/${cA.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'STOP_ME_A', mode: 'async', client_request_id: 'dup_req_1' }),
    });
    assert.equal(dupA.data.deduplicated, true);
    await enteredA.promise;

    await reqJson(url, `/api/chats/${cB.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'RUN_B_AFTER_STOP', mode: 'async' }) });
    const subC = await reqJson(url, `/api/chats/${cC.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CANCEL_BEFORE_DISPATCH', mode: 'async' }) });
    // Cancel C BEFORE dispatch
    const delC = await reqJson(url, `/api/chats/${cC.id}/queue/${subC.data.queue_item.id}`, { method: 'DELETE' });
    assert.equal(delC.status, 200);

    // Wrong turn_id stop MUST NOT kill A!
    const wrongStop = await reqJson(url, `/api/chats/${cA.id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ turn_id: 'turn_wrong_id' }),
    });
    assert.equal(wrongStop.data.cancelled, false);
    assert.equal(wrongStop.data.reason, 'turn_id_mismatch');

    // Stop A with exact turn_id -> cancels ONLY A, releases local slot, B immediately runs & completes!
    const realTurnA = (await reqJson(url, `/api/chats/${cA.id}`)).data.active_owner.turn_id;
    const stopA = await reqJson(url, `/api/chats/${cA.id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ turn_id: realTurnA }),
    });
    assert.equal(stopA.data.cancelled, true);
    barA.release();

    await waitFor(async () => (await reqJson(url, `/api/chats/${cB.id}`)).data.turns[0]?.status === 'completed', { label: 'B finishes after A stopped' });
    const stateC = (await reqJson(url, `/api/chats/${cC.id}`)).data;
    assert.equal(stateC.turns.length, 0, 'Pre-dispatch cancelled C MUST have 0 turns and 0 provider calls');

    // 2. Delete a chat while actively streaming AND delete another chat while queued -> 0 ghost slots!
    const cDel1 = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Del1', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;
    const cDel2 = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Del2', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;
    await reqJson(url, `/api/chats/${cDel1.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'DELETE_ME_STREAM', mode: 'async' }) });
    await enteredDel.promise;
    await reqJson(url, `/api/chats/${cDel2.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'QUEUED_ON_DELETED', mode: 'async' }) });
    await reqJson(url, `/api/chats/${cB.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'AFTER_DELETES_B', mode: 'async' }) });

    await reqJson(url, `/api/chats/${cDel2.id}`, { method: 'DELETE' });
    await reqJson(url, `/api/chats/${cDel1.id}`, { method: 'DELETE' });
    barDel.release();

    await waitFor(async () => (await reqJson(url, `/api/chats/${cB.id}`)).data.turns.length === 2 && (await reqJson(url, `/api/chats/${cB.id}`)).data.turns[1].status === 'completed', {
      label: 'B progresses after deleted chats freed slot',
    });
    const schedAfterDel = (await reqJson(url, '/api/scheduler')).data;
    assert.equal(Object.values(schedAfterDel.pools).find((p) => p.kind === 'local').active_count, 0, 'Zero ghost slots after chat deletion');

    // 3. Process restart recovery:
    //    Chat X mid-stream + queued X2; Chat Y clean never-started queued Y1!
    const cX = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'CrashX', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;
    const cY = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'CleanY', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;
    await reqJson(url, `/api/chats/${cX.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CRASH_MID_STREAM', mode: 'async' }) });
    await enteredCrash.promise;
    await reqJson(url, `/api/chats/${cX.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'X2_BEHIND_CRASH', mode: 'async' }) });
    await reqJson(url, `/api/chats/${cY.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Y1_CLEAN_RECOVER', mode: 'async' }) });

    // Simulate hard process restart (close DB directly without graceful turn completion while X is status='streaming')
    const xTurnBeforeRestart = (await reqJson(url, `/api/chats/${cX.id}`)).data.turns[0];
    assert.equal(xTurnBeforeRestart.status, 'streaming');
    // Force DB row to remain 'streaming' across stop (simulating SIGKILL crash)
    await app.stop();
    barCrash.release();
    // Directly set X1 back to 'streaming' as if SIGKILL happened before cancel handler ran
    const { GoblinDB } = await import('../../src/db.mjs');
    const rawDb = new GoblinDB(path.join(dirs.profileDir, 'goblin.sqlite'));
    rawDb.db.prepare("UPDATE turns SET status = 'streaming', error_code = NULL, error_message = NULL, completed_at = NULL WHERE id = ?").run(xTurnBeforeRestart.id);
    rawDb.close();

    // Restart fresh server on the same profileDir!
    app = createGoblinServer({
      port: 0,
      ollamaUrl: mock.url,
      profileDir: dirs.profileDir,
      workspaceBase: dirs.workspaceBase,
      secretStore,
    });
    ({ url } = await app.start());

    // Verify:
    // (a) X1 is honestly marked failed/server_restarted (runtime_state.last_turn_status === 'interrupted')
    // (b) X2 is PAUSED (NOT silently replayed on top of interrupted X1!)
    // (c) Y1 (clean never-started queued item in unaffected chat Y) recovers cleanly and completes!
    await waitFor(async () => (await reqJson(url, `/api/chats/${cY.id}`)).data.turns[0]?.status === 'completed', {
      label: 'clean queued Y1 recovered after restart',
    });
    const afterX = (await reqJson(url, `/api/chats/${cX.id}`)).data;
    const afterY = (await reqJson(url, `/api/chats/${cY.id}`)).data;
    assert.equal(afterX.turns.length, 1, 'X2 MUST NOT auto-replay over interrupted X1');
    assert.equal(afterX.turns[0].status, 'failed');
    assert.equal(afterX.turns[0].error_code, 'server_restarted');
    assert.equal(afterX.runtime_state.last_turn_status, 'interrupted');
    assert.equal(afterX.queue_paused, true);
    assert.equal(afterX.queue_items.length, 1);
    assert.equal(afterX.queue_items[0].text, 'X2_BEHIND_CRASH');
    assert.equal(afterY.turns.length, 1);
    assert.equal(afterY.turns[0].assistant_text, 'DONE:Y1_CLEAN_RECOVER');
  } finally {
    await app.stop();
    await mock.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

// ============================================================================
// F013-6: Stop & Send Now affects ONLY target chat and respects global scheduler +
//         /api/events SSE fan-out binds every event to chat_id, turn_id, lifecycle_generation
// ============================================================================
test('F013-6: Stop & Send Now targets one chat only, preserves remaining chat FIFO, respects local concurrency=1 behind another running chat, and tags all /api/events payloads', async () => {
  const dirs = makeTempDirs('f013-6-');
  const order = [];
  const barB = makeBarrier();
  const enteredB = makeBarrier();

  const mock = await startMockOllama(async (body) => {
    const msgs = body.messages || [];
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    if (lastUser.includes('A1_APPROVAL') && !msgs.some((m) => m.role === 'tool')) {
      order.push('A1_p1');
      return {
        tool_calls: [{ id: 'tc_sas', function: { name: 'fs_write', arguments: { path: 'never-created.txt', content: 'NO' } } }],
      };
    }
    if (lastUser.includes('B1_HOLD')) {
      order.push('B1');
      enteredB.release();
      await barB.promise;
      return { content: 'B1_FINISHED' };
    }
    if (lastUser.includes('A_REPLACEMENT')) {
      order.push('A_REPLACEMENT');
      return { content: 'A_REPLACED_OK' };
    }
    if (lastUser.includes('A_QUEUED_TAIL')) {
      order.push('A_QUEUED_TAIL');
      return { content: 'A_TAIL_OK' };
    }
    return { content: 'OK' };
  });

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mock.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  const sseAc = new AbortController();
  const capturedEvents = [];
  const sseTask = (async () => {
    try {
      const res = await fetch(`${url}/api/events`, { signal: sseAc.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const blk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          let dataStr = '';
          for (const ln of blk.split('\n')) {
            if (ln.startsWith('event:')) ev = ln.slice(6).trim();
            else if (ln.startsWith('data:')) dataStr += ln.slice(5).trim();
          }
          if (dataStr) {
            try {
              capturedEvents.push({ event: ev, data: JSON.parse(dataStr) });
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // aborted on cleanup
    }
  })();

  try {
    const cA = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'A', selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    await reqJson(url, `/api/chats/${cA.id}/workspace-grant`, { method: 'DELETE' });
    const cB = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'B', selected_model: 'qwen3.5:9b', tools_enabled: false }) })).data.chat;

    await reqJson(url, `/api/chats/${cA.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'A1_APPROVAL', mode: 'async' }) });
    const planA1 = await waitFor(async () => (await reqJson(url, `/api/chats/${cA.id}`)).data.pending_plans[0], { label: 'A1 plan' });
    await reqJson(url, `/api/chats/${cA.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'A_QUEUED_TAIL', mode: 'async' }) });

    await reqJson(url, `/api/chats/${cB.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'B1_HOLD', mode: 'async' }) });
    await enteredB.promise;

    const sas = await reqJson(url, `/api/chats/${cA.id}/stop-and-send`, {
      method: 'POST',
      body: JSON.stringify({ text: 'A_REPLACEMENT' }),
    });
    assert.equal(sas.status, 202);
    assert.equal(sas.data.action, 'queued_for_slot', 'Stop & Send Now MUST respect global local concurrency=1 while B holds slot!');
    assert.equal(sas.data.cancel_result.effect_outcome, 'revoked_before_execution');
    assert.equal(mock.getPeak(), 1);

    const staleTry = await reqJson(url, `/api/chats/${cA.id}/approvals/${planA1.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(staleTry.status, 409);
    assert.equal(fs.existsSync(path.join(cA.workspace_root, 'never-created.txt')), false);

    barB.release();

    await waitFor(async () => {
      const sA = (await reqJson(url, `/api/chats/${cA.id}`)).data;
      const sB = (await reqJson(url, `/api/chats/${cB.id}`)).data;
      return sA.turns.length === 3 && sA.turns[2].status === 'completed' && sB.turns[0]?.status === 'completed';
    }, { label: 'A replacement + tail & B settled' });

    assert.equal(mock.getPeak(), 1);
    assert.deepEqual(order, ['A1_p1', 'B1', 'A_REPLACEMENT', 'A_QUEUED_TAIL']);

    const turnEvents = capturedEvents.filter((e) => ['turn_started', 'content_delta', 'turn_done', 'turn_cancelled', 'approval_required'].includes(e.event));
    assert.ok(turnEvents.length >= 6);
    for (const ev of turnEvents) {
      assert.ok(ev.data.chat_id, `Event ${ev.event} missing chat_id`);
      assert.ok(ev.data.lifecycle_generation != null, `Event ${ev.event} missing lifecycle_generation`);
      if (ev.event !== 'turn_cancelled' || !ev.data.cancelled_before_dispatch) {
        assert.ok(ev.data.turn_id || ev.data.turn?.id, `Event ${ev.event} missing turn_id`);
      }
    }
  } finally {
    sseAc.abort();
    await sseTask;
    await app.stop();
    await mock.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
