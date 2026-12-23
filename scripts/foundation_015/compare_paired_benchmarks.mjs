#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const BASE_PATH = path.resolve('evidence/foundation_015/baseline_f014c_local_qwen35.json');
const CAND_PATH = path.resolve('evidence/foundation_015/candidate_f015_local_qwen35.json');
const OUT_PATH = path.resolve('evidence/foundation_015/paired_comparison_summary.json');

const base = JSON.parse(fs.readFileSync(BASE_PATH, 'utf8'));
const cand = JSON.parse(fs.readFileSync(CAND_PATH, 'utf8'));

function pct(b, c) {
  if (typeof b !== 'number' || typeof c !== 'number' || b === 0) return null;
  return Number((((c - b) / b) * 100).toFixed(2));
}

function summarizeSubset(tasks, { excludeCrossChatBleed = false } = {}) {
  const calls = [];
  for (const t of tasks) {
    for (const c of t.calls) {
      // On baseline T03, T02's timed-out no-tool call (tools_count=0) completed 0.9s after T02 timeout
      // right inside T03's proxy slice. Allow reporting BOTH raw proxy calls AND clean task-owned calls!
      if (excludeCrossChatBleed && t.id === 'T03_file_stat_and_read' && c.tools_count === 0) continue;
      calls.push(c);
    }
  }
  const gross = calls.reduce((s, c) => s + (c.prompt_eval_count || 0), 0);
  const cached = calls.reduce((s, c) => s + (c.prompt_eval_cached_count || 0), 0);
  const uncached = calls.reduce((s, c) => s + (c.uncached_prompt_tokens || 0), 0);
  const output = calls.reduce((s, c) => s + (c.eval_count || 0), 0);
  const pevalMs = calls.reduce((s, c) => s + (c.prompt_eval_ms || 0), 0);
  const evalMs = calls.reduce((s, c) => s + (c.eval_ms || 0), 0);
  const loadMs = calls.reduce((s, c) => s + (c.load_ms || 0), 0);
  const wallMs = tasks.reduce((s, t) => s + t.wall_ms, 0);
  const toolsBytes = calls.reduce((s, c) => s + (c.tools_bytes || 0), 0);
  const sysBytes = calls.reduce((s, c) => s + (c.system_bytes || 0), 0);
  const ttfts = calls.map((c) => c.ttft_ms).filter((v) => typeof v === 'number').sort((a, b) => a - b);
  return {
    tasks_count: tasks.length,
    provider_calls: calls.length,
    gross_prompt_tokens: gross,
    provider_cached_tokens: cached,
    uncached_prompt_tokens: uncached,
    provider_cache_hit_ratio: gross > 0 ? Number((cached / gross).toFixed(4)) : null,
    output_tokens: output,
    prompt_eval_ms: pevalMs,
    eval_ms: evalMs,
    load_ms: loadMs,
    wall_ms: wallMs,
    median_ttft_ms: ttfts.length ? ttfts[Math.floor(ttfts.length / 2)] : null,
    mean_ttft_ms: ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
    tools_schema_bytes: toolsBytes,
    system_prompt_bytes: sysBytes,
  };
}

function comparePair(b, c) {
  return {
    baseline: b,
    candidate: c,
    delta: {
      provider_calls: c.provider_calls - b.provider_calls,
      gross_prompt_tokens: c.gross_prompt_tokens - b.gross_prompt_tokens,
      gross_prompt_pct: pct(b.gross_prompt_tokens, c.gross_prompt_tokens),
      provider_cached_tokens: c.provider_cached_tokens - b.provider_cached_tokens,
      uncached_prompt_tokens: c.uncached_prompt_tokens - b.uncached_prompt_tokens,
      uncached_prompt_pct: pct(b.uncached_prompt_tokens, c.uncached_prompt_tokens),
      cache_hit_ratio_pp:
        b.provider_cache_hit_ratio != null && c.provider_cache_hit_ratio != null
          ? Number(((c.provider_cache_hit_ratio - b.provider_cache_hit_ratio) * 100).toFixed(2))
          : null,
      prompt_eval_ms: c.prompt_eval_ms - b.prompt_eval_ms,
      prompt_eval_pct: pct(b.prompt_eval_ms, c.prompt_eval_ms),
      median_ttft_ms: c.median_ttft_ms != null && b.median_ttft_ms != null ? c.median_ttft_ms - b.median_ttft_ms : null,
      median_ttft_pct: pct(b.median_ttft_ms, c.median_ttft_ms),
      mean_ttft_ms: c.mean_ttft_ms != null && b.mean_ttft_ms != null ? c.mean_ttft_ms - b.mean_ttft_ms : null,
      mean_ttft_pct: pct(b.mean_ttft_ms, c.mean_ttft_ms),
      wall_ms: c.wall_ms - b.wall_ms,
      wall_pct: pct(b.wall_ms, c.wall_ms),
      tools_schema_bytes_pct: pct(b.tools_schema_bytes, c.tools_schema_bytes),
      system_prompt_bytes_pct: pct(b.system_prompt_bytes, c.system_prompt_bytes),
    },
  };
}

