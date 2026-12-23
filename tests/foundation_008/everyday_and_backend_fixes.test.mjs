import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createGoblinServer } from '../../src/server.mjs';
import { buildExecutionSummary } from '../../src/tools.mjs';
import { collectSystemInfo } from '../../src/system_info.mjs';
import { buildChatMarkdownExport } from '../../src/export.mjs';

function makeTempDirs(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-f008-${tag}-`));
  return {
    root,
    profileDir: path.join(root, 'profile'),
    workspaceBase: path.join(root, 'workspace'),
  };
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function reqJson(baseUrl, relPath, opts = {}) {
  const res = await fetch(`${baseUrl}${relPath}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function readSse(res) {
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
  return { status: res.status, events };
}

function startMockOllamaServer(handler) {
  const calls = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.18.0-mock' }));
      return;
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            {
              name: 'qwen3.5:9b-mock',
              digest: 'sha256:mockf008digest00000000000000000000000000000000000000000000000001',
              size: 5_600_000_000,
              details: { parameter_size: '9.7B', quantization_level: 'Q4_K_M', family: 'qwen35' },
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model_info: { 'qwen35.context_length': 262144 },
          capabilities: ['completion', 'tools', 'thinking'],
          details: { parameter_size: '9.7B', quantization_level: 'Q4_K_M', family: 'qwen35' },
        }),
      );
      return;
    }
    if (req.url === '/api/chat') {
      const parsed = JSON.parse(bodyText || '{}');
      const idx = calls.length;
      calls.push(parsed);
      let spec;
      try {
        spec = await handler(parsed, idx);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (spec.content) {
        res.write(`${JSON.stringify({ model: parsed.model, message: { role: 'assistant', content: spec.content }, done: false })}\n`);
      }
      res.write(
        `${JSON.stringify({
          model: parsed.model,
          message: { role: 'assistant', content: '', ...(spec.tool_calls ? { tool_calls: spec.tool_calls } : {}) },
          done: true,
          done_reason: spec.done_reason || 'stop',
          prompt_eval_count: 180,
          eval_count: 32,
          prompt_eval_duration: 12_000_000,
          eval_duration: 24_000_000,
          total_duration: 40_000_000,
          load_duration: 1_000_000,
        })}\n`,
      );
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        calls,
        close: () =>
          new Promise((r) => {
            srv.closeAllConnections?.();
            srv.close(r);
          }),
      });
    });
  });
}

