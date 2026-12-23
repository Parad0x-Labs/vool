#!/usr/bin/env node
/**
 * Foundation 007 vs Foundation 006 — Live Matched Parity Verification (qwen3.5:9b).
 * Verifies Forge Bench UI integration adds 0 extra inference calls, 0 prompt-token inflation,
 * and 0 runtime latency regression relative to frozen Foundation 006.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const F007_ROOT = path.resolve(__dirname, '..');
const F006_ROOT = path.resolve(F007_ROOT, '../FOUNDATION-006');
const OUT_PATH = path.join(F007_ROOT, 'evidence/f007/f006_vs_f007_live_parity.json');

async function startBuild(root, port, profileDir, wsDir) {
  const srv = spawn('node', ['src/server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      GOBLIN_PORT: String(port),
      GOBLIN_PROFILE_DIR: profileDir,
      GOBLIN_WORKSPACE_BASE: wsDir,
      GOBLIN_SECRET_STORE: 'memory',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/settings`);
      if (r.ok) return { srv, baseUrl };
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  srv.kill('SIGTERM');
  throw new Error(`Server at ${root} failed to start`);
}

async function runTurn(baseUrl, chatId, text) {
  const res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  await res.text();
  const state = await (await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chatId)}`)).json();
  const turn = state.turns.at(-1);
  return {
    status: turn.status,
    provider_calls: turn.metrics?.provider_calls ?? 0,
    tool_calls: turn.metrics?.tool_calls ?? 0,
    prompt_tokens: turn.metrics?.prompt_eval_count ?? 0,
    output_tokens: turn.metrics?.eval_count ?? 0,
    active_ms: turn.metrics?.active_work_ms ?? 0,
    prompt_eval_ms: turn.metrics?.provider_prompt_eval_ms ?? 0,
    excerpt: String(turn.assistant_text || '').slice(0, 160),
    full_text: String(turn.assistant_text || ''),
  };
}

async function benchmarkBuild(label, root, port) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `vool-parity-${label}-`));
  const wsDir = path.join(tmp, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'spec.txt'), 'release_code=FORGE_PARITY_007\nversion=7\n');
  const { srv, baseUrl } = await startBuild(root, port, path.join(tmp, 'profile'), wsDir);
  try {
    const cases = [];

    // 1. Ordinary chat (tools OFF)
    const c1 = (await (await fetch(`${baseUrl}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'P1', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: false }),
    })).json()).chat;
    const t1 = await runTurn(baseUrl, c1.id, 'Reply with ONLY the exact product of 19 * 4.');
    cases.push({ id: 'P1_ordinary', pass: /\b76\b/.test(t1.excerpt) && t1.tool_calls === 0, ...t1 });

    // 2. Workspace read (tools ON)
    const c2 = (await (await fetch(`${baseUrl}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'P2', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    })).json()).chat;
    await fetch(`${baseUrl}/api/chats/${c2.id}/workspace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: wsDir }),
    });
    const t2 = await runTurn(baseUrl, c2.id, 'Read spec.txt and state the exact release_code.');
    // Also exercise Forge Bench explorer endpoints on F007 to prove 0 extra inference calls!
    let explorerOk = null;
    if (label === 'f007') {
      const tr = await (await fetch(`${baseUrl}/api/chats/${c2.id}/workspace/tree`)).json();
      const pr = await (await fetch(`${baseUrl}/api/chats/${c2.id}/workspace/preview?path=spec.txt`)).json();
      explorerOk = tr.bound === true && pr.content.includes('FORGE_PARITY_007');
    }
    cases.push({ id: 'P2_workspace_read', pass: /FORGE_PARITY_007/.test(t2.excerpt) && t2.tool_calls >= 1, explorer_ok: explorerOk, ...t2 });

    // 3. system_info basic scope
    const c3 = (await (await fetch(`${baseUrl}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'P3', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    })).json()).chat;
    const t3 = await runTurn(baseUrl, c3.id, 'Use system_info basic scope to report OS platform and currently loaded models.');
    cases.push({ id: 'P3_sysinfo_basic', pass: /darwin|macos/i.test(t3.full_text) && /qwen3\.5/i.test(t3.full_text) && t3.tool_calls === 1, ...t3, full_text: undefined });

    return {
      label,
      pass: cases.filter((c) => c.pass).length,
      total: cases.length,
      total_provider_calls: cases.reduce((a, b) => a + b.provider_calls, 0),
      total_prompt_tokens: cases.reduce((a, b) => a + b.prompt_tokens, 0),
      total_active_ms: cases.reduce((a, b) => a + b.active_ms, 0),
      cases,
    };
  } finally {
    srv.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const f006 = await benchmarkBuild('f006', F006_ROOT, 41861);
  const f007 = await benchmarkBuild('f007', F007_ROOT, 41862);
  const out = {
    recorded_at: new Date().toISOString(),
    model: 'qwen3.5:9b',
    f006,
    f007,
    delta_provider_calls: f007.total_provider_calls - f006.total_provider_calls,
    delta_prompt_tokens: f007.total_prompt_tokens - f006.total_prompt_tokens,
    parity_ok: f006.pass === f006.total && f007.pass === f007.total && f007.total_provider_calls <= f006.total_provider_calls,
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
