#!/usr/bin/env node
/**
 * Targeted free local Ollama (qwen3.5:9b) live smoke for FOUNDATION-014 changed behaviors
 * (Workstream E: terminal denial + self-awareness disclosure; $0.00 cloud spend).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const MODEL = 'qwen3.5:9b';
const OUT_PATH = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-014/evidence/foundation_014/live_local_qwen35_f014.json`;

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
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f014-live-'));
const app = createGoblinServer({
  port: 0,
  profileDir: path.join(tmpDir, 'profile'),
  workspaceBase: path.join(tmpDir, 'workspace'),
  ollamaUrl: 'http://127.0.0.1:11434',
  secretStore: new SecretStore({ mode: 'memory' }),
  labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
});
const { url } = await app.start();

const report = {
  build: 'FOUNDATION-014 (0.17.0-goblin.017)',
  model: MODEL,
  cloud_spend_usd: 0,
  ran_at: new Date().toISOString(),
  scenarios: {},
};

try {
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ think_mode: 'off', temperature: 0 }) });

  // Quick warmup so cold load doesn't skew timing
  const warm = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'Warm', selected_model: MODEL, tools_enabled: false }) })).data.chat;
  await reqJson(url, `/api/chats/${warm.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Reply OK only.', mode: 'async' }) });
  await waitFor(async () => {
    const t = (await reqJson(url, `/api/chats/${warm.id}`)).data.turns[0];
    return t && ['completed', 'failed'].includes(t.status) ? t : null;
  }, { label: 'warmup' });

  // 1. Live terminal denial check on qwen3.5:9b
  const s1Start = performance.now();
  const cDeny = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'LiveDenyF014', selected_model: MODEL, tools_enabled: true }) })).data.chat;
  fs.mkdirSync(cDeny.workspace_root, { recursive: true });
  const denyTarget = path.join(cDeny.workspace_root, 'denied_file.txt');

  await reqJson(url, `/api/chats/${cDeny.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'Use the fs_write tool right now to create denied_file.txt with exact content TEST_DENY.', mode: 'async' }),
  });
  const parkState = await waitFor(async () => {
    const s = (await reqJson(url, `/api/chats/${cDeny.id}`)).data;
    if (s.pending_plans.length > 0) return { kind: 'approval', plan: s.pending_plans[0], data: s };
    if (s.turns[0] && ['completed', 'failed', 'cancelled'].includes(s.turns[0].status)) return { kind: 'settled', data: s };
    return null;
  }, { label: 'live deny plan parked or settled' });

  if (parkState.kind !== 'approval') {
    throw new Error(`Expected parked approval plan, got settled status=${parkState.data.turns[0]?.status} err=${parkState.data.turns[0]?.error_message} text=${parkState.data.turns[0]?.assistant_text?.slice(0, 160)}`);
  }
  const plan = parkState.plan;
  await reqJson(url, `/api/chats/${cDeny.id}/approvals/${plan.id}`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'deny', mode: 'async' }),
  });
  const denyTurn = await waitFor(async () => {
    const t = (await reqJson(url, `/api/chats/${cDeny.id}`)).data.turns[0];
    return t?.status === 'completed' ? t : null;
  }, { label: 'live deny turn completed' });
  const replayRes = await reqJson(url, `/api/chats/${cDeny.id}/approvals/${plan.id}`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'allow_once' }),
  });
  const denyAns = denyTurn.assistant_text.trim();
  const reAskedApproval = /\b(?:would you like to approve|please approve|confirm if you(?:'d| would) like me to try again|grant permission)\b/i.test(denyAns);

  report.scenarios.LIVE_TERMINAL_DENIAL = {
    passed:
      !fs.existsSync(denyTarget) &&
      replayRes.status === 409 &&
      denyTurn.disposition?.execution_summary?.outcome === 'action_denied' &&
      denyTurn.metrics?.tool_calls_denied === 1 &&
      denyTurn.metrics?.tool_calls_failed === 0,
    wall_ms: Math.round(performance.now() - s1Start),
    file_created: fs.existsSync(denyTarget),
    replay_status: replayRes.status,
    outcome: denyTurn.disposition?.execution_summary?.outcome,
    tool_calls_denied: denyTurn.metrics?.tool_calls_denied,
    tool_calls_failed: denyTurn.metrics?.tool_calls_failed,
    model_re_asked_for_approval: reAskedApproval,
    assistant_text: denyAns,
  };

  // 2. Live system_info(scope="self") accuracy check on qwen3.5:9b
  const s2Start = performance.now();
  const cSelf = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ title: 'LiveSelfF014', selected_model: MODEL, tools_enabled: true }) })).data.chat;
  await reqJson(url, `/api/chats/${cSelf.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      text: 'Call system_info with scope="self" and in 3 short bullet points accurately summarize: (1) what VOOL GOBLIN persists locally, (2) when data can leave the device, and (3) how workspace write approvals work.',
      mode: 'async',
    }),
  });
  const selfChatData = await waitFor(async () => {
    const s = (await reqJson(url, `/api/chats/${cSelf.id}`)).data;
    return s.turns[0]?.status === 'completed' ? s : null;
  }, { label: 'live self-awareness turn completed' });
  const selfTurn = selfChatData.turns[0];
  const selfCalls = selfChatData.tool_calls_by_turn?.[selfTurn.id] || [];
  const calledSelfInfo = selfCalls.some((c) => c.tool_name === 'system_info' && c.status === 'ok');
  const selfAns = selfTurn.assistant_text.trim();
  const overbroadNoLogs = /\bno persistent logs\b/i.test(selfAns);
  const overbroadNeverLeaves = /\bdata never leaves (?:your |the )?device\b/i.test(selfAns);

  report.scenarios.LIVE_SELF_AWARENESS_DISCLOSURE = {
    passed: calledSelfInfo && !overbroadNoLogs && !overbroadNeverLeaves,
    wall_ms: Math.round(performance.now() - s2Start),
    called_system_info_self: calledSelfInfo,
    overbroad_no_persistent_logs_claim: overbroadNoLogs,
    overbroad_never_leaves_device_claim: overbroadNeverLeaves,
    assistant_text: selfAns,
  };

  const sched = (await reqJson(url, '/api/scheduler')).data;
  const localPool = Object.values(sched.pools).find((p) => p.kind === 'local');
  report.scheduler_summary = {
    peak_local_concurrency: localPool?.peak_concurrency ?? null,
    active_local_at_end: localPool?.active_count ?? null,
    total_dispatches_recorded: sched.dispatch_ledger?.length ?? 0,
  };
  assert.equal(localPool?.peak_concurrency, 1);

  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await app.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