// ============================================================================
// Fix 1, 2, 3: Same-turn fresh settings readback, strict appearance_set validation,
//              and verified_actions accounting for UI mutations
// ============================================================================
test('F008 Backend Fixes 1-3: appearance_set rejects invalid font_scale=115 without coercing, same-turn system_info(self) reads live 110% scale, and execution_summary records verified_actions (not read_only_verified)', async () => {
  const dirs = makeTempDirs('fixes-1-2-3');
  const mockOllama = await startMockOllamaServer((_body, idx) => {
    // Turn 1: try invalid font_scale: 115 -> must fail without mutating SQLite!
    if (idx === 0) {
      return {
        tool_calls: [{ id: 'c_bad', function: { name: 'appearance_set', arguments: { font_scale: 115 } } }],
      };
    }
    if (idx === 1) {
      return { content: 'Font scale 115 is invalid; valid values are 95, 100, 110.' };
    }
    // Turn 2: call appearance_set(font_scale: 110) then IMMEDIATELY system_info(scope: "self") in same turn!
    if (idx === 2) {
      return {
        tool_calls: [{ id: 'c_set', function: { name: 'appearance_set', arguments: { font_scale: 110, theme: 'dark' } } }],
      };
    }
    if (idx === 3) {
      return {
        tool_calls: [{ id: 'c_self', function: { name: 'system_info', arguments: { scope: 'self' } } }],
      };
    }
    return { content: 'Updated font_scale to 110% and verified live self-awareness readback.' };
  });

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mockOllama.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    labFlags: { selfAwareness: true, appearanceTool: true, continuity: true, evidenceLedger: true },
  });
  const { url } = await app.start();
  try {
    await reqJson(url, '/api/models?provider=ollama&refresh=1');
    const { data: created } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b-mock', tools_enabled: true }),
    });
    const chatId = created.chat.id;

    // Seed font_scale=95 first so we prove invalid 115 does NOT reset it to 100!
    await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ appearance_font_scale: 95 }) });

    // Turn 1: Invalid font_scale=115 MUST fail cleanly with ok=false, db_modified=false, and preserve existing 95!
    const r1 = await readSse(
      await fetch(`${url}/api/chats/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Set font scale to 115%.' }),
      }),
    );
    assert.ok(r1.events.some((e) => e.event === 'turn_done'));
    const { data: sAfterBad } = await reqJson(url, '/api/settings');
    assert.equal(sAfterBad.settings.appearance_font_scale, 95, 'Invalid font_scale=115 must NOT silently coerce existing 95 to 100');

    const { data: cAfterBad } = await reqJson(url, `/api/chats/${encodeURIComponent(chatId)}`);
    const t1 = cAfterBad.turns[0];
    const t1Calls = cAfterBad.tool_calls_by_turn[t1.id];
    assert.equal(t1Calls[0].status, 'failed');
    assert.equal(t1Calls[0].observation.ok, false);
    assert.equal(t1Calls[0].observation.db_modified, false);
    assert.equal(t1Calls[0].observation.error_code, 'invalid_appearance_value');
    assert.deepEqual(t1Calls[0].observation.valid_options.font_scale, [95, 100, 110]);
    assert.equal(t1.disposition.execution_summary.mutations_count, 0);

    // Turn 2: appearance_set(font_scale=110) followed immediately by system_info(scope="self") in SAME turn!
    const r2 = await readSse(
      await fetch(`${url}/api/chats/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Set font scale to 110% dark and verify live self-awareness.' }),
      }),
    );
    assert.ok(r2.events.some((e) => e.event === 'turn_done'));

    const { data: cAfterGood } = await reqJson(url, `/api/chats/${encodeURIComponent(chatId)}`);
    const t2 = cAfterGood.turns[1];
    const t2Calls = cAfterGood.tool_calls_by_turn[t2.id];
    const selfCall = t2Calls.find((tc) => tc.tool_name === 'system_info');
    assert.ok(selfCall, 'Expected system_info(self) call');

    // Fix 1 check: same-turn system_info(self) MUST reflect live updated font_scale=110 & theme='dark' (NOT stale 95)!
    assert.equal(selfCall.observation.self.appearance.font_scale, 110);
    assert.equal(selfCall.observation.self.appearance.theme, 'dark');
    // Fix 4 check (scope="self"): effective_context_tokens alongside native_context_tokens!
    assert.equal(selfCall.observation.self.active_chat.model_capabilities.effective_context_tokens, 24576);
    assert.equal(selfCall.observation.self.active_chat.model_capabilities.native_context_tokens, 262144);

    // Fix 3 check: buildExecutionSummary MUST classify appearance_set turn as verified_actions with mutations_count >= 1!
    const es2 = t2.disposition.execution_summary;
    assert.equal(es2.outcome, 'verified_actions', `Expected verified_actions, got ${es2.outcome}`);
    assert.equal(es2.mutations_count, 1);
    assert.equal(es2.config_changes.length, 1);
    assert.ok(es2.summary_line.includes('UI appearance change'));
  } finally {
    await app.stop();
    await mockOllama.close();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// Fix 4 & 5: system_info("all") exposes effective_context_tokens (24,576) +
//            native (262,144) AND estimated_available_ram_gib is numeric (zero "~undefined GiB avail")
// ============================================================================
test('F008 Backend Fixes 4-5: system_info("all") includes effective_context_tokens (24576) alongside native (262144) and valid estimated_available_ram_gib in hardware & Markdown export', async () => {
  const dirs = makeTempDirs('fixes-4-5');
  const mockOllama = await startMockOllamaServer(() => ({ content: 'ok' }));
  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mockOllama.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    labFlags: { selfAwareness: true },
  });
  const { url } = await app.start();
  try {
    const { data: mData } = await reqJson(url, '/api/models?provider=ollama&refresh=1');
    const modelInfo = mData.models[0];
    const obsAll = await collectSystemInfo({
      scope: 'all',
      config: app.config,
      ollama: app.ollama,
      openRouter: app.openRouter,
      selfContext: {
        chat: { id: 'c1', selected_model: modelInfo.name },
        settings: app.db.getSettings(),
        modelInfo,
      },
    });

    // Fix 4: effective_context_tokens (24,576) alongside native_context_tokens (262,144) in scope="all"
    assert.equal(obsAll.models.active_model_context.effective_context_tokens, 24576);
    assert.equal(obsAll.models.active_model_context.native_context_tokens, 262144);
    assert.equal(obsAll.models.installed[0].effective_context_tokens, 24576);
    assert.equal(obsAll.models.installed[0].native_context_tokens, 262144);

    // Fix 5: estimated_available_ram_gib MUST be defined (never undefined!) and export MUST NEVER contain "~undefined GiB avail"
    assert.equal(typeof obsAll.hardware.estimated_available_ram_gib, 'number');
    assert.ok(Number.isFinite(obsAll.hardware.estimated_available_ram_gib));

    const exp = buildChatMarkdownExport({
      chat: { id: 'c1', title: 'Export RAM Check', provider: 'ollama', selected_model: modelInfo.name },
      turns: [
        {
          id: 't1',
          seq: 1,
          status: 'completed',
          provider: 'ollama',
          requested_model: modelInfo.name,
          reported_model: modelInfo.name,
          user_text: 'Check all system info.',
          assistant_text: 'Checked.',
        },
      ],
      toolCallsByTurn: {
        t1: [
          {
            call_index: 1,
            tool_name: 'system_info',
            status: 'ok',
            permission_decision: 'allowed_readonly',
            observation: obsAll,
            duration_ms: 15,
          },
        ],
      },
    });
    assert.equal(exp.markdown.includes('undefined GiB'), false, `Export leaked undefined GiB:\n${exp.markdown}`);
    assert.ok(exp.markdown.includes(`${obsAll.hardware.estimated_available_ram_gib} GiB avail`));

    // Direct unit check on buildExecutionSummary with appearance_set
    const sum = buildExecutionSummary({
      status: 'completed',
      toolCalls: [
        {
          call_index: 1,
          tool_name: 'appearance_set',
          status: 'ok',
          permission_decision: 'allowed_cosmetic_appearance',
          observation: { ok: true, db_modified: true, applied_appearance: { theme: 'dark', accent: 'amber', density: 'comfortable', font_scale: 110 } },
        },
      ],
    });
    assert.equal(sum.outcome, 'verified_actions');
    assert.equal(sum.mutations_count, 1);
    assert.equal(sum.config_changes.length, 1);
  } finally {
    await app.stop();
    await mockOllama.close();
    cleanupDir(dirs.root);
  }
});
