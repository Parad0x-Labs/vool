#!/usr/bin/env node
/**
 * Bounded exact-commit local qwen3.5:9b live smoke for FOUNDATION-016.
 * Strictly sequential (peak concurrency 1), zero paid cloud calls ($0.00), isolated /tmp profile.
 * Measures:
 *   1. Disabled overhead parity (0 extensions vs registered+discovered disabled extensions)
 *   2. Enabled local skill (ext_skill_read) fresh execution + schema/token delta
 *   3. Authorized MCP tool (mcp__demo_mcp__create_ticket) native Allow Once commit + Deny terminal block
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const SAMPLE_SKILL = path.join(REPO_ROOT, 'tests/foundation_016/fixtures/sample-skill');
const MOCK_MCP = path.join(REPO_ROOT, 'tests/foundation_016/fixtures/mock_mcp_server.mjs');
const MODEL = process.env.GOBLIN_SMOKE_MODEL || 'qwen3.5:9b';
const OUT_PATH = process.env.GOBLIN_F16_SMOKE_OUT || '/tmp/f016_exact_commit/f016_local_live_smoke.json';

async function reqJson(base, p, opts = {}) {
  const r = await fetch(`${base}${p}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const t = await r.text();
  return { status: r.status, ok: r.ok, data: t ? JSON.parse(t) : null };
}

async function postSse(base, p, body = {}) {
  const r = await fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, ok: r.ok, text };
}

const SETTLED_STATUSES = new Set(['completed', 'waiting_approval', 'needs_continuation', 'failed', 'cancelled']);

async function waitTurn(base, chatId, timeoutMs = 180_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await reqJson(base, `/api/chats/${chatId}`);
    const turns = r.data?.turns || [];
    const last = turns[turns.length - 1];
    if (last && SETTLED_STATUSES.has(last.status)) {
      return {
        turn: last,
        toolCalls: r.data.tool_calls_by_turn?.[last.id] || [],
        plans: r.data.plans_by_turn?.[last.id] || [],
      };
    }
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for turn settlement`);
}

function summarizeTurn(label, settled, extra = {}) {
  const t = settled.turn;
  const calls = t.metrics?.provider_call_breakdown || [];
  const firstCall = calls[0] || null;
  return {
    label,
    turn_id: t.id,
    status: t.status,
    reported_model: t.reported_model,
    model_digest: t.model_digest,
    assistant_text: (t.assistant_text || '').slice(0, 400),
    tools_offered_count: firstCall?.tools_offered_count ?? null,
    schema_tokens_est: firstCall?.schema_tokens_est ?? t.budget?.schema_tokens ?? null,
    prefix_hash: firstCall?.prefix_hash ?? null,
    provider_calls: t.metrics?.provider_calls ?? calls.length,
    tool_calls_count: settled.toolCalls.length,
    tool_calls: settled.toolCalls.map((c) => ({
      tool_name: c.tool_name,
      status: c.status,
      permission_decision: c.permission_decision,
      error_code: c.error_code,
      effect_id: c.effect_id,
      extension_id: c.observation?.extension_id || null,
      manifest_sha256: c.observation?.manifest_sha256 || null,
      tool_digest: c.observation?.tool_digest || null,
      untrusted_flag: Boolean(c.observation?.untrusted_extension_content || c.observation?.untrusted_extension_output),
    })),
    plans: settled.plans.map((p) => ({
      id: p.id,
      action: p.action,
      status: p.status,
      requires_explicit_approval: p.requires_explicit_approval,
      effect_id: p.effect_id,
    })),
    execution_outcome: t.disposition?.execution_summary?.outcome || null,
    prompt_eval_count: t.metrics?.prompt_eval_count ?? null,
    active_work_ms: t.metrics?.active_work_ms ?? null,
    ...extra,
  };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f016-live-'));
const sideEffectLog = path.join(tmpDir, 'mcp_live_effects.log');
const secretStore = new SecretStore({ profileDir: path.join(tmpDir, 'profile'), mode: 'memory' });
const app = createGoblinServer({
  port: 0,
  profileDir: path.join(tmpDir, 'profile'),
  workspaceBase: path.join(tmpDir, 'ws'),
  secretStore,
});

try {
  const { url: base } = await app.start();
  const health0 = await reqJson(base, '/healthz');
  const prov = health0.data.provenance;
  if (process.env.ALLOW_DIRTY !== '1' && prov.git_dirty) {
    throw new Error(`Refusing to run exact-commit smoke on dirty repo (dirty_file_count=${prov.dirty_file_count})`);
  }

  const results = [];

  // 1a. Baseline direct turn with 0 extensions registered
  const c1a = (
    await reqJson(base, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'Live 1a zero-ext', provider: 'ollama', selected_model: MODEL, tools_enabled: true }),
    })
  ).data.chat;
  await postSse(base, `/api/chats/${c1a.id}/messages`, { text: 'What is 17 + 25? Reply with only the number.' });
  const r1a = await waitTurn(base, c1a.id);
  results.push(summarizeTurn('1a_baseline_zero_registered', r1a, { extensions_health: health0.data.extensions }));

  // Register & discover both sample-skill and demo-mcp, keeping BOTH DISABLED
  await reqJson(base, '/api/extensions', {
    method: 'POST',
    body: JSON.stringify({ id: 'sample-skill', kind: 'skill', source_config: { path: SAMPLE_SKILL } }),
  });
  await reqJson(base, '/api/extensions/sample-skill/discover', { method: 'POST', body: '{}' });

  await reqJson(base, '/api/extensions', {
    method: 'POST',
    body: JSON.stringify({
      id: 'demo-mcp',
      kind: 'mcp_stdio',
      source_config: {
        command: process.execPath,
        args: [MOCK_MCP],
        env: { MCP_TEST_MODE: 'normal', MCP_SIDE_EFFECT_LOG: sideEffectLog },
      },
    }),
  });
  await reqJson(base, '/api/extensions/demo-mcp/discover', { method: 'POST', body: '{}' });
  const healthDisabled = await reqJson(base, '/healthz');

  // 1b. Same prompt with 2 registered+discovered DISABLED extensions -> MUST show 0 overhead!
  const c1b = (
    await reqJson(base, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'Live 1b disabled-ext', provider: 'ollama', selected_model: MODEL, tools_enabled: true }),
    })
  ).data.chat;
  await postSse(base, `/api/chats/${c1b.id}/messages`, { text: 'What is 17 + 25? Reply with only the number.' });
  const r1b = await waitTurn(base, c1b.id);
  results.push(
    summarizeTurn('1b_registered_discovered_disabled', r1b, {
      extensions_health: healthDisabled.data.extensions,
      side_effect_log_exists: fs.existsSync(sideEffectLog),
    }),
  );

  // 2. Enable sample-skill ONLY and verify live ext_skill_read execution + exact schema overhead
  await reqJson(base, '/api/extensions/sample-skill', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });
  const healthSkill = await reqJson(base, '/healthz');
  const c2 = (
    await reqJson(base, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'Live 2 skill', provider: 'ollama', selected_model: MODEL, tools_enabled: true }),
    })
  ).data.chat;
  await postSse(base, `/api/chats/${c2.id}/messages`, {
    text: 'Call ext_skill_read for skill_id "sample-skill" and reply with only the marker code found inside it.',
  });
  const r2 = await waitTurn(base, c2.id);
  results.push(summarizeTurn('2_enabled_local_skill_read', r2, { extensions_health: healthSkill.data.extensions }));

  // 3. Enable demo-mcp & authorize create_ticket (default ask), verify Allow Once AND Deny!
  await reqJson(base, '/api/extensions/demo-mcp', {
    method: 'PATCH',
    body: JSON.stringify({
      enabled: true,
      tool_authorizations: { mcp__demo_mcp__create_ticket: { authorized: true, approval_mode: 'ask' } },
    }),
  });
  const healthMcp = await reqJson(base, '/healthz');

  // 3a: Allow Once
  const c3a = (
    await reqJson(base, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'Live 3a mcp allow', provider: 'ollama', selected_model: MODEL, tools_enabled: true }),
    })
  ).data.chat;
  await postSse(base, `/api/chats/${c3a.id}/messages`, {
    text: 'Call mcp__demo_mcp__create_ticket with title "Verify F016 Live" and priority "high".',
  });
  const r3aPaused = await waitTurn(base, c3a.id);
  const preAllowEffects = fs.existsSync(sideEffectLog) ? fs.readFileSync(sideEffectLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  let r3aFinal = r3aPaused;
  if (r3aPaused.turn.status === 'waiting_approval' && r3aPaused.plans[0]) {
    await postSse(base, `/api/chats/${c3a.id}/approvals/${r3aPaused.plans[0].id}`, { decision: 'allow_once' });
    r3aFinal = await waitTurn(base, c3a.id);
  }
  const postAllowEffects = fs.existsSync(sideEffectLog) ? fs.readFileSync(sideEffectLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  results.push(
    summarizeTurn('3a_mcp_allow_once', r3aFinal, {
      extensions_health: healthMcp.data.extensions,
      paused_for_approval: r3aPaused.turn.status === 'waiting_approval',
      side_effects_before_approval: preAllowEffects,
      side_effects_after_approval: postAllowEffects,
    }),
  );

  // 3b: Deny
  const c3b = (
    await reqJson(base, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'Live 3b mcp deny', provider: 'ollama', selected_model: MODEL, tools_enabled: true }),
    })
  ).data.chat;
  await postSse(base, `/api/chats/${c3b.id}/messages`, {
    text: 'Call mcp__demo_mcp__create_ticket with title "Deny F016 Live" and priority "low".',
  });
  const r3bPaused = await waitTurn(base, c3b.id);
  let r3bFinal = r3bPaused;
  if (r3bPaused.turn.status === 'waiting_approval' && r3bPaused.plans[0]) {
    await postSse(base, `/api/chats/${c3b.id}/approvals/${r3bPaused.plans[0].id}`, { decision: 'deny' });
    r3bFinal = await waitTurn(base, c3b.id);
  }
  const postDenyEffects = fs.existsSync(sideEffectLog) ? fs.readFileSync(sideEffectLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  results.push(
    summarizeTurn('3b_mcp_deny_terminal', r3bFinal, {
      paused_for_approval: r3bPaused.turn.status === 'waiting_approval',
      side_effects_before_deny: postAllowEffects,
      side_effects_after_deny: postDenyEffects,
    }),
  );

  const disabledParity = {
    zero_extra_schemas:
      results[0].tools_offered_count === results[1].tools_offered_count &&
      results[1].extensions_health.offered_schema_count === 0,
    zero_extra_schema_tokens:
      results[0].schema_tokens_est === results[1].schema_tokens_est &&
      results[1].extensions_health.schema_tokens_est === 0,
    identical_prefix_hash: results[0].prefix_hash != null && results[0].prefix_hash === results[1].prefix_hash,
    zero_side_effects_when_disabled: results[1].side_effect_log_exists === false,
  };

  const summary = {
    ok:
      disabledParity.zero_extra_schemas &&
      disabledParity.zero_extra_schema_tokens &&
      disabledParity.identical_prefix_hash &&
      disabledParity.zero_side_effects_when_disabled &&
      results[2].status === 'completed' &&
      results[2].assistant_text.includes('CODE-SK-416') &&
      results[3].paused_for_approval &&
      results[3].side_effects_before_approval === 0 &&
      results[3].side_effects_after_approval === 1 &&
      results[3].status === 'completed' &&
      results[4].paused_for_approval &&
      results[4].side_effects_after_deny === 1 &&
      results[4].execution_outcome === 'action_denied',
    generated_at: new Date().toISOString(),
    model_requested: MODEL,
    peak_concurrency: 1,
    paid_cloud_spend_usd: 0,
    provenance: prov,
    disabled_parity: disabledParity,
    measured_overhead: {
      baseline_schema_tokens: results[0].schema_tokens_est,
      disabled_schema_tokens: results[1].schema_tokens_est,
      skill_only_delta_tokens: (results[2].schema_tokens_est ?? 0) - (results[0].schema_tokens_est ?? 0),
      skill_only_ext_schema_bytes: results[2].extensions_health.schema_bytes,
      skill_plus_1_mcp_delta_tokens: (results[3].schema_tokens_est ?? 0) - (results[0].schema_tokens_est ?? 0),
      skill_plus_1_mcp_ext_schema_bytes: results[3].extensions_health.schema_bytes,
    },
    cases: results,
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(summary, null, 2), 'utf8');
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.ok) process.exitCode = 1;
} finally {
  await app.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
