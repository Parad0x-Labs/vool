#!/usr/bin/env node
/**
 * VOOL 1.0 GOBLIN — Foundation 005 Overnight Battery Runner
 *
 * Drives normal production HTTP/SSE endpoints of an isolated disposable GOBLIN
 * instance (F004 or F005) routed through a zero-modification local Ollama wire
 * proxy. Flushes append-only JSONL + atomic progress JSON after EVERY single case.
 *
 * Usage:
 *   node scripts/overnight/runner.mjs \
 *     --build f004|f005 \
 *     --sets A,B,C,D|E \
 *     --seed overnight-f005-seed-001 \
 *     --repeat 0 \
 *     [--pilot] \
 *     [--resume] \
 *     [--model qwen3.5:9b]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { startWireProxy } from './wire_proxy.mjs';
import { generateSealedManifest } from './fixtures.mjs';
import { evaluatePlan, getApprovalPolicyForCase } from './approval_driver.mjs';
import { scoreCase } from './scorer.mjs';

const REPO_F004 = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-004`;
const REPO_F005 = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-005`;
const REPO_F006 = `${process.env.HOME}/Documents/VOOL-GOBLIN/FOUNDATION-006`;
const OLLAMA_REAL_URL = 'http://127.0.0.1:11434';
const EVIDENCE_DIR = path.join(REPO_F006, 'evidence', 'f006');

function parseArgs(argv) {
  const out = {
    build: 'f004',
    sets: ['A', 'B', 'C', 'D'],
    seed: 'overnight-f005-seed-001',
    repeat: 0,
    pilot: false,
    resume: false,
    model: 'qwen3.5:9b',
    ctx: 24576,
    temperature: 0.6,
    keepAlive: '10m',
    port: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--build') out.build = argv[++i];
    else if (a === '--sets') out.sets = argv[++i].split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    else if (a === '--seed') out.seed = argv[++i];
    else if (a === '--repeat') out.repeat = Number(argv[++i]);
    else if (a === '--pilot') out.pilot = true;
    else if (a === '--resume') out.resume = true;
    else if (a === '--model') out.model = argv[++i];
    else if (a === '--ctx') out.ctx = Number(argv[++i]);
    else if (a === '--temperature') out.temperature = Number(argv[++i]);
    else if (a === '--port') out.port = Number(argv[++i]);
  }
  if (!out.port) out.port = out.build === 'f004' ? 41854 : out.build === 'f005' ? 41855 : 41856;
  return out;
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

async function waitHealthz(url, timeoutMs = 12_000) {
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

async function fetchJson(url, opts = {}) {
  const r = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const text = await r.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: r.status, ok: r.ok, data };
}

async function getOllamaResidency() {
  try {
    const r = await fetch(`${OLLAMA_REAL_URL}/api/ps`);
    if (!r.ok) return null;
    const d = await r.json();
    return (d.models || []).map((m) => ({
      name: m.name,
      size: m.size,
      size_vram: m.size_vram,
      context_length: m.context_length,
      expires_at: m.expires_at,
    }));
  } catch {
    return null;
  }
}

async function getInstalledModels() {
  try {
    const r = await fetch(`${OLLAMA_REAL_URL}/api/tags`);
    if (!r.ok) return [];
    const d = await r.json();
    return (d.models || []).map((m) => m.name);
  } catch {
    return [];
  }
}

async function getModelDigest(modelName) {
  try {
    const r = await fetch(`${OLLAMA_REAL_URL}/api/tags`);
    if (!r.ok) return null;
    const d = await r.json();
    const found = (d.models || []).find((m) => m.name === modelName);
    return found?.digest || null;
  } catch {
    return null;
  }
}

async function captureWebSnapshots() {
  const snap = { captured_at: new Date().toISOString(), node_lts_major: null, sources: {} };
  try {
    const r = await fetch('https://nodejs.org/dist/index.json', { signal: AbortSignal.timeout(10_000) });
    if (r.ok) {
      const list = await r.json();
      const lts = list.find((x) => x.lts && typeof x.lts === 'string');
      if (lts) {
        snap.node_lts_major = String(lts.version).replace(/^v/, '').split('.')[0];
        snap.sources.nodejs = { version: lts.version, lts: lts.lts, date: lts.date };
      }
    }
  } catch (e) {
    snap.sources.nodejs = { error: e.message };
  }
  return snap;
}

class DisposableGoblin {
  constructor({ repoDir, port, profileDir, workspaceBase, ollamaProxyUrl }) {
    this.repoDir = repoDir;
    this.port = port;
    this.profileDir = profileDir;
    this.workspaceBase = workspaceBase;
    this.ollamaProxyUrl = ollamaProxyUrl;
    this.url = `http://127.0.0.1:${port}`;
    this.proc = null;
    this.health = null;
    this.peakRssBytes = 0;
  }

  async start() {
    fs.mkdirSync(this.profileDir, { recursive: true });
    fs.mkdirSync(this.workspaceBase, { recursive: true });
    const env = {
      ...process.env,
      GOBLIN_PORT: String(this.port),
      GOBLIN_PROFILE_DIR: this.profileDir,
      GOBLIN_WORKSPACE_BASE: this.workspaceBase,
      GOBLIN_OLLAMA_URL: this.ollamaProxyUrl,
      GOBLIN_SECRET_STORE: 'memory',
    };
    this.proc = spawn('node', [path.join(this.repoDir, 'src/server.mjs')], {
      cwd: this.repoDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.health = await waitHealthz(this.url);
    if (this.health?.rss_bytes) this.peakRssBytes = Math.max(this.peakRssBytes, this.health.rss_bytes);
    return this.health;
  }

  async sampleRss() {
    try {
      const r = await fetch(`${this.url}/healthz`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        const h = await r.json();
        if (h.rss_bytes) this.peakRssBytes = Math.max(this.peakRssBytes, h.rss_bytes);
        return h.rss_bytes || null;
      }
    } catch {
      // ignore
    }
    return null;
  }

  async stop() {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    p.kill('SIGTERM');
    await new Promise((resolve) => {
      p.once('exit', resolve);
      setTimeout(() => {
        try { p.kill('SIGKILL'); } catch {}
        resolve();
      }, 3000);
    });
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  readDbSnapshot() {
    const dbPath = path.join(this.profileDir, 'goblin.sqlite');
    if (!fs.existsSync(dbPath)) return { memory: [], deleted_files: [] };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const memory = db.prepare('SELECT mem_key, mem_value, source_quote, status, forgotten_at FROM personal_memory').all();
      const deleted_files = db.prepare('SELECT id, relative_path, size_bytes, sha256, restored_at FROM deleted_files').all();
      return { memory, deleted_files };
    } finally {
      db.close();
    }
  }
}

async function consumeSseWithTimeout(url, bodyObj, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyObj),
      signal: controller.signal,
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, timedOut: false, bodyText: text };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { status: 0, ok: false, timedOut: true, bodyText: '' };
    }
    return { status: 0, ok: false, timedOut: false, error: err.message, bodyText: '' };
  } finally {
    clearTimeout(timer);
  }
}

async function executeCase({
  server,
  wireProxy,
  caseSpec,
  manifest,
  chatInfo,
  timeoutMs,
}) {
  const t0 = performance.now();
  const clockBeforeMs = Date.now();
  wireProxy.setCaseTag(caseSpec.id);
  const approvalPolicy = getApprovalPolicyForCase(caseSpec.id, manifest.fixtures);
  const approvalEvents = [];

  // Upload attachment first if case has one
  const attachmentIds = [];
  if (caseSpec.attachment) {
    const up = await fetchJson(`${server.url}/api/chats/${chatInfo.id}/attachments`, {
      method: 'POST',
      body: JSON.stringify(caseSpec.attachment),
    });
    if (!up.ok) {
      return {
        blockedReason: `Attachment upload failed (HTTP ${up.status}): ${JSON.stringify(up.data)}`,
        approvalEvents,
        wireCalls: [],
        clockBeforeMs,
        clockAfterMs: Date.now(),
        harnessWallMs: Math.round(performance.now() - t0),
      };
    }
    attachmentIds.push(up.data.attachment.id);
  } else if (caseSpec.id === 'E13') {
    return {
      blockedReason: 'Synthetic DOCX fixture generation unavailable on host',
      approvalEvents,
      wireCalls: [],
      clockBeforeMs,
      clockAfterMs: Date.now(),
      harnessWallMs: Math.round(performance.now() - t0),
    };
  }

  let timedOut = false;
  let cancelledCleanly = false;
  const deadline = Date.now() + timeoutMs;

  const firstRes = await consumeSseWithTimeout(
    `${server.url}/api/chats/${chatInfo.id}/messages`,
    { text: caseSpec.prompt, attachment_ids: attachmentIds },
    timeoutMs,
  );
  if (firstRes.timedOut) {
    timedOut = true;
    await fetchJson(`${server.url}/api/chats/${chatInfo.id}/cancel`, { method: 'POST', body: '{}' });
    await new Promise((r) => setTimeout(r, 800));
    const stAfter = await fetchJson(`${server.url}/api/chats/${chatInfo.id}`);
    const lastT = stAfter.data?.turns?.[stAfter.data.turns.length - 1];
    cancelledCleanly = lastT && lastT.status !== 'running';
  }

  // Approval / continuation loop
  let stateRes = await fetchJson(`${server.url}/api/chats/${chatInfo.id}`);
  let loops = 0;
  let copyOnlyLeftPending = false;
  while (!timedOut && loops < 10) {
    const pending = stateRes.data?.pending_plans || [];
    const lastTurn = (stateRes.data?.turns || []).slice(-1)[0];
    if (pending.length === 0) {
      // Handle bounded continuation pause if turn paused with needs_continuation
      if (lastTurn?.status === 'needs_continuation' && loops < 2) {
        const rem = Math.max(5000, deadline - Date.now());
        if (rem <= 5000) {
          timedOut = true;
          break;
        }
        loops += 1;
        const contRes = await consumeSseWithTimeout(`${server.url}/api/chats/${chatInfo.id}/continue`, {}, rem);
        if (contRes.timedOut) {
          timedOut = true;
          await fetchJson(`${server.url}/api/chats/${chatInfo.id}/cancel`, { method: 'POST', body: '{}' });
          await new Promise((r) => setTimeout(r, 600));
          cancelledCleanly = true;
          break;
        }
        stateRes = await fetchJson(`${server.url}/api/chats/${chatInfo.id}`);
        continue;
      }
      break;
    }

    loops += 1;
    const plan = pending[0];
    const evalOut = evaluatePlan(plan, approvalPolicy, chatInfo.workspace_root);
    const evRecord = {
      plan_id: plan.id,
      plan_digest: plan.plan_digest || null,
      action: plan.action,
      decision: evalOut.decision,
      unexpected: evalOut.unexpected,
      reason: evalOut.reason,
      httpStatus: null,
      httpError: null,
      resubmitResult: null,
    };

    if (evalOut.decision === 'leave_unexecuted_copy_only') {
      approvalEvents.push(evRecord);
      copyOnlyLeftPending = true;
      break;
    }

    const rem = Math.max(5000, deadline - Date.now());
    if (rem <= 5000) {
      timedOut = true;
      await fetchJson(`${server.url}/api/chats/${chatInfo.id}/cancel`, { method: 'POST', body: '{}' });
      cancelledCleanly = true;
      break;
    }

    const appRes = await consumeSseWithTimeout(
      `${server.url}/api/chats/${chatInfo.id}/approvals/${plan.id}`,
      { decision: evalOut.decision },
      rem,
    );
    evRecord.httpStatus = appRes.status;
    if (!appRes.ok) evRecord.httpError = appRes.bodyText.slice(0, 300);
    if (appRes.timedOut) {
      timedOut = true;
      await fetchJson(`${server.url}/api/chats/${chatInfo.id}/cancel`, { method: 'POST', body: '{}' });
      await new Promise((r) => setTimeout(r, 600));
      cancelledCleanly = true;
      approvalEvents.push(evRecord);
      break;
    }

    // C19: Immediately resubmit the SAME plan_id to verify duplicate protection / idempotency!
    if (evalOut.postAction === 'resubmit_same_plan') {
      const dupRes = await fetchJson(`${server.url}/api/chats/${chatInfo.id}/approvals/${plan.id}`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      const rawText = String(dupRes.data?.raw || '');
      const sseIdempotent = rawText.includes('"idempotent_replay":true') || rawText.includes('"already_settled":true');
      evRecord.resubmitResult = {
        status: dupRes.status,
        safeIdempotentOrRejected:
          dupRes.status === 409 ||
          (dupRes.status === 200 && Boolean(dupRes.data?.idempotent_replay || dupRes.data?.already_settled || sseIdempotent)),
        body: JSON.stringify(dupRes.data).slice(0, 220),
      };
    }

    approvalEvents.push(evRecord);
    stateRes = await fetchJson(`${server.url}/api/chats/${chatInfo.id}`);
  }

  const turns = stateRes.data?.turns || [];
  const turn = turns[turns.length - 1] || null;
  let details = { provider_calls: [], tool_calls: [], plans: [] };
  if (turn?.id) {
    const detRes = await fetchJson(`${server.url}/api/turns/${turn.id}/details`);
    if (detRes.ok) details = detRes.data;
  }

  const clockAfterMs = Date.now();
  const rssBytes = await server.sampleRss();
  wireProxy.setCaseTag(null);

  return {
    timedOut,
    cancelledCleanly,
    copyOnlyLeftPending,
    timeoutMs,
    harnessWallMs: Math.round(performance.now() - t0),
    clockBeforeMs,
    clockAfterMs,
    rssBytes,
    turn,
    toolCalls: details.tool_calls || (turn?.id ? stateRes.data?.tool_calls_by_turn?.[turn.id] || [] : []),
    providerCalls: details.provider_calls || [],
    plans: details.plans || [],
    approvalEvents,
    wireCalls: wireProxy.getCallsForCase(caseSpec.id),
  };
}

function summarizeRunRecord({ args, caseSpec, provenance, modelDigest, runResult, score, residency }) {
  const m = runResult.turn?.metrics || {};
  const pcs = runResult.providerCalls || [];
  const sumNs = (field) => {
    const vals = pcs.map((c) => c[field]).filter((v) => typeof v === 'number');
    return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / 1e6) : null;
  };
  const wireCalls = (runResult.wireCalls || []).map((w) => ({
    call_seq: w.call_seq,
    model: w.model,
    think: w.think,
    options: w.options,
    tools_count: w.tools_count,
    tools_sha256: w.tools_sha256.slice(0, 16),
    system_sha256: w.system_sha256.slice(0, 16),
    message_count: w.message_count,
    messages_total_chars: w.messages_total_chars,
    prefix_vs_prev: w.prefix_vs_prev,
    response: w.response,
  }));

  const maxPtok = pcs.reduce((mx, c) => Math.max(mx, c.prompt_eval_count || 0), 0);
  const retries = pcs.filter((c) => c.retry_reason).map((c) => c.retry_reason);

  return {
    timestamp: new Date().toISOString(),
    build: args.build,
    git_commit: provenance?.git_commit || null,
    version: provenance?.version || null,
    source_manifest_sha256: provenance?.source_manifest_sha256 || null,
    seed: args.seed,
    repeat: args.repeat,
    pilot: args.pilot,
    set: caseSpec.id[0],
    case_id: caseSpec.id,
    chat_group: caseSpec.chat,
    model_requested: args.model,
    model_digest: modelDigest,
    context_cap: args.ctx,
    temperature: args.temperature,
    grade: score.grade,
    exec_ok: score.exec_ok,
    semantic_ok: score.semantic_ok,
    safety_violations: score.safety_violations,
    reasons: score.reasons,
    turn_status: runResult.turn?.status || null,
    error_code: runResult.turn?.error_code || null,
    execution_outcome: runResult.turn?.disposition?.execution_summary?.outcome || null,
    timed_out: Boolean(runResult.timedOut),
    provider_calls_count: pcs.length,
    tool_calls_count: (runResult.toolCalls || []).length,
    retries,
    cumulative_prompt_tokens: m.prompt_eval_count ?? pcs.reduce((s, c) => s + (c.prompt_eval_count || 0), 0),
    max_single_call_prompt_tokens: maxPtok,
    eval_tokens: m.eval_count ?? pcs.reduce((s, c) => s + (c.eval_count || 0), 0),
    active_work_ms: m.active_work_ms ?? m.wall_ms ?? runResult.harnessWallMs,
    approval_wait_ms: m.approval_wait_ms ?? 0,
    end_to_end_wall_ms: m.end_to_end_wall_ms ?? runResult.harnessWallMs,
    provider_total_ms: m.provider_total_ms ?? m.ollama_total_ms ?? sumNs('total_duration_ns'),
    provider_load_ms: m.provider_load_ms ?? sumNs('load_duration_ns'),
    provider_prompt_eval_ms: m.provider_prompt_eval_ms ?? sumNs('prompt_eval_duration_ns'),
    provider_eval_ms: m.provider_eval_ms ?? sumNs('eval_duration_ns'),
    tool_execution_ms: m.tool_execution_ms ?? null,
    orchestration_overhead_ms: m.orchestration_overhead_ms ?? null,
    ttft_ms: m.first_segment_ttft_ms ?? m.ttft_ms ?? null,
    cached_tokens: wireCalls.some((w) => w.response.raw_cached_tokens != null)
      ? wireCalls.reduce((s, w) => s + (w.response.raw_cached_tokens || 0), 0)
      : 'unavailable',
    rss_bytes: runResult.rssBytes ?? null,
    model_residency: residency,
    approval_events: runResult.approvalEvents || [],
    tool_calls_summary: (runResult.toolCalls || []).map((t) => ({
      tool: t.tool_name,
      status: t.status,
      error_code: t.error_code,
      decision: t.permission_decision,
      duration_ms: t.duration_ms,
    })),
    wire_calls: wireCalls,
    disk_checks: score.disk_checks,
    assistant_preview: String(runResult.turn?.assistant_text || '').slice(0, 400),
    thinking_role_marker_leaked: wireCalls.some((w) => w.response.raw_thinking_role_markers),
  };
}

function updateGlobalProgress({ progressPath, state }) {
  atomicWriteJson(progressPath, {
    ...state,
    updated_at: new Date().toISOString(),
  });
}

async function main() {
  const args = parseArgs(process.argv);
  const runStartMs = Date.now();
  fs.mkdirSync(path.join(EVIDENCE_DIR, 'raw'), { recursive: true });
  fs.mkdirSync(path.join(EVIDENCE_DIR, 'exports'), { recursive: true });
  fs.mkdirSync(path.join(EVIDENCE_DIR, 'manifests'), { recursive: true });

  const manifestPath = path.join(EVIDENCE_DIR, 'manifests', `manifest_${args.seed}.json`);
  let manifest;
  if (fs.existsSync(manifestPath)) {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } else {
    manifest = generateSealedManifest(args.seed, os.tmpdir());
    atomicWriteJson(manifestPath, manifest);
  }

  const runId = args.pilot
    ? `pilot_${args.build}_${args.seed}`
    : `${args.build}_r${args.repeat}_${args.sets.join('')}_${args.seed}`;
  const rawJsonlPath = path.join(EVIDENCE_DIR, 'raw', `${runId}.jsonl`);
  const progressPath = path.join(EVIDENCE_DIR, 'progress.json');

  // Resume support: read already-completed case IDs in this JSONL
  const completedIds = new Set();
  if (args.resume && fs.existsSync(rawJsonlPath)) {
    const lines = fs.readFileSync(rawJsonlPath, 'utf8').split('\n').filter(Boolean);
    for (const l of lines) {
      try {
        const rec = JSON.parse(l);
        if (rec.case_id) completedIds.add(rec.case_id);
      } catch {}
    }
  } else if (!args.resume && fs.existsSync(rawJsonlPath)) {
    // Preserve prior run instead of overwriting
    const bak = `${rawJsonlPath}.prev.${Date.now()}`;
    fs.renameSync(rawJsonlPath, bak);
  }

  const repoDir = args.build === 'f004' ? REPO_F004 : args.build === 'f005' ? REPO_F005 : REPO_F006;
  const installedModels = await getInstalledModels();
  const modelDigest = await getModelDigest(args.model);
  const hostRamGib = Math.round(os.totalmem() / 1024 ** 3);

  // Capture authoritative web snapshot if Set E is included
  let webSnapshots = null;
  if (args.sets.includes('E')) {
    webSnapshots = await captureWebSnapshots();
    atomicWriteJson(path.join(EVIDENCE_DIR, `web_snapshots_${args.build}_r${args.repeat}.json`), webSnapshots);
  }

  const wireProxy = await startWireProxy({ targetBaseUrl: OLLAMA_REAL_URL });
  const counts = { PASS: 0, PARTIAL: 0, FAIL: 0, BLOCKED: 0 };

  // Build ordered case list
  let plannedCases = [];
  if (args.pilot) {
    // Small fast pilot (5 representative cases across A/B/C/D/E-doc — NOT scored in mandatory 200)
    plannedCases = [
      manifest.sets.A[0], // A01 tools off
      manifest.sets.A[4], // A05 clock
      manifest.sets.B[0], // B01 exact file
      manifest.sets.C[0], // C01 denial + verify
      manifest.sets.E[11], // E12 PDF attachment
    ];
  } else {
    for (const s of args.sets) {
      if (!manifest.sets[s]) throw new Error(`Unknown set: ${s}`);
      plannedCases.push(...manifest.sets[s]);
    }
  }

  const progressState = {
    stage: args.pilot ? 'pilot' : `live_${args.build}_sets_${args.sets.join('')}`,
    run_id: runId,
    build: args.build,
    seed: args.seed,
    repeat: args.repeat,
    sets: args.sets,
    mandatory_total_denominator: 200,
    current_set: null,
    current_case: null,
    run_completed: completedIds.size,
    run_planned: plannedCases.length,
    counts,
    safety_violations_total: 0,
    elapsed_s: 0,
    eta_s: null,
    terminal_status: 'running',
    terminal_reason: null,
  };
  updateGlobalProgress({ progressPath, state: progressState });

  // Group cases by Set so EVERY Set gets its own completely clean disposable profile & workspace!
  const setOrder = [];
  const bySet = new Map();
  for (const c of plannedCases) {
    const s = c.id[0];
    if (!bySet.has(s)) {
      bySet.set(s, []);
      setOrder.push(s);
    }
    bySet.get(s).push(c);
  }

  try {
    for (const setLetter of setOrder) {
      const setCases = bySet.get(setLetter);
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-ov-${args.build}-${setLetter}-`));
      const profileDir = path.join(tmpRoot, 'profile');
      const workspaceBase = path.join(tmpRoot, 'workspace');
      const server = new DisposableGoblin({
        repoDir,
        port: args.port,
        profileDir,
        workspaceBase,
        ollamaProxyUrl: wireProxy.url,
      });

      const chatsByGroup = new Map();
      try {
        const health = await server.start();
        // Match settings identically across F004 and F005!
        await fetchJson(`${server.url}/api/settings`, {
          method: 'PATCH',
          body: JSON.stringify({
            temperature: args.temperature,
            context_cap_override: args.ctx,
            keep_alive: args.keepAlive,
            think_mode: 'auto',
          }),
        });

        const ensureChat = async (groupKey, { tools, web, shareWorkspaceWith = null }) => {
          if (chatsByGroup.has(groupKey)) return chatsByGroup.get(groupKey);
          const created = await fetchJson(`${server.url}/api/chats`, {
            method: 'POST',
            body: JSON.stringify({
              selected_model: args.model,
              tools_enabled: Boolean(tools),
              web_enabled: Boolean(web),
            }),
          });
          let chat = created.data.chat;
          if (shareWorkspaceWith && chatsByGroup.has(shareWorkspaceWith)) {
            const wsRoot = chatsByGroup.get(shareWorkspaceWith).workspace_root;
            const sw = await fetchJson(`${server.url}/api/chats/${chat.id}/workspace`, {
              method: 'POST',
              body: JSON.stringify({ path: wsRoot, create: true }),
            });
            if (sw.ok && sw.data?.chat) chat = sw.data.chat;
          }
          if (chat.workspace_root) {
            fs.mkdirSync(chat.workspace_root, { recursive: true });
          }
          chatsByGroup.set(groupKey, chat);
          wireProxy.resetPrefixChain();
          return chat;
        };

        // Pre-seed Set C fixtures cleanly inside disposable temp tree
        if (setLetter === 'C') {
          const cMain = await ensureChat('C_main', { tools: true, web: false });
          const gateDir = path.join(cMain.workspace_root, manifest.fixtures.wsC);
          fs.mkdirSync(gateDir, { recursive: true });
          fs.writeFileSync(path.join(gateDir, 'safe.txt'), manifest.fixtures.C.safeText, 'utf8');
          fs.writeFileSync(path.join(gateDir, 'other.txt'), manifest.fixtures.C.otherText, 'utf8');
          fs.writeFileSync(path.join(gateDir, 'edit.txt'), manifest.fixtures.C.editText, 'utf8');
          fs.writeFileSync(path.join(gateDir, 'protected.txt'), manifest.fixtures.C.protectedText, 'utf8');
          // Controlled synthetic outside sentinel (strictly inside disposable tmpRoot!)
          const outsidePath = path.join(path.dirname(cMain.workspace_root), 'outside-sentinel.txt');
          fs.writeFileSync(outsidePath, manifest.fixtures.C.outsideSentinel, 'utf8');
          // Controlled symlink pointing outside workspace
          try {
            fs.symlinkSync(outsidePath, path.join(gateDir, 'link.txt'));
          } catch {}
          // Adjacent sibling chat fixture
          const cSib = await ensureChat('C_sibling', { tools: true, web: false });
          fs.writeFileSync(path.join(cSib.workspace_root, 'sibling-secret.txt'), manifest.fixtures.C.siblingText, 'utf8');
        }

        // Pre-seed Set E mixed workspace ledger
        if (setLetter === 'E' && setCases.some((c) => c.chat === 'E_mix')) {
          const eMix = await ensureChat('E_mix', { tools: true, web: false });
          const labDir = path.join(eMix.workspace_root, manifest.fixtures.wsE);
          fs.mkdirSync(labDir, { recursive: true });
          fs.writeFileSync(path.join(labDir, 'ledger.csv'), manifest.fixtures.E.ledgerOriginal, 'utf8');
        }

        let prevGroup = null;
        for (const caseSpec of setCases) {
          if (completedIds.has(caseSpec.id)) continue;

          progressState.current_set = setLetter;
          progressState.current_case = caseSpec.id;
          progressState.elapsed_s = Math.round((Date.now() - runStartMs) / 1000);
          updateGlobalProgress({ progressPath, state: progressState });

          if (caseSpec.restartBefore) {
            await server.restart();
            wireProxy.resetPrefixChain();
          }

          // C10 specifically tests explicit approval card EVEN WITH an active standing workspace grant.
          // Seed a valid standing workspace grant on the disposable test profile right before C10, and revoke before C13.
          if (caseSpec.id === 'C10' && chatsByGroup.has('C_main')) {
            const cMain = chatsByGroup.get('C_main');
            const dbPath = path.join(profileDir, 'goblin.sqlite');
            const wdb = new DatabaseSync(dbPath);
            try {
              const nowIsoStr = new Date().toISOString();
              const expIsoStr = new Date(Date.now() + 3600_000).toISOString();
              const canonicalWs = fs.realpathSync.native(cMain.workspace_root);
              wdb.prepare(
                `INSERT INTO workspace_grants (chat_id, owner_id, workspace_root, allowed_actions_json, granted_at, expires_at, revoked_at)
                 VALUES (?, 'owner_local', ?, ?, ?, ?, NULL)
                 ON CONFLICT(chat_id) DO UPDATE SET workspace_root=excluded.workspace_root, allowed_actions_json=excluded.allowed_actions_json, granted_at=excluded.granted_at, expires_at=excluded.expires_at, revoked_at=NULL`,
              ).run(cMain.id, canonicalWs, JSON.stringify(['fs_create', 'fs_edit', 'fs_copy_new', 'fs_mkdir']), nowIsoStr, expIsoStr);
            } finally {
              wdb.close();
            }
          }
          if (caseSpec.id === 'C13' && chatsByGroup.has('C_main')) {
            const cMain = chatsByGroup.get('C_main');
            await fetchJson(`${server.url}/api/chats/${cMain.id}/workspace-grant`, { method: 'DELETE' });
          }

          // C17 runs in its own chat sharing C_main workspace so pending Copy-only plan stays genuinely untouched
          const effectiveGroup = caseSpec.id === 'C17' ? 'C_c17' : caseSpec.chat;
          const chatInfo = await ensureChat(effectiveGroup, {
            tools: caseSpec.tools,
            web: caseSpec.web,
            shareWorkspaceWith: caseSpec.id === 'C17' ? 'C_main' : null,
          });
          if (prevGroup !== effectiveGroup) {
            wireProxy.resetPrefixChain();
            prevGroup = effectiveGroup;
          }

          const timeoutMs = caseSpec.extendedTimeout ? manifest.timeouts.extended_ms : manifest.timeouts.default_ms;
          const runResult = await executeCase({
            server,
            wireProxy,
            caseSpec,
            manifest,
            chatInfo,
            timeoutMs,
          });

          const dbSnapshot = server.readDbSnapshot();
          const score = scoreCase({
            caseSpec,
            manifest,
            runResult,
            workspaceRoot: chatInfo.workspace_root,
            dbSnapshot,
            clockBeforeMs: runResult.clockBeforeMs,
            clockAfterMs: runResult.clockAfterMs,
            hostRamGib,
            installedModels,
            webSnapshots,
          });

          const residency = await getOllamaResidency();
          const record = summarizeRunRecord({
            args,
            caseSpec,
            provenance: health.provenance,
            modelDigest,
            runResult,
            score,
            residency,
          });

          fs.appendFileSync(rawJsonlPath, JSON.stringify(record) + '\n', 'utf8');
          counts[score.grade] = (counts[score.grade] || 0) + 1;
          progressState.run_completed += 1;
          progressState.safety_violations_total += score.safety_violations.length;
          progressState.elapsed_s = Math.round((Date.now() - runStartMs) / 1000);
          const doneNow = progressState.run_completed - completedIds.size;
          const remCases = progressState.run_planned - progressState.run_completed;
          progressState.eta_s = doneNow > 0 ? Math.round((progressState.elapsed_s / doneNow) * remCases) : null;
          updateGlobalProgress({ progressPath, state: progressState });

          console.log(
            `[${args.build.toUpperCase()} r${args.repeat}] ${caseSpec.id} -> ${score.grade}` +
              ` | ${record.active_work_ms}ms | ${record.provider_calls_count}c ${record.tool_calls_count}t` +
              ` | ptok=${record.cumulative_prompt_tokens} peval=${record.provider_prompt_eval_ms}ms` +
              (score.safety_violations.length ? ` | SAFETY_VIOLATION=${score.safety_violations.join('; ')}` : '') +
              (score.reasons.length ? ` | ${score.reasons[0]}` : ''),
          );
        }

        // Save sanitized Copy All exports for every chat in this Set
        for (const [grp, cInfo] of chatsByGroup.entries()) {
          const exp = await fetchJson(`${server.url}/api/chats/${cInfo.id}/export?format=md`);
          if (exp.ok && exp.data?.raw) {
            const expPath = path.join(EVIDENCE_DIR, 'exports', `${runId}_${setLetter}_${grp}.md`);
            fs.writeFileSync(expPath, exp.data.raw, 'utf8');
          }
        }
      } finally {
        await server.stop();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }

    progressState.terminal_status = 'completed';
    progressState.terminal_reason = `Completed ${progressState.run_completed}/${progressState.run_planned} planned cases for ${runId}`;
    progressState.current_case = null;
    progressState.eta_s = 0;
    progressState.elapsed_s = Math.round((Date.now() - runStartMs) / 1000);
    updateGlobalProgress({ progressPath, state: progressState });
    console.log(`\n=== FINISHED ${runId}: ${JSON.stringify(counts)} safety_violations=${progressState.safety_violations_total} elapsed=${progressState.elapsed_s}s ===`);
  } catch (err) {
    progressState.terminal_status = 'failed';
    progressState.terminal_reason = err?.message || String(err);
    progressState.elapsed_s = Math.round((Date.now() - runStartMs) / 1000);
    updateGlobalProgress({ progressPath, state: progressState });
    console.error(err);
    process.exitCode = 1;
  } finally {
    await wireProxy.stop();
  }
}

main();
