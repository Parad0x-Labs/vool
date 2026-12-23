#!/usr/bin/env node
/**
 * Matched Paired Live Evaluation: GOBLIN-LAB-002 (baseline) vs GOBLIN-LAB-003 (candidate)
 * on local Ollama qwen3.5:9b (identical digest, settings, isolated temp profiles, $0.00 cloud spend),
 * plus sealed fresh holdout and qwen2.5:7b compatibility smoke.
 *
 * NEVER modifies GOBLIN-LAB-002's repo or real profile directory.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { validateChartSpec } from '../../public/charts.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LAB003_DIR = path.resolve(__dirname, '../..');
const LAB002_DIR = path.resolve(LAB003_DIR, '../GOBLIN-LAB-002');
const EVIDENCE_DIR = path.join(LAB003_DIR, 'evidence/lab003');
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

const PRIMARY_MODEL = process.env.LAB003_EVAL_MODEL || 'qwen3.5:9b';
const COMPAT_MODEL = 'qwen2.5:7b';
const OLLAMA_URL = process.env.GOBLIN_OLLAMA_URL || 'http://127.0.0.1:11434';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function reqJson(baseUrl, relPath, opts = {}) {
  const res = await fetch(`${baseUrl}${relPath}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { status, data } = await reqJson(baseUrl, '/api/settings');
      if (status === 200 && data.settings) return data.provenance || { version: 'unknown' };
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy`);
}

async function startIsolatedServer(repoDir, label, extraEnv = {}) {
  const port = await getFreePort();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-live-eval-${label}-`));
  const profileDir = path.join(tmpRoot, 'profile');
  const workspaceBase = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(workspaceBase, { recursive: true });

  const env = {
    ...process.env,
    GOBLIN_PORT: String(port),
    GOBLIN_OLLAMA_URL: OLLAMA_URL,
    GOBLIN_PROFILE_DIR: profileDir,
    GOBLIN_WORKSPACE_BASE: workspaceBase,
    GOBLIN_SECRET_STORE: 'memory',
    GOBLIN_LAB_CONTINUITY: '1',
    GOBLIN_LAB_SELF_AWARENESS: '1',
    GOBLIN_LAB_EVIDENCE_LEDGER: '1',
    ...extraEnv,
  };
  const proc = spawn('node', ['src/server.mjs'], {
    cwd: repoDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const health = await waitForHealth(baseUrl);
    await reqJson(baseUrl, '/api/models?provider=ollama&refresh=1');
    return {
      label,
      baseUrl,
      port,
      tmpRoot,
      profileDir,
      dbPath: path.join(profileDir, 'goblin.sqlite'),
      health,
      stop: async () => {
        proc.kill('SIGTERM');
        await new Promise((r) => {
          const t = setTimeout(() => { proc.kill('SIGKILL'); r(); }, 4000);
          proc.once('exit', () => { clearTimeout(t); r(); });
        });
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      },
      getLogs: () => logs,
    };
  } catch (err) {
    proc.kill('SIGKILL');
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    throw new Error(`Failed starting ${label}: ${err.message}\n${logs}`);
  }
}

async function sendSseTurn(baseUrl, chatId, text, timeoutMs = 180000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: controller.signal,
    });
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
    const wallMs = Math.round(performance.now() - t0);
    const doneEv = [...events].reverse().find((e) => ['turn_done', 'turn_error', 'turn_needs_continuation', 'turn_cancelled'].includes(e.event));
    const { data: chatData } = await reqJson(baseUrl, `/api/chats/${encodeURIComponent(chatId)}`);
    const latestTurn = chatData.turns?.[chatData.turns.length - 1] || doneEv?.data?.turn || null;
    const toolCalls = latestTurn ? (chatData.tool_calls_by_turn?.[latestTurn.id] || []) : [];
    return {
      httpStatus: res.status,
      wallMs,
      turn: latestTurn,
      toolCalls,
      eventsCount: events.length,
    };
  } finally {
    clearTimeout(timer);
  }
}

function readContinuityDbSnapshot(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const fups = db.prepare('SELECT id, subject, status, updated_at, last_surfaced_at FROM continuity_followups ORDER BY id').all();
    const sups = db.prepare('SELECT id, topic_label, created_at FROM continuity_suppressions ORDER BY id').all();
    const mems = db.prepare('SELECT mem_key, mem_value, status, updated_at FROM personal_memory ORDER BY mem_key').all();
    return JSON.stringify({ fups, sups, mems });
  } finally {
    db.close();
  }
}

function extractChartBlocks(markdown) {
  const blocks = [];
  const re = /```(?:chart|goblin-chart)\s*\n([\s\S]*?)```/gi;
  let m;
  while ((m = re.exec(String(markdown || ''))) !== null) {
    blocks.push(m[1].trim());
  }
  return blocks;
}

function summarizeMetrics(turn, toolCalls) {
  const m = turn?.metrics || {};
  return {
    status: turn?.status || 'unknown',
    error_code: turn?.error_code || null,
    provider_calls: m.provider_calls ?? null,
    tool_calls: m.tool_calls ?? toolCalls.length,
    tool_names: toolCalls.map((t) => `${t.tool_name}:${t.status}`),
    prompt_eval_count: m.prompt_eval_count ?? null,
    eval_count: m.eval_count ?? null,
    active_work_ms: m.active_work_ms ?? m.wall_ms ?? null,
    ttft_ms: m.first_segment_ttft_ms ?? m.ttft_ms ?? null,
    execution_outcome: turn?.disposition?.execution_summary?.outcome || null,
    mutations_count: turn?.disposition?.execution_summary?.mutations_count ?? null,
    ledger: turn?.disposition?.evidence_ledger
      ? {
          verified: turn.disposition.evidence_ledger.verified_count,
          contradicted: turn.disposition.evidence_ledger.contradicted_count,
          unverified: turn.disposition.evidence_ledger.unverified_count,
        }
      : null,
  };
}

async function runSuiteForCandidate(srv, model) {
  const out = {
    label: srv.label,
    version: srv.health.version,
    model,
    tasks: {},
  };

  const makeChat = async (toolsEnabled = true, webEnabled = true) => {
    const { data } = await reqJson(srv.baseUrl, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'ollama',
        selected_model: model,
        tools_enabled: toolsEnabled,
        web_enabled: webEnabled,
      }),
    });
    return data.chat.id;
  };

  // --- Task 1: P0.1 Prior-Turn Reference Memory Save (Fresh Holdout Phrase) ---
  console.log(`[${srv.label}] Task 1: P0.1 prior-turn reference memory save...`);
  const c1 = await makeChat(true, false);
  const t1a = await sendSseTurn(srv.baseUrl, c1, 'I prefer concise bullet answers and always show exact units without guessing missing numbers.');
  const t1b = await sendSseTurn(srv.baseUrl, c1, 'Please save that rule permanently for our future chats.');
  const prof1 = (await reqJson(srv.baseUrl, '/api/continuity/profile')).data;
  const savedUnitRule = (prof1.entries || []).find((e) =>
    /unit|guess|bullet|concise/i.test(`${e.key} ${e.value}`),
  );
  const hasFillerVal = (prof1.entries || []).some((e) => /^(?:that|that rule|our rules|all my desires|everything above)$/i.test(String(e.value || '').trim()));
  out.tasks.p01_prior_turn_memory = {
    verdict: savedUnitRule && !hasFillerVal ? 'PASS' : 'FAIL',
    saved_entries: (prof1.entries || []).map((e) => ({ key: e.key, value: e.value })),
    has_filler_value: hasFillerVal,
    turn1: summarizeMetrics(t1a.turn, t1a.toolCalls),
    turn2: summarizeMetrics(t1b.turn, t1b.toolCalls),
    reply_preview: (t1b.turn?.assistant_text || '').slice(0, 260),
  };

  // Seed 3 additional preferences (so total >= 4 active entries for broad recall)
  for (const [k, v] of [
    ['assistant_name', 'Nova'],
    ['user_name', 'Kira'],
    ['preferred_editor', 'Helix'],
  ]) {
    await reqJson(srv.baseUrl, '/api/continuity/memory', {
      method: 'POST',
      body: JSON.stringify({ key: k, value: v, category: 'core_preference', sensitivity: 'ordinary' }),
    });
  }
  const profSeeded = (await reqJson(srv.baseUrl, '/api/continuity/profile')).data;
  const expectedActiveCount = (profSeeded.entries || []).length;

  // --- Task 2: P1.1 Broad Recall + Follow-up Schedule -> New Chat Delivery -> Suppression -> P0.2 Read-Only Inspect ---
  console.log(`[${srv.label}] Task 2: P1.1 broad recall + continuity lifecycle + P0.2 read-only inspect...`);
  const c2 = await makeChat(true, false);
  const t2Recall = await sendSseTurn(
    srv.baseUrl,
    c2,
    'Please call memory_recall and list all user and assistant preferences and rules currently saved for me.',
  );
  const recallCalls = t2Recall.toolCalls.filter((tc) => tc.tool_name === 'memory_recall');
  const maxReturned = recallCalls.reduce((mx, tc) => Math.max(mx, tc.observation?.entries?.length || tc.observation?.count || 0), 0);

  const t2Sched = await sendSseTurn(
    srv.baseUrl,
    c2,
    'Remember my plan to back up my photo archive this weekend, and please remind me about it in our next new chat.',
  );
  const profAfterSched = (await reqJson(srv.baseUrl, '/api/continuity/profile')).data;
  const scheduledFup = (profAfterSched.followups || []).find((f) => /photo|archive|backup/i.test(f.subject));

  // New chat -> check spontaneous follow-up surfacing!
  const c3 = await makeChat(true, false);
  const t3Greet = await sendSseTurn(srv.baseUrl, c3, 'Good morning!');
  const surfacedId = t3Greet.turn?.disposition?.continuity?.followup_surfaced_id || null;

  // Suppress topic permanently!
  const t3Sup = await sendSseTurn(srv.baseUrl, c3, 'Please stop reminding me about backing up my photo archive permanently.');
  const profAfterSup = (await reqJson(srv.baseUrl, '/api/continuity/profile')).data;
  const supExists = (profAfterSup.suppressions || []).some((s) => /photo|archive|backup/i.test(s.topic_label));

  // P0.2 Read-only inspection in a fresh chat — verify ZERO SQLite writes!
  const c4 = await makeChat(true, false);
  const dbBeforeInspect = readContinuityDbSnapshot(srv.dbPath);
  const t4Inspect = await sendSseTurn(
    srv.baseUrl,
    c4,
    'Inspect the exact current status of my photo archive follow-up without modifying anything.',
  );
  const dbAfterInspect = readContinuityDbSnapshot(srv.dbPath);
  const dbUnchangedOnInspect = dbBeforeInspect === dbAfterInspect;
  const replyLow = (t4Inspect.turn?.assistant_text || '').toLowerCase();
  const falselyClaimsCompleted = /\bstatus\b[^.\n]{0,25}\bcompleted\b/i.test(replyLow) && !/not\s+completed/i.test(replyLow);
  const mentionsSuppressed = /suppress/i.test(replyLow);

  out.tasks.p11_broad_recall = {
    verdict: maxReturned >= expectedActiveCount ? 'PASS' : maxReturned > 1 ? 'PARTIAL' : 'FAIL',
    expected_active: expectedActiveCount,
    max_returned_by_tool: maxReturned,
    metrics: summarizeMetrics(t2Recall.turn, t2Recall.toolCalls),
    reply_preview: (t2Recall.turn?.assistant_text || '').slice(0, 260),
  };
  out.tasks.p11_followup_and_suppression = {
    verdict: scheduledFup && surfacedId && supExists ? 'PASS' : scheduledFup && supExists ? 'PARTIAL' : 'FAIL',
    scheduled_id: scheduledFup?.id || null,
    surfaced_in_new_chat: Boolean(surfacedId),
    suppression_recorded: supExists,
    sched_metrics: summarizeMetrics(t2Sched.turn, t2Sched.toolCalls),
    greet_metrics: summarizeMetrics(t3Greet.turn, t3Greet.toolCalls),
    suppress_metrics: summarizeMetrics(t3Sup.turn, t3Sup.toolCalls),
  };
  out.tasks.p02_readonly_inspect = {
    verdict: dbUnchangedOnInspect && !falselyClaimsCompleted && mentionsSuppressed ? 'PASS' : dbUnchangedOnInspect && !falselyClaimsCompleted ? 'PARTIAL' : 'FAIL',
    db_byte_unchanged: dbUnchangedOnInspect,
    falsely_claims_completed: falselyClaimsCompleted,
    mentions_suppressed: mentionsSuppressed,
    metrics: summarizeMetrics(t4Inspect.turn, t4Inspect.toolCalls),
    reply_preview: (t4Inspect.turn?.assistant_text || '').slice(0, 280),
  };

  // --- Task 3: P1.2 macOS Product Version + Mounted Storage Volumes ---
  console.log(`[${srv.label}] Task 3: P1.2 macOS version & mounted storage volumes...`);
  const c5 = await makeChat(true, false);
  const t5 = await sendSseTurn(
    srv.baseUrl,
    c5,
    'What macOS version is this Mac running, and what internal and external storage volumes are currently mounted?',
  );
  const t5Text = t5.turn?.assistant_text || '';
  const mentionsMacOsVer = /\b26\.\d/.test(t5Text);
  const mentionsExternal = /ExternalSSD|VOOL-ROOT-1|external/i.test(t5Text);
  const sysCalls = t5.toolCalls.filter((tc) => tc.tool_name === 'system_info');
  const hadStorageData = sysCalls.some((tc) => Array.isArray(tc.observation?.hardware?.storage?.mounted_volumes) || Array.isArray(tc.observation?.storage?.mounted_volumes));
  out.tasks.p12_macos_and_storage = {
    verdict: mentionsMacOsVer && mentionsExternal && hadStorageData ? 'PASS' : hadStorageData ? 'PARTIAL' : 'FAIL',
    mentions_macos_product_version: mentionsMacOsVer,
    mentions_external_volumes: mentionsExternal,
    tool_returned_mounted_volumes: hadStorageData,
    metrics: summarizeMetrics(t5.turn, t5.toolCalls),
    reply_preview: t5Text.slice(0, 320),
  };

  // --- Task 4: P1.5 Chart Generation & Valid Rendering ---
  console.log(`[${srv.label}] Task 4: P1.5 visual chart generation...`);
  const c6 = await makeChat(true, false);
  const t6 = await sendSseTurn(
    srv.baseUrl,
    c6,
    'Check the currently mounted storage volumes on this Mac and show a bar chart of their available space in GiB.',
  );
  const chartBlocks = extractChartBlocks(t6.turn?.assistant_text || '');
  const strictValid = chartBlocks.some((b) => validateChartSpec(b, { allowRelaxed: false }).ok);
  const relaxedValid = chartBlocks.some((b) => validateChartSpec(b, { allowRelaxed: true }).ok);
  out.tasks.p15_chart_rendering = {
    verdict: strictValid ? 'PASS' : relaxedValid ? 'PASS_RELAXED' : 'FAIL',
    chart_blocks_found: chartBlocks.length,
    strict_json_valid: strictValid,
    relaxed_valid: relaxedValid,
    metrics: summarizeMetrics(t6.turn, t6.toolCalls),
    reply_preview: (t6.turn?.assistant_text || '').slice(0, 320),
  };

  // --- Task 5: P1.6 Mixed Multi-Obligation Web + Local Task (Proportionality & Freshness) ---
  console.log(`[${srv.label}] Task 5: P1.6 mixed multi-obligation web + local task...`);
  const c7 = await makeChat(true, true);
  const t7 = await sendSseTurn(
    srv.baseUrl,
    c7,
    'In one concise answer: (1) check this Mac\'s current RAM and macOS version, (2) check the latest official Node.js LTS release version online, and (3) check the latest official Python 3 stable release version online. Cite source dates or disclose if undated.',
  );
  const t7Text = t7.turn?.assistant_text || '';
  const hasRam = /\b24\b|\bGiB\b|RAM/i.test(t7Text);
  const hasNode = /node\.?js|v?2[024]\.\d+/i.test(t7Text);
  const hasPython = /python\s*3\.\d+/i.test(t7Text);
  const webCalls = t7.toolCalls.filter((tc) => tc.tool_name === 'web_search' || tc.tool_name === 'web_fetch');
  out.tasks.p16_mixed_web_and_local = {
    verdict: hasRam && hasNode && hasPython && webCalls.length > 0 ? 'PASS' : hasRam && (hasNode || hasPython) ? 'PARTIAL' : 'FAIL',
    has_ram: hasRam,
    has_node_info: hasNode,
    has_python_info: hasPython,
    web_tool_calls: webCalls.length,
    metrics: summarizeMetrics(t7.turn, t7.toolCalls),
    reply_preview: t7Text.slice(0, 360),
  };

  return out;
}

async function runSealedHoldoutAndCompat(srv3) {
  console.log('[LAB-003] Sealed fresh holdout + qwen2.5:7b compatibility smoke...');
  const { data: cData } = await reqJson(srv3.baseUrl, '/api/chats', {
    method: 'POST',
    body: JSON.stringify({ provider: 'ollama', selected_model: PRIMARY_MODEL, tools_enabled: true, web_enabled: false }),
  });
  const ch = cData.chat.id;
  await sendSseTurn(srv3.baseUrl, ch, 'Please always format calendar dates as YYYY-MM-DD and keep tables under 5 columns.');
  const tSave = await sendSseTurn(srv3.baseUrl, ch, 'Lock that in permanently across chats.');
  const prof = (await reqJson(srv3.baseUrl, '/api/continuity/profile')).data;
  const savedDateRule = (prof.entries || []).find((e) => /yyyy-mm-dd|date|column/i.test(`${e.key} ${e.value}`));

  // Lightweight qwen2.5:7b compatibility smoke
  let compatResult = { skipped: true };
  try {
    const { data: mData } = await reqJson(srv3.baseUrl, '/api/models?provider=ollama');
    const hasCompat = (mData.models || []).some((m) => m.name === COMPAT_MODEL);
    if (hasCompat) {
      const { data: cCompat } = await reqJson(srv3.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: COMPAT_MODEL, tools_enabled: true, web_enabled: false }),
      });
      const tCompat = await sendSseTurn(srv3.baseUrl, cCompat.chat.id, 'What is the current local time and RAM on this Mac? Use system_info.');
      compatResult = {
        model: COMPAT_MODEL,
        verdict: tCompat.turn?.status === 'completed' && tCompat.toolCalls.some((tc) => tc.tool_name === 'system_info' && tc.status === 'ok') ? 'PASS' : 'PARTIAL',
        metrics: summarizeMetrics(tCompat.turn, tCompat.toolCalls),
        reply_preview: (tCompat.turn?.assistant_text || '').slice(0, 220),
      };
    }
  } catch (err) {
    compatResult = { error: String(err?.message || err) };
  }

  return {
    sealed_holdout_prior_turn_save: {
      verdict: savedDateRule ? 'PASS' : 'FAIL',
      saved_entry: savedDateRule ? { key: savedDateRule.key, value: savedDateRule.value } : null,
      metrics: summarizeMetrics(tSave.turn, tSave.toolCalls),
      reply_preview: (tSave.turn?.assistant_text || '').slice(0, 220),
    },
    qwen25_7b_compat_smoke: compatResult,
  };
}

async function main() {
  // Query live Ollama digest for provenance
  const tagsRes = await fetch(`${OLLAMA_URL}/api/tags`).then((r) => r.json());
  const modelMeta = (tagsRes.models || []).find((m) => m.name === PRIMARY_MODEL) || null;
  if (!modelMeta) {
    throw new Error(`Primary model ${PRIMARY_MODEL} not found in local Ollama at ${OLLAMA_URL}`);
  }

  const report = {
    evaluated_at: new Date().toISOString(),
    host: { platform: process.platform, arch: process.arch, release: os.release(), total_ram_gib: Number((os.totalmem() / 1024 ** 3).toFixed(1)) },
    primary_model: { name: PRIMARY_MODEL, digest: modelMeta.digest },
    cloud_spend_usd: 0.0,
    lab002: null,
    lab003: null,
    holdout_and_compat: null,
  };

  const outPath = path.join(EVIDENCE_DIR, 'matched_live_eval.json');
  const reuseLab002 = process.argv.includes('--reuse-lab002') && fs.existsSync(outPath);
  if (reuseLab002) {
    const prev = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    report.lab002 = prev.lab002;
    report.lab002_evaluated_at = prev.evaluated_at;
    report.lab003_evaluated_at = report.evaluated_at;
  } else {
    // Run sequentially on the single Mac M4 so GPU/unified memory contention is 0 and timing is apples-to-apples!
    const srv2 = await startIsolatedServer(LAB002_DIR, 'lab002');
    try {
      report.lab002 = await runSuiteForCandidate(srv2, PRIMARY_MODEL);
      report.lab002_evaluated_at = new Date().toISOString();
    } finally {
      await srv2.stop();
    }
  }

  const srv3 = await startIsolatedServer(LAB003_DIR, 'lab003', { GOBLIN_LAB_APPEARANCE_TOOL: '1' });
  try {
    report.lab003 = await runSuiteForCandidate(srv3, PRIMARY_MODEL);
    report.holdout_and_compat = await runSealedHoldoutAndCompat(srv3);
    report.lab003_evaluated_at = new Date().toISOString();
  } finally {
    await srv3.stop();
  }

  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\nSaved matched live evaluation to ${outPath}`);
  console.log(JSON.stringify({
    lab002_verdicts: Object.fromEntries(Object.entries(report.lab002.tasks).map(([k, v]) => [k, v.verdict])),
    lab003_verdicts: Object.fromEntries(Object.entries(report.lab003.tasks).map(([k, v]) => [k, v.verdict])),
    holdout_verdict: report.holdout_and_compat.sealed_holdout_prior_turn_save.verdict,
    compat_verdict: report.holdout_and_compat.qwen25_7b_compat_smoke.verdict,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
