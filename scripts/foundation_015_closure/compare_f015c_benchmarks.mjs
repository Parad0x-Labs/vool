#!/usr/bin/env node
/**
 * Conventional-median paired benchmark comparator for F015-CLOSURE.
 * - Uses conventional median (average of middle two values for even N).
 * - Separates completed vs incomplete calls (never zero-fills aborted calls).
 * - Reports all-assigned, matched-success, matched-tool-tasks (primary headline),
 *   and per-task metrics transparently.
 */
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      out[a.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv);
const BASE_PATH = path.resolve(args.base);
const CAND_PATH = path.resolve(args.cand);
const OUT_PATH = path.resolve(args.out);

const base = JSON.parse(fs.readFileSync(BASE_PATH, 'utf8'));
const cand = JSON.parse(fs.readFileSync(CAND_PATH, 'utf8'));

function pct(b, c) {
  if (typeof b !== 'number' || typeof c !== 'number' || b === 0) return null;
  return Number((((c - b) / b) * 100).toFixed(2));
}

function conventionalMedian(sortedNums) {
  if (!Array.isArray(sortedNums) || sortedNums.length === 0) return null;
  const n = sortedNums.length;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) return sortedNums[mid];
  return Number(((sortedNums[mid - 1] + sortedNums[mid]) / 2).toFixed(2));
}

