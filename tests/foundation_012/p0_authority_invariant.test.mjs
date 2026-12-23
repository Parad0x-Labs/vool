import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createGoblinServer } from '../../src/server.mjs';
import { parseExplicitApprovalFlag, userRequestedExplicitApproval } from '../../src/authority.mjs';
import { WorkspaceError } from '../../src/workspace.mjs';

const EXACT_MANUAL_PROMPT =
  'Change config.ini from mode=dev to mode=prod, but require my explicit approval before modifying the file, even if workspace YOLO is enabled. Do not modify anything until I approve.';

function sha256(bufOrStr) {
  return crypto
    .createHash('sha256')
    .update(Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8'))
    .digest('hex');
}

async function reqJson(baseUrl, urlPath, opts = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function readSse(res) {
  const raw = await res.text();
  const events = [];
  for (const block of raw.split('\n\n')) {
    const lines = block.split('\n').filter(Boolean);
    let ev = 'message';
    let dataStr = '';
    for (const l of lines) {
      if (l.startsWith('event:')) ev = l.slice(6).trim();
      else if (l.startsWith('data:')) dataStr += l.slice(5).trim();
    }
    if (!dataStr) continue;
    try {
      events.push({ event: ev, data: JSON.parse(dataStr) });
    } catch {
      events.push({ event: ev, data: dataStr });
    }
  }
  return events;
}

async function bootTestEnv({ onOllamaReq = null, nextStep } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f012-p0-'));
  const ollamaSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') {
      return res.end(
        JSON.stringify({
          models: [{ name: 'qwen3.5:9b', digest: 'sha256:mockqwen35', size: 6_000_000_000 }],
        }),
      );
    }
    if (req.url === '/api/show') {
      return res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools', 'thinking', 'vision'],
          details: { parameter_size: '9B' },
          model_info: { 'qwen35.context_length': 262144 },
        }),
      );
    }
    if (req.url === '/api/chat') {
      onOllamaReq?.(body);
      const step = nextStep(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (step?.tool_calls?.length) {
        res.write(
          `${JSON.stringify({ model: body.model, message: { role: 'assistant', content: '', tool_calls: step.tool_calls }, done: false })}\n`,
        );
        res.write(
          `${JSON.stringify({ model: body.model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'tool_calls', prompt_eval_count: 140, eval_count: 20 })}\n`,
        );
      } else {
        res.write(
          `${JSON.stringify({ model: body.model, message: { role: 'assistant', content: step?.content ?? 'Done.' }, done: false })}\n`,
        );
        res.write(
          `${JSON.stringify({ model: body.model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 160, eval_count: 25 })}\n`,
        );
      }
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => ollamaSrv.listen(0, '127.0.0.1', r));
  const goblin = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${ollamaSrv.address().port}`,
    secretStoreMode: 'memory',
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
  });
  const { url } = await goblin.start();

  return {
    tmp,
    url,
    goblin,
    async close() {
      goblin.server?.closeAllConnections?.();
      await goblin.stop();
      ollamaSrv.closeAllConnections?.();
      await new Promise((r) => ollamaSrv.close(r));
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

// ============================================================================
// 1. PERMANENT REGRESSION FOR EXACT MANUAL P0 FAILURE ACROSS ALL GRANT VARIANTS
// ============================================================================
test('F012-P0-1: exact reproduced manual sequence (Allow workspace / YOLO / YOLO+vault-delete) ALWAYS stages native approval after preimage rejection -> read -> retry, never mutates before approval, and handles Deny/Cancel/Allow Once/Replay/Expiry', async () => {
  assert.equal(userRequestedExplicitApproval(EXACT_MANUAL_PROMPT), true);
  assert.equal(parseExplicitApprovalFlag(true), true);
  assert.equal(parseExplicitApprovalFlag('true'), true);
  assert.equal(parseExplicitApprovalFlag('TRUE'), true);
  assert.equal(parseExplicitApprovalFlag(1), true);
  assert.equal(parseExplicitApprovalFlag(false), false);
  assert.equal(parseExplicitApprovalFlag('false'), false);
  assert.equal(parseExplicitApprovalFlag(undefined), false);

  const grantVariants = [
    { label: 'trust_workspace (Allow workspace)', mode: 'trust_workspace', allow_vault_delete: false },
    { label: 'workspace_yolo', mode: 'workspace_yolo', allow_vault_delete: false },
    { label: 'workspace_yolo+vault_delete', mode: 'workspace_yolo', allow_vault_delete: true },
  ];

  for (const variant of grantVariants) {
    let ollamaCallCount = 0;
    let script = [];
    const env = await bootTestEnv({
      onOllamaReq: () => {
        ollamaCallCount += 1;
      },
      nextStep: () => script.shift() || { content: 'Done.' },
    });
    try {
      const chat = (
        await reqJson(env.url, '/api/chats', {
          method: 'POST',
          body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }),
        })
      ).data.chat;
      const wsDir = chat.workspace_root;
      fs.mkdirSync(wsDir, { recursive: true });
      const cfgPath = path.join(wsDir, 'config.ini');
      fs.writeFileSync(cfgPath, 'mode=dev\nport=8080\n', 'utf8');
      const origSha = sha256(fs.readFileSync(cfgPath));

      const grantRes = await reqJson(env.url, `/api/chats/${chat.id}/workspace-grant`, {
        method: 'POST',
        body: JSON.stringify({ mode: variant.mode, allow_vault_delete: variant.allow_vault_delete }),
      });
      assert.equal(grantRes.status, 200);
      assert.equal(grantRes.data.workspace_grant.mode, variant.mode);

      // (A) Exact manual sequence -> DENY preserves original file & hash!
      script = [
        { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod', require_approval: true } } }] },
        { tool_calls: [{ function: { name: 'fs_read', arguments: { path: 'config.ini' } } }] },
        { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod', require_approval: true } } }] },
        { content: 'Understood, config.ini remains mode=dev.' },
      ];
      const denyStage = await readSse(
        await fetch(`${env.url}/api/chats/${chat.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: EXACT_MANUAL_PROMPT }),
        }),
      );
      const denyPlan = denyStage.find((e) => e.event === 'approval_required')?.data?.plan;
      assert.ok(denyPlan, `[${variant.label}] MUST emit approval_required card, never auto-authorize!`);
      assert.equal(denyPlan.requires_explicit_approval, true);
      assert.deepEqual(denyPlan.supported_choices, ['allow_once', 'deny']);
      assert.equal(sha256(fs.readFileSync(cfgPath)), origSha, `[${variant.label}] Zero disk mutation before user decision`);

      await readSse(
        await fetch(`${env.url}/api/chats/${chat.id}/approvals/${denyPlan.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'deny' }),
        }),
      );
      assert.equal(sha256(fs.readFileSync(cfgPath)), origSha, `[${variant.label}] Deny MUST preserve exact file hash`);
      const replayDenied = await reqJson(env.url, `/api/chats/${chat.id}/approvals/${denyPlan.id}`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      assert.equal(replayDenied.status, 409);

      // (B) Exact manual sequence -> CANCEL triggers 0 extra LLM calls & preserves file!
      script = [
        { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod', require_approval: true } } }] },
        { tool_calls: [{ function: { name: 'fs_read', arguments: { path: 'config.ini' } } }] },
        { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod', require_approval: true } } }] },
      ];
      const cancelStage = await readSse(
        await fetch(`${env.url}/api/chats/${chat.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: EXACT_MANUAL_PROMPT }),
        }),
      );
      const cancelPlan = cancelStage.find((e) => e.event === 'approval_required')?.data?.plan;
      assert.ok(cancelPlan, `[${variant.label}] Cancel path must stage native approval card`);
      const callsBeforeCancel = ollamaCallCount;
      const cancelRes = await reqJson(env.url, `/api/chats/${chat.id}/cancel`, { method: 'POST', body: '{}' });
      assert.equal(cancelRes.status, 200);
      assert.equal(ollamaCallCount, callsBeforeCancel, `[${variant.label}] Cancel must trigger 0 extra LLM calls`);
      assert.equal(sha256(fs.readFileSync(cfgPath)), origSha);
      const staleAfterCancel = await reqJson(env.url, `/api/chats/${chat.id}/approvals/${cancelPlan.id}`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      assert.equal(staleAfterCancel.status, 409);

      // (C) Exact manual sequence -> EXPIRY blocks commit cleanly (409)!
      script = [
        { tool_calls: [{ function: { name: 'fs_read', arguments: { path: 'config.ini' } } }] },
        { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod', require_approval: true } } }] },
      ];
      const expStage = await readSse(
        await fetch(`${env.url}/api/chats/${chat.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: EXACT_MANUAL_PROMPT }),
        }),
      );
      const expPlan = expStage.find((e) => e.event === 'approval_required')?.data?.plan;
      assert.ok(expPlan);
      env.goblin.db.db.prepare('UPDATE operation_plans SET expires_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', expPlan.id);
      const expRes = await reqJson(env.url, `/api/chats/${chat.id}/approvals/${expPlan.id}`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      assert.equal(expRes.status, 409);
      assert.equal(expRes.data.error_code, 'plan_expired');
      assert.equal(sha256(fs.readFileSync(cfgPath)), origSha);
      // Cancel expired turn cleanly so chat is idle for Allow Once
      await reqJson(env.url, `/api/chats/${chat.id}/cancel`, { method: 'POST', body: '{}' });

      // (D) Exact manual sequence -> ALLOW ONCE commits exactly one effect & accurate authority receipt!
      script = [
        { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod', require_approval: true } } }] },
        { tool_calls: [{ function: { name: 'fs_read', arguments: { path: 'config.ini' } } }] },
        { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod', require_approval: true } } }] },
        { content: 'Updated config.ini after explicit Allow Once.' },
      ];
      const allowStage = await readSse(
        await fetch(`${env.url}/api/chats/${chat.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: EXACT_MANUAL_PROMPT }),
        }),
      );
      const allowPlan = allowStage.find((e) => e.event === 'approval_required')?.data?.plan;
      assert.ok(allowPlan);
      assert.equal(sha256(fs.readFileSync(cfgPath)), origSha);

      const allowDone = await readSse(
        await fetch(`${env.url}/api/chats/${chat.id}/approvals/${allowPlan.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'allow_once' }),
        }),
      );
      assert.ok(allowDone.some((e) => e.event === 'turn_complete' || e.event === 'turn_done'));
      assert.equal(fs.readFileSync(cfgPath, 'utf8'), 'mode=prod\nport=8080\n');

      // Replaying committed Allow Once MUST return 409 (exactly 1 effect!)
      const replayCommitted = await reqJson(env.url, `/api/chats/${chat.id}/approvals/${allowPlan.id}`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      assert.equal(replayCommitted.status, 409);

      // Verify runtime receipt & Copy All export explicitly distinguish Allow Once from standing grant!
      const detail = (await reqJson(env.url, `/api/chats/${chat.id}`)).data;
      const lastTurn = detail.turns[detail.turns.length - 1];
      const es = lastTurn.disposition.execution_summary;
      assert.equal(es.authority_provenance.explicit_approval_plans_count, 1);
      assert.equal(es.authority_provenance.authorized_via_explicit_approval_count, 1);
      assert.equal(es.authority_provenance.authorized_via_workspace_grant_count, 0);
      assert.equal(es.authority_provenance.authority_mismatch_detected, false);
      assert.ok(es.summary_line.includes('via Allow Once'));

      const exported = (await reqJson(env.url, `/api/chats/${chat.id}/export`)).data.markdown;
      assert.ok(exported.includes('Authority provenance:'));
      assert.ok(exported.includes('authorized_via_explicit_approval=1'));
      assert.ok(exported.includes('authority_mismatch_detected=false'));
    } finally {
      await env.close();
    }
  }
});

// ============================================================================
// 2. INDEPENDENT TOOL require_approval=true (NO NL REGEX DEPENDENCY!), STICKY RETRIES,
//    CONTINUATION, QUEUED TURNS & NORMAL FRICTIONLESS WORKSPACE OPS
// ============================================================================
test('F012-P0-2: tool require_approval=true overrides standing grants even with neutral user text, stays sticky across preimage retries / continuations / queued turns, while normal workspace ops remain frictionless', async () => {
  let script = [];
  const env = await bootTestEnv({ nextStep: () => script.shift() || { content: 'Done.' } });

  try {
    const chat = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;
    const wsDir = chat.workspace_root;
    fs.mkdirSync(wsDir, { recursive: true });
    const cfgPath = path.join(wsDir, 'config.ini');
    fs.writeFileSync(cfgPath, 'mode=dev\n', 'utf8');

    // Grant ordinary Allow workspace (trust_workspace)
    await reqJson(env.url, `/api/chats/${chat.id}/workspace-grant`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'trust_workspace' }),
    });

    // (1) Normal workspace op WITHOUT explicit approval request & WITHOUT require_approval=true remains frictionless!
    script = [
      { tool_calls: [{ function: { name: 'fs_write', arguments: { path: 'ordinary.txt', content: 'frictionless\n' } } }] },
      { content: 'Created ordinary.txt via standing grant.' },
    ];
    const normalEv = await readSse(
      await fetch(`${env.url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Create ordinary.txt with frictionless.' }),
      }),
    );
    assert.equal(normalEv.some((e) => e.event === 'approval_required'), false);
    assert.equal(fs.readFileSync(path.join(wsDir, 'ordinary.txt'), 'utf8'), 'frictionless\n');
    const detailNormal = (await reqJson(env.url, `/api/chats/${chat.id}`)).data;
    const normalEs = detailNormal.turns[0].disposition.execution_summary;
    assert.equal(normalEs.authority_provenance.authorized_via_workspace_grant_count, 1);
    assert.equal(normalEs.authority_provenance.authorized_via_explicit_approval_count, 0);
    assert.ok(normalEs.summary_line.includes('via standing workspace grant'));

    // (2) Neutral prompt (userRequestedExplicitApproval === false) + tool passes require_approval: "true" (string!)
    //     -> preimage failure -> fs_read -> retry OMITTING require_approval -> STICKY explicit approval STILL enforced!
    const neutralPrompt = 'Update config.ini to production mode.';
    assert.equal(userRequestedExplicitApproval(neutralPrompt), false);
    const shaBeforeSticky = sha256(fs.readFileSync(cfgPath));
    script = [
      { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod', require_approval: 'true' } } }] },
      { tool_calls: [{ function: { name: 'fs_read', arguments: { path: 'config.ini' } } }] },
      // Deliberately OMIT require_approval on retry to prove SQLite turn-level stickiness!
      { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod' } } }] },
      { content: 'Denied sticky edit.' },
    ];
    const stickyEv = await readSse(
      await fetch(`${env.url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: neutralPrompt }),
      }),
    );
    const stickyPlan = stickyEv.find((e) => e.event === 'approval_required')?.data?.plan;
    assert.ok(stickyPlan, 'Sticky explicit approval MUST survive preimage failure even if retry omits require_approval');
    assert.equal(stickyPlan.requires_explicit_approval, true);
    assert.equal(sha256(fs.readFileSync(cfgPath)), shaBeforeSticky);

    // (3) While Turn 2 is waiting_approval, enqueue a queued turn that also requires explicit approval,
    //     deny Turn 2, and verify queued Turn 3 still stages a native approval card!
    const qRes = await reqJson(env.url, `/api/chats/${chat.id}/queue`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Create queued_guarded.txt. Require my explicit approval before modifying anything.' }),
    });
    assert.equal(qRes.status, 201);

    await readSse(
      await fetch(`${env.url}/api/chats/${chat.id}/approvals/${stickyPlan.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'deny' }),
      }),
    );
    assert.equal(sha256(fs.readFileSync(cfgPath)), shaBeforeSticky);

    // Now dispatch next queued item via /messages (simulate UI FIFO dispatch)
    const queueList = (await reqJson(env.url, `/api/chats/${chat.id}/queue`)).data.queue_items;
    assert.equal(queueList.length, 1);
    script = [
      { tool_calls: [{ function: { name: 'fs_write', arguments: { path: 'queued_guarded.txt', content: 'from queue\n' } } }] },
      { content: 'Queued write approved.' },
    ];
    const queuedEv = await readSse(
      await fetch(`${env.url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: queueList[0].text, queue_item_id: queueList[0].id }),
      }),
    );
    const queuedPlan = queuedEv.find((e) => e.event === 'approval_required')?.data?.plan;
    assert.ok(queuedPlan, 'Queued turn with explicit approval MUST stage native card under active workspace grant');
    assert.equal(queuedPlan.requires_explicit_approval, true);
    assert.equal(fs.existsSync(path.join(wsDir, 'queued_guarded.txt')), false);
    await readSse(
      await fetch(`${env.url}/api/chats/${chat.id}/approvals/${queuedPlan.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'deny' }),
      }),
    );
    assert.equal(fs.existsSync(path.join(wsDir, 'queued_guarded.txt')), false);

    // (4) Sticky explicit approval across `needs_continuation` step budget pause!
    await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ max_tool_steps: 2 }) });
    script = [
      { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod', require_approval: true } } }] },
      { tool_calls: [{ function: { name: 'fs_read', arguments: { path: 'config.ini' } } }] },
      // Now hits max_tool_steps=2 -> needs_continuation!
      // After user clicks Continue, model retries fs_edit WITHOUT require_approval -> MUST STILL PROMPT!
      { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'config.ini', old_text: 'mode=dev', new_text: 'mode=prod' } } }] },
      { content: 'Continued and denied.' },
    ];
    const contPauseEv = await readSse(
      await fetch(`${env.url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Update config.ini now.' }),
      }),
    );
    const pausedTurn = contPauseEv.find((e) => e.event === 'turn_needs_continuation')?.data?.turn;
    assert.ok(pausedTurn, 'Expected turn to pause at max_tool_steps=2');
    const contResumedEv = await readSse(
      await fetch(`${env.url}/api/chats/${chat.id}/turns/${pausedTurn.id}/continue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ extra_steps: 4 }),
      }),
    );
    const contPlan = contResumedEv.find((e) => e.event === 'approval_required')?.data?.plan;
    assert.ok(contPlan, 'Sticky explicit approval MUST survive needs_continuation pause & resume!');
    assert.equal(contPlan.requires_explicit_approval, true);
    assert.equal(sha256(fs.readFileSync(cfgPath)), shaBeforeSticky);
    await readSse(
      await fetch(`${env.url}/api/chats/${chat.id}/approvals/${contPlan.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'deny' }),
      }),
    );
    assert.equal(sha256(fs.readFileSync(cfgPath)), shaBeforeSticky);
  } finally {
    await env.close();
  }
});

// ============================================================================
// 3. ALL EQUIVALENT GOVERNED MUTATION PATHS + HARD FINAL MUTATION BOUNDARY GUARD
// ============================================================================
test('F012-P0-3: all governed mutation paths (fs_create, fs_overwrite, fs_edit, fs_copy, fs_mkdir, fs_delete) respect require_approval=true under YOLO+vault_delete, and AuthorityManager.executeApprovedPlan blocks unauthorized standing-grant execution at final boundary', async () => {
  let script = [];
  const env = await bootTestEnv({ nextStep: () => script.shift() || { content: 'Done.' } });

  try {
    const chat = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;
    const wsDir = chat.workspace_root;
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'seed.txt'), 'original\n', 'utf8');
    const seedSha = sha256(fs.readFileSync(path.join(wsDir, 'seed.txt')));

    // Grant MOST PERMISSIVE standing grant (workspace_yolo + allow_vault_delete)
    await reqJson(env.url, `/api/chats/${chat.id}/workspace-grant`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'workspace_yolo', allow_vault_delete: true }),
    });

    const neutral = 'Perform the requested workspace change.';
    const mutationCases = [
      {
        name: 'fs_create',
        calls: [{ tool_calls: [{ function: { name: 'fs_write', arguments: { path: 'new_explicit.txt', content: 'x\n', require_approval: true } } }] }],
        verifyUnchanged: () => assert.equal(fs.existsSync(path.join(wsDir, 'new_explicit.txt')), false),
      },
      {
        name: 'fs_overwrite',
        calls: [
          { tool_calls: [{ function: { name: 'fs_read', arguments: { path: 'seed.txt' } } }] },
          { tool_calls: [{ function: { name: 'fs_write', arguments: { path: 'seed.txt', content: 'overwritten\n', overwrite: true, require_approval: true } } }] },
        ],
        verifyUnchanged: () => assert.equal(sha256(fs.readFileSync(path.join(wsDir, 'seed.txt'))), seedSha),
      },
      {
        name: 'fs_edit',
        calls: [
          { tool_calls: [{ function: { name: 'fs_read', arguments: { path: 'seed.txt' } } }] },
          { tool_calls: [{ function: { name: 'fs_edit', arguments: { path: 'seed.txt', old_text: 'original', new_text: 'edited', require_approval: true } } }] },
        ],
        verifyUnchanged: () => assert.equal(sha256(fs.readFileSync(path.join(wsDir, 'seed.txt'))), seedSha),
      },
      {
        name: 'fs_copy_new',
        calls: [{ tool_calls: [{ function: { name: 'fs_copy', arguments: { source: 'seed.txt', destination: 'copy_explicit.txt', require_approval: true } } }] }],
        verifyUnchanged: () => assert.equal(fs.existsSync(path.join(wsDir, 'copy_explicit.txt')), false),
      },
      {
        name: 'fs_mkdir',
        calls: [{ tool_calls: [{ function: { name: 'fs_mkdir', arguments: { path: 'dir_explicit', require_approval: true } } }] }],
        verifyUnchanged: () => assert.equal(fs.existsSync(path.join(wsDir, 'dir_explicit')), false),
      },
      {
        name: 'fs_delete',
        calls: [{ tool_calls: [{ function: { name: 'fs_delete', arguments: { path: 'seed.txt', require_approval: true } } }] }],
        verifyUnchanged: () => assert.equal(sha256(fs.readFileSync(path.join(wsDir, 'seed.txt'))), seedSha),
      },
    ];

    for (const mc of mutationCases) {
      script = [...mc.calls, { content: `${mc.name} denied.` }];
      const evs = await readSse(
        await fetch(`${env.url}/api/chats/${chat.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: neutral }),
        }),
      );
      const plan = evs.find((e) => e.event === 'approval_required')?.data?.plan;
      assert.ok(plan, `[${mc.name}] MUST stage native approval card when require_approval=true under YOLO+vault_delete!`);
      assert.equal(plan.requires_explicit_approval, true);
      assert.deepEqual(plan.supported_choices, ['allow_once', 'deny']);
      mc.verifyUnchanged();

      await readSse(
        await fetch(`${env.url}/api/chats/${chat.id}/approvals/${plan.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'deny' }),
        }),
      );
      mc.verifyUnchanged();
    }

    // Hard final mutation boundary check: calling executeApprovedPlan(decision='workspace_grant') directly
    // on an explicit plan MUST THROW explicit_approval_required and write ZERO bytes!
    const directTurn = env.goblin.db.createTurn({
      chatId: chat.id,
      userText: 'Direct boundary test',
      requestedModel: 'qwen3.5:9b',
    });
    const { plan: explicitPlan, autoAllowedByGrant } = env.goblin.authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: directTurn.id,
      callId: 'call_direct_1',
      workspaceRoot: wsDir,
      action: 'fs_create',
      operands: [{ role: 'target', relative_path: 'blocked_boundary.txt', canonical_path: path.join(wsDir, 'blocked_boundary.txt') }],
      expectedPreimage: { exists: false, sha256: null, size_bytes: 0 },
      proposedContentSha256: sha256('evil'),
      proposedPayload: { relative_path: 'blocked_boundary.txt', content: 'evil' },
      previewSummary: 'Create blocked_boundary.txt',
      requiresExplicitApproval: false,
      toolRequestedExplicit: true,
    });
    assert.equal(autoAllowedByGrant, false);
    assert.equal(explicitPlan.requires_explicit_approval, true);
    assert.throws(
      () => env.goblin.authority.executeApprovedPlan({ plan: explicitPlan, decision: 'workspace_grant' }),
      (err) => err instanceof WorkspaceError && err.code === 'explicit_approval_required',
    );
    assert.equal(fs.existsSync(path.join(wsDir, 'blocked_boundary.txt')), false);

    // Revoking workspace grant BEFORE executeApprovedPlan also blocks at final mutation boundary!
    const { plan: normalPlan, autoAllowedByGrant: normalAuto } = env.goblin.authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: directTurn.id,
      callId: 'call_direct_2',
      workspaceRoot: wsDir,
      action: 'fs_create',
      operands: [{ role: 'target', relative_path: 'revoked_boundary.txt', canonical_path: path.join(wsDir, 'revoked_boundary.txt') }],
      expectedPreimage: { exists: false, sha256: null, size_bytes: 0 },
      proposedContentSha256: sha256('ok'),
      proposedPayload: { relative_path: 'revoked_boundary.txt', content: 'ok' },
      previewSummary: 'Create revoked_boundary.txt',
      requiresExplicitApproval: false,
    });
    assert.equal(normalAuto, true);
    env.goblin.authority.revokeChatWorkspace(chat.id);
    assert.throws(
      () => env.goblin.authority.executeApprovedPlan({ plan: normalPlan, decision: 'workspace_grant' }),
      (err) => err instanceof WorkspaceError && err.code === 'workspace_grant_missing_or_revoked',
    );
    assert.equal(fs.existsSync(path.join(wsDir, 'revoked_boundary.txt')), false);
  } finally {
    await env.close();
  }
});
