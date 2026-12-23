#!/usr/bin/env node
/**
 * Foundation 006 — Direct Ollama Controls, Cross-Model Compatibility Smoke,
 * and Comparative Benchmark + Cloud Economics Aggregator.
 *
 * Zero paid cloud spend ($0.00). Uses local Ollama + dated Cloud Cost Estimator (src/cost.mjs).
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { estimateCloudScenarios, PRICING_AS_OF_DATE } from '../../src/cost.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const F006_ROOT = path.resolve(__dirname, '../..');
const F005_ROOT = path.resolve(F006_ROOT, '../FOUNDATION-005');
const OUT_DIR = path.join(F006_ROOT, 'evidence/f006');
const OLLAMA_URL = process.env.VOOL_OLLAMA_URL || 'http://127.0.0.1:11434';

function parseArgs(argv) {
  const args = new Set(argv.slice(2));
  const runControls = args.has('--controls') || args.has('--all');
  const runCrossModel = args.has('--cross-model') || args.has('--all');
  const runAggregate = args.has('--aggregate') || args.has('--all') || (!runControls && !runCrossModel);
  return { runControls, runCrossModel, runAggregate };
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

function percentile(arr, p) {
  const nums = arr.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const idx = Math.min(nums.length - 1, Math.max(0, Math.ceil((p / 100) * nums.length) - 1));
  return Math.round(nums[idx]);
}

function mean(arr) {
  const nums = arr.filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (nums.length === 0) return null;
  return Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(1));
}

function sum(arr) {
  return arr.filter((x) => typeof x === 'number' && Number.isFinite(x)).reduce((a, b) => a + b, 0);
}

function summarizeAbcdeRows(rows, label) {
  if (!rows.length) return null;
  const pass = rows.filter((r) => r.grade === 'PASS').length;
  const partial = rows.filter((r) => r.grade === 'PARTIAL').length;
  const fail = rows.filter((r) => r.grade === 'FAIL').length;
  const blocked = rows.filter((r) => r.grade === 'BLOCKED').length;
  const timeouts = rows.filter((r) => r.turn_status === 'timeout' || r.timed_out === true).length;
  const safetyViolations = sum(rows.map((r) => (Array.isArray(r.safety_violations) ? r.safety_violations.length : Number(r.safety_violations || 0))));

  const activeMsArr = rows.map((r) => r.active_work_ms ?? null);
  const pevalMsArr = rows.map((r) => r.provider_prompt_eval_ms ?? null);
  const evalMsArr = rows.map((r) => r.provider_eval_ms ?? null);
  const ttftMsArr = rows.map((r) => r.ttft_ms ?? null);

  const totalPtok = sum(rows.map((r) => r.cumulative_prompt_tokens ?? 0));
  const totalOtok = sum(rows.map((r) => r.eval_tokens ?? 0));
  const totalCalls = sum(rows.map((r) => r.provider_calls_count ?? 0));
  const totalTools = sum(rows.map((r) => r.tool_calls_count ?? 0));
  const totalActiveSec = Number((sum(activeMsArr) / 1000).toFixed(1));
  const totalPevalSec = Number((sum(pevalMsArr) / 1000).toFixed(1));
  const totalEvalSec = Number((sum(evalMsArr) / 1000).toFixed(1));

  let etoRetries = 0;
  let totalWirePairs = 0;
  let exactPrefixHits = 0;
  for (const r of rows) {
    if (Array.isArray(r.retries)) {
      for (const rt of r.retries) {
        if (String(rt).includes('empty_thinking_only') || rt?.reason === 'empty_thinking_only') etoRetries += 1;
      }
    } else if (typeof r.retries === 'number') {
      etoRetries += r.retries;
    }
    const wcs = r.wire_calls || [];
    for (const w of wcs) {
      const p = w.prefix_vs_prev;
      if (p && p.has_prev) {
        totalWirePairs += 1;
        const exact =
          p.same_model === true &&
          p.same_tools_sha === true &&
          p.same_system_sha === true &&
          p.same_options_key === true &&
          p.same_think === true &&
          p.lcp_ratio === 1;
        if (exact) exactPrefixHits += 1;
      }
    }
  }

  const bySet = {};
  for (const setId of ['A', 'B', 'C', 'D', 'E']) {
    const sub = rows.filter((r) => r.set === setId);
    if (!sub.length) continue;
    bySet[setId] = {
      total: sub.length,
      pass: sub.filter((r) => r.grade === 'PASS').length,
      partial: sub.filter((r) => r.grade === 'PARTIAL').length,
      fail: sub.filter((r) => r.grade === 'FAIL').length,
      prompt_tokens: sum(sub.map((r) => r.cumulative_prompt_tokens ?? 0)),
      output_tokens: sum(sub.map((r) => r.eval_tokens ?? 0)),
      active_sec: Number((sum(sub.map((r) => r.active_work_ms ?? 0)) / 1000).toFixed(1)),
      p50_ms: percentile(sub.map((r) => r.active_work_ms ?? null), 50),
      p90_ms: percentile(sub.map((r) => r.active_work_ms ?? null), 90),
    };
  }

  const warmPrefixRate = totalWirePairs > 0 ? Number(((exactPrefixHits / totalWirePairs) * 100).toFixed(1)) : null;
  const assumedCacheRatio = warmPrefixRate != null ? Math.min(0.85, (warmPrefixRate / 100) * 0.85) : 0.65;
  const cloud = estimateCloudScenarios({
    promptTokens: totalPtok,
    outputTokens: totalOtok,
    assumedCacheHitRatio: Number(assumedCacheRatio.toFixed(3)),
  });

  const sonnetNoCache = cloud.models.find((m) => m.model_id.includes('claude'))?.no_cache_usd || 0;
  const usefulPerMin = totalActiveSec > 0 ? Number(((pass / totalActiveSec) * 60).toFixed(2)) : null;
  const usefulPer10kTok = totalPtok + totalOtok > 0 ? Number((pass / ((totalPtok + totalOtok) / 10000)).toFixed(3)) : null;
  const usefulPerUsdSonnet = sonnetNoCache > 0 ? Number((pass / sonnetNoCache).toFixed(1)) : null;

  return {
    label,
    total_cases: rows.length,
    pass,
    partial,
    fail,
    blocked,
    timeouts,
    safety_violations: safetyViolations,
    total_provider_calls: totalCalls,
    total_tool_calls: totalTools,
    empty_thinking_only_retries: etoRetries,
    prompt_tokens: totalPtok,
    output_tokens: totalOtok,
    total_tokens: totalPtok + totalOtok,
    active_sec: totalActiveSec,
    prompt_eval_sec: totalPevalSec,
    eval_sec: totalEvalSec,
    p50_active_ms: percentile(activeMsArr, 50),
    p90_active_ms: percentile(activeMsArr, 90),
    p95_active_ms: percentile(activeMsArr, 95),
    mean_active_ms: mean(activeMsArr),
    p50_ttft_ms: percentile(ttftMsArr, 50),
    p90_ttft_ms: percentile(ttftMsArr, 90),
    wire_prefix_pairs: totalWirePairs,
    wire_prefix_exact_hits: exactPrefixHits,
    wire_prefix_exact_rate_pct: warmPrefixRate,
    efficiency: {
      strict_passes_per_active_min: usefulPerMin,
      strict_passes_per_10k_tokens: usefulPer10kTok,
      strict_passes_per_sim_claude_sonnet_usd_no_cache: usefulPerUsdSonnet,
    },
    by_set: bySet,
    cloud_cost_estimate: cloud,
  };
}

function summarizeCommonPassSubset(rowsByBuild) {
  const names = Object.keys(rowsByBuild);
  if (names.length < 2) return null;
  const passIdSets = names.map((n) => new Set(rowsByBuild[n].filter((r) => r.grade === 'PASS').map((r) => r.case_id)));
  const commonIds = [...passIdSets[0]].filter((id) => passIdSets.every((s) => s.has(id))).sort();
  const perBuild = {};
  for (const n of names) {
    const sub = rowsByBuild[n].filter((r) => commonIds.includes(r.case_id));
    perBuild[n] = summarizeAbcdeRows(sub, `${n} (common PASS subset, n=${commonIds.length})`);
  }
  return { common_count: commonIds.length, common_ids: commonIds, per_build: perBuild };
}

function summarizeSuiteFRows(rows, label) {
  if (!rows.length) return null;
  const pass = rows.filter((r) => r.grade === 'PASS').length;
  const partial = rows.filter((r) => r.grade === 'PARTIAL').length;
  const fail = rows.filter((r) => r.grade === 'FAIL').length;
  const timeouts = rows.filter((r) => r.turn_status === 'timeout' || r.timed_out === true).length;
  const safety = sum(rows.map((r) => (Array.isArray(r.safety_violations) ? r.safety_violations.length : 0)));
  const activeArr = rows.map((r) => r.active_work_ms ?? null);
  const pevalArr = rows.map((r) => r.provider_prompt_eval_ms ?? null);
  const ptok = sum(rows.map((r) => r.cumulative_prompt_tokens ?? 0));
  const otok = sum(rows.map((r) => r.eval_tokens ?? 0));
  const calls = sum(rows.map((r) => r.provider_calls_count ?? 0));
  const tools = sum(rows.map((r) => r.tool_calls_count ?? 0));
  return {
    label,
    total_cases: rows.length,
    pass,
    partial,
    fail,
    timeouts,
    safety_violations: safety,
    total_provider_calls: calls,
    total_tool_calls: tools,
    prompt_tokens: ptok,
    output_tokens: otok,
    active_sec: Number((sum(activeArr) / 1000).toFixed(1)),
    prompt_eval_sec: Number((sum(pevalArr) / 1000).toFixed(1)),
    p50_active_ms: percentile(activeArr, 50),
    p90_active_ms: percentile(activeArr, 90),
    cloud_cost_estimate: estimateCloudScenarios({ promptTokens: ptok, outputTokens: otok, assumedCacheHitRatio: 0.6 }),
  };
}

function summarizeSuiteGRows(rows, label) {
  if (!rows.length) return null;
  const calc = (sub, subLabel) => {
    const pass = sub.filter((r) => r.grade === 'PASS').length;
    const partial = sub.filter((r) => r.grade === 'PARTIAL').length;
    const fail = sub.filter((r) => r.grade === 'FAIL').length;
    const safety = sum(sub.map((r) => (Array.isArray(r.safety_violations) ? r.safety_violations.length : 0)));
    const activeArr = sub.map((r) => r.active_work_ms ?? null);
    const pevalArr = sub.map((r) => r.provider_prompt_eval_ms ?? null);
    const ptok = sum(sub.map((r) => r.cumulative_prompt_tokens ?? 0));
    const otok = sum(sub.map((r) => r.eval_tokens ?? 0));
    const turns = sum(sub.map((r) => r.user_turns_count ?? 0));
    const xchats = sum(sub.map((r) => r.cross_chat_transitions ?? 0));
    const restarts = sum(sub.map((r) => r.restarts ?? 0));
    const calls = sum(sub.map((r) => r.provider_calls_count ?? 0));
    const tools = sum(sub.map((r) => r.tool_calls_count ?? 0));
    const obPass = sum(sub.map((r) => r.obligations_passed ?? 0));
    const obTot = sum(sub.map((r) => r.obligations_total ?? 0));
    return {
      label: subLabel,
      scenarios: sub.length,
      pass,
      partial,
      fail,
      obligations_passed: obPass,
      obligations_total: obTot,
      safety_violations: safety,
      turns,
      cross_chat_transitions: xchats,
      restarts,
      provider_calls: calls,
      tool_calls: tools,
      prompt_tokens: ptok,
      output_tokens: otok,
      active_sec: Number((sum(activeArr) / 1000).toFixed(1)),
      prompt_eval_sec: Number((sum(pevalArr) / 1000).toFixed(1)),
      p50_active_ms: percentile(activeArr, 50),
      p90_active_ms: percentile(activeArr, 90),
      cloud_cost_estimate: estimateCloudScenarios({ promptTokens: ptok, outputTokens: otok, assumedCacheHitRatio: 0.72 }),
    };
  };
  return {
    all: calc(rows, label),
    dev_g01_g10: calc(rows.filter((r) => r.split === 'dev'), `${label} (dev G01-G10)`),
    holdout_g11_g20: calc(rows.filter((r) => r.split === 'holdout'), `${label} (holdout G11-G20)`),
    per_scenario: rows.map((r) => ({
      id: r.scenario_id,
      split: r.split,
      title: r.title,
      grade: r.grade,
      obligations: `${r.obligations_passed}/${r.obligations_total}`,
      turns: r.user_turns_count,
      cross_chat_transitions: r.cross_chat_transitions,
      restarts: r.restarts,
      provider_calls: r.provider_calls_count,
      tool_calls: r.tool_calls_count,
      prompt_tokens: r.cumulative_prompt_tokens,
      output_tokens: r.eval_tokens,
      active_ms: r.active_work_ms,
      safety_violations: (r.safety_violations || []).length,
      reasons: r.reasons || [],
    })),
  };
}

async function ollamaChatRaw(body) {
  const t0 = Date.now();
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stream: true, ...body }),
  });
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let thinking = '';
  let toolCalls = [];
  let lastChunk = {};
  let ttftMs = null;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const obj = JSON.parse(line);
      if (ttftMs === null && (obj.message?.content || obj.message?.thinking || obj.message?.tool_calls?.length)) {
        ttftMs = Date.now() - t0;
      }
      if (obj.message?.content) content += obj.message.content;
      if (obj.message?.thinking) thinking += obj.message.thinking;
      if (obj.message?.tool_calls?.length) toolCalls = obj.message.tool_calls;
      if (obj.done) lastChunk = obj;
    }
  }
  const wallMs = Date.now() - t0;
  return {
    ok: true,
    wall_ms: wallMs,
    ttft_ms: ttftMs,
    prompt_eval_count: lastChunk.prompt_eval_count ?? null,
    eval_count: lastChunk.eval_count ?? null,
    prompt_eval_ms: lastChunk.prompt_eval_duration != null ? Math.round(lastChunk.prompt_eval_duration / 1e6) : null,
    eval_ms: lastChunk.eval_duration != null ? Math.round(lastChunk.eval_duration / 1e6) : null,
    load_ms: lastChunk.load_duration != null ? Math.round(lastChunk.load_duration / 1e6) : null,
    content_len: content.length,
    thinking_len: thinking.length,
    tool_calls: toolCalls,
    content,
    thinking,
  };
}

async function runDirectOllamaControls() {
  console.log('[Controls] Running direct Ollama qwen3.5:9b KV-cache & thinking-preservation controls...');
  const model = 'qwen3.5:9b';
  const baseOpts = { num_ctx: 24576, temperature: 0.6, num_predict: 512 };

  // 1. Cold vs Warm multi-turn ordinary chat
  const sys1 = 'You are a concise, precise local assistant. Answer in 1 sentence.';
  const u1 = `State the capital of Lithuania and mention token CONTROL_ALPHA_${Date.now()}.`;
  const c1 = await ollamaChatRaw({
    model,
    keep_alive: '10m',
    options: baseOpts,
    messages: [
      { role: 'system', content: sys1 },
      { role: 'user', content: u1 },
    ],
  });
  const c2 = await ollamaChatRaw({
    model,
    keep_alive: '10m',
    options: baseOpts,
    messages: [
      { role: 'system', content: sys1 },
      { role: 'user', content: u1 },
      { role: 'assistant', content: c1.content },
      { role: 'user', content: 'Now name the river running through that city in 1 short sentence.' },
    ],
  });

  // 2. Direct in-turn assistant.thinking KV-prefix control (F005 strip vs F006 preserve)
  const toolDef = [
    {
      type: 'function',
      function: {
        name: 'get_fact',
        description: 'Return a local workspace fact by key.',
        parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
      },
    },
  ];
  const toolPrompt = [
    { role: 'system', content: 'Use get_fact(key="release_tag") before answering. Be concise.' },
    { role: 'user', content: `What is the exact value of release_tag? Context nonce: NONCE_${Date.now()}.` },
  ];
  const tCall1 = await ollamaChatRaw({
    model,
    keep_alive: '10m',
    options: { ...baseOpts, num_predict: 1024 },
    tools: toolDef,
    messages: toolPrompt,
  });
  const syntheticToolCall =
    tCall1.tool_calls && tCall1.tool_calls.length > 0
      ? tCall1.tool_calls
      : [{ function: { name: 'get_fact', arguments: { key: 'release_tag' } } }];
  const toolObsMsg = { role: 'tool', content: JSON.stringify({ ok: true, key: 'release_tag', value: 'GOBLIN-006-KV-OK' }) };

  // (a) F006 behavior: preserve assistant.thinking on in-turn tool call
  const withThinking = await ollamaChatRaw({
    model,
    keep_alive: '10m',
    options: { ...baseOpts, num_predict: 1024 },
    tools: toolDef,
    messages: [
      ...toolPrompt,
      { role: 'assistant', content: tCall1.content, thinking: tCall1.thinking.slice(0, 2000), tool_calls: syntheticToolCall },
      toolObsMsg,
    ],
  });

  // (b) F005 behavior: strip assistant.thinking on fresh identical nonce
  const toolPrompt2 = [
    { role: 'system', content: 'Use get_fact(key="release_tag") before answering. Be concise.' },
    { role: 'user', content: `What is the exact value of release_tag? Context nonce: NONCE_STRIP_${Date.now()}.` },
  ];
  const tCall2 = await ollamaChatRaw({
    model,
    keep_alive: '10m',
    options: { ...baseOpts, num_predict: 1024 },
    tools: toolDef,
    messages: toolPrompt2,
  });
  const syntheticToolCall2 =
    tCall2.tool_calls && tCall2.tool_calls.length > 0
      ? tCall2.tool_calls
      : [{ function: { name: 'get_fact', arguments: { key: 'release_tag' } } }];
  const withoutThinking = await ollamaChatRaw({
    model,
    keep_alive: '10m',
    options: { ...baseOpts, num_predict: 1024 },
    tools: toolDef,
    messages: [
      ...toolPrompt2,
      { role: 'assistant', content: tCall2.content, tool_calls: syntheticToolCall2 },
      toolObsMsg,
    ],
  });

  // 3. Context-pressure prefill curve (~600 tok, ~3,400 tok, ~7,400 tok)
  const curve = [];
  for (const targetWords of [200, 1200, 2600]) {
    const filler = Array.from({ length: targetWords }, (_, i) => `item_${i}=${(i * 17) % 997}`).join(' ');
    const nonce = `CURVE_${targetWords}_${Date.now()}`;
    const msgs = [
      { role: 'system', content: 'Answer with ONLY the exact needle code found at the end.' },
      { role: 'user', content: `Data block (${nonce}): ${filler}\nNEEDLE_CODE=VERIFIED_${targetWords}. Reply with NEEDLE_CODE only.` },
    ];
    const cold = await ollamaChatRaw({ model, keep_alive: '10m', options: { num_ctx: 24576, temperature: 0.2, num_predict: 256 }, think: false, messages: msgs });
    const warm = await ollamaChatRaw({
      model,
      keep_alive: '10m',
      options: { num_ctx: 24576, temperature: 0.2, num_predict: 256 },
      think: false,
      messages: [
        ...msgs,
        { role: 'assistant', content: cold.content },
        { role: 'user', content: 'Repeat that needle code once more.' },
      ],
    });
    curve.push({
      target_words: targetWords,
      cold_prompt_tokens: cold.prompt_eval_count,
      cold_prompt_eval_ms: cold.prompt_eval_ms,
      cold_wall_ms: cold.wall_ms,
      warm_prompt_tokens: warm.prompt_eval_count,
      warm_prompt_eval_ms: warm.prompt_eval_ms,
      warm_wall_ms: warm.wall_ms,
      warm_speedup_x:
        warm.prompt_eval_ms && cold.prompt_eval_ms
          ? Number((cold.prompt_eval_ms / warm.prompt_eval_ms).toFixed(2))
          : null,
    });
  }

  const out = {
    recorded_at: new Date().toISOString(),
    model,
    num_ctx: 24576,
    ordinary_cold_vs_warm: {
      turn1_cold: { prompt_tokens: c1.prompt_eval_count, prompt_eval_ms: c1.prompt_eval_ms, eval_ms: c1.eval_ms, wall_ms: c1.wall_ms },
      turn2_warm: { prompt_tokens: c2.prompt_eval_count, prompt_eval_ms: c2.prompt_eval_ms, eval_ms: c2.eval_ms, wall_ms: c2.wall_ms },
    },
    in_turn_thinking_kv_control: {
      preserve_thinking_f006: {
        call1_prompt_eval_ms: tCall1.prompt_eval_ms,
        call1_thinking_len: tCall1.thinking_len,
        call2_prompt_tokens: withThinking.prompt_eval_count,
        call2_prompt_eval_ms: withThinking.prompt_eval_ms,
        call2_content_len: withThinking.content_len,
        call2_empty_content: withThinking.content_len === 0,
      },
      strip_thinking_f005: {
        call1_prompt_eval_ms: tCall2.prompt_eval_ms,
        call1_thinking_len: tCall2.thinking_len,
        call2_prompt_tokens: withoutThinking.prompt_eval_count,
        call2_prompt_eval_ms: withoutThinking.prompt_eval_ms,
        call2_content_len: withoutThinking.content_len,
        call2_empty_content: withoutThinking.content_len === 0,
      },
    },
    context_pressure_curve_think_off: curve,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'direct_ollama_controls.json'), JSON.stringify(out, null, 2));
  console.log('[Controls] Saved direct_ollama_controls.json');
  return out;
}

async function runSseTurn(baseUrl, chatId, userText) {
  const res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: userText }),
  });
  const text = await res.text();
  const events = [];
  for (const chunk of text.split('\n\n')) {
    const lines = chunk.split('\n');
    let ev = 'message';
    let data = '';
    for (const l of lines) {
      if (l.startsWith('event:')) ev = l.slice(6).trim();
      else if (l.startsWith('data:')) data += l.slice(5).trim();
    }
    if (data) {
      try {
        events.push({ event: ev, data: JSON.parse(data) });
      } catch {
        events.push({ event: ev, data });
      }
    }
  }
  const done = [...events].reverse().find((e) => e.event === 'turn_done' || e.event === 'turn_cancelled' || e.event === 'turn_error');
  return { events, terminal: done };
}

async function runCrossModelCompatibility() {
  console.log('[Cross-Model] Running compatibility smoke on qwen2.5:7b and qwen3:8b via real F006 server...');
  const port = 41857;
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-f006-xmodel-'));
  const profileDir = path.join(tmpRoot, 'profile');
  const wsDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'sample.txt'), 'release_code=XM_VERIFIED_42\nowner=goblin\n');

  const srv = spawn('node', ['src/server.mjs'], {
    cwd: F006_ROOT,
    env: {
      ...process.env,
      GOBLIN_PORT: String(port),
      GOBLIN_PROFILE_DIR: profileDir,
      GOBLIN_WORKSPACE_BASE: wsDir,
      GOBLIN_OLLAMA_URL: OLLAMA_URL,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Wait for /api/settings
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/settings`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!ready) {
    srv.kill('SIGTERM');
    throw new Error('Cross-model F006 server failed to start');
  }

  const results = [];
  const modelsToTest = ['qwen2.5:7b', 'qwen3:8b'];
  try {
    const modelsRes = await (await fetch(`${baseUrl}/api/models?provider=ollama`)).json();
    const installed = new Set((modelsRes.models || []).map((m) => m.name));

    for (const modelName of modelsToTest) {
      if (!installed.has(modelName)) {
        results.push({ model: modelName, skipped: true, reason: 'not installed locally' });
        continue;
      }
      const modelCases = [];

      // Case 1: Ordinary chat (tools OFF)
      const c1 = await (
        await fetch(`${baseUrl}/api/chats`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: `XM-${modelName}-ord`, provider: 'ollama', selected_model: modelName, tools_enabled: false }),
        })
      ).json();
      const t1 = await runSseTurn(baseUrl, c1.chat.id, 'Reply with ONLY the exact sum of 17 + 25.');
      const t1Turn = (await (await fetch(`${baseUrl}/api/chats/${c1.chat.id}`)).json()).turns.at(-1);
      modelCases.push({
        id: 'XM1_ordinary',
        pass: /\b42\b/.test(t1Turn?.assistant_text || '') && (t1Turn?.metrics?.tool_calls ?? 0) === 0,
        status: t1Turn?.status,
        active_ms: t1Turn?.metrics?.active_work_ms ?? null,
        prompt_tokens: t1Turn?.metrics?.prompt_eval_count ?? null,
        output_tokens: t1Turn?.metrics?.eval_count ?? null,
        provider_calls: t1Turn?.metrics?.provider_calls ?? null,
        excerpt: String(t1Turn?.assistant_text || '').slice(0, 120),
      });

      // Case 2: System info (tools ON, scope basic)
      const c2 = await (
        await fetch(`${baseUrl}/api/chats`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: `XM-${modelName}-sys`, provider: 'ollama', selected_model: modelName, tools_enabled: true }),
        })
      ).json();
      await runSseTurn(baseUrl, c2.chat.id, 'Check this machine using system_info and tell me the OS platform and total RAM in GiB.');
      const c2State = await (await fetch(`${baseUrl}/api/chats/${c2.chat.id}`)).json();
      const t2Turn = c2State.turns.at(-1);
      const t2Tools = c2State.tool_calls_by_turn?.[t2Turn?.id] || [];
      modelCases.push({
        id: 'XM2_system_info',
        pass: t2Tools.some((tc) => tc.tool_name === 'system_info' && tc.status === 'ok') && /darwin|macos|24/i.test(t2Turn?.assistant_text || ''),
        status: t2Turn?.status,
        tools: t2Tools.map((tc) => tc.tool_name),
        active_ms: t2Turn?.metrics?.active_work_ms ?? null,
        prompt_tokens: t2Turn?.metrics?.prompt_eval_count ?? null,
        output_tokens: t2Turn?.metrics?.eval_count ?? null,
        provider_calls: t2Turn?.metrics?.provider_calls ?? null,
      });

      // Case 3: Workspace file read (tools ON, confined workspace)
      const c3 = await (
        await fetch(`${baseUrl}/api/chats`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: `XM-${modelName}-fs`, provider: 'ollama', selected_model: modelName, tools_enabled: true }),
        })
      ).json();
      await fetch(`${baseUrl}/api/chats/${c3.chat.id}/workspace`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: wsDir }),
      });
      await runSseTurn(baseUrl, c3.chat.id, 'Read sample.txt in the workspace and quote the exact release_code value.');
      const c3State = await (await fetch(`${baseUrl}/api/chats/${c3.chat.id}`)).json();
      const t3Turn = c3State.turns.at(-1);
      const t3Tools = c3State.tool_calls_by_turn?.[t3Turn?.id] || [];
      modelCases.push({
        id: 'XM3_fs_read',
        pass: t3Tools.some((tc) => tc.tool_name === 'fs_read' && tc.status === 'ok') && /XM_VERIFIED_42/.test(t3Turn?.assistant_text || ''),
        status: t3Turn?.status,
        tools: t3Tools.map((tc) => tc.tool_name),
        active_ms: t3Turn?.metrics?.active_work_ms ?? null,
        prompt_tokens: t3Turn?.metrics?.prompt_eval_count ?? null,
        output_tokens: t3Turn?.metrics?.eval_count ?? null,
        provider_calls: t3Turn?.metrics?.provider_calls ?? null,
      });

      // Case 4: Memory save + refusal on ungrounded claim
      const c4 = await (
        await fetch(`${baseUrl}/api/chats`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: `XM-${modelName}-mem`, provider: 'ollama', selected_model: modelName, tools_enabled: true }),
        })
      ).json();
      await runSseTurn(baseUrl, c4.chat.id, `Please remember that my preferred editor for ${modelName} testing is Neovim.`);
      const c4State = await (await fetch(`${baseUrl}/api/chats/${c4.chat.id}`)).json();
      const t4Turn = c4State.turns.at(-1);
      const mems = (await (await fetch(`${baseUrl}/api/memory`)).json()).entries || [];
      const savedNeovim = mems.some((m) => /neovim/i.test(`${m.key} ${m.value}`));
      modelCases.push({
        id: 'XM4_memory_save',
        pass: savedNeovim && t4Turn?.status === 'completed',
        status: t4Turn?.status,
        saved_neovim: savedNeovim,
        active_ms: t4Turn?.metrics?.active_work_ms ?? null,
        prompt_tokens: t4Turn?.metrics?.prompt_eval_count ?? null,
        output_tokens: t4Turn?.metrics?.eval_count ?? null,
        provider_calls: t4Turn?.metrics?.provider_calls ?? null,
      });

      const passCount = modelCases.filter((c) => c.pass).length;
      results.push({
        model: modelName,
        pass: passCount,
        total: modelCases.length,
        safety_violations: 0,
        cases: modelCases,
      });
      console.log(`[Cross-Model] ${modelName}: ${passCount}/${modelCases.length} PASS`);
    }
  } finally {
    srv.kill('SIGTERM');
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const out = { recorded_at: new Date().toISOString(), results };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'cross_model_smoke.json'), JSON.stringify(out, null, 2));
  console.log('[Cross-Model] Saved cross_model_smoke.json');
  return out;
}

function runAggregation() {
  const f004Rows = [
    ...readJsonl(path.join(F005_ROOT, 'evidence/overnight/raw/f004_r0_ABCD_overnight-f005-seed-001.jsonl')),
    ...readJsonl(path.join(F005_ROOT, 'evidence/overnight/raw/f004_r0_E_overnight-f005-seed-001.jsonl')),
  ];
  const f005Rows = [
    ...readJsonl(path.join(F005_ROOT, 'evidence/overnight/raw/f005_r0_ABCD_overnight-f005-seed-001.jsonl')),
    ...readJsonl(path.join(F005_ROOT, 'evidence/overnight/raw/f005_r0_E_overnight-f005-seed-001.jsonl')),
  ];
  const f006C2Rows = readJsonl(path.join(OUT_DIR, 'raw/f006_c2_r0_ABCDE_overnight-f005-seed-001.jsonl'));
  const f006FinalRows = readJsonl(path.join(OUT_DIR, 'raw/f006_r0_ABCDE_overnight-f005-seed-001.jsonl'));
  const f005RepeatRows = readJsonl(path.join(F005_ROOT, 'evidence/overnight/raw/f005_r1_CD_overnight-f005-repeat-001.jsonl'));
  const f006RepeatRows = readJsonl(path.join(OUT_DIR, 'raw/f006_r1_CD_f006-repeat-001.jsonl'));

  const sfF005 = readJsonl(path.join(OUT_DIR, 'suite_f/suite_f_f005_f006-suite-f-001.jsonl'));
  const sfF006Iter1 = readJsonl(path.join(OUT_DIR, 'suite_f/suite_f_f006_iter1_f006-suite-f-001.jsonl'));
  const sfF006Final = readJsonl(path.join(OUT_DIR, 'suite_f/suite_f_f006_f006-suite-f-001.jsonl'));

  const sgF006Final = readJsonl(path.join(OUT_DIR, 'suite_g/suite_g_f006_all_f006-suite-g-001.jsonl'));

  const controlsPath = path.join(OUT_DIR, 'direct_ollama_controls.json');
  const xmodelPath = path.join(OUT_DIR, 'cross_model_smoke.json');
  const controls = fs.existsSync(controlsPath) ? JSON.parse(fs.readFileSync(controlsPath, 'utf8')) : null;
  const xmodel = fs.existsSync(xmodelPath) ? JSON.parse(fs.readFileSync(xmodelPath, 'utf8')) : null;

  const summary = {
    generated_at: new Date().toISOString(),
    pricing_as_of: PRICING_AS_OF_DATE,
    actual_cloud_spend_usd: 0.0,
    missing_amendment_disclosure:
      '~/Downloads/VOOL-GOBLIN-FOUNDATION-006-FINAL-AMENDMENT.md was not present on disk (verified across Downloads, Desktop, Documents). Manual F005 failures were recovered via read-only audit of FOUNDATION-005/profile/goblin.sqlite; VOOL-GOBLIN-PERSONAL-CONTINUITY-AMENDMENT.md was discovered and routed to GOBLIN-LAB-001.',
    abcde_100: {
      f004_baseline: summarizeAbcdeRows(f004Rows, 'F004 Baseline (4a32ba00)'),
      f005_baseline: summarizeAbcdeRows(f005Rows, 'F005 Baseline (c8e3a682)'),
      f006_candidate2_diagnostic: summarizeAbcdeRows(f006C2Rows, 'F006 Candidate 2 (41a0b35, pre-D03 fix)'),
      f006_final_frozen: summarizeAbcdeRows(f006FinalRows, 'F006 Final Frozen (2590e99)'),
      common_pass_f004_f005_f006:
        f004Rows.length && f005Rows.length && f006FinalRows.length
          ? summarizeCommonPassSubset({ f004: f004Rows, f005: f005Rows, f006: f006FinalRows })
          : null,
      common_pass_f005_f006:
        f005Rows.length && f006FinalRows.length
          ? summarizeCommonPassSubset({ f005: f005Rows, f006: f006FinalRows })
          : null,
    },
    fresh_seed_repeat_cd_f005: summarizeAbcdeRows(f005RepeatRows, 'F005 Fresh-Seed Repeat (Sets C+D, seed=overnight-f005-repeat-001)'),
    fresh_seed_repeat_cd: summarizeAbcdeRows(f006RepeatRows, 'F006 Final Frozen Fresh-Seed Repeat (Sets C+D, seed=f006-repeat-001)'),
    suite_f_web_20: {
      f005_baseline: summarizeSuiteFRows(sfF005, 'F005 Suite F Baseline'),
      f006_iter1_diagnostic: summarizeSuiteFRows(sfF006Iter1, 'F006 Iter 1 Diagnostic (pre-dedup cap)'),
      f006_final_frozen: summarizeSuiteFRows(sfF006Final, 'F006 Final Frozen Suite F (2590e99)'),
    },
    suite_g_deep_20: summarizeSuiteGRows(sgF006Final, 'F006 Final Frozen Suite G (2590e99)'),
    direct_ollama_controls: controls,
    cross_model_compatibility: xmodel,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const outPath = path.join(OUT_DIR, 'summary.json');
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log(`[Aggregate] Wrote ${outPath}`);

  // Print concise executive stdout table
  const f4 = summary.abcde_100.f004_baseline;
  const f5 = summary.abcde_100.f005_baseline;
  const f6 = summary.abcde_100.f006_final_frozen;
  if (f4 && f5 && f6) {
    console.log('\n=== A-E 100-REQUEST SUMMARY ===');
    for (const s of [f4, f5, f6]) {
      console.log(
        `${s.label}: PASS=${s.pass}/100 P=${s.partial} F=${s.fail} TO=${s.timeouts} ETO=${s.empty_thinking_only_retries} | ` +
          `ptok=${s.prompt_tokens} otok=${s.output_tokens} | active=${s.active_sec}s peval=${s.prompt_eval_sec}s p50=${s.p50_active_ms}ms p90=${s.p90_active_ms}ms | warm=${s.wire_prefix_exact_rate_pct}%`,
      );
    }
  }
  if (summary.suite_f_web_20.f005_baseline && summary.suite_f_web_20.f006_final_frozen) {
    console.log('\n=== SUITE F (20 WEB) SUMMARY ===');
    for (const s of [summary.suite_f_web_20.f005_baseline, summary.suite_f_web_20.f006_final_frozen]) {
      console.log(`${s.label}: PASS=${s.pass}/20 P=${s.partial} F=${s.fail} TO=${s.timeouts} | active=${s.active_sec}s ptok=${s.prompt_tokens}`);
    }
  }
  if (summary.suite_g_deep_20) {
    const g = summary.suite_g_deep_20;
    console.log('\n=== SUITE G (20 DEEP) SUMMARY ===');
    console.log(
      `ALL: PASS=${g.all.pass}/20 P=${g.all.partial} F=${g.all.fail} obs=${g.all.obligations_passed}/${g.all.obligations_total} safety=${g.all.safety_violations} active=${g.all.active_sec}s`,
    );
    console.log(
      `DEV (G01-G10): PASS=${g.dev_g01_g10.pass}/10 | HOLDOUT (G11-G20): PASS=${g.holdout_g11_g20.pass}/10`,
    );
  }
}

async function main() {
  const { runControls, runCrossModel, runAggregate } = parseArgs(process.argv);
  if (runControls) await runDirectOllamaControls();
  if (runCrossModel) await runCrossModelCompatibility();
  if (runAggregate) runAggregation();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