function summarizeSubset(tasks) {
  const allCalls = tasks.flatMap((t) => t.calls || []);
  const completedCalls = allCalls.filter((c) => c.completed !== false && c.prompt_eval_count != null);
  const incompleteCalls = allCalls.filter((c) => c.completed === false || c.prompt_eval_count == null);
  const gross = completedCalls.reduce((s, c) => s + (c.prompt_eval_count ?? 0), 0);
  const cached = completedCalls.reduce((s, c) => s + (c.prompt_eval_cached_count ?? 0), 0);
  const uncached = completedCalls.reduce((s, c) => s + (c.uncached_prompt_tokens ?? 0), 0);
  const output = completedCalls.reduce((s, c) => s + (c.eval_count ?? 0), 0);
  const pevalMs = completedCalls.reduce((s, c) => s + (c.prompt_eval_ms ?? 0), 0);
  const evalMs = completedCalls.reduce((s, c) => s + (c.eval_ms ?? 0), 0);
  const loadMs = completedCalls.reduce((s, c) => s + (c.load_ms ?? 0), 0);
  const wallMs = tasks.reduce((s, t) => s + (t.wall_ms || 0), 0);
  const toolsBytes = allCalls.reduce((s, c) => s + (c.tools_bytes || 0), 0);
  const sysBytes = allCalls.reduce((s, c) => s + (c.system_bytes || 0), 0);
  const ttfts = completedCalls.map((c) => c.ttft_ms).filter((v) => typeof v === 'number').sort((a, b) => a - b);

  return {
    tasks_count: tasks.length,
    provider_calls: allCalls.length,
    completed_calls: completedCalls.length,
    incomplete_calls: incompleteCalls.length,
    gross_prompt_tokens: gross,
    provider_cached_tokens: cached,
    uncached_prompt_tokens: uncached,
    provider_cache_hit_ratio: gross > 0 ? Number((cached / gross).toFixed(4)) : null,
    output_tokens: output,
    prompt_eval_ms: pevalMs,
    eval_ms: evalMs,
    load_ms: loadMs,
    wall_ms: wallMs,
    median_ttft_ms: conventionalMedian(ttfts),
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
      completed_calls: c.completed_calls - b.completed_calls,
      incomplete_calls: c.incomplete_calls - b.incomplete_calls,
      gross_prompt_tokens: c.gross_prompt_tokens - b.gross_prompt_tokens,
      gross_prompt_pct: pct(b.gross_prompt_tokens, c.gross_prompt_tokens),
      provider_cached_tokens: c.provider_cached_tokens - b.provider_cached_tokens,
      uncached_prompt_tokens: c.uncached_prompt_tokens - b.uncached_prompt_tokens,
      uncached_prompt_pct: pct(b.uncached_prompt_tokens, c.uncached_prompt_tokens),
      cache_hit_ratio_pp:
        b.provider_cache_hit_ratio != null && c.provider_cache_hit_ratio != null
          ? Number(((c.provider_cache_hit_ratio - b.provider_cache_hit_ratio) * 100).toFixed(2))
          : null,
      output_tokens: c.output_tokens - b.output_tokens,
      output_tokens_pct: pct(b.output_tokens, c.output_tokens),
      prompt_eval_ms: c.prompt_eval_ms - b.prompt_eval_ms,
      prompt_eval_pct: pct(b.prompt_eval_ms, c.prompt_eval_ms),
      median_ttft_ms:
        c.median_ttft_ms != null && b.median_ttft_ms != null
          ? Number((c.median_ttft_ms - b.median_ttft_ms).toFixed(2))
          : null,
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

const matchedToolIds = matchedIds.filter((id) => id !== 'T01_ordinary_no_tool' && id !== 'T02_repeated_followup_no_tool');

const perTask = base.tasks.map((bt) => {
  const ct = cand.tasks.find((x) => x.id === bt.id);
  return {
    id: bt.id,
    category: bt.category,
    baseline_passed: bt.passed,
    candidate_passed: ct.passed,
    matched_success: bt.passed && ct.passed,
    ...comparePair(summarizeSubset([bt]), summarizeSubset([ct])),
  };
});

const summary = {
  schema: 'vool-goblin-f015c-paired-comparison-v2',
  median_definition: 'conventional (average of two middle values for even N)',
  baseline_identity: {
    version: base.version,
    commit: base.git_commit,
    git_dirty: base.git_dirty,
    source_manifest_sha256: base.provenance_start?.source_manifest_sha256 || null,
    model: base.environment.model_name,
    digest: base.environment.model_digest,
  },
  candidate_identity: {
    version: cand.version,
    commit: cand.git_commit,
    git_dirty: cand.git_dirty,
    source_manifest_sha256: cand.provenance_start?.source_manifest_sha256 || null,
    model: cand.environment.model_name,
    digest: cand.environment.model_digest,
  },
  all_11_tasks_raw: comparePair(summarizeSubset(base.tasks), summarizeSubset(cand.tasks)),
  matched_successful_tasks: comparePair(
    summarizeSubset(base.tasks.filter((t) => matchedIds.includes(t.id))),
    summarizeSubset(cand.tasks.filter((t) => matchedIds.includes(t.id))),
  ),
  matched_tool_tasks_headline: comparePair(
    summarizeSubset(base.tasks.filter((t) => matchedToolIds.includes(t.id))),
    summarizeSubset(cand.tasks.filter((t) => matchedToolIds.includes(t.id))),
  ),
  matched_task_ids: matchedIds,
  matched_tool_task_ids: matchedToolIds,
  per_task: perTask,
};

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(summary, null, 2));

console.log('=== MATCHED TOOL TASKS (PRIMARY HEADLINE) ===');
console.log(JSON.stringify(summary.matched_tool_tasks_headline, null, 2));
console.log('=== ALL 11 TASKS (RAW) ===');
console.log(JSON.stringify(summary.all_11_tasks_raw.delta, null, 2));
console.log('=== PER TASK ===');
for (const r of perTask) {
  console.log(
    `${r.id.padEnd(36)} | base=${r.baseline_passed ? 'PASS' : 'FAIL'} cand=${r.candidate_passed ? 'PASS' : 'FAIL'} | calls ${r.baseline.provider_calls}->${r.candidate.provider_calls} | gross ${r.baseline.gross_prompt_tokens}->${r.candidate.gross_prompt_tokens} (${r.delta.gross_prompt_pct}%) | uncached ${r.baseline.uncached_prompt_tokens}->${r.candidate.uncached_prompt_tokens} (${r.delta.uncached_prompt_pct}%) | peval ${r.baseline.prompt_eval_ms}->${r.candidate.prompt_eval_ms}ms (${r.delta.prompt_eval_pct}%)`,
  );
}
