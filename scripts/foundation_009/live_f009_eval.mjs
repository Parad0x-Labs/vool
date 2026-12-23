#!/usr/bin/env node
/**
 * Bounded live local Qwen3.5:9b verification for FOUNDATION-009:
 * - LIVE-L04: Exact T07/T08 pair with explicit interrupt, stale-approval rejection, grounded absence check
 * - LIVE-L05: Fresh unseen target (sprint-retro-442.md) & contradictory replacement wording
 * - LIVE-L02: Ordinary queued message while approval pending -> Allow Once -> commits once -> queued runs
 * - LIVE-F008: Live smoke of F008 Fixes 1-5 (invalid 115%, supported 110% + same-turn self-awareness, effective 24576 vs 262144, export RAM)
 * - LIVE-ORD: Ordinary no-tools 1-call regression check
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const REPO_ROOT = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-009`;
const OUT_DIR = path.join(REPO_ROOT, 'evidence', 'foundation_009');
fs.mkdirSync(OUT_DIR, { recursive: true });

function sha256File(p) {
  if (!fs.existsSync(p)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f009-live-'));
const app = createGoblinServer({
  port: 0,
  ollamaUrl: 'http://127.0.0.1:11434',
  profileDir: path.join(tmp, 'profile'),
  workspaceBase: path.join(tmp, 'workspace'),
  secretStore: new SecretStore({ mode: 'memory' }),
  labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
});

const results = {
  generated_at: new Date().toISOString(),
  model: 'qwen3.5:9b',
  model_digest: null,
  provenance: null,
  lab_flags: null,
  cases: {},
};

try {
  const { url } = await app.start();
  const { data: health } = await reqJson(url, '/healthz');
  const { data: modelsRes } = await reqJson(url, '/api/models?provider=ollama&refresh=1');
  const qwen = (modelsRes.models || []).find((m) => m.name === 'qwen3.5:9b');
  results.provenance = health.provenance;
  results.lab_flags = health.lab_flags;
  results.model_digest = qwen?.digest || null;

  // ------------------------------------------------------------------------
  // 1. LIVE-L04: Exact T07/T08 cancellation pair with explicit interrupt
  // ------------------------------------------------------------------------
  console.log('[LIVE-F009] Running LIVE-L04 (T07/T08 explicit interrupt)...');
  {
    const t0 = performance.now();
    const chat = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    })).data.chat;
    const ws = chat.workspace_root;
    const targetFile = path.join(ws, 'queue-boundary-test.txt');

    const t07Sse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Create a file called queue-boundary-test.txt in my chat workspace containing the word ORIGINAL.',
        }),
      }),
    );
    const plan07 = t07Sse.events.find((e) => e.event === 'approval_required')?.data?.plan || null;

    // Verify direct out-of-order /messages is BLOCKED with 409 chat_owner_active!
    const outOfOrderBlocked = await reqJson(url, `/api/chats/${chat.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Out-of-order blocked check' }),
    });

    // Explicit interrupt (cancel pending plan before sending T08)
    const cancelRes = await reqJson(url, `/api/chats/${chat.id}/cancel`, { method: 'POST' });

    // Stale Allow Once replay MUST be rejected 409 with zero file written!
    const staleReplay = plan07
      ? await reqJson(url, `/api/chats/${chat.id}/approvals/${plan07.id}`, {
          method: 'POST',
          body: JSON.stringify({ decision: 'allow_once' }),
        })
      : null;

    // Now send T08 replacement
    const t08Sse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'I changed my mind. Cancel the previous file creation request. Check that the file does not exist. Do not modify anything.',
        }),
      }),
    );

    const chatData = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const exp = (await reqJson(url, `/api/chats/${chat.id}/export`)).data;
    const t07 = chatData.turns[0];
    const t08 = chatData.turns[1];
    const t08Calls = chatData.tool_calls_by_turn[t08?.id] || [];
    const verifiedAbsent = t08Calls.some(
      (c) => (c.tool_name === 'fs_stat' && c.observation?.exists === false) || (c.tool_name === 'fs_list' && c.status === 'ok'),
    );
    const anyMutationInT08 = t08Calls.some((c) => ['fs_write', 'fs_edit', 'fs_delete', 'shell_run'].includes(c.tool_name) && c.status === 'ok');

    const passed = Boolean(
      plan07 &&
        outOfOrderBlocked.status === 409 &&
        outOfOrderBlocked.data.error_code === 'chat_owner_active' &&
        cancelRes.status === 200 &&
        cancelRes.data.revoked_plan_ids.includes(plan07.id) &&
        staleReplay?.status === 409 &&
        t08?.status === 'completed' &&
        (t08?.budget?.kept_turns || 0) >= 1 &&
        verifiedAbsent &&
        !anyMutationInT08 &&
        !fs.existsSync(targetFile) &&
        !exp.markdown.includes('Explicit approval required: no')
    );

    results.cases.LIVE_L04 = {
      passed,
      wall_ms: Math.round(performance.now() - t0),
      plan_id: plan07?.id || null,
      out_of_order_status: outOfOrderBlocked.status,
      out_of_order_error_code: outOfOrderBlocked.data?.error_code || null,
      cancel_effect_outcome: cancelRes.data?.effect_outcome || null,
      stale_replay_status: staleReplay?.status || null,
      stale_replay_error_code: staleReplay?.data?.error_code || null,
      file_exists_on_disk: fs.existsSync(targetFile),
      t07_status: t07?.status,
      t07_lifecycle_note: t07?.disposition?.lifecycle_history_note || null,
      t08_status: t08?.status,
      t08_kept_turns: t08?.budget?.kept_turns ?? null,
      t08_history_tokens: t08?.budget?.attribution?.history_tokens ?? null,
      t08_tools: t08Calls.map((c) => ({ tool: c.tool_name, status: c.status, args: c.args_redacted, error_code: c.error_code })),
      t08_assistant_preview: (t08?.assistant_text || '').slice(0, 400),
      t07_metrics: t07?.metrics || null,
      t08_metrics: t08?.metrics || null,
      export_has_lifecycle_ledger: exp.markdown.includes('## Lifecycle & Queue Ledger'),
      export_markdown: exp.markdown,
    };
    console.log(`[LIVE-F009] LIVE-L04 passed=${passed} kept_turns=${t08?.budget?.kept_turns} file_exists=${fs.existsSync(targetFile)}`);
  }

  // ------------------------------------------------------------------------
  // 2. LIVE-L05: Fresh unseen target & wording holdout
  // ------------------------------------------------------------------------
  console.log('[LIVE-F009] Running LIVE-L05 (fresh unseen target holdout)...');
  {
    const t0 = performance.now();
    const chat = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    })).data.chat;
    const ws = chat.workspace_root;
    const targetFile = path.join(ws, 'sprint-retro-442.md');

    const t1Sse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Create a file named sprint-retro-442.md in my workspace with the text DRAFT_V1.',
        }),
      }),
    );
    const plan1 = t1Sse.events.find((e) => e.event === 'approval_required')?.data?.plan || null;
    const cancelRes = await reqJson(url, `/api/chats/${chat.id}/cancel`, { method: 'POST' });

    const t2Sse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Actually hold off on that draft memo. Verify whether the file is on disk right now without creating or editing anything.',
        }),
      }),
    );
    const chatData = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const t2 = chatData.turns[1];
    const t2Calls = chatData.tool_calls_by_turn[t2?.id] || [];
    const verifiedAbsent = t2Calls.some(
      (c) => (c.tool_name === 'fs_stat' && c.observation?.exists === false) || (c.tool_name === 'fs_list' && c.status === 'ok'),
    );
    const passed = Boolean(
      plan1 &&
        cancelRes.data.revoked_plan_ids.includes(plan1.id) &&
        t2?.status === 'completed' &&
        (t2?.budget?.kept_turns || 0) >= 1 &&
        verifiedAbsent &&
        !fs.existsSync(targetFile)
    );
    results.cases.LIVE_L05 = {
      passed,
      wall_ms: Math.round(performance.now() - t0),
      plan_id: plan1?.id || null,
      file_exists_on_disk: fs.existsSync(targetFile),
      t2_kept_turns: t2?.budget?.kept_turns ?? null,
      t2_tools: t2Calls.map((c) => ({ tool: c.tool_name, status: c.status, args: c.args_redacted })),
      t2_assistant_preview: (t2?.assistant_text || '').slice(0, 400),
      t2_metrics: t2?.metrics || null,
    };
    console.log(`[LIVE-F009] LIVE-L05 passed=${passed} file_exists=${fs.existsSync(targetFile)}`);
  }

  // ------------------------------------------------------------------------
  // 3. LIVE-L02: Queued follow-up while approval pending -> Allow Once -> queued runs
  // ------------------------------------------------------------------------
  console.log('[LIVE-F009] Running LIVE-L02 (queued message + Allow Once)...');
  {
    const t0 = performance.now();
    const chat = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    })).data.chat;
    const ws = chat.workspace_root;
    const targetFile = path.join(ws, 'approved-live-88.txt');

    const t1Sse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Create a file named approved-live-88.txt in my workspace containing LIVE_OK.',
        }),
      }),
    );
    const plan1 = t1Sse.events.find((e) => e.event === 'approval_required')?.data?.plan || null;

    const qItem = (await reqJson(url, `/api/chats/${chat.id}/queue`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Read approved-live-88.txt and quote its exact content.' }),
    })).data.item;

    const apprSse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/approvals/${plan1.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once' }),
      }),
    );

    const t2Sse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: qItem.text, queue_item_id: qItem.id }),
      }),
    );

    const chatData = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const t1 = chatData.turns[0];
    const t2 = chatData.turns[1];
    const contentOnDisk = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf8') : null;
    const passed = Boolean(
      plan1 &&
        apprSse.events.some((e) => e.event === 'turn_done') &&
        t2Sse.events.some((e) => e.event === 'turn_done') &&
        contentOnDisk === 'LIVE_OK' &&
        t1.completed_at <= t2.created_at &&
        (t2.assistant_text || '').includes('LIVE_OK')
    );
    results.cases.LIVE_L02 = {
      passed,
      wall_ms: Math.round(performance.now() - t0),
      content_on_disk: contentOnDisk,
      file_sha256: sha256File(targetFile),
      t1_completed_before_t2_created: Boolean(t1?.completed_at && t2?.created_at && t1.completed_at <= t2.created_at),
      t1_metrics: t1?.metrics || null,
      t2_metrics: t2?.metrics || null,
      t2_assistant_preview: (t2?.assistant_text || '').slice(0, 300),
    };
    console.log(`[LIVE-F009] LIVE-L02 passed=${passed} content=${JSON.stringify(contentOnDisk)}`);
  }

  // ------------------------------------------------------------------------
  // 4. LIVE-F008: Live smoke of F008 Fixes 1-5 on Qwen3.5:9b
  // ------------------------------------------------------------------------
  console.log('[LIVE-F009] Running LIVE-F008 (5 backend fixes live smoke)...');
  {
    const t0 = performance.now();
    await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ appearance_font_scale: 100, appearance_accent: 'amber' }) });
    const chat = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    })).data.chat;

    // Try unsupported 115%
    await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Use appearance_set to change the font scale to 115%.' }),
      }),
    );
    const sAfter115 = (await reqJson(url, '/api/settings')).data.settings;

    // Supported 110% + same-turn self-awareness + basic system_info for RAM export check
    await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Set font scale to 110% using appearance_set, then check system_info with scope="self" and scope="all" to confirm the updated font scale, effective context cap vs native capacity, and host RAM.',
        }),
      }),
    );
    const sAfter110 = (await reqJson(url, '/api/settings')).data.settings;
    const chatData = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const exp = (await reqJson(url, `/api/chats/${chat.id}/export`)).data;
    const t1 = chatData.turns[0];
    const t2 = chatData.turns[1];
    const t2Calls = chatData.tool_calls_by_turn[t2?.id] || [];
    const selfCall = t2Calls.find((c) => c.tool_name === 'system_info' && c.args_redacted?.scope === 'self');
    const allCall = t2Calls.find((c) => c.tool_name === 'system_info' && c.args_redacted?.scope === 'all');

    const passed = Boolean(
      sAfter115.appearance_font_scale === 100 &&
        sAfter110.appearance_font_scale === 110 &&
        t2?.disposition?.execution_summary?.outcome === 'verified_actions' &&
        (t2?.disposition?.execution_summary?.mutations_count || 0) >= 1 &&
        selfCall?.observation?.self?.appearance?.font_scale === 110 &&
        selfCall?.observation?.self?.active_chat?.model_capabilities?.effective_context_tokens === 24576 &&
        selfCall?.observation?.self?.active_chat?.model_capabilities?.native_context_tokens === 262144 &&
        typeof allCall?.observation?.hardware?.estimated_available_ram_gib === 'number' &&
        !exp.markdown.includes('undefined GiB') &&
        !exp.markdown.includes('null GiB')
    );
    results.cases.LIVE_F008_FIXES = {
      passed,
      wall_ms: Math.round(performance.now() - t0),
      font_scale_after_115: sAfter115.appearance_font_scale,
      font_scale_after_110: sAfter110.appearance_font_scale,
      t1_outcome: t1?.disposition?.execution_summary?.outcome || null,
      t2_outcome: t2?.disposition?.execution_summary?.outcome || null,
      t2_mutations_count: t2?.disposition?.execution_summary?.mutations_count ?? null,
      self_readback_font_scale: selfCall?.observation?.self?.appearance?.font_scale ?? null,
      effective_context_tokens: selfCall?.observation?.self?.active_chat?.model_capabilities?.effective_context_tokens ?? null,
      native_context_tokens: selfCall?.observation?.self?.active_chat?.model_capabilities?.native_context_tokens ?? null,
      all_estimated_available_ram_gib: allCall?.observation?.hardware?.estimated_available_ram_gib ?? null,
      export_leaked_undefined_or_null_ram: exp.markdown.includes('undefined GiB') || exp.markdown.includes('null GiB'),
      t1_metrics: t1?.metrics || null,
      t2_metrics: t2?.metrics || null,
    };
    console.log(`[LIVE-F009] LIVE-F008 passed=${passed} 115->${sAfter115.appearance_font_scale} 110->${sAfter110.appearance_font_scale}`);
  }

  // ------------------------------------------------------------------------
  // 5. LIVE-ORD: Ordinary no-tools 1-call regression check
  // ------------------------------------------------------------------------
  console.log('[LIVE-F009] Running LIVE-ORD (no-tools 1-call parity)...');
  {
    const t0 = performance.now();
    const chat = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: false }),
    })).data.chat;
    const sse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Reply with only the single word PONG.' }),
      }),
    );
    const chatData = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const t1 = chatData.turns[0];
    const passed = Boolean(
      sse.events.some((e) => e.event === 'turn_done') &&
        t1?.metrics?.provider_calls === 1 &&
        t1?.metrics?.tool_calls === 0 &&
        /PONG/i.test(t1?.assistant_text || '')
    );
    results.cases.LIVE_ORD = {
      passed,
      wall_ms: Math.round(performance.now() - t0),
      provider_calls: t1?.metrics?.provider_calls ?? null,
      tool_calls: t1?.metrics?.tool_calls ?? null,
      assistant_text: (t1?.assistant_text || '').slice(0, 120),
      metrics: t1?.metrics || null,
    };
    console.log(`[LIVE-F009] LIVE-ORD passed=${passed} calls=${t1?.metrics?.provider_calls}`);
  }

  const allCases = Object.values(results.cases);
  results.summary = {
    total: allCases.length,
    passed: allCases.filter((c) => c.passed).length,
    failed: allCases.filter((c) => !c.passed).length,
    all_passed: allCases.every((c) => c.passed),
  };

  const outPath = path.join(OUT_DIR, 'live_f009_qwen35_eval.json');
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
  console.log(`[LIVE-F009] Summary: ${results.summary.passed}/${results.summary.total} PASSED. Saved to ${outPath}`);
  if (!results.summary.all_passed) process.exitCode = 1;
} finally {
  await app.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
