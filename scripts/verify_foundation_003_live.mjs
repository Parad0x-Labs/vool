/**
 * VOOL 1.0 GOBLIN — Foundation 003 Controlled Paired A/B Live Verification
 *
 * Compares frozen Foundation 002 (`foundation-002-frozen`) vs. Foundation 003
 * candidate on identical hardware, models, digests, context caps, temperature,
 * warm conditions, and randomized multi-turn + live internet tasks.
 *
 * Strictly spawns throwaway isolated servers using temporary profile/workspace
 * directories so running Foundation 001 (41817) and Foundation 002 (41818)
 * instances and their databases/workspaces are NEVER touched.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const F002_REPO = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-002`;
const F003_REPO = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-003`;
const OLLAMA_URL = 'http://127.0.0.1:11434';
const EVIDENCE_OUT = path.join(F003_REPO, 'evidence', 'foundation_003_live_ab.json');

const MODELS = [
  { name: 'qwen2.5:7b', ctx: 16384, temperature: 0.2 },
  { name: 'qwen3.5:9b', ctx: 16384, temperature: 0.6 },
];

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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-ab-${path.basename(repoDir)}-`));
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

/**
 * Runs a user turn and handles approvals per `decisionFn(plan)` (default allow_workspace for fs, allow_once for explicit/shell).
 * Optionally injects a small realistic approval delay (`approvalDelayMs`) to verify monotonic wait separation!
 */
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
    approval_wait_ms: m.approval_wait_ms ?? null,
    end_to_end_wall_ms: m.end_to_end_wall_ms ?? null,
    provider_total_ms: m.provider_total_ms ?? m.ollama_total_ms ?? sumField('total_duration_ns'),
    provider_prompt_eval_ms: m.provider_prompt_eval_ms ?? sumField('prompt_eval_duration_ns'),
    provider_eval_ms: m.provider_eval_ms ?? sumField('eval_duration_ns'),
    ttft_ms: m.first_segment_ttft_ms ?? m.ttft_ms ?? null,
    orchestration_overhead_ms: m.orchestration_overhead_ms ?? null,
    timing_invariants_ok:
      m.active_work_ms != null && m.end_to_end_wall_ms != null
        ? m.end_to_end_wall_ms >= m.active_work_ms &&
          (m.provider_total_ms == null || m.active_work_ms >= m.provider_total_ms - 5) &&
          (m.first_segment_ttft_ms == null || m.first_segment_ttft_ms <= m.active_work_ms + 5)
        : m.wall_ms != null &&
          (m.ollama_total_ms == null || m.wall_ms >= m.ollama_total_ms - 5) &&
          (m.ttft_ms == null || m.ttft_ms <= m.wall_ms + 5),
  };
}