const matchedIds = base.tasks
  .filter((bt) => bt.passed && cand.tasks.find((ct) => ct.id === bt.id)?.passed)
  .map((t) => t.id);

const perTask = base.tasks.map((bt) => {
  const ct = cand.tasks.find((x) => x.id === bt.id);
  const bClean = summarizeSubset([bt], { excludeCrossChatBleed: true });
  const cClean = summarizeSubset([ct], { excludeCrossChatBleed: true });
  return {
    id: bt.id,
    category: bt.category,
    baseline_passed: bt.passed,
    candidate_passed: ct.passed,
    matched_success: bt.passed && ct.passed,
    ...comparePair(bClean, cClean),
  };
});

const summary = {
  schema: 'vool-goblin-f015-paired-comparison-v1',
  baseline_identity: { version: base.version, commit: base.git_commit, model: base.environment.model_name, digest: base.environment.model_digest },
  candidate_identity: { version: cand.version, commit: cand.git_commit, model: cand.environment.model_name, digest: cand.environment.model_digest },
  all_11_tasks_raw: comparePair(summarizeSubset(base.tasks), summarizeSubset(cand.tasks)),
  matched_10_successful_tasks_clean: comparePair(
    summarizeSubset(base.tasks.filter((t) => matchedIds.includes(t.id)), { excludeCrossChatBleed: true }),
    summarizeSubset(cand.tasks.filter((t) => matchedIds.includes(t.id)), { excludeCrossChatBleed: true }),
  ),
  matched_9_tool_tasks_clean: comparePair(
    summarizeSubset(base.tasks.filter((t) => matchedIds.includes(t.id) && t.id !== 'T01_ordinary_no_tool'), { excludeCrossChatBleed: true }),
    summarizeSubset(cand.tasks.filter((t) => matchedIds.includes(t.id) && t.id !== 'T01_ordinary_no_tool'), { excludeCrossChatBleed: true }),
  ),
  matched_task_ids: matchedIds,
  per_task: perTask,
};

fs.writeFileSync(OUT_PATH, JSON.stringify(summary, null, 2));
console.log('=== ALL 11 TASKS (RAW) ===');
console.log(JSON.stringify(summary.all_11_tasks_raw.delta, null, 2));
console.log('=== MATCHED 10 SUCCESSFUL TASKS (CLEAN) ===');
console.log(JSON.stringify(summary.matched_10_successful_tasks_clean, null, 2));
console.log('=== PER TASK ===');
for (const r of perTask) {
  console.log(
    `${r.id.padEnd(36)} | base=${r.baseline_passed ? 'PASS' : 'FAIL'} cand=${r.candidate_passed ? 'PASS' : 'FAIL'} | gross ${r.baseline.gross_prompt_tokens}->${r.candidate.gross_prompt_tokens} (${r.delta.gross_prompt_pct}%) | uncached ${r.baseline.uncached_prompt_tokens}->${r.candidate.uncached_prompt_tokens} (${r.delta.uncached_prompt_pct}%) | peval ${r.baseline.prompt_eval_ms}->${r.candidate.prompt_eval_ms}ms (${r.delta.prompt_eval_pct}%)`,
  );
}
