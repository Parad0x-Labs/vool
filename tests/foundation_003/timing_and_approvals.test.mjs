import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

test('Package B: monotonic multi-scope timing, segmented reasoning around approvals, settled plans_by_turn, and closed-plan 409 guard', async () => {
  let callNum = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'think-9b:mock', digest: 'sha256:t9', size: 100 }] }));
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 16384 } }));
    }
    if (req.url === '/api/chat') {
      callNum += 1;
      for await (const _ of req) { /* drain */ }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      // Simulate real model time (35ms per call) so monotonic invariants are cleanly measurable
      await new Promise((r) => setTimeout(r, 35));
      if (callNum === 1) {
        res.write(JSON.stringify({
          model: 'think-9b:mock',
          message: {
            role: 'assistant',
            thinking: 'Pre-approval reasoning segment A: proposing file write.',
            content: '',
            tool_calls: [{ id: 'p1', function: { name: 'fs_write', arguments: { path: 'approved.txt', content: 'ok', require_approval: true } } }],
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 200,
          eval_count: 30,
          load_duration: 1_000_000,
          prompt_eval_duration: 10_000_000,
          eval_duration: 15_000_000,
          total_duration: 26_000_000,
        }) + '\n');
        return res.end();
      }
      if (callNum === 2) {
        res.write(JSON.stringify({
          model: 'think-9b:mock',
          message: {
            role: 'assistant',
            thinking: 'Post-approval resumed reasoning segment B: confirming approved write.',
            content: 'File approved.txt created via explicit allow_once.',
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 260,
          eval_count: 25,
          load_duration: 1_000_000,
          prompt_eval_duration: 8_000_000,
          eval_duration: 12_000_000,
          total_duration: 21_000_000,
        }) + '\n');
        return res.end();
      }
      if (callNum === 3) {
        // Turn 2: denial test with missing provider duration (should stay null, never invented!)
        res.write(JSON.stringify({
          model: 'think-9b:mock',
          message: {
            role: 'assistant',
            thinking: 'Proposing rejected.txt',
            content: '',
            tool_calls: [{ id: 'p2', function: { name: 'fs_write', arguments: { path: 'rejected.txt', content: 'no', require_approval: true } } }],
          },
          done: true,
          done_reason: 'stop',
        }) + '\n');
        return res.end();
      }
      res.write(JSON.stringify({
        model: 'think-9b:mock',
        message: { role: 'assistant', content: 'Understood, rejected.txt was denied and not created.' },
        done: true,
        done_reason: 'stop',
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-003-timing-'));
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

    // Turn 1: pause for approval
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Create approved.txt with explicit approval.' }),
    })).text();

    let st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st.pending_plans.length, 1);
    const plan1 = st.pending_plans[0];

    // Simulate realistic human review pause (160ms) before clicking Allow once
    await new Promise((r) => setTimeout(r, 160));

    const sseResume = await (await fetch(`${url}/api/chats/${chat.id}/approvals/${plan1.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    })).text();
    assert.ok(sseResume.includes('event: approval_resolved'));
    assert.ok(sseResume.includes('event: thinking_segment_start'));
    assert.ok(sseResume.includes('event: turn_done'));

    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const t1 = st.turns[0];
    const m1 = t1.metrics;

    // Monotonic timing scope invariants!
    assert.ok(m1.approval_wait_ms >= 140, `Expected human wait >=140ms, got ${m1.approval_wait_ms}`);
    assert.equal(m1.end_to_end_wall_ms, m1.active_work_ms + m1.approval_wait_ms + (m1.queue_wait_ms || 0));
    assert.ok(m1.active_work_ms >= m1.provider_total_ms, `active_work_ms (${m1.active_work_ms}) must be >= provider_total_ms (${m1.provider_total_ms})`);
    assert.ok(m1.first_segment_ttft_ms <= m1.active_work_ms, `TTFT (${m1.first_segment_ttft_ms}) must never exceed active_work_ms (${m1.active_work_ms})`);
    assert.equal(m1.provider_total_ms, 47);
    assert.equal(m1.provider_prompt_eval_ms, 18);
    assert.equal(m1.provider_eval_ms, 27);
    assert.ok(m1.tool_execution_ms >= 0);

    // Chronological reasoning segments preserved around exact plan_id!
    const segs = t1.disposition.thinking_segments;
    assert.equal(segs.length, 2);
    assert.equal(segs[0].after_plan_id, null);
    assert.match(segs[0].text, /Pre-approval/);
    assert.equal(segs[1].after_plan_id, plan1.id);
    assert.match(segs[1].text, /Post-approval/);

    // Settled plan returned in plans_by_turn for immutable UI display & reload survival
    assert.equal(st.pending_plans.length, 0);
    assert.equal(st.plans_by_turn[t1.id].length, 1);
    assert.equal(st.plans_by_turn[t1.id][0].status, 'committed');
    assert.equal(st.plans_by_turn[t1.id][0].result.permission_decision, 'approved_allow_once');

    // Turn 2: denial + closed-plan replay guard + null unavailable durations
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Create rejected.txt with explicit approval.' }),
    })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const plan2 = st.pending_plans[0];

    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${plan2.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    })).text();

    // Replaying an already-denied plan must fail cleanly with HTTP 409 before SSE upgrade!
    const replayRes = await fetch(`${url}/api/chats/${chat.id}/approvals/${plan2.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(replayRes.status, 409);
    const replayJson = await replayRes.json();
    assert.equal(replayJson.error_code, 'plan_already_closed');

    // Disk must NOT contain rejected.txt; unavailable provider durations stay null!
    assert.equal(fs.existsSync(path.join(chat.workspace_root, 'rejected.txt')), false);
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const t2 = st.turns[1];
    assert.equal(t2.disposition.execution_summary.outcome, 'action_denied');
    assert.equal(t2.metrics.provider_total_ms, null);
    assert.equal(t2.metrics.orchestration_overhead_ms, null);
    assert.equal(t2.metrics.provider_call_breakdown[1].retry_reason, 'post_denial_final_answer');
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