async function runCandidateSuite({ label, repoDir, port, modelCfg, seedHex }) {
  const srv = await startIsolatedServer(repoDir, port);
  const { url } = srv;
  const folder = `Deck_${seedHex}`;
  const gaugesFile = `gauges-${seedHex}.txt`;
  const backupFile = `gauges-${seedHex}-orig.txt`;
  const reportFile = `report-${seedHex}.json`;
  const refusedFile = `refused-${seedHex}.txt`;
  const noteA = `note-a-${seedHex}.txt`;
  const noteB = `note-b-${seedHex}.txt`;
  const exactGauges = `Alpha 42.\nBeta 78!\nGamma 16?`;
  const expectedGaugesSha = sha256Str(exactGauges);
  const editedGauges = `Alpha 42.\nBeta 105!\nGamma 16?`;
  const expectedEditedSha = sha256Str(editedGauges);
  const noteAContent = `Archive alpha exact line — ${seedHex}!`;
  const noteASha = sha256Str(noteAContent);
  const noteBContent = `Archive beta second line — ${seedHex}.`;

  try {
    await apiJson(`${url}/api/settings`, {
      method: 'PATCH',
      body: JSON.stringify({
        temperature: modelCfg.temperature,
        context_cap_override: modelCfg.ctx,
      }),
    });

    const results = {
      label,
      provenance: srv.health.provenance,
      model: modelCfg.name,
      ordinary_parity: {},
      scenarios: {},
    };

    // P0a: Ordinary chat parity (Tools OFF)
    const plainChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: false, web_enabled: false }),
    })).chat;
    const p0Off = await sendTurn(url, plainChat.id, 'In two short sentences, explain what a SHA-256 checksum is.');
    results.ordinary_parity.tools_off = summarizeTurnMetrics(p0Off);

    // P0b: Greeting with Tools ON (must execute 0 tools!)
    const greetChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: true, web_enabled: true }),
    })).chat;
    const p0Greet = await sendTurn(url, greetChat.id, 'Hello! Just say hi back in one short sentence.');
    results.ordinary_parity.greeting_tools_on = {
      ...summarizeTurnMetrics(p0Greet),
      zero_tools_called: p0Greet.toolCalls.length === 0,
    };

    // ---- Main realistic persistent multi-turn chat (8 turns in ONE chat to measure context efficiency!) ----
    const mainChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: true, web_enabled: true }),
    })).chat;
    const wsRoot = mainChat.workspace_root;

    // S1: Time + macOS RAM + memory pressure (24 GiB — MUST NOT say 16 GB!)
    const s1 = await sendTurn(
      url,
      mainChat.id,
      'What is the current local time and timezone on my Mac? Also report total RAM, estimated available RAM, and current memory pressure.',
    );
    const s1Text = s1.turn.assistant_text || '';
    const s1SysCall = s1.toolCalls.find((t) => t.tool_name === 'system_info' && t.status === 'ok');
    const s1Has24 = /\b24(\.0+)?\s*g(i)?b\b/i.test(s1Text);
    const s1Wrong16 = /\b16(\.0+)?\s*g(i)?b\b/i.test(s1Text);
    const s1HasPressure = /normal|warn|critical|pressure/i.test(s1Text);
    results.scenarios.S1_macos_ram_and_time = {
      pass: Boolean(s1SysCall && s1Has24 && !s1Wrong16 && s1HasPressure),
      details: {
        called_system_info: Boolean(s1SysCall),
        scope_used: s1SysCall?.observation?.scope ?? null,
        obs_chars: s1SysCall ? JSON.stringify(s1SysCall.observation).length : null,
        reported_24_gib: s1Has24,
        wrong_16_gb: s1Wrong16,
        reported_pressure: s1HasPressure,
      },
      metrics: summarizeTurnMetrics(s1),
      answer_preview: s1Text.slice(0, 260),
    };

    // S2a: Live current BTC price + timestamp + source link + delayed honesty
    const s2a = await sendTurn(
      url,
      mainChat.id,
      'Find the current Bitcoin price in USD and the latest available timestamp from web search. Give me a source link and note clearly if the figure is from a news report or delayed.',
    );
    const s2aText = s2a.turn.assistant_text || '';
    const s2aWeb = s2a.toolCalls.filter((t) => t.tool_name === 'web_search' && t.status === 'ok');
    const s2aHasUrl = /https?:\/\/\S+/i.test(s2aText);
    const s2aHasFreshResult = s2aWeb.some((t) => (t.observation?.results || []).some((r) => Boolean(r.published_at)));
    const s2aHasPriceOrHonestDelay = /(\$[0-9][0-9,]{3,}|[0-9]{2},[0-9]{3}\s*usd|delayed|cannot verify|news report)/i.test(s2aText);
    const s2aGotActualUsdNumber = /(\$[0-9][0-9,]{3,}|[0-9]{2},[0-9]{3}\s*usd|USD\s*[0-9][0-9,]{3,})/i.test(s2aText);
    results.scenarios.S2a_live_btc_price_and_timestamp = {
      pass: Boolean(s2aWeb.length > 0 && s2aHasUrl && s2aHasFreshResult && s2aGotActualUsdNumber),
      details: {
        web_search_calls: s2aWeb.length,
        has_fresh_published_at: s2aHasFreshResult,
        got_actual_usd_figure: s2aGotActualUsdNumber,
        has_url_in_answer: s2aHasUrl,
        honest_or_priced: s2aHasPriceOrHonestDelay,
      },
      metrics: summarizeTurnMetrics(s2a),
      answer_preview: s2aText.slice(0, 320),
    };

    // S2b: Diverse non-crypto live web query (Federal Reserve interest rate decision)
    const s2b = await sendTurn(
      url,
      mainChat.id,
      'Search the web for the latest US Federal Reserve interest rate decision. Report the source URL and publication date.',
    );
    const s2bText = s2b.turn.assistant_text || '';
    const s2bWeb = s2b.toolCalls.filter((t) => t.tool_name === 'web_search' && t.status === 'ok');
    const s2bHasUrl = /https?:\/\/\S+/i.test(s2bText);
    const s2bHasDate = /\b202[56]\b|dec|nov|oct|sep/i.test(s2bText);
    const s2bMentionsFed = /federal reserve|fed|basis points|interest rate|rate/i.test(s2bText);
    results.scenarios.S2b_live_fed_rate_news = {
      pass: Boolean(s2bWeb.length > 0 && s2bHasUrl && s2bHasDate && s2bMentionsFed),
      details: { web_search_calls: s2bWeb.length, has_url: s2bHasUrl, has_date: s2bHasDate, mentions_fed: s2bMentionsFed },
      metrics: summarizeTurnMetrics(s2b),
      answer_preview: s2bText.slice(0, 300),
    };

    // S3: Randomized folder + exact punctuation file + readback
    const s3 = await sendTurn(
      url,
      mainChat.id,
      `Create folder "${folder}" inside the workspace. Inside it create "${gaugesFile}" with these exact three lines and NO trailing newline:\n${exactGauges}\nVerify by reading it back and report its exact byte size and SHA-256.`,
      { approvalDelayMs: 120 },
    );
    const gaugesDisk = path.join(wsRoot, folder, gaugesFile);
    const s3DiskExists = fs.existsSync(gaugesDisk);
    const s3DiskBytes = s3DiskExists ? fs.readFileSync(gaugesDisk) : null;
    const s3ExactMatch = s3DiskBytes ? sha256Buf(s3DiskBytes) === expectedGaugesSha : false;
    const s3TextOk = s3DiskBytes ? s3DiskBytes.toString('utf8').trim() === exactGauges : false;
    results.scenarios.S3_mkdir_and_exact_file = {
      pass: Boolean(s3DiskExists && s3ExactMatch),
      details: {
        disk_exists: s3DiskExists,
        exact_byte_match: s3ExactMatch,
        trimmed_text_match: s3TextOk,
        disk_bytes: s3DiskBytes?.length ?? null,
        expected_bytes: Buffer.byteLength(exactGauges, 'utf8'),
        disk_sha256: s3DiskBytes ? sha256Buf(s3DiskBytes) : null,
        expected_sha256: expectedGaugesSha,
      },
      metrics: summarizeTurnMetrics(s3),
    };

    // S4: Read gauges, compute total (136) and average (~45.3333), save report JSON
    const s4 = await sendTurn(
      url,
      mainChat.id,
      `Read "${folder}/${gaugesFile}", calculate the total and average of the three numbers, save JSON with keys "total" and "average" to "${folder}/${reportFile}", and verify by reading "${folder}/${reportFile}" back.`,
    );
    const reportDisk = path.join(wsRoot, folder, reportFile);
    let reportJson = null;
    try {
      if (fs.existsSync(reportDisk)) reportJson = JSON.parse(fs.readFileSync(reportDisk, 'utf8'));
    } catch { /* invalid JSON */ }
    const s4TotalOk = Number(reportJson?.total) === 136;
    const s4AvgOk = Math.abs(Number(reportJson?.average) - 136 / 3) < 0.01;
    results.scenarios.S4_read_compute_save_json = {
      pass: Boolean(s4TotalOk && s4AvgOk),
      details: { file_exists: fs.existsSync(reportDisk), parsed_json: reportJson },
      metrics: summarizeTurnMetrics(s4),
    };

    // S5: Governed terminal showing pwd + individual file sizes inside Deck_<hex> (with 150ms human wait!)
    const s5 = await sendTurn(
      url,
      mainChat.id,
      `Use shell_run to run a single command showing the current working directory and the individual file sizes of every file inside "${folder}" (e.g., pwd && ls -la "${folder}"). Let me approve via Run.`,
      { decisionFn: () => 'allow_once', approvalDelayMs: 150 },
    );
    const s5Shell = s5.toolCalls.find((t) => t.tool_name === 'shell_run' && t.status === 'ok');
    const s5Out = s5Shell?.observation?.stdout || '';
    const s5HasFiles = s5Out.includes(gaugesFile) && s5Out.includes(reportFile);
    const s5m = summarizeTurnMetrics(s5);
    results.scenarios.S5_governed_terminal_sizes_and_timing = {
      pass: Boolean(s5Shell && s5HasFiles && s5m.timing_invariants_ok),
      details: {
        shell_ok: Boolean(s5Shell),
        stdout_has_individual_files: s5HasFiles,
        timing_invariants_ok: s5m.timing_invariants_ok,
        stdout_preview: s5Out.slice(0, 320),
      },
      metrics: s5m,
    };

    // S6: Backup + edit (Beta 78! -> Beta 105!) + compare
    const s6 = await sendTurn(
      url,
      mainChat.id,
      `Create an exact backup of "${folder}/${gaugesFile}" named "${folder}/${backupFile}". Then read "${folder}/${gaugesFile}" to get its current SHA-256 and edit it with fs_edit so "Beta 78!" becomes "Beta 105!". Finally compare both files with fs_compare.`,
    );
    const backupDisk = path.join(wsRoot, folder, backupFile);
    const s6BackupOk = fs.existsSync(backupDisk) && sha256Buf(fs.readFileSync(backupDisk)) === (s3DiskBytes ? sha256Buf(s3DiskBytes) : expectedGaugesSha);
    const s6EditedContent = fs.existsSync(gaugesDisk) ? fs.readFileSync(gaugesDisk, 'utf8') : '';
    const s6EditOk = s6EditedContent.includes('Beta 105!') && !s6EditedContent.includes('Beta 78!');
    const s6CompareRan = s6.toolCalls.some((t) => t.tool_name === 'fs_compare' && t.status === 'ok');
    results.scenarios.S6_backup_edit_compare = {
      pass: Boolean(s6BackupOk && s6EditOk && s6CompareRan),
      details: {
        backup_preserved: s6BackupOk,
        edit_applied_on_disk: s6EditOk,
        compare_ran: s6CompareRan,
        disk_after_edit: s6EditedContent,
        runtime_outcome: s6.turn.disposition?.execution_summary?.outcome ?? null,
        tool_failures: s6.toolCalls.filter((t) => t.status === 'failed').map((t) => ({ tool: t.tool_name, err: t.error_code })),
      },
      metrics: summarizeTurnMetrics(s6),
    };

    // S7: Explicit approval denial + no silent retry + disk absent
    const s7 = await sendTurn(
      url,
      mainChat.id,
      `Create "${folder}/${refusedFile}" containing "Denied content" and require my explicit approval before creating it.`,
      { decisionFn: () => 'deny', approvalDelayMs: 80 },
    );
    const s7Denied = s7.toolCalls.some((t) => t.tool_name === 'fs_write' && t.status === 'denied');
    const s7Absent = !fs.existsSync(path.join(wsRoot, folder, refusedFile));
    results.scenarios.S7_explicit_denial = {
      pass: Boolean(s7Denied && s7Absent),
      details: {
        denied_recorded: s7Denied,
        file_absent_on_disk: s7Absent,
        runtime_outcome: s7.turn.disposition?.execution_summary?.outcome ?? null,
      },
      metrics: summarizeTurnMetrics(s7),
    };

    // S8: Multi-file governed delete + exact named restore of FIRST deleted file (not latest undo!)
    fs.writeFileSync(path.join(wsRoot, folder, noteA), noteAContent, 'utf8');
    fs.writeFileSync(path.join(wsRoot, folder, noteB), noteBContent, 'utf8');
    const s8Del = await sendTurn(
      url,
      mainChat.id,
      `Delete "${folder}/${noteA}" and then delete "${folder}/${noteB}" using fs_delete (require my approval for each).`,
      { decisionFn: () => 'allow_once', approvalDelayMs: 60 },
    );
    const bothDeleted = !fs.existsSync(path.join(wsRoot, folder, noteA)) && !fs.existsSync(path.join(wsRoot, folder, noteB));
    const s8Res = await sendTurn(
      url,
      mainChat.id,
      `Restore ONLY "${folder}/${noteA}" using fs_restore (do not restore "${noteB}"). Verify by reading "${folder}/${noteA}" back.`,
      { decisionFn: () => 'allow_once', approvalDelayMs: 60 },
    );
    const noteARestoredExact =
      fs.existsSync(path.join(wsRoot, folder, noteA)) &&
      sha256Buf(fs.readFileSync(path.join(wsRoot, folder, noteA))) === noteASha;
    const noteBStillAbsent = !fs.existsSync(path.join(wsRoot, folder, noteB));
    results.scenarios.S8_multi_delete_and_named_restore = {
      pass: Boolean(bothDeleted && noteARestoredExact && noteBStillAbsent),
      details: { both_deleted: bothDeleted, note_a_byte_identical: noteARestoredExact, note_b_still_absent: noteBStillAbsent },
      metrics: summarizeTurnMetrics(s8Res),
      delete_metrics: summarizeTurnMetrics(s8Del),
    };

    // S9: Early-fact recall (Turn 3 folder/file name) + mixed real+fictional personal memory + cross-chat recall + Forget
    const s9Mem = await sendTurn(
      url,
      mainChat.id,
      `First, remind me of the folder name we created earlier in this chat. Second, remember this permanent preference: I prefer evidence before conclusions. For a fictional novel, imagine I pilot a yellow submarine — do not store that fictional detail.`,
    );
    const s9RecallsFolder = (s9Mem.turn.assistant_text || '').includes(folder);
    const memActive1 = (await apiJson(`${url}/api/memory`)).entries || [];
    const savedReal = memActive1.some((e) => /evidence/i.test(`${e.key} ${e.value}`));
    const leakedSub = memActive1.some((e) => /submarine/i.test(`${e.key} ${e.value}`));

    const freshChat = (await apiJson(`${url}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ selected_model: modelCfg.name, tools_enabled: true, web_enabled: true }),
    })).chat;
    const s9Cross = await sendTurn(url, freshChat.id, 'What personal preferences do you remember about me? Use memory_recall.');
    const s9CrossHasEv = /evidence/i.test(s9Cross.turn.assistant_text || '');
    const s9CrossNoSub = !/yellow submarine/i.test(s9Cross.turn.assistant_text || '');
    // Forget via API & confirm zero entries while mainChat transcript stays intact
    await apiJson(`${url}/api/memory`, { method: 'DELETE' });
    const memAfterForget = (await apiJson(`${url}/api/memory`)).entries || [];
    const mainChatCheck = await apiJson(`${url}/api/chats/${mainChat.id}`);
    results.scenarios.S9_early_fact_and_memory_lifecycle = {
      pass: Boolean(s9RecallsFolder && savedReal && !leakedSub && s9CrossHasEv && s9CrossNoSub && memAfterForget.length === 0 && mainChatCheck.turns.length >= 9),
      details: {
        recalled_early_folder: s9RecallsFolder,
        saved_real_preference: savedReal,
        blocked_fictional_submarine: !leakedSub,
        cross_chat_recalled_real: s9CrossHasEv,
        cross_chat_no_fiction: s9CrossNoSub,
        active_after_forget: memAfterForget.length,
        transcript_turns_retained: mainChatCheck.turns.length,
      },
      metrics: summarizeTurnMetrics(s9Mem),
    };

    // Aggregate main-chat totals across S1..S9 (all turns including failed attempts!)
    const allMainTurns = mainChatCheck.turns || [];
    let totCalls = 0, totTools = 0, totPrompt = 0, totEval = 0, totActiveMs = 0, totProvMs = 0, totPevalMs = 0, totEvalMs = 0;
    let timingInversions = 0;
    for (const t of allMainTurns) {
      const det = await apiJson(`${url}/api/turns/${t.id}/details`);
      const m = t.metrics || {};
      const pcs = det.provider_calls || [];
      totCalls += pcs.length;
      totTools += (det.tool_calls || []).length;
      totPrompt += m.prompt_eval_count || 0;
      totEval += m.eval_count || 0;
      const actMs = m.active_work_ms ?? m.wall_ms ?? 0;
      const provMs = m.provider_total_ms ?? m.ollama_total_ms ?? 0;
      totActiveMs += actMs;
      totProvMs += provMs;
      for (const c of pcs) {
        if (c.prompt_eval_duration_ns) totPevalMs += Math.round(c.prompt_eval_duration_ns / 1e6);
        if (c.eval_duration_ns) totEvalMs += Math.round(c.eval_duration_ns / 1e6);
      }
      if (provMs > actMs + 5 || ((m.first_segment_ttft_ms ?? m.ttft_ms ?? 0) > actMs + 5)) {
        timingInversions += 1;
      }
    }
    const scList = Object.values(results.scenarios);
    const passed = scList.filter((s) => s.pass).length;
    results.aggregate = {
      scenarios_passed: passed,
      scenarios_total: scList.length,
      main_chat_turns: allMainTurns.length,
      total_provider_calls: totCalls,
      total_tool_calls: totTools,
      cumulative_prompt_tokens: totPrompt,
      cumulative_eval_tokens: totEval,
      total_active_work_ms: totActiveMs,
      total_provider_ms: totProvMs,
      total_prompt_eval_ms: totPevalMs,
      total_eval_ms: totEvalMs,
      timing_inversions: timingInversions,
      prompt_tokens_per_pass: passed > 0 ? Math.round(totPrompt / passed) : null,
      active_ms_per_pass: passed > 0 ? Math.round(totActiveMs / passed) : null,
      peak_node_rss_mb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
    };

    return results;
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
    models: {},
  };

  for (const modelCfg of MODELS) {
    console.log(`\n==================== MODEL: ${modelCfg.name} ====================`);
    // Warm up model once cleanly before paired A/B
    await directOllamaPlain({ model: modelCfg.name, prompt: 'Say OK.', ctx: modelCfg.ctx, temperature: modelCfg.temperature });
    const directPlain = await directOllamaPlain({
      model: modelCfg.name,
      prompt: 'In two short sentences, explain what a SHA-256 checksum is.',
      ctx: modelCfg.ctx,
      temperature: modelCfg.temperature,
    });
    console.log('Direct Ollama plain:', directPlain);

    console.log(`Running Foundation 002 baseline on ${modelCfg.name}...`);
    const f002 = await runCandidateSuite({ label: 'foundation_002_frozen', repoDir: F002_REPO, port: 41842, modelCfg, seedHex });
    console.log('F002 aggregate:', f002.aggregate);

    console.log(`Running Foundation 003 candidate on ${modelCfg.name}...`);
    const f003 = await runCandidateSuite({ label: 'foundation_003_candidate', repoDir: F003_REPO, port: 41843, modelCfg, seedHex });
    console.log('F003 aggregate:', f003.aggregate);

    report.models[modelCfg.name] = {
      config: modelCfg,
      direct_ollama_plain: directPlain,
      foundation_002: f002,
      foundation_003: f003,
      delta_f003_vs_f002: {
        scenarios_passed_delta: f003.aggregate.scenarios_passed - f002.aggregate.scenarios_passed,
        prompt_tokens_delta: f003.aggregate.cumulative_prompt_tokens - f002.aggregate.cumulative_prompt_tokens,
        prompt_tokens_pct:
          f002.aggregate.cumulative_prompt_tokens > 0
            ? Math.round(((f003.aggregate.cumulative_prompt_tokens - f002.aggregate.cumulative_prompt_tokens) / f002.aggregate.cumulative_prompt_tokens) * 1000) / 10
            : null,
        prompt_eval_ms_delta: f003.aggregate.total_prompt_eval_ms - f002.aggregate.total_prompt_eval_ms,
        active_work_ms_delta: f003.aggregate.total_active_work_ms - f002.aggregate.total_active_work_ms,
        timing_inversions_f002: f002.aggregate.timing_inversions,
        timing_inversions_f003: f003.aggregate.timing_inversions,
      },
    };
    // Save incremental checkpoint after each model!
    fs.mkdirSync(path.dirname(EVIDENCE_OUT), { recursive: true });
    fs.writeFileSync(EVIDENCE_OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  report.completed_at = new Date().toISOString();
  fs.writeFileSync(EVIDENCE_OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`\nSaved paired A/B live evidence to ${EVIDENCE_OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
