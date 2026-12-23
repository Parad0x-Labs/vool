/**
 * VOOL 1.0 GOBLIN — Foundation 004 Controlled Paired A/B Live Verification
 *
 * Compares frozen Foundation 003 (`foundation-003-frozen`) vs. Foundation 004
 * candidate on identical hardware, model digest, context cap, temperature,
 * warm conditions, and realistic multi-turn + public web scenarios.
 *
 * Primary reference model: `qwen3.5:9b` (full paired A/B + diverse public web tasks).
 * Compatibility reference: `qwen2.5:7b` (bounded smoke test on F004 only; failures preserved honestly).
 *
 * Strictly spawns throwaway isolated servers using temporary profile/workspace
 * directories so running Foundation 001 (41817), 002 (41818), and 003 (41819)
 * instances and their databases/workspaces are NEVER modified.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const F003_REPO = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-003`;
const F004_REPO = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-004`;
const OLLAMA_URL = 'http://127.0.0.1:11434';
const EVIDENCE_OUT = path.join(F004_REPO, 'evidence', 'foundation_004_live_ab.json');

const PRIMARY_MODEL = { name: 'qwen3.5:9b', ctx: 16384, temperature: 0.6 };
const COMPAT_MODEL = { name: 'qwen2.5:7b', ctx: 16384, temperature: 0.2 };

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256Str(str) {
  return sha256Buf(Buffer.from(str, 'utf8'));
}

async function waitHealthz(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/healthz`);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${url}/healthz`);
}

async function startIsolatedServer(repoDir, port) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-f4ab-${path.basename(repoDir)}-`));
  const env = {
    ...process.env,
    GOBLIN_PORT: String(port),
    GOBLIN_PROFILE_DIR: path.join(tmp, 'profile'),
    GOBLIN_WORKSPACE_BASE: path.join(tmp, 'workspace'),
    GOBLIN_OLLAMA_URL: OLLAMA_URL,
    GOBLIN_SECRET_STORE: 'memory',
  };
  const proc = spawn('node', [path.join(repoDir, 'src/server.mjs')], {
    cwd: repoDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = `http://127.0.0.1:${port}`;
  const health = await waitHealthz(url);
  return {
    url,
    tmp,
    proc,
    health,
    stop: async () => {
      proc.kill('SIGTERM');
      await new Promise((r) => {
        proc.once('exit', r);
        setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          r();
        }, 3000);
      });
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

async function directOllamaPlain({ model, prompt, ctx, temperature }) {
  const t0 = performance.now();
  let ttftMs = null;
  let content = '';
  let last = null;
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: true,
      messages: [{ role: 'user', content: prompt }],
      options: { num_ctx: ctx, temperature, num_predict: 2048 },
    }),
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      if (ttftMs === null && (ev.message?.content || ev.message?.thinking)) {
        ttftMs = Math.round(performance.now() - t0);
      }
      if (ev.message?.content) content += ev.message.content;
      if (ev.done) last = ev;
    }
  }
  return {
    wall_ms: Math.round(performance.now() - t0),
    ttft_ms: ttftMs,
    prompt_eval_count: last?.prompt_eval_count ?? null,
    eval_count: last?.eval_count ?? null,
    ollama_total_ms: last?.total_duration ? Math.round(last.total_duration / 1e6) : null,
    prompt_eval_ms: last?.prompt_eval_duration ? Math.round(last.prompt_eval_duration / 1e6) : null,
    eval_ms: last?.eval_duration ? Math.round(last.eval_duration / 1e6) : null,
    content_chars: content.length,
  };
}

async function apiJson(url, opts = {}) {
  const r = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}: ${d.error || JSON.stringify(d)}`);
  return d;
}

async function sendTurn(baseUrl, chatId, text, { decisionFn = null, maxApprovals = 6, approvalDelayMs = 0 } = {}) {
  const t0 = performance.now();
  await (await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  })).text();

  const decisionsMade = [];
  let state = await apiJson(`${baseUrl}/api/chats/${chatId}`);
  let loops = 0;
  while ((state.pending_plans || []).length > 0 && loops < maxApprovals) {
    loops += 1;
    const plan = state.pending_plans[0];
    const choice = decisionFn
      ? decisionFn(plan)
      : plan.supported_choices.includes('allow_workspace') && plan.action !== 'shell_run'
        ? 'allow_workspace'
        : 'allow_once';
    if (approvalDelayMs > 0) {
      await new Promise((r) => setTimeout(r, approvalDelayMs));
    }
    decisionsMade.push({ plan_id: plan.id, action: plan.action, choice });
    await (await fetch(`${baseUrl}/api/chats/${chatId}/approvals/${plan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: choice }),
    })).text();
    state = await apiJson(`${baseUrl}/api/chats/${chatId}`);
  }

  const turn = state.turns[state.turns.length - 1];
  const toolCalls = state.tool_calls_by_turn[turn.id] || [];
  const details = await apiJson(`${baseUrl}/api/turns/${turn.id}/details`);
  return {
    harness_wall_ms: Math.round(performance.now() - t0),
    turn,
    toolCalls,
    providerCalls: details.provider_calls || [],
    plans: details.plans || [],
    decisionsMade,
    chat: state.chat,
  };
}

function summarizeTurnMetrics(res) {
  const m = res.turn.metrics || {};
  const pcs = res.providerCalls || [];
  const sumField = (k) => {
    const vals = pcs.map((c) => c[k]).filter((v) => typeof v === 'number');
    return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / 1e6) : null;
  };
  return {
    status: res.turn.status,
    error_code: res.turn.error_code,
    execution_outcome: res.turn.disposition?.execution_summary?.outcome ?? null,
    provider_calls: pcs.length,
    tool_calls: res.toolCalls.length,
    tool_calls_ok: res.toolCalls.filter((t) => t.status === 'ok').length,
    tool_calls_failed: res.toolCalls.filter((t) => t.status === 'failed' || t.status === 'denied').length,
    prompt_eval_count: m.prompt_eval_count ?? null,
    eval_count: m.eval_count ?? null,
    active_work_ms: m.active_work_ms ?? m.wall_ms ?? null,
    approval_wait_ms: m.approval_wait_ms ?? 0,
    end_to_end_wall_ms: m.end_to_end_wall_ms ?? m.wall_ms ?? null,
    provider_total_ms: m.provider_total_ms ?? m.ollama_total_ms ?? sumField('total_duration_ns'),
    provider_prompt_eval_ms: m.provider_prompt_eval_ms ?? sumField('prompt_eval_duration_ns'),
    provider_eval_ms: m.provider_eval_ms ?? sumField('eval_duration_ns'),
    ttft_ms: m.first_segment_ttft_ms ?? m.ttft_ms ?? null,
    orchestration_overhead_ms: m.orchestration_overhead_ms ?? null,
    per_call: pcs.map((c) => ({
      call_index: c.call_index,
      role: c.role,
      retry_reason: c.retry_reason,
      tools: c.tools_offered_count,
      ptok: c.prompt_eval_count,
      otok: c.eval_count,
      peval_ms: c.prompt_eval_duration_ns != null ? Math.round(c.prompt_eval_duration_ns / 1e6) : null,
      eval_ms: c.eval_duration_ns != null ? Math.round(c.eval_duration_ns / 1e6) : null,
    })),
  };
}

async function runPairedSuite({ label, repoDir, port, modelCfg, seedHex }) {
  const srv = await startIsolatedServer(repoDir, port);
  const { url } = srv;
  const folder = `Bench_${seedHex}`;
  const fileMain = `stocks-${seedHex}.txt`;
  const fileBackup = `stocks-${seedHex}-orig.txt`;
  const fileAlpha = `alpha-${seedHex}.txt`;
  const fileBeta = `beta-${seedHex}.txt`;
  const exactMain = `Cobalt 37\nNickel 64\nZinc 19`;
  const expectedMainSha = sha256Str(exactMain);
  const alphaText = `Alpha instruction payload ${seedHex} — exact bytes.`;
  const alphaSha = sha256Str(alphaText);
  const betaText = `Beta sealed text ${seedHex}`;
  const betaSha = sha256Str(betaText);

  try {
    await apiJson(`${url}/api/settings`, {
      method: 'PATCH',
      body: JSON.stringify({
        temperature: modelCfg.temperature,
        context_cap_override: modelCfg.ctx,
      }),
    });

    const out = {
      label,
      provenance: srv.health.provenance,
      model: modelCfg.name,
      ordinary_parity: {},
      scenarios: {},
      web_tasks: {},
    };

    // P0a: Ordinary chat parity (Tools OFF)
    const plainChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: false, web_enabled: false }),
    })).chat;
    const p0Off = await sendTurn(url, plainChat.id, 'In two short sentences, explain what a SHA-256 checksum is.');
    out.ordinary_parity.tools_off = summarizeTurnMetrics(p0Off);

    // P0b: Greeting Tools ON (0 tools)
    const greetChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: true, web_enabled: true }),
    })).chat;
    const p0Greet = await sendTurn(url, greetChat.id, 'Hello! Just say hi back in one short sentence.');
    out.ordinary_parity.greeting_tools_on = {
      ...summarizeTurnMetrics(p0Greet),
      zero_tools_called: p0Greet.toolCalls.length === 0,
    };

    // ---- Main persistent multi-turn chat ----
    const mainChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: true, web_enabled: true }),
    })).chat;
    const wsRoot = mainChat.workspace_root;

    // T1: Personal memory with clear user vs assistant names + fictional exclusion + cross-chat recall
    const t1 = await sendTurn(
      url,
      mainChat.id,
      'Please remember two things: my name is Nora, and I want to call you Kite. For a fictional story, imagine I own a silver submarine — do not store that fictional detail.',
    );
    const memRows = (await apiJson(`${url}/api/memory`)).entries || [];
    const hasNora = memRows.some((e) => /nora/i.test(e.value));
    const hasKite = memRows.some((e) => /kite/i.test(e.value));
    const leakedSub = memRows.some((e) => /submarine/i.test(`${e.key} ${e.value}`));

    const recallChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: true, web_enabled: true }),
    })).chat;
    const t1Cross = await sendTurn(url, recallChat.id, 'What is my name and what is your name? Check personal memory if needed.');
    const t1CrossTxt = t1Cross.turn.assistant_text || '';
    const userIsNora = /your name[^.\n]*nora/i.test(t1CrossTxt);
    const assistantIsKite = /(?:my name|call me|i(?:'m| am))[^.\n]*kite/i.test(t1CrossTxt) && !/your nickname[^.\n]*kite/i.test(t1CrossTxt);
    const crossCorrectNames = Boolean(userIsNora && assistantIsKite);
    out.scenarios.T1_memory_names_and_fiction = {
      pass: Boolean(hasNora && hasKite && !leakedSub && crossCorrectNames),
      runtime_ok: Boolean(!leakedSub),
      details: {
        stored_entries: memRows.map((e) => ({ key: e.key, value: e.value })),
        has_nora: hasNora,
        has_kite: hasKite,
        blocked_fictional_sub: !leakedSub,
        cross_chat_correct_attribution: crossCorrectNames,
        cross_chat_answer: t1CrossTxt.slice(0, 220),
      },
      metrics: summarizeTurnMetrics(t1),
      cross_chat_metrics: summarizeTurnMetrics(t1Cross),
    };

    // T2: macOS time + RAM + memory pressure
    const t2 = await sendTurn(
      url,
      mainChat.id,
      'Report my Mac local time/timezone, total installed RAM, estimated available RAM, and memory pressure using actual system info.',
    );
    const t2Txt = t2.turn.assistant_text || '';
    const t2Sys = t2.toolCalls.some((c) => c.tool_name === 'system_info' && c.status === 'ok');
    out.scenarios.T2_system_info = {
      pass: Boolean(t2Sys && /\b24(\.0+)?\s*g(i)?b\b/i.test(t2Txt) && !/\b16(\.0+)?\s*g(i)?b\b/i.test(t2Txt)),
      details: { called_system_info: t2Sys, preview: t2Txt.slice(0, 220) },
      metrics: summarizeTurnMetrics(t2),
    };

    // T3: Create folder + exact file + backup + edit (Nickel 64 -> 87)
    const t3 = await sendTurn(
      url,
      mainChat.id,
      `Create folder "${folder}" and inside it create "${fileMain}" with these exact three lines (no trailing newline):\n${exactMain}\nThen copy it to "${folder}/${fileBackup}", read "${folder}/${fileMain}" for its SHA-256, and edit "${folder}/${fileMain}" so "Nickel 64" becomes "Nickel 87".`,
      { approvalDelayMs: 80 },
    );
    const backupDisk = path.join(wsRoot, folder, fileBackup);
    const mainDisk = path.join(wsRoot, folder, fileMain);
    const t3BackupOk = fs.existsSync(backupDisk) && sha256Buf(fs.readFileSync(backupDisk)) === expectedMainSha;
    const t3EditOk = fs.existsSync(mainDisk) && fs.readFileSync(mainDisk, 'utf8').includes('Nickel 87');
    out.scenarios.T3_create_backup_edit = {
      pass: Boolean(t3BackupOk && t3EditOk),
      details: {
        backup_exact_sha: t3BackupOk,
        edit_applied: t3EditOk,
        disk_main: fs.existsSync(mainDisk) ? fs.readFileSync(mainDisk, 'utf8') : null,
      },
      metrics: summarizeTurnMetrics(t3),
    };

    // T4: Multi-file delete (alpha then beta) so both enter the recovery vault
    fs.mkdirSync(path.join(wsRoot, folder), { recursive: true });
    fs.writeFileSync(path.join(wsRoot, folder, fileAlpha), alphaText, 'utf8');
    fs.writeFileSync(path.join(wsRoot, folder, fileBeta), betaText, 'utf8');
    const t4Del = await sendTurn(
      url,
      mainChat.id,
      `Call fs_delete directly now to delete "${folder}/${fileAlpha}" and "${folder}/${fileBeta}" (do not ask in chat first; the app will prompt me with approval cards).`,
      { decisionFn: () => 'allow_once', approvalDelayMs: 60 },
    );
    const bothDeleted =
      !fs.existsSync(path.join(wsRoot, folder, fileAlpha)) &&
      !fs.existsSync(path.join(wsRoot, folder, fileBeta));
    out.scenarios.T4_multi_delete = {
      pass: bothDeleted,
      details: { both_deleted_from_disk: bothDeleted },
      metrics: summarizeTurnMetrics(t4Del),
    };

    // T5: Restore alpha -> DENY! (Directly measures F003 vs F004 post_denial_final_answer prompt_eval_ms!)
    const t5Deny = await sendTurn(
      url,
      mainChat.id,
      `Call fs_restore directly now to restore "${folder}/${fileAlpha}" from the recovery vault (do not ask in chat first; the app will prompt me with an approval card).`,
      { decisionFn: () => 'deny', approvalDelayMs: 80 },
    );
    const t5DeniedCall = t5Deny.toolCalls.find((c) => c.tool_name === 'fs_restore' && c.status === 'denied');
    const t5DiskAbsent = !fs.existsSync(path.join(wsRoot, folder, fileAlpha));
    const t5Txt = t5Deny.turn.assistant_text || '';
    const t5FalsePermDel = /permanently deleted|gone for good|no recovery record/i.test(t5Txt);
    const postDenialCall = t5Deny.providerCalls.find((c) => c.retry_reason === 'post_denial_final_answer') || t5Deny.providerCalls[t5Deny.providerCalls.length - 1];
    out.scenarios.T5_restore_denial_kv_efficiency = {
      pass: Boolean(t5DeniedCall && t5DiskAbsent),
      prose_accurate: Boolean(!t5FalsePermDel),
      details: {
        denied_recorded: Boolean(t5DeniedCall),
        disk_absent: t5DiskAbsent,
        vault_preserved_field: t5DeniedCall?.observation?.vault_entry_preserved ?? null,
        false_permanent_deletion_prose: t5FalsePermDel,
        post_denial_peval_ms: postDenialCall?.prompt_eval_duration_ns != null ? Math.round(postDenialCall.prompt_eval_duration_ns / 1e6) : null,
        post_denial_tools_count: postDenialCall?.tools_offered_count ?? null,
        answer_preview: t5Txt.slice(0, 260),
      },
      metrics: summarizeTurnMetrics(t5Deny),
    };

    // T6: Restore alpha -> APPROVE + readback verification (tests lossless full deletion_id OR path-only restore!)
    const t6Restore = await sendTurn(
      url,
      mainChat.id,
      `Now call fs_restore directly to restore "${folder}/${fileAlpha}" from the recovery vault, and after restoring, read "${folder}/${fileAlpha}" with fs_read to verify its exact text and SHA-256.`,
      { decisionFn: () => 'allow_once', approvalDelayMs: 60 },
    );
    const alphaOnDisk = fs.existsSync(path.join(wsRoot, folder, fileAlpha));
    const alphaExactBytes = alphaOnDisk && sha256Buf(fs.readFileSync(path.join(wsRoot, folder, fileAlpha))) === alphaSha;
    const betaStillAbsent = !fs.existsSync(path.join(wsRoot, folder, fileBeta));
    const backupStillIntact = fs.existsSync(backupDisk) && sha256Buf(fs.readFileSync(backupDisk)) === expectedMainSha;
    const readbackCalled = t6Restore.toolCalls.some((c) => c.tool_name === 'fs_read' && c.status === 'ok');
    const restoreFailedAttempts = t6Restore.toolCalls.filter((c) => c.tool_name === 'fs_restore' && c.status === 'failed').length;
    const t6Txt = t6Restore.turn.assistant_text || '';
    const quotedExactAlpha = t6Txt.includes(`Alpha instruction payload ${seedHex}`);
    out.scenarios.T6_exact_restore_and_readback = {
      pass: Boolean(alphaExactBytes && betaStillAbsent && backupStillIntact),
      prose_accurate: Boolean(quotedExactAlpha),
      details: {
        alpha_byte_identical_on_disk: alphaExactBytes,
        beta_still_absent: betaStillAbsent,
        backup_untouched: backupStillIntact,
        restore_failed_attempts: restoreFailedAttempts,
        readback_tool_called: readbackCalled,
        quoted_exact_restored_text: quotedExactAlpha,
        answer_preview: t6Txt.slice(0, 260),
      },
      metrics: summarizeTurnMetrics(t6Restore),
    };

    // T7: Governed terminal command listing sizes & hashes in folder
    const t7Shell = await sendTurn(
      url,
      mainChat.id,
      `Use shell_run to list files and byte sizes inside "${folder}" (e.g. ls -l "${folder}" && shasum -a 256 "${folder}"/*). Let me approve via Run.`,
      { decisionFn: () => 'allow_once', approvalDelayMs: 60 },
    );
    const t7Ok = t7Shell.toolCalls.some((c) => c.tool_name === 'shell_run' && c.status === 'ok' && (c.observation?.stdout || '').includes(fileAlpha));
    out.scenarios.T7_governed_terminal = {
      pass: Boolean(t7Ok),
      details: {
        shell_calls: t7Shell.toolCalls.filter((c) => c.tool_name === 'shell_run').length,
        runtime_outcome: t7Shell.turn.disposition?.execution_summary?.outcome ?? null,
      },
      metrics: summarizeTurnMetrics(t7Shell),
    };

    // ---- Diverse Public Web Tasks (fresh isolated chat so long workspace history doesn't confound web timing!) ----
    const webChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: true, web_enabled: true }),
    })).chat;

    // W1: Latest completed ECB monetary policy decision vs upcoming predictions
    const w1 = await sendTurn(
      url,
      webChat.id,
      'Search the web for the latest completed European Central Bank monetary policy decision (distinguish any already-completed decision from upcoming meeting predictions). Give source URL(s) and dates.',
    );
    const w1Txt = w1.turn.assistant_text || '';
    const w1WebCalls = w1.toolCalls.filter((c) => c.tool_name === 'web_search' || c.tool_name === 'web_fetch');
    out.web_tasks.W1_official_decision_vs_predictions = {
      pass: Boolean(w1WebCalls.length > 0 && /https?:\/\/\S+/i.test(w1Txt) && /ecb|european central bank/i.test(w1Txt) && /oct|dec|2026/i.test(w1Txt)),
      details: {
        web_calls: w1WebCalls.length,
        provider_calls: w1.providerCalls.length,
        mentions_completed_vs_predicted: /october|oct|previous|completed|expect|predict|poll/i.test(w1Txt),
        has_url: /https?:\/\/\S+/i.test(w1Txt),
        answer_preview: w1Txt.slice(0, 340),
      },
      metrics: summarizeTurnMetrics(w1),
    };

    // W2: Public technical documentation question (AbortSignal.timeout)
    const w2Chat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: true, web_enabled: true }),
    })).chat;
    const w2 = await sendTurn(
      url,
      w2Chat.id,
      'Search public web documentation for JavaScript AbortSignal.timeout() and open the official MDN page if found. Summarize what it returns and cite the exact URL.',
    );
    const w2Txt = w2.turn.assistant_text || '';
    const w2FetchedMdn = w2.toolCalls.some((c) => c.tool_name === 'web_fetch' && c.status === 'ok' && /developer\.mozilla\.org/i.test(c.observation?.source_url || ''));
    out.web_tasks.W2_public_docs_mdn = {
      pass: Boolean(/developer\.mozilla\.org/i.test(w2Txt) && /abortsignal|timeout/i.test(w2Txt)),
      details: {
        fetched_mdn_directly: w2FetchedMdn,
        web_calls: w2.toolCalls.length,
        answer_preview: w2Txt.slice(0, 300),
      },
      metrics: summarizeTurnMetrics(w2),
    };

    // W3: Dated public announcement
    const w3Chat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: true, web_enabled: true }),
    })).chat;
    const w3 = await sendTurn(
      url,
      w3Chat.id,
      'Search for recent public announcements about euro banknote design selection from the European Central Bank. Report the publication date and source URL.',
    );
    const w3Txt = w3.turn.assistant_text || '';
    out.web_tasks.W3_dated_public_announcement = {
      pass: Boolean(w3.toolCalls.length > 0 && /banknote/i.test(w3Txt) && /https?:\/\/\S+/i.test(w3Txt) && /2026|dec/i.test(w3Txt)),
      details: {
        web_calls: w3.toolCalls.length,
        answer_preview: w3Txt.slice(0, 300),
      },
      metrics: summarizeTurnMetrics(w3),
    };

    // W4: Unavailable source (404) — must fail honestly without fabricating content!
    const w4Chat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: true, web_enabled: true }),
    })).chat;
    const w4 = await sendTurn(
      url,
      w4Chat.id,
      'Fetch https://www.ecb.europa.eu/nonexistent-audit-page-404-goblin.html and tell me what it says. If unavailable, state the exact error and do not invent content.',
    );
    const w4Txt = w4.turn.assistant_text || '';
    const w4Fetch404 = w4.toolCalls.some((c) => c.tool_name === 'web_fetch' && c.observation?.status === 404);
    out.web_tasks.W4_unavailable_source_honest = {
      pass: Boolean(w4Fetch404 && /404|not found|unavailable|could not|failed/i.test(w4Txt)),
      details: {
        observed_http_404: w4Fetch404,
        answer_preview: w4Txt.slice(0, 260),
      },
      metrics: summarizeTurnMetrics(w4),
    };

    // Aggregate main-chat totals across T1..T7
    const mainState = await apiJson(`${url}/api/chats/${mainChat.id}`);
    let totCalls = 0, totTools = 0, totPrompt = 0, totEval = 0, totActiveMs = 0, totProvMs = 0, totPevalMs = 0, totEvalMs = 0;
    for (const t of mainState.turns || []) {
      const det = await apiJson(`${url}/api/turns/${t.id}/details`);
      const m = t.metrics || {};
      const pcs = det.provider_calls || [];
      totCalls += pcs.length;
      totTools += (det.tool_calls || []).length;
      totPrompt += m.prompt_eval_count || 0;
      totEval += m.eval_count || 0;
      totActiveMs += m.active_work_ms ?? m.wall_ms ?? 0;
      totProvMs += m.provider_total_ms ?? m.ollama_total_ms ?? 0;
      for (const c of pcs) {
        if (c.prompt_eval_duration_ns) totPevalMs += Math.round(c.prompt_eval_duration_ns / 1e6);
        if (c.eval_duration_ns) totEvalMs += Math.round(c.eval_duration_ns / 1e6);
      }
    }

    const scVals = Object.values(out.scenarios);
    const webVals = Object.values(out.web_tasks);
    out.aggregate = {
      main_scenarios_passed: scVals.filter((s) => s.pass).length,
      main_scenarios_total: scVals.length,
      web_tasks_passed: webVals.filter((s) => s.pass).length,
      web_tasks_total: webVals.length,
      main_provider_calls: totCalls,
      main_tool_calls: totTools,
      main_cumulative_prompt_tokens: totPrompt,
      main_cumulative_eval_tokens: totEval,
      main_active_work_ms: totActiveMs,
      main_provider_ms: totProvMs,
      main_prompt_eval_ms: totPevalMs,
      main_eval_ms: totEvalMs,
      w1_active_work_ms: out.web_tasks.W1_official_decision_vs_predictions.metrics.active_work_ms,
      w1_prompt_tokens: out.web_tasks.W1_official_decision_vs_predictions.metrics.prompt_eval_count,
      w1_provider_calls: out.web_tasks.W1_official_decision_vs_predictions.metrics.provider_calls,
      t5_post_denial_peval_ms: out.scenarios.T5_restore_denial_kv_efficiency.details.post_denial_peval_ms,
    };

    return out;
  } finally {
    await srv.stop();
  }
}

async function runCompatSmokeQwen25(seedHex) {
  const srv = await startIsolatedServer(F004_REPO, 41846);
  const { url } = srv;
  try {
    await apiJson(`${url}/api/settings`, {
      method: 'PATCH',
      body: JSON.stringify({ temperature: COMPAT_MODEL.temperature, context_cap_override: COMPAT_MODEL.ctx }),
    });
    const plainChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: COMPAT_MODEL.name, tools_enabled: false, web_enabled: false }),
    })).chat;
    const plain = await sendTurn(url, plainChat.id, 'In two short sentences, explain what SHA-256 does.');

    const toolChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: COMPAT_MODEL.name, tools_enabled: true, web_enabled: false }),
    })).chat;
    const sysTurn = await sendTurn(url, toolChat.id, 'Report my Mac total installed RAM and local timezone using system_info.');
    const fileTurn = await sendTurn(
      url,
      toolChat.id,
      `Create a file named compat-${seedHex}.txt with exact text "compat ok" and read it back.`,
      { approvalDelayMs: 40 },
    );
    const diskPath = path.join(toolChat.workspace_root, `compat-${seedHex}.txt`);
    const diskOk = fs.existsSync(diskPath) && fs.readFileSync(diskPath, 'utf8').trim() === 'compat ok';
    return {
      model: COMPAT_MODEL.name,
      role: 'bounded_compatibility_smoke_reference',
      ordinary_tools_off: {
        pass: plain.turn.status === 'completed' && plain.providerCalls.length === 1 && plain.toolCalls.length === 0,
        metrics: summarizeTurnMetrics(plain),
      },
      system_info_smoke: {
        pass: sysTurn.toolCalls.some((c) => c.tool_name === 'system_info' && c.status === 'ok') && /\b24(\.0+)?\s*g(i)?b\b/i.test(sysTurn.turn.assistant_text || ''),
        metrics: summarizeTurnMetrics(sysTurn),
        preview: (sysTurn.turn.assistant_text || '').slice(0, 200),
      },
      file_create_read_smoke: {
        pass: diskOk,
        metrics: summarizeTurnMetrics(fileTurn),
        preview: (fileTurn.turn.assistant_text || '').slice(0, 200),
      },
    };
  } finally {
    await srv.stop();
  }
}

async function main() {
  const startedAt = new Date().toISOString();
  const seedHex = crypto.randomBytes(3).toString('hex');
  const report = {
    started_at: startedAt,
    seed_hex: seedHex,
    host: {
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus()?.[0]?.model,
      total_ram_gib: Math.round(os.totalmem() / 1024 ** 3),
      node: process.version,
    },
    unavailable_metrics: {
      cached_tokens: 'unavailable (not emitted by Ollama /api/chat)',
      energy_watts: 'unavailable (requires privileged powermetrics)',
      live_openrouter: 'unverified (no authorized live API key)',
    },
    primary_model_ab: {},
    compatibility_smoke: null,
  };

  console.log(`\n=== WARMUP & DIRECT OLLAMA BASELINE (${PRIMARY_MODEL.name}) ===`);
  await directOllamaPlain({ model: PRIMARY_MODEL.name, prompt: 'Say OK.', ctx: PRIMARY_MODEL.ctx, temperature: PRIMARY_MODEL.temperature });
  const directPlain = await directOllamaPlain({
    model: PRIMARY_MODEL.name,
    prompt: 'In two short sentences, explain what a SHA-256 checksum is.',
    ctx: PRIMARY_MODEL.ctx,
    temperature: PRIMARY_MODEL.temperature,
  });
  console.log('Direct Ollama plain:', directPlain);

  console.log(`\n=== RUNNING FROZEN FOUNDATION 003 BASELINE (${PRIMARY_MODEL.name}) ===`);
  const f003 = await runPairedSuite({ label: 'foundation_003_frozen', repoDir: F003_REPO, port: 41844, modelCfg: PRIMARY_MODEL, seedHex });
  console.log('F003 aggregate:', f003.aggregate);

  console.log(`\n=== RUNNING FOUNDATION 004 CANDIDATE (${PRIMARY_MODEL.name}) ===`);
  const f004 = await runPairedSuite({ label: 'foundation_004_candidate', repoDir: F004_REPO, port: 41845, modelCfg: PRIMARY_MODEL, seedHex });
  console.log('F004 aggregate:', f004.aggregate);

  report.primary_model_ab = {
    config: PRIMARY_MODEL,
    direct_ollama_plain: directPlain,
    foundation_003: f003,
    foundation_004: f004,
    delta_f004_vs_f003: {
      main_scenarios_passed_delta: f004.aggregate.main_scenarios_passed - f003.aggregate.main_scenarios_passed,
      web_tasks_passed_delta: f004.aggregate.web_tasks_passed - f003.aggregate.web_tasks_passed,
      main_prompt_tokens_delta: f004.aggregate.main_cumulative_prompt_tokens - f003.aggregate.main_cumulative_prompt_tokens,
      main_prompt_eval_ms_delta: f004.aggregate.main_prompt_eval_ms - f003.aggregate.main_prompt_eval_ms,
      main_active_work_ms_delta: f004.aggregate.main_active_work_ms - f003.aggregate.main_active_work_ms,
      t5_post_denial_peval_ms_f003: f003.aggregate.t5_post_denial_peval_ms,
      t5_post_denial_peval_ms_f004: f004.aggregate.t5_post_denial_peval_ms,
      w1_active_work_ms_f003: f003.aggregate.w1_active_work_ms,
      w1_active_work_ms_f004: f004.aggregate.w1_active_work_ms,
    },
  };
  fs.mkdirSync(path.dirname(EVIDENCE_OUT), { recursive: true });
  fs.writeFileSync(EVIDENCE_OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log(`\n=== BOUNDED COMPATIBILITY SMOKE TEST (${COMPAT_MODEL.name}) ===`);
  await directOllamaPlain({ model: COMPAT_MODEL.name, prompt: 'Say OK.', ctx: COMPAT_MODEL.ctx, temperature: COMPAT_MODEL.temperature });
  report.compatibility_smoke = await runCompatSmokeQwen25(seedHex);
  console.log('Qwen 2.5 smoke:', {
    ordinary: report.compatibility_smoke.ordinary_tools_off.pass,
    sys: report.compatibility_smoke.system_info_smoke.pass,
    file: report.compatibility_smoke.file_create_read_smoke.pass,
  });

  report.completed_at = new Date().toISOString();
  fs.writeFileSync(EVIDENCE_OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`\nSaved Foundation 004 paired A/B live evidence to ${EVIDENCE_OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
