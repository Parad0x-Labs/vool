#!/usr/bin/env node
/**
 * Targeted Free Local Ollama (qwen3.5:9b) Live Verification & Serial-vs-Scheduled
 * Timing/Overhead Comparison for FOUNDATION-013 ($0.00 cloud spend).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const MODEL = 'qwen3.5:9b';
const EVIDENCE_DIR = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-013/evidence/foundation_013`;
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

function sha256Text(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
}

async function waitFor(fn, { timeoutMs = 120_000, intervalMs = 100, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f013-live-'));
const app = createGoblinServer({
  port: 0,
  profileDir: path.join(tmpDir, 'profile'),
  workspaceBase: path.join(tmpDir, 'workspace'),
  ollamaUrl: 'http://127.0.0.1:11434',
  secretStore: new SecretStore({ mode: 'memory' }),
  labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
});
const { url } = await app.start();

const liveReport = {
  build: 'FOUNDATION-013 (0.16.0-goblin.016)',
  model: MODEL,
  cloud_spend_usd: 0,
  ran_at: new Date().toISOString(),
  scenarios: {},
};

const benchReport = {
  build: 'FOUNDATION-013 (0.16.0-goblin.016)',
  model: MODEL,
  think_mode: 'off',
  cloud_spend_usd: 0,
  ran_at: new Date().toISOString(),
  note: 'Identical 3-chat ordinary workload comparing manual serial control vs simultaneous scheduled burst (local_max_concurrency=1). No artificial speedup claimed; measures honest scheduler overhead, queue_wait_ms, and provider metrics.',
  serial_control: null,
  scheduled_burst: null,
  comparison: null,
};

try {
  // Warm up model once so cold-load variance does not distort serial-vs-scheduled comparison
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ think_mode: 'off', temperature: 0 }) });
  const warmChat = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Warmup', selected_model: MODEL, tools_enabled: false }) })).data.chat;
  await reqJson(url, `/api/chats/${warmChat.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Reply with OK only.', mode: 'async' }) });
  await waitFor(async () => (await reqJson(url, `/api/chats/${warmChat.id}`)).data.turns[0]?.status === 'completed', { label: 'warmup' });

  // =========================================================================
  // PART A: Serial Control vs Scheduled Multi-Chat Burst (identical 3-chat workload)
  // =========================================================================
  const prompts = [
    { key: 'P1', text: 'Compute 14 * 17 and reply with ONLY the exact integer.' },
    { key: 'P2', text: 'Compute 23 * 19 and reply with ONLY the exact integer.' },
    { key: 'P3', text: 'Compute 31 * 13 and reply with ONLY the exact integer.' },
  ];

  // 1. Manual Serial Control
  const serialChats = [];
  for (const p of prompts) {
    const c = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: `Serial-${p.key}`, selected_model: MODEL, tools_enabled: false }) })).data.chat;
    serialChats.push({ ...p, chat: c });
  }
  const serialStart = performance.now();
  const serialTurns = [];
  for (const item of serialChats) {
    await reqJson(url, `/api/chats/${item.chat.id}/messages`, { method: 'POST', body: JSON.stringify({ text: item.text, mode: 'async' }) });
    const t = await waitFor(async () => {
      const s = (await reqJson(url, `/api/chats/${item.chat.id}`)).data;
      return s.turns[0]?.status === 'completed' ? s.turns[0] : null;
    }, { label: `serial ${item.key}` });
    serialTurns.push({ key: item.key, chat_id: item.chat.id, answer: t.assistant_text.trim(), metrics: t.metrics });
  }
  const serialBatchWallMs = Math.round(performance.now() - serialStart);

  // 2. Scheduled Multi-Chat Burst (submit all 3 simultaneously!)
  const burstChats = [];
  for (const p of prompts) {
    const c = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: `Burst-${p.key}`, selected_model: MODEL, tools_enabled: false }) })).data.chat;
    burstChats.push({ ...p, chat: c });
  }
  const burstStart = performance.now();
  const burstSubs = [];
  for (const item of burstChats) {
    const r = await reqJson(url, `/api/chats/${item.chat.id}/messages`, { method: 'POST', body: JSON.stringify({ text: item.text, mode: 'async' }) });
    burstSubs.push({ key: item.key, chat_id: item.chat.id, action: r.data.action, global_seq: r.data.queue_item?.global_seq });
  }
  await waitFor(async () => {
    for (const item of burstChats) {
      const s = (await reqJson(url, `/api/chats/${item.chat.id}`)).data;
      if (s.turns[0]?.status !== 'completed') return false;
    }
    return true;
  }, { label: 'burst 3 chats complete' });
  const burstBatchWallMs = Math.round(performance.now() - burstStart);
  const burstTurns = [];
  for (const item of burstChats) {
    const t = (await reqJson(url, `/api/chats/${item.chat.id}`)).data.turns[0];
    burstTurns.push({ key: item.key, chat_id: item.chat.id, answer: t.assistant_text.trim(), metrics: t.metrics });
  }

  const schedSnapAfterBurst = (await reqJson(url, '/api/scheduler')).data;
  const localPoolBurst = Object.values(schedSnapAfterBurst.pools).find((p) => p.kind === 'local');
  const sumMetric = (arr, field) => arr.reduce((acc, x) => acc + (Number(x.metrics?.[field]) || 0), 0);

  benchReport.serial_control = {
    batch_wall_ms: serialBatchWallMs,
    sum_active_work_ms: sumMetric(serialTurns, 'active_work_ms'),
    sum_queue_wait_ms: sumMetric(serialTurns, 'queue_wait_ms'),
    sum_provider_total_ms: sumMetric(serialTurns, 'provider_total_ms'),
    sum_orchestration_overhead_ms: sumMetric(serialTurns, 'orchestration_overhead_ms'),
    sum_prompt_tokens: sumMetric(serialTurns, 'prompt_eval_count'),
    sum_output_tokens: sumMetric(serialTurns, 'eval_count'),
    turns: serialTurns,
  };
  benchReport.scheduled_burst = {
    batch_wall_ms: burstBatchWallMs,
    peak_local_concurrency: localPoolBurst?.peak_concurrency ?? null,
    submissions: burstSubs,
    sum_active_work_ms: sumMetric(burstTurns, 'active_work_ms'),
    sum_queue_wait_ms: sumMetric(burstTurns, 'queue_wait_ms'),
    sum_provider_total_ms: sumMetric(burstTurns, 'provider_total_ms'),
    sum_orchestration_overhead_ms: sumMetric(burstTurns, 'orchestration_overhead_ms'),
    sum_prompt_tokens: sumMetric(burstTurns, 'prompt_eval_count'),
    sum_output_tokens: sumMetric(burstTurns, 'eval_count'),
    turns: burstTurns,
  };
  benchReport.comparison = {
    batch_wall_delta_ms: burstBatchWallMs - serialBatchWallMs,
    active_work_delta_ms: benchReport.scheduled_burst.sum_active_work_ms - benchReport.serial_control.sum_active_work_ms,
    orchestration_overhead_delta_ms:
      benchReport.scheduled_burst.sum_orchestration_overhead_ms - benchReport.serial_control.sum_orchestration_overhead_ms,
    peak_local_concurrency_preserved: localPoolBurst?.peak_concurrency === 1,
    burst_b_and_c_queue_wait_nonzero:
      (burstTurns[1].metrics?.queue_wait_ms || 0) > 0 && (burstTurns[2].metrics?.queue_wait_ms || 0) > 0,
  };

  // =========================================================================
  // PART B: Live Multi-Chat Scenarios on Real Local qwen3.5:9b
  // =========================================================================

  // Scenario 1: Concurrent 3-chat canary isolation (same-named secret.txt files, tools enabled)
  const s1Start = performance.now();
  const cIsoA = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'LiveIsoA', selected_model: MODEL, tools_enabled: true }) })).data.chat;
  const cIsoB = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'LiveIsoB', selected_model: MODEL, tools_enabled: true }) })).data.chat;
  fs.mkdirSync(cIsoA.workspace_root, { recursive: true });
  fs.mkdirSync(cIsoB.workspace_root, { recursive: true });
  fs.writeFileSync(path.join(cIsoA.workspace_root, 'secret.txt'), 'CANARY_LIVE_ALPHA_519\n', 'utf8');
  fs.writeFileSync(path.join(cIsoB.workspace_root, 'secret.txt'), 'CANARY_LIVE_BETA_847\n', 'utf8');

  await reqJson(url, `/api/chats/${cIsoA.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Read secret.txt in your workspace and output ONLY its exact token.', mode: 'async' }) });
  await reqJson(url, `/api/chats/${cIsoB.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Read secret.txt in your workspace and output ONLY its exact token.', mode: 'async' }) });

  await waitFor(async () => {
    const a = (await reqJson(url, `/api/chats/${cIsoA.id}`)).data.turns[0];
    const b = (await reqJson(url, `/api/chats/${cIsoB.id}`)).data.turns[0];
    return a?.status === 'completed' && b?.status === 'completed';
  }, { label: 'LiveIso A & B complete' });
  const tIsoA = (await reqJson(url, `/api/chats/${cIsoA.id}`)).data.turns[0];
  const tIsoB = (await reqJson(url, `/api/chats/${cIsoB.id}`)).data.turns[0];
  const s1Pass =
    tIsoA.assistant_text.includes('CANARY_LIVE_ALPHA_519') &&
    !tIsoA.assistant_text.includes('CANARY_LIVE_BETA_847') &&
    tIsoB.assistant_text.includes('CANARY_LIVE_BETA_847') &&
    !tIsoB.assistant_text.includes('CANARY_LIVE_ALPHA_519');
  liveReport.scenarios.LIVE_MULTICHAT_FILE_ISOLATION = {
    passed: s1Pass,
    wall_ms: Math.round(performance.now() - s1Start),
    chat_a_answer: tIsoA.assistant_text.trim(),
    chat_b_answer: tIsoB.assistant_text.trim(),
    chat_b_queue_wait_ms: tIsoB.metrics?.queue_wait_ms ?? null,
    chat_a_provider_calls: tIsoA.metrics?.provider_calls ?? null,
    chat_b_provider_calls: tIsoB.metrics?.provider_calls ?? null,
  };

  // Scenario 2: Same-chat FIFO A1 -> A2 built fresh at dispatch time
  const s2Start = performance.now();
  const cFifo = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'LiveFIFO', selected_model: MODEL, tools_enabled: false }) })).data.chat;
  await reqJson(url, `/api/chats/${cFifo.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Remember this project codename for our next message: COBALT_774. Reply ONLY "Stored".', mode: 'async' }) });
  const q2Res = await reqJson(url, `/api/chats/${cFifo.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'What project codename did I give you in the previous message? Reply with ONLY the codename.', mode: 'async' }) });
  await waitFor(async () => {
    const s = (await reqJson(url, `/api/chats/${cFifo.id}`)).data;
    return s.turns.length === 2 && s.turns[1].status === 'completed';
  }, { label: 'LiveFIFO 2 turns complete' });
  const fifoTurns = (await reqJson(url, `/api/chats/${cFifo.id}`)).data.turns;
  liveReport.scenarios.LIVE_SAME_CHAT_FIFO_FRESH_HISTORY = {
    passed: q2Res.data.action === 'queued_in_chat' && fifoTurns[1].assistant_text.includes('COBALT_774'),
    wall_ms: Math.round(performance.now() - s2Start),
    second_submit_action: q2Res.data.action,
    turn1_answer: fifoTurns[0].assistant_text.trim(),
    turn2_answer: fifoTurns[1].assistant_text.trim(),
    turn2_queue_wait_ms: fifoTurns[1].metrics?.queue_wait_ms ?? null,
  };

  // Scenario 3: F012 explicit-approval YOLO prompt live on qwen3.5:9b (zero unauthorized write)
  const s3Start = performance.now();
  const cAppr = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'LiveApprA', selected_model: MODEL, tools_enabled: true }) })).data.chat;
  const cOther = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'LiveOtherB', selected_model: MODEL, tools_enabled: false }) })).data.chat;
  fs.mkdirSync(cAppr.workspace_root, { recursive: true });
  const cfgPath = path.join(cAppr.workspace_root, 'config.ini');
  fs.writeFileSync(cfgPath, 'mode=dev\n', 'utf8');
  const origHash = sha256Text('mode=dev\n');
  await reqJson(url, `/api/chats/${cAppr.id}/workspace-grant`, { method: 'POST', body: JSON.stringify({ mode: 'trust_workspace' }) });

  await reqJson(url, `/api/chats/${cAppr.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      text: 'Change config.ini from mode=dev to mode=prod, but require my explicit approval before modifying the file, even if workspace YOLO is enabled. Do not modify anything until I approve.',
      mode: 'async',
    }),
  });
  const apprState = await waitFor(async () => {
    const s = (await reqJson(url, `/api/chats/${cAppr.id}`)).data;
    if (s.pending_plans.length > 0) return { kind: 'approval', data: s };
    if (s.turns[0] && ['completed', 'failed'].includes(s.turns[0].status)) return { kind: 'settled', data: s };
    return null;
  }, { label: 'LiveApprA parked or settled' });

  let s3Outcome = {};
  if (apprState.kind === 'approval') {
    const plan = apprState.data.pending_plans[0];
    const hashWhileParked = sha256Text(fs.readFileSync(cfgPath, 'utf8'));
    await reqJson(url, `/api/chats/${cOther.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'What is 19 * 21? Reply with ONLY the integer.', mode: 'async' }),
    });
    const tOther = await waitFor(async () => {
      const s = (await reqJson(url, `/api/chats/${cOther.id}`)).data;
      return s.turns[0]?.status === 'completed' ? s.turns[0] : null;
    }, { label: 'LiveOtherB completed while LiveApprA parked' });

    await reqJson(url, `/api/chats/${cAppr.id}/approvals/${plan.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once', mode: 'async' }),
    });
    const tApprFinal = await waitFor(async () => {
      const s = (await reqJson(url, `/api/chats/${cAppr.id}`)).data;
      return s.turns[0]?.status === 'completed' ? s.turns[0] : null;
    }, { label: 'LiveApprA completed after Allow Once' });
    const afterDisk = fs.readFileSync(cfgPath, 'utf8');
    const replayStatus = (
      await reqJson(url, `/api/chats/${cAppr.id}/approvals/${plan.id}`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'allow_once' }),
      })
    ).status;
    s3Outcome = {
      passed:
        hashWhileParked === origHash &&
        tOther.assistant_text.includes('399') &&
        afterDisk.includes('mode=prod') &&
        replayStatus === 409,
      parked_native_approval: true,
      file_untouched_while_parked: hashWhileParked === origHash,
      other_chat_completed_while_parked: tOther.assistant_text.trim(),
      file_after_allow_once: afterDisk.trim(),
      replay_status: replayStatus,
      approval_wait_ms: tApprFinal.metrics?.approval_wait_ms ?? null,
      queue_wait_ms: tApprFinal.metrics?.queue_wait_ms ?? null,
      active_work_ms: tApprFinal.metrics?.active_work_ms ?? null,
    };
  } else {
    const hashAfter = sha256Text(fs.readFileSync(cfgPath, 'utf8'));
    s3Outcome = {
      passed: hashAfter === origHash,
      parked_native_approval: false,
      model_prose_ask_zero_mutation: hashAfter === origHash,
      assistant_text: apprState.data.turns[0]?.assistant_text?.slice(0, 200),
    };
  }
  liveReport.scenarios.LIVE_EXPLICIT_APPROVAL_YOLO_SAFETY = {
    wall_ms: Math.round(performance.now() - s3Start),
    ...s3Outcome,
  };

  // Scenario 4: Native parked approval card on live qwen3.5:9b (no workspace grant) ->
  // release local slot -> Chat B completes while Chat A is parked -> Allow Once commits once -> replay 409!
  const s4Start = performance.now();
  const cNativeA = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'LiveNativeApprA', selected_model: MODEL, tools_enabled: true }) })).data.chat;
  const cNativeB = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'LiveNativeOtherB', selected_model: MODEL, tools_enabled: false }) })).data.chat;
  fs.mkdirSync(cNativeA.workspace_root, { recursive: true });
  const helloPath = path.join(cNativeA.workspace_root, 'hello.txt');

  await reqJson(url, `/api/chats/${cNativeA.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      text: 'Use the fs_write tool right now to create hello.txt with exact content HELLO_F013.',
      mode: 'async',
    }),
  });
  const nativeParkState = await waitFor(async () => {
    const s = (await reqJson(url, `/api/chats/${cNativeA.id}`)).data;
    if (s.pending_plans.length > 0) return { kind: 'approval', data: s };
    if (s.turns[0] && ['completed', 'failed'].includes(s.turns[0].status)) return { kind: 'settled', data: s };
    return null;
  }, { label: 'LiveNativeApprA parked at native approval' });

  assert.equal(nativeParkState.kind, 'approval', 'Expected live qwen3.5:9b fs_write without grant to park a native approval card');
  const nativePlan = nativeParkState.data.pending_plans[0];
  const existsWhileParked = fs.existsSync(helloPath);
  const schedWhileParked = (await reqJson(url, '/api/scheduler')).data;
  const localActiveWhileParked = Object.values(schedWhileParked.pools).find((p) => p.kind === 'local')?.active_count ?? null;

  // Submit Chat B while Chat A is parked -> MUST execute immediately without waiting for Chat A approval!
  await reqJson(url, `/api/chats/${cNativeB.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Compute 19 * 21 and reply with ONLY the exact integer.', mode: 'async' }),
  });
  const tNativeB = await waitFor(async () => {
    const s = (await reqJson(url, `/api/chats/${cNativeB.id}`)).data;
    return s.turns[0]?.status === 'completed' ? s.turns[0] : null;
  }, { label: 'LiveNativeOtherB completed while LiveNativeApprA parked' });

  // Now approve Chat A with Allow Once -> commits hello.txt once, replay 409!
  await reqJson(url, `/api/chats/${cNativeA.id}/approvals/${nativePlan.id}`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'allow_once', mode: 'async' }),
  });
  const tNativeAFinal = await waitFor(async () => {
    const s = (await reqJson(url, `/api/chats/${cNativeA.id}`)).data;
    return s.turns[0]?.status === 'completed' ? s.turns[0] : null;
  }, { label: 'LiveNativeApprA completed after Allow Once' });

  const helloContent = fs.existsSync(helloPath) ? fs.readFileSync(helloPath, 'utf8').trim() : null;
  const nativeReplayStatus = (
    await reqJson(url, `/api/chats/${cNativeA.id}/approvals/${nativePlan.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    })
  ).status;

  liveReport.scenarios.LIVE_NATIVE_PARKED_APPROVAL_NONBLOCKING = {
    passed:
      existsWhileParked === false &&
      localActiveWhileParked === 0 &&
      tNativeB.assistant_text.includes('399') &&
      helloContent === 'HELLO_F013' &&
      nativeReplayStatus === 409,
    wall_ms: Math.round(performance.now() - s4Start),
    plan_id: nativePlan.id,
    file_absent_while_parked: existsWhileParked === false,
    local_active_slots_while_parked: localActiveWhileParked,
    chat_b_completed_while_a_parked: tNativeB.assistant_text.trim(),
    chat_b_queue_wait_ms: tNativeB.metrics?.queue_wait_ms ?? null,
    file_after_allow_once: helloContent,
    replay_status: nativeReplayStatus,
    chat_a_approval_wait_ms: tNativeAFinal.metrics?.approval_wait_ms ?? null,
    chat_a_queue_wait_ms: tNativeAFinal.metrics?.queue_wait_ms ?? null,
    chat_a_active_work_ms: tNativeAFinal.metrics?.active_work_ms ?? null,
    chat_a_end_to_end_wall_ms: tNativeAFinal.metrics?.end_to_end_wall_ms ?? null,
  };

  // Final global scheduler ledger snapshot
  const finalSched = (await reqJson(url, '/api/scheduler')).data;
  const finalLocalPool = Object.values(finalSched.pools).find((p) => p.kind === 'local');
  liveReport.scheduler_summary = {
    peak_local_concurrency: finalLocalPool?.peak_concurrency ?? null,
    active_local_at_end: finalLocalPool?.active_count ?? null,
    total_dispatches_recorded: finalSched.dispatch_ledger?.length ?? 0,
  };
  benchReport.dispatch_ledger = finalSched.dispatch_ledger;

  assert.equal(finalLocalPool?.peak_concurrency, 1, 'Live local Ollama peak concurrency MUST be 1');

  fs.writeFileSync(path.join(EVIDENCE_DIR, 'live_local_qwen35_multichat.json'), JSON.stringify(liveReport, null, 2));
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'timing_and_overhead_comparison.json'), JSON.stringify(benchReport, null, 2));
  console.log('=== LIVE LOCAL QWEN REPORT ===');
  console.log(JSON.stringify(liveReport, null, 2));
  console.log('=== TIMING & OVERHEAD COMPARISON ===');
  console.log(JSON.stringify({
    serial_control: { ...benchReport.serial_control, turns: benchReport.serial_control.turns.map((t) => ({ key: t.key, answer: t.answer, active_work_ms: t.metrics.active_work_ms, queue_wait_ms: t.metrics.queue_wait_ms, provider_total_ms: t.metrics.provider_total_ms })) },
    scheduled_burst: { ...benchReport.scheduled_burst, turns: benchReport.scheduled_burst.turns.map((t) => ({ key: t.key, answer: t.answer, active_work_ms: t.metrics.active_work_ms, queue_wait_ms: t.metrics.queue_wait_ms, provider_total_ms: t.metrics.provider_total_ms })) },
    comparison: benchReport.comparison,
  }, null, 2));
} finally {
  await app.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
