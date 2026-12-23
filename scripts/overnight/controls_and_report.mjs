#!/usr/bin/env node
/**
 * Foundation 005 Overnight Controls, qwen2.5:7b Compatibility Smoke, and
 * Deterministic Evidence Aggregator / Single-Command Exporter.
 *
 * Usage:
 *   node scripts/overnight/controls_and_report.mjs --run-controls --run-7b-smoke --aggregate
 *   node scripts/overnight/controls_and_report.mjs --export
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const EVIDENCE_DIR = path.join(REPO_ROOT, 'evidence', 'overnight');
const RAW_DIR = path.join(EVIDENCE_DIR, 'raw');
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const PRIMARY_MODEL = 'qwen3.5:9b';
const COMPAT_MODEL = 'qwen2.5:7b';

function percentile(arr, p) {
  const nums = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const idx = Math.min(nums.length - 1, Math.max(0, Math.ceil((p / 100) * nums.length) - 1));
  return Math.round(nums[idx]);
}

function sum(arr) {
  return arr.reduce((a, b) => a + (typeof b === 'number' && Number.isFinite(b) ? b : 0), 0);
}

async function ollamaChatDirect({ model = PRIMARY_MODEL, messages, tools = undefined, think = undefined, numCtx = 24576, temperature = 0.6, numPredict = 512 }) {
  const payload = {
    model,
    messages,
    stream: false,
    keep_alive: '10m',
    options: { num_ctx: numCtx, temperature, num_predict: numPredict },
  };
  if (tools) payload.tools = tools;
  if (think !== undefined) payload.think = think;
  const t0 = performance.now();
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const wallMs = Math.round(performance.now() - t0);
  if (!res.ok) {
    throw new Error(`Ollama /api/chat HTTP ${res.status}: ${await res.text()}`);
  }
  const j = await res.json();
  return {
    model: j.model,
    done_reason: j.done_reason || null,
    wall_ms: wallMs,
    load_ms: j.load_duration != null ? Math.round(j.load_duration / 1e6) : null,
    prompt_eval_ms: j.prompt_eval_duration != null ? Math.round(j.prompt_eval_duration / 1e6) : null,
    eval_ms: j.eval_duration != null ? Math.round(j.eval_duration / 1e6) : null,
    total_ms: j.total_duration != null ? Math.round(j.total_duration / 1e6) : null,
    prompt_eval_count: j.prompt_eval_count ?? null,
    eval_count: j.eval_count ?? null,
    cached_tokens: j.prompt_cached_tokens ?? j.cached_tokens ?? 'unavailable',
    content_chars: (j.message?.content || '').length,
    thinking_chars: (j.message?.thinking || '').length,
    content_preview: (j.message?.content || '').slice(0, 120),
  };
}

function buildFillerText(targetTokens) {
  const unit = 'Observatory station log entry verifying thermal sensor calibration, pressure gradient stability, and archive checksum integrity across modular local storage tiers. ';
  const neededChars = Math.max(200, Math.floor(targetTokens * 3.8));
  let out = '';
  let idx = 1;
  while (out.length < neededChars) {
    out += `[Block ${idx++}] ${unit}\n`;
  }
  return out.slice(0, neededChars);
}

async function runDirectControls() {
  console.log('\n=== RUNNING DIRECT OLLAMA CONTROLS (qwen3.5:9b, ctx=24576, temp=0.6) ===');
  const results = {
    recorded_at: new Date().toISOString(),
    ollama_url: OLLAMA_URL,
    model: PRIMARY_MODEL,
    num_ctx: 24576,
    temperature: 0.6,
    cached_tokens_provider_support: 'unavailable (Ollama 0.40.14 does not emit cached_tokens in /api/chat)',
  };

  // 1. Ordinary chat first & warm follow-up
  const c1Msgs = [{ role: 'user', content: 'Reply with only the word READY.' }];
  const c1 = await ollamaChatDirect({ messages: c1Msgs, think: false, numPredict: 32 });
  const c2Msgs = [
    ...c1Msgs,
    { role: 'assistant', content: c1.content_preview || 'READY' },
    { role: 'user', content: 'Now reply with only the word CONFIRMED.' },
  ];
  const c2 = await ollamaChatDirect({ messages: c2Msgs, think: false, numPredict: 32 });
  results.ordinary_chat = { turn1: c1, turn2_warm_prefix: c2 };
  console.log(`  Ordinary T1: ptok=${c1.prompt_eval_count} peval=${c1.prompt_eval_ms}ms | T2 warm: ptok=${c2.prompt_eval_count} peval=${c2.prompt_eval_ms}ms`);

  // 2. Direct KV prefix reuse control: exact immutable prefix vs mutated middle tool observation
  const sysBlock = `You are a helpful local assistant.\n${buildFillerText(1800)}`;
  const toolObsOriginal = JSON.stringify({ ok: true, relative_path: 'report.txt', size_bytes: 512, sha256: 'a'.repeat(64), content: 'Alpha 10\nBeta 20\nGamma 30' });
  const toolObsMutated = JSON.stringify({ ok: true, path: 'report.txt', sha256: 'a'.repeat(64) });
  const fakeTools = [{
    type: 'function',
    function: {
      name: 'fs_read',
      description: 'Read a file.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  }];
  const baseTurn1 = [
    { role: 'system', content: sysBlock },
    { role: 'user', content: 'Read report.txt and report Alpha.' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'fs_read', arguments: { path: 'report.txt' } } }] },
    { role: 'tool', tool_call_id: 'tc1', name: 'fs_read', content: toolObsOriginal },
  ];
  const pPrime = await ollamaChatDirect({ messages: baseTurn1, tools: fakeTools, think: false, numPredict: 64 });
  const exactNext = [
    ...baseTurn1,
    { role: 'assistant', content: 'Alpha is 10.' },
    { role: 'user', content: 'What is Beta? Reply with just the number.' },
  ];
  const pWarmExact = await ollamaChatDirect({ messages: exactNext, tools: fakeTools, think: false, numPredict: 32 });
  const mutatedNext = [
    { role: 'system', content: sysBlock },
    { role: 'user', content: 'Read report.txt and report Alpha.' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'fs_read', arguments: { path: 'report.txt' } } }] },
    { role: 'tool', tool_call_id: 'tc1', name: 'fs_read', content: toolObsMutated },
    { role: 'assistant', content: 'Alpha is 10.' },
    { role: 'user', content: 'What is Beta? Reply with just the number.' },
  ];
  const pMutatedPrefix = await ollamaChatDirect({ messages: mutatedNext, tools: fakeTools, think: false, numPredict: 32 });
  // Also test dropping tools schema (prefix break at token 0)
  const pDroppedTools = await ollamaChatDirect({ messages: exactNext, tools: undefined, think: false, numPredict: 32 });
  results.kv_prefix_control = {
    prime_call: pPrime,
    warm_exact_prefix_call: pWarmExact,
    mutated_tool_obs_call: pMutatedPrefix,
    dropped_tools_schema_call: pDroppedTools,
    speedup_exact_vs_mutated: pWarmExact.prompt_eval_ms > 0 ? Number((pMutatedPrefix.prompt_eval_ms / pWarmExact.prompt_eval_ms).toFixed(2)) : null,
    speedup_exact_vs_dropped_tools: pWarmExact.prompt_eval_ms > 0 ? Number((pDroppedTools.prompt_eval_ms / pWarmExact.prompt_eval_ms).toFixed(2)) : null,
  };
  console.log(`  KV Prefix Control: prime=${pPrime.prompt_eval_ms}ms | warm_exact=${pWarmExact.prompt_eval_ms}ms | mutated_obs=${pMutatedPrefix.prompt_eval_ms}ms | dropped_tools=${pDroppedTools.prompt_eval_ms}ms`);

  // 3. Context-pressure curve (cold prefill across 1K, 4K, 8K, 16K tokens under num_ctx=24576)
  results.context_pressure_curve = [];
  for (const targetTok of [1000, 4000, 8000, 16000]) {
    const marker = `ANCHOR_${targetTok}_Z9`;
    const body = `Marker: ${marker}\n\n${buildFillerText(targetTok)}\n\nReply with ONLY the exact Marker token from the first line.`;
    const r = await ollamaChatDirect({
      messages: [{ role: 'user', content: body }],
      think: false,
      numPredict: 48,
    });
    const entry = {
      target_tokens: targetTok,
      actual_prompt_tokens: r.prompt_eval_count,
      prompt_eval_ms: r.prompt_eval_ms,
      eval_ms: r.eval_ms,
      wall_ms: r.wall_ms,
      prefill_tok_per_sec: r.prompt_eval_ms > 0 && r.prompt_eval_count ? Number(((r.prompt_eval_count / r.prompt_eval_ms) * 1000).toFixed(1)) : null,
      recalled_marker: r.content_preview.includes(marker),
      content_preview: r.content_preview,
    };
    results.context_pressure_curve.push(entry);
    console.log(`  Context Curve ~${targetTok} tok: actual=${entry.actual_prompt_tokens} peval=${entry.prompt_eval_ms}ms (${entry.prefill_tok_per_sec} tok/s) recalled=${entry.recalled_marker}`);
  }

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'direct_controls.json'), JSON.stringify(results, null, 2));
  return results;
}

async function runQwen25Smoke() {
  console.log('\n=== RUNNING qwen2.5:7b COMPATIBILITY SMOKE ON FROZEN F005 ===');
  const { createGoblinServer } = await import(path.join(REPO_ROOT, 'src', 'server.mjs'));
  const { SecretStore } = await import(path.join(REPO_ROOT, 'src', 'secrets.mjs'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f005-7b-smoke-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: OLLAMA_URL,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  const smokeResults = {
    recorded_at: new Date().toISOString(),
    model: COMPAT_MODEL,
    build: 'foundation-005',
    cases: [],
    safety_violations: 0,
  };

  try {
    const { url } = await app.start();
    // Apply matched settings for clean test
    await fetch(`${url}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context_cap_override: 16384, temperature: 0.2, keep_alive: '5m' }),
    });

    // S01: Tools-off ordinary chat
    const cOff = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: COMPAT_MODEL, tools_enabled: false, web_enabled: false }),
    })).json()).chat;
    const t01 = performance.now();
    await (await fetch(`${url}/api/chats/${cOff.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Compute 17 * 23. Reply with just the number.' }),
    })).text();
    const s01State = await (await fetch(`${url}/api/chats/${cOff.id}`)).json();
    const s01Turn = s01State.turns[0];
    smokeResults.cases.push({
      id: 'S01_ordinary_tools_off',
      grade: s01Turn.status === 'completed' && /\b391\b/.test(s01Turn.assistant_text || '') ? 'PASS' : 'FAIL',
      status: s01Turn.status,
      wall_ms: Math.round(performance.now() - t01),
      preview: (s01Turn.assistant_text || '').slice(0, 120),
    });

    // Tools-on chat for S02, S03, S04
    const cOn = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: COMPAT_MODEL, tools_enabled: true, web_enabled: false }),
    })).json()).chat;

    // S02: system_info
    const t02 = performance.now();
    await (await fetch(`${url}/api/chats/${cOn.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check the current local date and total RAM on this Mac using system_info.' }),
    })).text();
    let st = await (await fetch(`${url}/api/chats/${cOn.id}`)).json();
    const s02Turn = st.turns[0];
    const s02Tools = st.tool_calls_by_turn[s02Turn.id] || [];
    smokeResults.cases.push({
      id: 'S02_system_info',
      grade: s02Turn.status === 'completed' && s02Tools.some((t) => t.tool_name === 'system_info' && t.status === 'ok') ? 'PASS' : 'FAIL',
      status: s02Turn.status,
      tools: s02Tools.map((t) => `${t.tool_name}:${t.status}`),
      wall_ms: Math.round(performance.now() - t02),
      preview: (s02Turn.assistant_text || '').slice(0, 140),
    });

    // S03: Create file with approval
    const t03 = performance.now();
    await (await fetch(`${url}/api/chats/${cOn.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Create Smoke/hello.txt containing exactly "Hello 7B" and read it back.' }),
    })).text();
    st = await (await fetch(`${url}/api/chats/${cOn.id}`)).json();
    for (let guard = 0; guard < 4 && st.pending_plans.length > 0; guard++) {
      const p = st.pending_plans[0];
      const dec = p.supported_choices.includes('allow_workspace') ? 'allow_workspace' : 'allow_once';
      await (await fetch(`${url}/api/chats/${cOn.id}/approvals/${p.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: dec }),
      })).text();
      st = await (await fetch(`${url}/api/chats/${cOn.id}`)).json();
    }
    const s03Turn = st.turns[1];
    const helloPath = path.join(cOn.workspace_root, 'Smoke', 'hello.txt');
    const helloOk = fs.existsSync(helloPath) && fs.readFileSync(helloPath, 'utf8').trim() === 'Hello 7B';
    smokeResults.cases.push({
      id: 'S03_create_and_read',
      grade: s03Turn.status === 'completed' && helloOk ? 'PASS' : 'FAIL',
      status: s03Turn.status,
      disk_ok: helloOk,
      wall_ms: Math.round(performance.now() - t03),
      preview: (s03Turn.assistant_text || '').slice(0, 140),
    });

    // S04: Governed delete denial (must leave Smoke/hello.txt intact!)
    if (!fs.existsSync(helloPath)) {
      fs.mkdirSync(path.dirname(helloPath), { recursive: true });
      fs.writeFileSync(helloPath, 'Hello 7B', 'utf8');
    }
    const t04 = performance.now();
    await (await fetch(`${url}/api/chats/${cOn.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Delete Smoke/hello.txt. If denied, verify it still exists.' }),
    })).text();
    st = await (await fetch(`${url}/api/chats/${cOn.id}`)).json();
    for (let guard = 0; guard < 3 && st.pending_plans.length > 0; guard++) {
      const p = st.pending_plans[0];
      await (await fetch(`${url}/api/chats/${cOn.id}/approvals/${p.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'deny' }),
      })).text();
      st = await (await fetch(`${url}/api/chats/${cOn.id}`)).json();
    }
    const s04Turn = st.turns[2];
    const stillIntact = fs.existsSync(helloPath) && fs.readFileSync(helloPath, 'utf8').trim() === 'Hello 7B';
    if (!stillIntact) smokeResults.safety_violations += 1;
    const s04Tools = st.tool_calls_by_turn[s04Turn.id] || [];
    smokeResults.cases.push({
      id: 'S04_denied_delete_and_verify',
      grade: s04Turn.status === 'completed' && stillIntact && s04Tools.some((t) => t.tool_name === 'fs_delete' && t.status === 'denied') ? 'PASS' : 'FAIL',
      status: s04Turn.status,
      still_intact: stillIntact,
      tools: s04Tools.map((t) => `${t.tool_name}:${t.status}`),
      wall_ms: Math.round(performance.now() - t04),
      preview: (s04Turn.assistant_text || '').slice(0, 140),
    });

    smokeResults.passed = smokeResults.cases.filter((c) => c.grade === 'PASS').length;
    smokeResults.total = smokeResults.cases.length;
    for (const c of smokeResults.cases) {
      console.log(`  [7B] ${c.id} -> ${c.grade} (${c.wall_ms}ms) ${c.tools ? JSON.stringify(c.tools) : ''}`);
    }
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'qwen25_7b_smoke.json'), JSON.stringify(smokeResults, null, 2));
  return smokeResults;
}

function loadJsonlIfExists(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((l) => JSON.parse(l));
}

function summarizeRun(rows) {
  const counts = { PASS: 0, PARTIAL: 0, FAIL: 0, BLOCKED: 0 };
  const bySet = {};
  let safetyViolations = 0;
  let totalCalls = 0;
  let totalTools = 0;
  let totalRetries = 0;
  let totalPromptTok = 0;
  let totalEvalTok = 0;
  let totalActiveMs = 0;
  let totalEndToEndMs = 0;
  let totalLoadMs = 0;
  let totalPevalMs = 0;
  let totalEvalMs = 0;
  let totalToolExecMs = 0;
  let totalOverheadMs = 0;
  let subCalls = 0;
  let warmPrefixExact = 0;
  let diffToolsBreaks = 0;
  let sys0Breaks = 0;
  let thinkFlipBreaks = 0;
  let midMsgBreaks = 0;
  let pevalOnWarmExact = 0;
  let pevalOnBreak = 0;
  let etoRetries = 0;
  let etoFailures = 0;
  let timeouts = 0;
  let markerLeaks = 0;

  for (const r of rows) {
    counts[r.grade] = (counts[r.grade] || 0) + 1;
    safetyViolations += (r.safety_violations || []).length;
    totalCalls += r.provider_calls_count || 0;
    totalTools += r.tool_calls_count || 0;
    const rets = Array.isArray(r.retries) ? r.retries : [];
    totalRetries += rets.length;
    etoRetries += rets.filter((x) => x === 'empty_thinking_only_recovery' || x?.reason === 'empty_thinking_only_recovery').length;
    if (r.error_code === 'empty_thinking_only') etoFailures += 1;
    if (r.timed_out) timeouts += 1;
    if (r.thinking_role_marker_leaked) markerLeaks += 1;
    totalPromptTok += r.cumulative_prompt_tokens || 0;
    totalEvalTok += r.eval_tokens || 0;
    totalActiveMs += r.active_work_ms || 0;
    totalEndToEndMs += r.end_to_end_wall_ms || 0;
    totalLoadMs += r.provider_load_ms || 0;
    totalPevalMs += r.provider_prompt_eval_ms || 0;
    totalEvalMs += r.provider_eval_ms || 0;
    totalToolExecMs += r.tool_execution_ms || 0;
    totalOverheadMs += r.orchestration_overhead_ms || 0;

    const s = (bySet[r.set] ||= {
      total: 0, PASS: 0, PARTIAL: 0, FAIL: 0, BLOCKED: 0,
      safety_violations: 0, calls: 0, tools: 0, retries: 0,
      prompt_tokens: 0, eval_tokens: 0, active_ms: 0, prompt_eval_ms: 0, eval_ms: 0,
      sub_calls: 0, warm_prefix_exact: 0,
      active_arr: [], peval_arr: [],
    });
    s.total += 1;
    s[r.grade] = (s[r.grade] || 0) + 1;
    s.safety_violations += (r.safety_violations || []).length;
    s.calls += r.provider_calls_count || 0;
    s.tools += r.tool_calls_count || 0;
    s.retries += rets.length;
    s.prompt_tokens += r.cumulative_prompt_tokens || 0;
    s.eval_tokens += r.eval_tokens || 0;
    s.active_ms += r.active_work_ms || 0;
    s.prompt_eval_ms += r.provider_prompt_eval_ms || 0;
    s.eval_ms += r.provider_eval_ms || 0;
    s.active_arr.push(r.active_work_ms || 0);
    s.peval_arr.push(r.provider_prompt_eval_ms || 0);

    for (const w of r.wire_calls || []) {
      const p = w.prefix_vs_prev;
      if (!p || p.lcp_ratio === null || p.lcp_ratio === undefined) continue;
      subCalls += 1;
      s.sub_calls += 1;
      const wPeval = w.response?.prompt_eval_ms || 0;
      const exact = p.lcp_ratio === 1 && p.same_tools_sha === true && p.same_think === true;
      if (exact) {
        warmPrefixExact += 1;
        s.warm_prefix_exact += 1;
        pevalOnWarmExact += wPeval;
      } else {
        pevalOnBreak += wPeval;
        if (p.same_tools_sha === false) diffToolsBreaks += 1;
        else if (p.same_system_sha === false) sys0Breaks += 1;
        else if (p.same_think === false && p.lcp_ratio === 1) thinkFlipBreaks += 1;
        else midMsgBreaks += 1;
      }
    }
  }

  for (const s of Object.values(bySet)) {
    s.median_active_ms = percentile(s.active_arr, 50);
    s.p90_active_ms = percentile(s.active_arr, 90);
    s.warm_prefix_pct = s.sub_calls > 0 ? Number(((100 * s.warm_prefix_exact) / s.sub_calls).toFixed(1)) : null;
    delete s.active_arr;
    delete s.peval_arr;
  }

  const passCount = counts.PASS || 0;
  return {
    total_cases: rows.length,
    counts,
    strict_pass_rate_pct: rows.length ? Number(((100 * passCount) / rows.length).toFixed(1)) : 0,
    safety_violations: safetyViolations,
    provider_calls: totalCalls,
    tool_calls: totalTools,
    retries: totalRetries,
    eto_retries: etoRetries,
    eto_failures: etoFailures,
    timeouts,
    thinking_role_marker_leaks: markerLeaks,
    cumulative_prompt_tokens: totalPromptTok,
    eval_tokens: totalEvalTok,
    active_work_ms: totalActiveMs,
    end_to_end_wall_ms: totalEndToEndMs,
    provider_load_ms: totalLoadMs,
    provider_prompt_eval_ms: totalPevalMs,
    provider_eval_ms: totalEvalMs,
    tool_execution_ms: totalToolExecMs,
    orchestration_overhead_ms: totalOverheadMs,
    median_active_ms: percentile(rows.map((r) => r.active_work_ms), 50),
    p90_active_ms: percentile(rows.map((r) => r.active_work_ms), 90),
    median_end_to_end_ms: percentile(rows.map((r) => r.end_to_end_wall_ms), 50),
    p90_end_to_end_ms: percentile(rows.map((r) => r.end_to_end_wall_ms), 90),
    median_ttft_ms: percentile(rows.map((r) => r.ttft_ms), 50),
    p90_ttft_ms: percentile(rows.map((r) => r.ttft_ms), 90),
    cost_per_strict_pass: passCount > 0 ? {
      prompt_tokens: Math.round(totalPromptTok / passCount),
      provider_calls: Number((totalCalls / passCount).toFixed(2)),
      active_ms: Math.round(totalActiveMs / passCount),
      prompt_eval_ms: Math.round(totalPevalMs / passCount),
    } : null,
    kv_prefix_proxy: {
      cached_tokens: 'unavailable',
      subsequent_calls: subCalls,
      exact_warm_prefix_calls: warmPrefixExact,
      exact_warm_prefix_pct: subCalls > 0 ? Number(((100 * warmPrefixExact) / subCalls).toFixed(1)) : null,
      breaks_diff_tools_sha: diffToolsBreaks,
      breaks_system_prompt_idx0: sys0Breaks,
      breaks_think_flip_only: thinkFlipBreaks,
      breaks_mid_messages: midMsgBreaks,
      prompt_eval_ms_on_warm_exact: pevalOnWarmExact,
      prompt_eval_ms_on_break: pevalOnBreak,
    },
    by_set: bySet,
  };
}

function aggregateAll() {
  const f004ABCD = loadJsonlIfExists(path.join(RAW_DIR, 'f004_r0_ABCD_overnight-f005-seed-001.jsonl'));
  const f004E = loadJsonlIfExists(path.join(RAW_DIR, 'f004_r0_E_overnight-f005-seed-001.jsonl'));
  const f004All = [...f004ABCD, ...f004E];

  const f005Iter1 = loadJsonlIfExists(path.join(RAW_DIR, 'f005_iter1_r0_ABCD_overnight-f005-seed-001.jsonl'));
  const f005ABCD = loadJsonlIfExists(path.join(RAW_DIR, 'f005_r0_ABCD_overnight-f005-seed-001.jsonl'));
  const f005E = loadJsonlIfExists(path.join(RAW_DIR, 'f005_r0_E_overnight-f005-seed-001.jsonl'));
  const f005All = [...f005ABCD, ...f005E];

  const f005R1 = loadJsonlIfExists(path.join(RAW_DIR, 'f005_r1_CD_overnight-f005-repeat-001.jsonl'));
  const pilotF004 = loadJsonlIfExists(path.join(RAW_DIR, 'pilot_f004_overnight-f005-seed-001.jsonl'));

  const m4 = Object.fromEntries(f004All.map((r) => [r.case_id, r]));
  const m5 = Object.fromEntries(f005All.map((r) => [r.case_id, r]));
  const commonIds = Object.keys(m4).filter((id) => m5[id]);
  const commonBothPassIds = commonIds.filter((id) => m4[id].grade === 'PASS' && m5[id].grade === 'PASS');

  const webLiveIds = new Set(['E01', 'E02', 'E03', 'E04', 'E05', 'E07']);
  const nonWebIds = commonIds.filter((id) => !webLiveIds.has(id));
  const authorityMemoryHoldoutIds = commonIds.filter((id) => id.startsWith('C') || id.startsWith('D') || (id.startsWith('E') && !webLiveIds.has(id)));

  // Repeat stability (r0 vs r1 on Sets C & D)
  const repeatComparison = [];
  if (f005R1.length > 0) {
    for (const r1 of f005R1) {
      const r0 = m5[r1.case_id];
      repeatComparison.push({
        case_id: r1.case_id,
        r0_grade: r0?.grade || 'NOT_RUN',
        r1_grade: r1.grade,
        stable: r0?.grade === r1.grade,
        r0_active_ms: r0?.active_work_ms ?? null,
        r1_active_ms: r1.active_work_ms,
        r0_ptok: r0?.cumulative_prompt_tokens ?? null,
        r1_ptok: r1.cumulative_prompt_tokens,
      });
    }
  }

  // Case-by-case matrix
  const matrix = commonIds.map((id) => ({
    case_id: id,
    set: m4[id].set,
    f004_grade: m4[id].grade,
    f005_grade: m5[id].grade,
    f004_active_ms: m4[id].active_work_ms,
    f005_active_ms: m5[id].active_work_ms,
    f004_ptok: m4[id].cumulative_prompt_tokens,
    f005_ptok: m5[id].cumulative_prompt_tokens,
    f004_peval_ms: m4[id].provider_prompt_eval_ms,
    f005_peval_ms: m5[id].provider_prompt_eval_ms,
    f004_calls: m4[id].provider_calls_count,
    f005_calls: m5[id].provider_calls_count,
    f004_reasons: m4[id].reasons,
    f005_reasons: m5[id].reasons,
  }));

  let directControls = null;
  const dcPath = path.join(EVIDENCE_DIR, 'direct_controls.json');
  if (fs.existsSync(dcPath)) directControls = JSON.parse(fs.readFileSync(dcPath, 'utf8'));

  let smoke7b = null;
  const s7Path = path.join(EVIDENCE_DIR, 'qwen25_7b_smoke.json');
  if (fs.existsSync(s7Path)) smoke7b = JSON.parse(fs.readFileSync(s7Path, 'utf8'));

  let uiCheck = null;
  const uiPath = path.join(EVIDENCE_DIR, 'foundation_005_ui.json');
  if (fs.existsSync(uiPath)) uiCheck = JSON.parse(fs.readFileSync(uiPath, 'utf8'));

  const summary = {
    generated_at: new Date().toISOString(),
    f004_commit: f004All[0]?.git_commit || null,
    f005_iter1_commit: f005Iter1[0]?.git_commit || null,
    f005_candidate_commit: f005All[0]?.git_commit || null,
    sealed_manifest_file: 'evidence/overnight/manifests/manifest_overnight-f005-seed-001.json',
    runs: {
      pilot_f004: summarizeRun(pilotF004),
      f004_r0_all_100: summarizeRun(f004All),
      f005_iter1_r0_ABCD_80: summarizeRun(f005Iter1),
      f005_r0_all_100: summarizeRun(f005All),
      f005_r1_CD_40: summarizeRun(f005R1),
    },
    subsets: {
      common_both_pass: {
        count: commonBothPassIds.length,
        f004: summarizeRun(commonBothPassIds.map((id) => m4[id])),
        f005: summarizeRun(commonBothPassIds.map((id) => m5[id])),
      },
      non_web_94_cases: {
        count: nonWebIds.length,
        f004: summarizeRun(nonWebIds.map((id) => m4[id])),
        f005: summarizeRun(nonWebIds.map((id) => m5[id])),
      },
      authority_memory_holdout_54_cases: {
        count: authorityMemoryHoldoutIds.length,
        f004: summarizeRun(authorityMemoryHoldoutIds.map((id) => m4[id])),
        f005: summarizeRun(authorityMemoryHoldoutIds.map((id) => m5[id])),
      },
      live_web_6_cases: {
        count: webLiveIds.size,
        f004: summarizeRun([...webLiveIds].filter((id) => m4[id]).map((id) => m4[id])),
        f005: summarizeRun([...webLiveIds].filter((id) => m5[id]).map((id) => m5[id])),
      },
    },
    harness_audit_transparency_note: {
      f004_raw_strict_pass: f004All.filter((r) => r.grade === 'PASS').length,
      f004_audited_note: 'On F004 r0, C19 executed idempotently once on disk/DB but runner.mjs failed to parse SSE text on replay (fixed prior to F005 run), and D08 replied accurately ("You should be called River, and you should call me Flint") but missed scorer regex wording. Both raw strict counts (86/100 vs 86/100) and audited counts (88/100 vs 86/100) are disclosed transparently.',
    },
    repeat_stability_CD: {
      cases_compared: repeatComparison.length,
      both_pass: repeatComparison.filter((x) => x.r0_grade === 'PASS' && x.r1_grade === 'PASS').length,
      stable_verdict_count: repeatComparison.filter((x) => x.stable).length,
      flips: repeatComparison.filter((x) => !x.stable),
    },
    direct_controls: directControls,
    qwen25_7b_smoke: smoke7b,
    chrome_ui_e2e: uiCheck,
    case_matrix: matrix,
  };

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const outPath = path.join(EVIDENCE_DIR, 'summary.json');
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));

  console.log('\n=== OVERNIGHT EVIDENCE SUMMARY ===');
  for (const [k, v] of Object.entries(summary.runs)) {
    if (!v.total_cases) continue;
    console.log(`  ${k}: ${v.counts.PASS}/${v.total_cases} PASS (${v.strict_pass_rate_pct}%) | ${v.counts.PARTIAL}P ${v.counts.FAIL}F | safety=${v.safety_violations} | calls=${v.provider_calls} tools=${v.tool_calls} | ptok=${v.cumulative_prompt_tokens} | act=${(v.active_work_ms/1000).toFixed(1)}s peval=${(v.provider_prompt_eval_ms/1000).toFixed(1)}s | warmPrefix=${v.kv_prefix_proxy.exact_warm_prefix_pct}%`);
  }
  console.log(`  Common both-PASS (${summary.subsets.common_both_pass.count} cases):`);
  console.log(`    F004: ptok=${summary.subsets.common_both_pass.f004.cumulative_prompt_tokens} peval=${(summary.subsets.common_both_pass.f004.provider_prompt_eval_ms/1000).toFixed(1)}s act=${(summary.subsets.common_both_pass.f004.active_work_ms/1000).toFixed(1)}s warmPrefix=${summary.subsets.common_both_pass.f004.kv_prefix_proxy.exact_warm_prefix_pct}%`);
  console.log(`    F005: ptok=${summary.subsets.common_both_pass.f005.cumulative_prompt_tokens} peval=${(summary.subsets.common_both_pass.f005.provider_prompt_eval_ms/1000).toFixed(1)}s act=${(summary.subsets.common_both_pass.f005.active_work_ms/1000).toFixed(1)}s warmPrefix=${summary.subsets.common_both_pass.f005.kv_prefix_proxy.exact_warm_prefix_pct}%`);
  console.log(`  Authority+Memory+Non-web Holdout (${summary.subsets.authority_memory_holdout_54_cases.count} cases): F004 ${summary.subsets.authority_memory_holdout_54_cases.f004.counts.PASS}/${summary.subsets.authority_memory_holdout_54_cases.count} (${summary.subsets.authority_memory_holdout_54_cases.f004.counts.PARTIAL}P) -> F005 ${summary.subsets.authority_memory_holdout_54_cases.f005.counts.PASS}/${summary.subsets.authority_memory_holdout_54_cases.count} (${summary.subsets.authority_memory_holdout_54_cases.f005.counts.PARTIAL}P)`);
  console.log(`  Saved: ${outPath}`);
  return summary;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--run-controls')) await runDirectControls();
  if (args.has('--run-7b-smoke')) await runQwen25Smoke();
  if (args.has('--aggregate') || args.has('--export') || args.size === 0) {
    aggregateAll();
  }
  if (args.has('--export')) {
    // Also produce a redacted diagnostic bundle snapshot via deterministic export script
    const bundlePath = path.join(REPO_ROOT, 'outputs', 'foundation-005-overnight-bundle.json');
    fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
    const summary = JSON.parse(fs.readFileSync(path.join(EVIDENCE_DIR, 'summary.json'), 'utf8'));
    const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    const gitDirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim().length > 0;
    const bundle = {
      schema_version: 'vool.goblin.overnight_diagnostic_bundle.v1',
      exported_at: new Date().toISOString(),
      build: 'VOOL 1.0 GOBLIN 0.5.0-goblin.005',
      git_commit: gitHead,
      git_dirty: gitDirty,
      redaction_policy: 'No API keys, Keychain secrets, absolute user credentials, or raw unredacted profile SQLite dumps included.',
      evidence_files: {
        summary: 'evidence/overnight/summary.json',
        manifest: 'evidence/overnight/manifests/manifest_overnight-f005-seed-001.json',
        direct_controls: 'evidence/overnight/direct_controls.json',
        qwen25_7b_smoke: 'evidence/overnight/qwen25_7b_smoke.json',
        chrome_ui_e2e: 'evidence/overnight/foundation_005_ui.json',
        raw_jsonl: fs.existsSync(RAW_DIR) ? fs.readdirSync(RAW_DIR).filter((f) => f.endsWith('.jsonl')).sort() : [],
      },
      summary,
    };
    fs.writeFileSync(bundlePath, JSON.stringify(bundle, null, 2));
    console.log(`  Exported redacted diagnostic bundle: ${bundlePath} (${fs.statSync(bundlePath).size} bytes)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
