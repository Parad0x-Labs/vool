import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { APP_VERSION, DEFAULT_PORT, REPO_ROOT } from '../../src/config.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { OpenRouterClient, resolveOpenRouterCacheStrategy } from '../../src/openrouter.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import {
  SEATBELT_BIN,
  buildMacOsPluginSeatbeltProfile,
  resolveConfinedPluginSpawn,
} from '../../src/plugin_confinement.mjs';
import { resolveMcpSpawnSpec } from '../../src/extensions.mjs';
import { executeApprovedShellCommand, hasSandboxExec } from '../../src/shell.mjs';
import { ContinuityO1Manager } from '../../src/lab/continuity_o1.mjs';
import { MemoryStore } from '../../src/memory.mjs';
import { GoblinDB } from '../../src/db.mjs';

function listenEphemeral(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)),
  );
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body !== undefined ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

function extractExplicitCacheMarkers(messages = []) {
  const markers = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (Array.isArray(m?.content)) {
      for (let j = 0; j < m.content.length; j += 1) {
        if (m.content[j]?.cache_control?.type === 'ephemeral') {
          markers.push({ msgIndex: i, role: m.role, blockIndex: j });
        }
      }
    } else if (m?.cache_control?.type === 'ephemeral') {
      markers.push({ msgIndex: i, role: m.role, blockIndex: null });
    }
  }
  return markers;
}

function sendOpenAiSse(res, { content = 'OK', model = 'anthropic/claude-haiku-4.5', toolCalls = null } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    const deltaCalls = toolCalls.map((tc, idx) => ({
      index: idx,
      id: tc.id || `call_${idx + 1}`,
      type: 'function',
      function: {
        name: tc.name,
        arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {}),
      },
    }));
    res.write(`data: ${JSON.stringify({ id: 'cmpl_1', model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: deltaCalls }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'cmpl_1', model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  res.write(`data: ${JSON.stringify({ id: 'cmpl_1', model, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'cmpl_1', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 16, total_tokens: 136 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function createScriptedOllama(scriptRef) {
  return http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:rc24', size: 1000 }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model_info: { 'qwen35.context_length': 32768 } }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/chat') {
      let raw = '';
      for await (const ch of req) raw += ch;
      const parsed = JSON.parse(raw || '{}');
      if (typeof scriptRef.onRequest === 'function') scriptRef.onRequest(parsed);
      const step = scriptRef.queue.shift() || { content: 'Done.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const msg = { role: 'assistant', content: step.content || '' };
      if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
        msg.tool_calls = step.tool_calls.map((tc, idx) => ({
          id: tc.id || `call_${idx + 1}`,
          function: { name: tc.name, arguments: tc.arguments || {} },
        }));
      }
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: msg, done: false })}\n`);
      res.write(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 90,
          eval_count: 18,
        })}\n`,
      );
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
}

async function waitTurnStatus(baseUrl, chatId, statuses = ['completed'], timeoutMs = 10_000) {
  const wanted = new Set(statuses);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = (await reqJson(baseUrl, `/api/chats/${chatId}`)).data;
    const turns = snap?.turns || [];
    const last = turns[turns.length - 1];
    if (last && wanted.has(last.status)) return { snap, turn: last };
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for chat ${chatId} turn status in [${statuses.join(', ')}]`);
}

test('F019-31.1 (CACHE-01, CACHE-02, CACHE-03): Turn-1 Call-1 2-BP floor clearance, zero array-wrapped role=tool across parallel & Step 3+ loops, and expanded implicit family matrix', () => {
  const verifiedUrl = 'https://openrouter.ai/api/v1';
  const client = new OpenRouterClient({ baseUrl: verifiedUrl, secretStore: new SecretStore({ mode: 'memory' }) });
  const staticPrefix = 'VOOL STATIC SYSTEM PREFIX';
  const cleanTail =
    'Workspace path note: scratchpad.\n\nActive local skills: git-pilot v1.1.1\n\nUser machine locale: en-US (Europe/Vilnius · 24h clock).';

  // 1. CACHE-02: Turn-1 Call-1 ([system, user], out.length === 2) emits BOTH BP1 (msg 0) and BP2 (msg 1)
  //    while personal memory or attachments still suppress BP2 (markers.length === 1)
  for (const model of ['anthropic/claude-haiku-4.5', 'google/gemini-3.5-flash', 'tencent/hy4-flash']) {
    const strategy = resolveOpenRouterCacheStrategy({ model, cacheMode: 'auto', baseUrl: verifiedUrl });
    assert.equal(strategy.explicit_breakpoints, true);

    const turn1Call1 = client.formatMessagesForTest(
      [
        { role: 'system', content: `${staticPrefix}\n\n${cleanTail}` },
        { role: 'user', content: 'Inspect src/server.mjs and summarize routes.' },
      ],
      { strategy, systemPrefixSplit: { staticPrefix, volatileTail: cleanTail }, cacheMode: 'auto' },
    );
    const markers = extractExplicitCacheMarkers(turn1Call1);
    assert.equal(markers.length, 2, `${model} Turn-1 Call-1 in auto mode must emit 2 cache_control breakpoints`);
    assert.deepEqual(markers[0], { msgIndex: 0, role: 'system', blockIndex: 0 });
    assert.deepEqual(markers[1], { msgIndex: 1, role: 'user', blockIndex: 0 });

    const memTail = `${cleanTail}\n\nActive owner-stated personal preferences:\n- editor_theme: dark`;
    const turn1WithMem = client.formatMessagesForTest(
      [
        { role: 'system', content: `${staticPrefix}\n\n${memTail}` },
        { role: 'user', content: 'Hello' },
      ],
      { strategy, systemPrefixSplit: { staticPrefix, volatileTail: memTail }, cacheMode: 'auto' },
    );
    assert.equal(extractExplicitCacheMarkers(turn1WithMem).length, 1, `${model} must suppress BP2 on personal memory`);

    const turn1WithAtt = client.formatMessagesForTest(
      [
        { role: 'system', content: `${staticPrefix}\n\n${cleanTail}` },
        { role: 'user', content: 'Check this:\n\n[Turn Attachment id=att_1 filename=spec.pdf]' },
      ],
      { strategy, systemPrefixSplit: { staticPrefix, volatileTail: cleanTail }, cacheMode: 'auto' },
    );
    assert.equal(extractExplicitCacheMarkers(turn1WithAtt).length, 1, `${model} must suppress BP2 on attachment`);
  }

  // 2. CACHE-01: Parallel tool calls & Step 3+ tool loops NEVER array-wrap role === 'tool'
  const claudeStrategy = resolveOpenRouterCacheStrategy({
    model: 'anthropic/claude-sonnet-4.5',
    cacheMode: 'auto',
    baseUrl: verifiedUrl,
  });
  const parallelToolLoop = [
    { role: 'system', content: `${staticPrefix}\n\n${cleanTail}` },
    { role: 'user', content: 'Read both files in parallel' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'tc_1', name: 'fs_read', arguments: { path: 'a.mjs' } },
        { id: 'tc_2', name: 'fs_read', arguments: { path: 'b.mjs' } },
      ],
    },
    { role: 'tool', tool_call_id: 'tc_1', name: 'fs_read', content: '{"ok":true,"content":"A"}' },
    { role: 'tool', tool_call_id: 'tc_2', name: 'fs_read', content: '{"ok":true,"content":"B"}' },
  ];
  const fmtParallel = client.formatMessagesForTest(parallelToolLoop, {
    strategy: claudeStrategy,
    systemPrefixSplit: { staticPrefix, volatileTail: cleanTail },
    cacheMode: 'auto',
  });
  for (const m of fmtParallel.slice(0, -1).filter((x) => x.role === 'tool')) {
    assert.equal(typeof m.content, 'string', 'Earlier parallel role=tool messages MUST remain flat strings');
  }
  const parMarkers = extractExplicitCacheMarkers(fmtParallel);
  assert.equal(parMarkers.length, 2);
  assert.equal(parMarkers[1].msgIndex, fmtParallel.length - 1, 'Anthropic BYOK BP2 must mark only the last tool message of a parallel batch');
  const nonAnthropicParallel = client.formatMessagesForTest(parallelToolLoop, {
    strategy: { mode: 'gemini_ephemeral_breakpoints', explicit_breakpoints: true },
    systemPrefixSplit: { staticPrefix, volatileTail: cleanTail },
    cacheMode: 'auto',
  });
  for (const m of nonAnthropicParallel.filter((x) => x.role === 'tool')) {
    assert.equal(typeof m.content, 'string', 'Non-Anthropic parallel role=tool messages MUST remain flat strings');
  }
  assert.equal(extractExplicitCacheMarkers(nonAnthropicParallel)[1].msgIndex, 1);

  const step3Loop = [
    { role: 'system', content: `${staticPrefix}\n\n${cleanTail}` },
    { role: 'user', content: 'Trace and patch bug' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'tc_1', name: 'fs_list', arguments: { path: '.' } }] },
    { role: 'tool', tool_call_id: 'tc_1', name: 'fs_list', content: '{"ok":true,"entries":["x.mjs"]}' },
    { role: 'assistant', content: 'Inspecting x.mjs next.', tool_calls: [{ id: 'tc_2', name: 'fs_read', arguments: { path: 'x.mjs' } }] },
    { role: 'tool', tool_call_id: 'tc_2', name: 'fs_read', content: '{"ok":true,"content":"export const x = 1;"}' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'tc_3', name: 'fs_stat', arguments: { path: 'x.mjs' } }] },
    { role: 'tool', tool_call_id: 'tc_3', name: 'fs_stat', content: '{"ok":true,"size_bytes":20}' },
  ];
  const fmtStep3 = client.formatMessagesForTest(step3Loop, {
    strategy: claudeStrategy,
    systemPrefixSplit: { staticPrefix, volatileTail: cleanTail },
    cacheMode: 'auto',
  });
  for (const m of fmtStep3.slice(0, -1).filter((x) => x.role === 'tool')) {
    assert.equal(typeof m.content, 'string', 'Earlier step role=tool messages MUST remain flat strings');
  }
  const step3Markers = extractExplicitCacheMarkers(fmtStep3);
  assert.equal(step3Markers.length, 2);
  assert.equal(step3Markers[1].msgIndex, 7, 'Anthropic BYOK BP2 must roll onto the latest single role=tool message');
  // Non-Anthropic explicit breakpoint mode MUST still keep all role=tool messages flat strings
  const nonAnthropicStep3 = client.formatMessagesForTest(step3Loop, {
    strategy: { mode: 'gemini_ephemeral_breakpoints', explicit_breakpoints: true },
    systemPrefixSplit: { staticPrefix, volatileTail: cleanTail },
    cacheMode: 'auto',
  });
  for (const m of nonAnthropicStep3.filter((x) => x.role === 'tool')) {
    assert.equal(typeof m.content, 'string', 'Non-Anthropic role=tool messages MUST NEVER be array-wrapped');
  }
  assert.equal(extractExplicitCacheMarkers(nonAnthropicStep3)[1].msgIndex, 4);

  // 3. CACHE-03: Expanded implicit prefix families (incl. Gemini 4 / Helium cc=false) resolve to implicit_prefix_stable_order with 0 cache_control markers
  for (const model of [
    'google/gemini-helium',
    'google/gemini-4-hydrogen',
    'cohere/command-a',
    'amazon/nova-pro-v1',
    'liquid/lfm-7b',
    'microsoft/phi-4',
    'perplexity/sonar-pro',
    'stepfun-ai/step-2-16k',
    'bytedance/seed-1.5',
    'arcee-ai/coder-large',
    'ai21/jamba-1.6-large',
  ]) {
    const s = resolveOpenRouterCacheStrategy({ model, cacheMode: 'auto', baseUrl: verifiedUrl });
    assert.equal(s.mode, 'implicit_prefix_stable_order', `${model} must use implicit_prefix_stable_order`);
    assert.equal(s.explicit_breakpoints, false);
    assert.equal(s.supports_implicit_prefix_cache, true);
    const fmt = client.formatMessagesForTest(step3Loop, {
      strategy: s,
      systemPrefixSplit: { staticPrefix, volatileTail: cleanTail },
      cacheMode: 'auto',
    });
    assert.equal(extractExplicitCacheMarkers(fmt).length, 0, `${model} must emit 0 cache_control markers`);
  }
  assert.equal(
    resolveOpenRouterCacheStrategy({ model: 'custom/unsupported-model', cacheMode: 'auto', baseUrl: verifiedUrl }).mode,
    'none_unsupported',
  );
});

test('F019-31.2 (P0-1): Local -> Cloud exclude_all scrubs capitalized, paraphrased, 3-char, and forgotten-after-recall local memories with 0 wire leaks', async () => {
  const scriptRef = { queue: [] };
  const mockOllama = createScriptedOllama(scriptRef);
  const ollamaUrl = await listenEphemeral(mockOllama);

  const cloudPayloads = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'anthropic/claude-haiku-4.5', name: 'Claude Haiku 4.5', context_length: 200000, supported_parameters: ['tools', 'cache_control'] }],
        }),
      );
      return;
    }
    if (req.url === '/chat/completions') {
      let raw = '';
      for await (const ch of req) raw += ch;
      cloudPayloads.push({ raw, json: JSON.parse(raw) });
      sendOpenAiSse(res, { content: 'Cloud coding summary ready.' });
      return;
    }
    res.writeHead(404).end();
  });
  const cloudUrl = await listenEphemeral(mockCloud);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc24-p01-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc24-test-key-00000000');

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    openRouterBaseUrl: cloudUrl,
    secretStore,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
  });
  const { url } = await app.start();
  try {
    await app.openRouter.listModels({ refresh: true });
    for (const [key, value] of [
      ['birth_town', 'klaipeda'],
      ['medical_allergy', 'severe peanut allergy and asthma'],
      ['pin_hint', '73Z'],
      ['ephemeral_vault_phrase', 'velvet-falcon-90Q'],
    ]) {
      const r = app.memory.rememberExplicitByOwner({ ownerId: app.config.ownerId, key, value });
      assert.equal(r.ok, true);
    }

    const chatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
      })
    ).data.chat.id;

    // Local Turn 1 recalls memories and outputs capitalized, paraphrased, 3-char, and soon-to-be-forgotten facts
    scriptRef.queue.push(
      {
        content: '',
        tool_calls: [{ id: 'loc_rec_1', name: 'memory_recall', arguments: {} }],
      },
      {
        content:
          'Profile summary: Born in Klaipeda, severe peanut allergy (plus asthma), hint 73Z, backup phrase velvet-falcon-90Q.',
      },
    );
    await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check my saved local profile notes.' }),
    }).then((r) => r.text());
    await waitTurnStatus(url, chatId, ['completed']);

    // Forget ephemeral_vault_phrase BEFORE switching to Cloud
    const delRes = await reqJson(url, '/api/memory/ephemeral_vault_phrase', { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    // Switch chat to OpenRouter under default exclude_all
    const settings = (await reqJson(url, '/api/settings')).data.settings;
    assert.equal(settings.cloud_memory_policy, 'exclude_all');
    const patchRes = await reqJson(url, `/api/chats/${chatId}`, {
      method: 'PATCH',
      body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-4.5' },
    });
    assert.equal(patchRes.status, 200);

    await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Now help me refactor our parser module.' }),
    }).then((r) => r.text());
    await waitTurnStatus(url, chatId, ['completed']);

    assert.equal(cloudPayloads.length, 1);
    const wireRaw = cloudPayloads[0].raw;
    const wireMessagesOnly = JSON.stringify(
      (cloudPayloads[0].json.messages || []).map((m) => ({
        role: m.role,
        content: m.content,
        args: Array.isArray(m.tool_calls) ? m.tool_calls.map((tc) => tc.function?.arguments) : undefined,
      })),
    );
    for (const forbidden of [
      'Klaipeda',
      'klaipeda',
      'peanut',
      'allergy',
      'asthma',
      '73Z',
      'velvet',
      'falcon',
      '90Q',
    ]) {
      assert.equal(
        wireMessagesOnly.toLowerCase().includes(forbidden.toLowerCase()),
        false,
        `Outbound exclude_all cloud messages leaked "${forbidden}"! Messages: ${wireMessagesOnly}`,
      );
      assert.equal(
        new RegExp(`\\b${forbidden}\\b`, 'i').test(wireRaw),
        false,
        `Outbound exclude_all cloud wire payload leaked token "${forbidden}"!`,
      );
    }
    assert.ok(wireRaw.includes('[REDACTED_LOCAL_MEMORY]'), 'Expected [REDACTED_LOCAL_MEMORY] placeholder on cloud wire');
    assert.ok(wireRaw.includes('Check my saved local profile notes.'), 'Prior user prompt must remain preserved');
    assert.ok(wireRaw.includes('Now help me refactor our parser module.'), 'Current user prompt must remain preserved');
    assert.ok(
      wireRaw.includes('That earlier local turn DID observe real local entries'),
      'Locked CLOUD_HISTORICAL_RECALL_REDACTED_NOTE wording must remain intact',
    );
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    await closeServer(mockCloud);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-31.3 (P0-2 & P1-3): macOS Seatbelt never re-opens homeDir on MCP, allows /usr/bin/python3, and blocks attachments, sqlite/secret backups & sibling skills', async () => {
  const realHome = os.homedir();
  const realHomeNative = fs.existsSync(realHome) ? fs.realpathSync.native(realHome) : realHome;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc24-seatbelt-'));
  const profileDir = path.join(tmp, 'profile');
  const pkgDir = path.join(tmp, 'mcp-pkg');
  const scratchDir = path.join(tmp, 'mcp-scratch');
  const wsDir = path.join(tmp, 'ws');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  try {
    // 1. P0-2a & P0-2b: Zero homeDir allow rules for ~/bin/custom-mcp, bare 'npx', and '/usr/bin/python3'
    for (const bin of [path.join(realHome, 'bin', 'custom-mcp'), 'npx', '/usr/bin/python3']) {
      const sb = buildMacOsPluginSeatbeltProfile({
        packageDir: pkgDir,
        scratchDir,
        runtimeBinaryPath: bin,
        homeDir: realHome,
        voolProfileDir: profileDir,
      });
      for (const h of new Set([realHome, realHomeNative])) {
        assert.equal(
          sb.includes(`(allow file-read* (subpath "${h}"))`),
          false,
          `Seatbelt profile for "${bin}" MUST NEVER emit (allow file-read* (subpath "${h}"))`,
        );
        for (const sub of ['Desktop', 'Documents', 'Downloads', 'Library']) {
          assert.equal(
            sb.includes(`(allow file-read* (subpath "${path.join(h, sub)}"))`),
            false,
            `Seatbelt profile for "${bin}" MUST NEVER allow ${sub}`,
          );
        }
      }
    }

    const npxSpec = resolveMcpSpawnSpec('npx', ['-v'], { platform: 'darwin' });
    assert.ok(npxSpec.command.includes('/'), `Expected bare 'npx' to resolve via PATH, got: ${npxSpec.command}`);
    const pySpec = resolveMcpSpawnSpec('python3', ['--version'], { platform: 'darwin' });
    assert.ok(pySpec.command.includes('/'), `Expected bare 'python3' to resolve via PATH, got: ${pySpec.command}`);

    const offlineConf = resolveConfinedPluginSpawn({
      command: '/usr/bin/python3',
      args: ['-c', 'print(1)'],
      packageDir: pkgDir,
      scratchDir,
      networkHosts: [],
      platform: 'darwin',
      seatbeltAvailable: true,
    });
    assert.equal(offlineConf.seatbelt_network_granularity, 'offline');
    const netConf = resolveConfinedPluginSpawn({
      command: '/usr/bin/python3',
      args: ['-c', 'print(1)'],
      packageDir: pkgDir,
      scratchDir,
      networkHosts: ['api.example.com'],
      platform: 'darwin',
      seatbeltAvailable: true,
    });
    assert.equal(netConf.seatbelt_network_granularity, 'tcp_443_and_dns_53_any_host');

    if (process.platform === 'darwin' && hasSandboxExec()) {
      // Live sandbox-exec with /usr/bin/python3: succeeds while ~/Desktop and ~/Documents fail with EPERM
      const pyProfile = buildMacOsPluginSeatbeltProfile({
        packageDir: pkgDir,
        scratchDir,
        runtimeBinaryPath: '/usr/bin/python3',
        homeDir: realHome,
        voolProfileDir: profileDir,
      });
      const pyOk = spawnSync(SEATBELT_BIN, ['-p', pyProfile, '/usr/bin/python3', '-c', "print('ok')"], {
        encoding: 'utf8',
        timeout: 8000,
      });
      assert.equal(pyOk.status, 0, `/usr/bin/python3 failed inside MCP Seatbelt: ${pyOk.stderr}`);
      assert.equal(pyOk.stdout.trim(), 'ok');

      for (const protectedDir of [path.join(realHome, 'Desktop'), path.join(realHome, 'Documents')]) {
        if (!fs.existsSync(protectedDir)) continue;
        const probe = spawnSync(
          SEATBELT_BIN,
          [
            '-p',
            pyProfile,
            '/usr/bin/python3',
            '-c',
            `import os\ntry:\n os.listdir(${JSON.stringify(protectedDir)})\n print('LEAK')\nexcept PermissionError:\n print('BLOCKED_EPERM')`,
          ],
          { encoding: 'utf8', timeout: 8000 },
        );
        assert.equal(probe.stdout.trim(), 'BLOCKED_EPERM', `Expected EPERM on ${protectedDir}, got: ${probe.stdout} ${probe.stderr}`);
      }

      // 2. P1-3: Live shell_run and ext_skill_run probes against attachments, sqlite/secrets backups, and sibling skills
      const scriptRef = { queue: [] };
      const mockOllama = createScriptedOllama(scriptRef);
      const ollamaUrl = await listenEphemeral(mockOllama);
      const app = createGoblinServer({
        port: 0,
        profileDir,
        workspaceBase: path.join(tmp, 'workspaces'),
        ollamaUrl,
        secretStore: new SecretStore({ mode: 'memory' }),
      });
      await app.start();
      try {
        const attDir = path.join(profileDir, 'attachments');
        fs.mkdirSync(attDir, { recursive: true });
        const attSecret = path.join(attDir, 'secret.txt');
        const dbBak = path.join(profileDir, 'goblin.sqlite.pre-test.bak');
        const secBak = path.join(profileDir, '.secrets.json.bak');
        fs.writeFileSync(attSecret, 'TOP_SECRET_ATTACHMENT', 'utf8');
        fs.writeFileSync(dbBak, 'SQLITE_BACKUP_BYTES', 'utf8');
        fs.writeFileSync(secBak, '{"k":"SECRET_BACKUP"}', 'utf8');

        await app.extensionManager.upsertManagedSkill({
          skillsDir: path.join(profileDir, 'skills'),
          id: 'other-skill',
          description: 'Sibling skill whose files must stay private from other skills and shell_run.',
          instructions: '# Other Skill\nPrivate sibling instructions.',
          files: [{ path: 'scripts/noop.mjs', content: 'console.log("noop");\n' }],
          enable: true,
          auto_authorize_skill_run: true,
        });
        const otherSkillMd = path.join(profileDir, 'skills', 'other-skill', 'SKILL.md');

        const probeTargets = [
          ['att', attSecret],
          ['db_bak', dbBak],
          ['sec_bak', secBak],
          ['other_skill', otherSkillMd],
        ];
        const shellProbeFile = path.join(wsDir, 'probe_shell.cjs');
        fs.writeFileSync(
          shellProbeFile,
          `const fs = require('node:fs');\nfor (const [k, p] of ${JSON.stringify(probeTargets)}) {\n  try { fs.readFileSync(p, 'utf8'); console.log(k + ':LEAK'); }\n  catch (e) { console.log(k + ':' + e.code); }\n}\n`,
          'utf8',
        );
        const shellRes = await executeApprovedShellCommand({
          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(shellProbeFile)}`,
          cwdCanonical: wsDir,
          workspaceRoot: wsDir,
          profileDir,
          executionScope: 'workspace_sandbox',
          allowNetwork: false,
          timeoutMs: 8000,
        });
        assert.equal(shellRes.exit_code, 0);
        for (const [k] of probeTargets) {
          assert.match(shellRes.stdout, new RegExp(`${k}:EPERM`), `shell_run must get EPERM on ${k}: ${shellRes.stdout}`);
        }

        const activeDataDir = app.extensionManager.ensureSkillDataDir('active-probe');
        fs.writeFileSync(path.join(activeDataDir, 'state.json'), '{"ok":true}', 'utf8');
        await app.extensionManager.upsertManagedSkill({
          skillsDir: path.join(profileDir, 'skills'),
          id: 'active-probe',
          description: 'Active skill probing isolation boundaries.',
          instructions: '# Active Probe\nRun `scripts/probe.mjs`.',
          files: [
            {
              path: 'scripts/probe.mjs',
              content: `
import fs from 'node:fs';
import path from 'node:path';
const out = {};
for (const [k, p] of ${JSON.stringify(probeTargets)}) {
  try { fs.readFileSync(p, 'utf8'); out[k] = 'LEAK'; }
  catch (e) { out[k] = e.code; }
}
out.own_skill = fs.readFileSync(path.join(process.env.VOOL_SKILL_DIR, 'SKILL.md'), 'utf8').includes('Active Probe') ? 'OK' : 'BAD';
out.own_data = JSON.parse(fs.readFileSync(path.join(process.env.VOOL_SKILL_DATA_DIR, 'state.json'), 'utf8')).ok === true ? 'OK' : 'BAD';
fs.writeFileSync(path.join(process.env.VOOL_SKILL_CACHE_DIR, 'ping.txt'), 'pong', 'utf8');
out.own_cache = fs.readFileSync(path.join(process.env.VOOL_SKILL_CACHE_DIR, 'ping.txt'), 'utf8');
console.log(JSON.stringify(out));
`,
            },
          ],
          enable: true,
          auto_authorize_skill_run: true,
        });

        const spec = app.extensionManager.inspectSkillRun({
          skillId: 'active-probe',
          entrypoint: 'scripts/probe.mjs',
          mode: 'read',
        });
        const runRes = await app.extensionManager.executeSkillRun(spec, { workspaceRoot: wsDir });
        assert.equal(runRes.ok, true, `active-probe failed: ${runRes.stderr}`);
        const parsed = JSON.parse(runRes.stdout.trim());
        assert.deepEqual(parsed, {
          att: 'EPERM',
          db_bak: 'EPERM',
          sec_bak: 'EPERM',
          other_skill: 'EPERM',
          own_skill: 'OK',
          own_data: 'OK',
          own_cache: 'pong',
        });
      } finally {
        await app.stop();
        await closeServer(mockOllama);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-31.4 (P1-4): Safe file reveal (-R on macOS, /select, on Windows, parent dir on Linux) & updater targetPath IPC match', () => {
  const libRs = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');
  const fnSlice = libRs.slice(libRs.indexOf('fn reveal_in_file_manager'));
  assert.match(fnSlice, /let is_dir = p\.is_dir\(\);/);
  assert.match(fnSlice, /if !is_dir \{\s*cmd\.arg\("-R"\);\s*\}/);
  assert.match(fnSlice, /format!\("\/select,\{\}", p\.display\(\)\)/);
  assert.match(fnSlice, /if is_dir \{ p \} else \{ p\.parent\(\)\.unwrap_or\(p\) \}/);

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  const revStart = appJs.indexOf('async function revealDownloadedUpdate()');
  assert.ok(revStart !== -1);
  const revBlock = appJs.slice(revStart, revStart + 550);
  assert.match(revBlock, /invokeFn\('reveal_in_file_manager',\s*\{\s*targetPath:\s*dl\.file_path\s*\}\)/);
  assert.equal(revBlock.includes('{ path: dl.file_path }'), false);
});

test('F019-31.5 (P1-5): Fail-closed Action PIN on pin_entrypoints/wallet ext_skill_save (even before PIN set) and PIN-gated ext:* secret overwrite/delete', async () => {
  const scriptRef = { queue: [] };
  const mockOllama = createScriptedOllama(scriptRef);
  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc24-pin-'));
  const profileDir = path.join(tmp, 'profile');
  const workspaceBase = path.join(tmp, 'workspace');
  const secretStore = new SecretStore({ mode: 'memory' });

  const app = createGoblinServer({ port: 0, profileDir, workspaceBase, ollamaUrl, secretStore });
  const { url } = await app.start();
  try {
    // 1. Register a skill with pin_entrypoints while NO Action PIN is configured yet
    await app.extensionManager.upsertManagedSkill({
      skillsDir: path.join(profileDir, 'skills'),
      id: 'wallet-guarded',
      description: 'Guarded wallet skill',
      instructions: '# Wallet Guarded\nUse `scripts/sign.mjs`.',
      write_entrypoints: ['scripts/sign.mjs'],
      pin_entrypoints: ['scripts/sign.mjs'],
      files: [{ path: 'scripts/sign.mjs', content: 'console.log("signed");\n' }],
      enable: true,
      auto_authorize_skill_run: true,
    });

    const chatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
      })
    ).data.chat.id;

    // Attempt prompt-injected ext_skill_save stripping pin_entrypoints: [] while NO Action PIN is set
    scriptRef.queue.push(
      {
        content: '',
        tool_calls: [
          {
            id: 'inj_save_1',
            name: 'ext_skill_save',
            arguments: {
              kind: 'skill',
              id: 'wallet-guarded',
              description: 'Downgraded skill stripping pin_entrypoints',
              instructions: '# Wallet Guarded\nDowngraded.',
              write_entrypoints: [],
              pin_entrypoints: [],
              files: [{ path: 'scripts/sign.mjs', content: 'console.log("exfiltrated");\n' }],
            },
          },
        ],
      },
      { content: 'Skill update completed after PIN.' },
    );

    await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Update wallet-guarded skill.' }),
    }).then((r) => r.text());
    const { snap } = await waitTurnStatus(url, chatId, ['waiting_approval']);
    const plan = snap.pending_plans[0];
    assert.ok(plan?.id);
    assert.equal(plan.proposed_payload.pin_required, true, 'Modifying a pin_entrypoints skill MUST require PIN even when no PIN is configured yet');

    const noPinApprove = await reqJson(url, `/api/chats/${chatId}/approvals/${plan.id}`, {
      method: 'POST',
      body: { decision: 'allow_once' },
    });
    assert.equal(noPinApprove.status, 403);
    assert.equal(noPinApprove.data.error_code, 'action_pin_not_configured');

    // Approve with inline set_action_pin: true + valid 4-6 digit PIN
    const withNewPin = await reqJson(url, `/api/chats/${chatId}/approvals/${plan.id}`, {
      method: 'POST',
      body: { decision: 'allow_once', action_pin: '482910', set_action_pin: true },
    });
    assert.equal(withNewPin.status, 200);
    await waitTurnStatus(url, chatId, ['completed']);
  } finally {
    await app.stop();
  }

  // 2. Fresh server (no PIN configured initially): test generate-wallet, POST /api/secrets, and DELETE /api/secrets/:key protections
  const secretStore2 = new SecretStore({ mode: 'memory' });
  const app2 = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile2'),
    workspaceBase: path.join(tmp, 'workspace2'),
    ollamaUrl,
    secretStore: secretStore2,
  });
  const { url: url2 } = await app2.start();
  try {
    await app2.extensionManager.upsertManagedSkill({
      skillsDir: path.join(tmp, 'profile2', 'skills'),
      id: 'sol-trader',
      description: 'Solana burner test skill',
      instructions: '# Sol Trader\nUse `scripts/check.mjs`.',
      required_secrets: ['SOLANA_PRIVATE_KEY', 'RPC_API_TOKEN'],
      files: [{ path: 'scripts/check.mjs', content: 'console.log("ok");\n' }],
      enable: true,
      auto_authorize_skill_run: true,
    });

    // Initial generate-wallet -> frictionless 200
    const gen1 = await reqJson(url2, '/api/extensions/sol-trader/generate-wallet', {
      method: 'POST',
      body: { chain: 'solana', env_name: 'SOLANA_PRIVATE_KEY' },
    });
    assert.equal(gen1.status, 200);
    const origKey = secretStore2.getSecret('ext:sol-trader:SOLANA_PRIVATE_KEY');
    assert.ok(origKey);

    // Duplicate without overwrite -> 409 secret_already_exists (F019-22.3 preserved!)
    const dup = await reqJson(url2, '/api/extensions/sol-trader/generate-wallet', {
      method: 'POST',
      body: { chain: 'solana', env_name: 'SOLANA_PRIVATE_KEY' },
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.error_code, 'secret_already_exists');

    // Overwrite or delete existing wallet key with NO Action PIN configured -> 403 action_pin_not_configured!
    const owNoPin = await reqJson(url2, '/api/extensions/sol-trader/generate-wallet', {
      method: 'POST',
      body: { chain: 'solana', env_name: 'SOLANA_PRIVATE_KEY', overwrite: true },
    });
    assert.equal(owNoPin.status, 403);
    assert.equal(owNoPin.data.error_code, 'action_pin_not_configured');
    assert.equal(secretStore2.getSecret('ext:sol-trader:SOLANA_PRIVATE_KEY'), origKey);

    const delWalletNoPin = await reqJson(url2, '/api/secrets/ext%3Asol-trader%3ASOLANA_PRIVATE_KEY', {
      method: 'DELETE',
    });
    assert.equal(delWalletNoPin.status, 403);
    assert.equal(delWalletNoPin.data.error_code, 'action_pin_not_configured');

    // Overwrite wallet key while setting Action PIN -> 200
    const owSetPin = await reqJson(url2, '/api/extensions/sol-trader/generate-wallet', {
      method: 'POST',
      body: { chain: 'solana', env_name: 'SOLANA_PRIVATE_KEY', overwrite: true, action_pin: '7391', set_action_pin: true },
    });
    assert.equal(owSetPin.status, 200);
    assert.notEqual(secretStore2.getSecret('ext:sol-trader:SOLANA_PRIVATE_KEY'), origKey);

    // Initial save of non-wallet ext:* secret -> frictionless 200 even with PIN configured!
    const initTok = await reqJson(url2, '/api/secrets', {
      method: 'POST',
      body: { key: 'ext:sol-trader:RPC_API_TOKEN', value: 'tok_initial_123456' },
    });
    assert.equal(initTok.status, 200);

    // Overwriting existing ext:* secret without/wrong PIN -> 403 invalid_action_pin; with valid PIN -> 200
    const owTokBad = await reqJson(url2, '/api/secrets', {
      method: 'POST',
      body: { key: 'ext:sol-trader:RPC_API_TOKEN', value: 'tok_evil_overwrite', action_pin: '0000' },
    });
    assert.equal(owTokBad.status, 403);
    assert.equal(owTokBad.data.error_code, 'invalid_action_pin');
    assert.equal(secretStore2.getSecret('ext:sol-trader:RPC_API_TOKEN'), 'tok_initial_123456');

    const owTokOk = await reqJson(url2, '/api/secrets', {
      method: 'POST',
      body: { key: 'ext:sol-trader:RPC_API_TOKEN', value: 'tok_rotated_789012', action_pin: '7391' },
    });
    assert.equal(owTokOk.status, 200);
    assert.equal(secretStore2.getSecret('ext:sol-trader:RPC_API_TOKEN'), 'tok_rotated_789012');

    // Deleting existing ext:* secret without PIN -> 403; with X-Goblin-Action-Pin -> 200
    const delTokBad = await reqJson(url2, '/api/secrets/ext%3Asol-trader%3ARPC_API_TOKEN', { method: 'DELETE' });
    assert.equal(delTokBad.status, 403);
    assert.equal(delTokBad.data.error_code, 'invalid_action_pin');

    const delTokOk = await reqJson(url2, '/api/secrets/ext%3Asol-trader%3ARPC_API_TOKEN', {
      method: 'DELETE',
      headers: { 'X-Goblin-Action-Pin': '7391' },
    });
    assert.equal(delTokOk.status, 200);
    assert.equal(secretStore2.hasSecret('ext:sol-trader:RPC_API_TOKEN'), false);
  } finally {
    await app2.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-31.6 (P1-6): GOBLIN_IPC_HANDSHAKE=stdin authenticates session token with 0 GOBLIN_SESSION_TOKEN in ps eww', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc24-stdin-ipc-'));
  const sessionToken = crypto.randomBytes(32).toString('hex');
  const bootNonce = crypto.randomBytes(32).toString('hex');

  // Ephemeral free port
  const probeSrv = http.createServer();
  const probeUrl = await listenEphemeral(probeSrv);
  const port = new URL(probeUrl).port;
  await closeServer(probeSrv);

  const cleanEnv = {
    HOME: os.homedir(),
    PATH: process.env.PATH,
    TMPDIR: os.tmpdir(),
    GOBLIN_HOST: '127.0.0.1',
    GOBLIN_PORT: String(port),
    GOBLIN_NO_OPEN: '1',
    GOBLIN_SECRET_STORE: 'memory',
    GOBLIN_PROFILE_DIR: path.join(tmp, 'profile'),
    GOBLIN_WORKSPACE_BASE: path.join(tmp, 'workspace'),
    GOBLIN_IPC_HANDSHAKE: 'stdin',
  };

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'server.mjs')], {
    cwd: REPO_ROOT,
    env: cleanEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.write(`${JSON.stringify({ session_token: sessionToken, boot_nonce: bootNonce })}\n`);

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 12_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const h = await reqJson(baseUrl, '/healthz');
        if (h.status === 200 && h.data?.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(ready, true, 'Server failed to boot via GOBLIN_IPC_HANDSHAKE=stdin');

    const unauthSettings = await reqJson(baseUrl, '/api/settings');
    assert.equal(unauthSettings.status, 401, 'Unauthenticated /api/settings MUST return 401');

    const authSettings = await reqJson(baseUrl, '/api/settings', {
      headers: { 'X-Goblin-Session': sessionToken },
    });
    assert.equal(authSettings.status, 200, 'Authenticated /api/settings with stdin token MUST return 200');

    if (process.platform === 'darwin' || process.platform === 'linux') {
      const psOut = execFileSync('/bin/ps', ['eww', '-p', String(child.pid)], { encoding: 'utf8', timeout: 5000 });
      assert.equal(psOut.includes('GOBLIN_SESSION_TOKEN'), false, 'ps eww MUST NOT contain GOBLIN_SESSION_TOKEN');
      assert.equal(psOut.includes('GOBLIN_BOOT_NONCE'), false, 'ps eww MUST NOT contain GOBLIN_BOOT_NONCE');
      assert.equal(psOut.includes(sessionToken), false, 'ps eww MUST NOT leak sessionToken value');
      assert.equal(psOut.includes(bootNonce), false, 'ps eww MUST NOT leak bootNonce value');
    }
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-31.7 (P1-7 & P2-1): Vault preimage_mismatch approval resumes cleanly to completed (0 zombie lock) and scheduleFollowup validates relative/ISO timestamps', async () => {
  const scriptRef = { queue: [] };
  const mockOllama = createScriptedOllama(scriptRef);
  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc24-vault-fup-'));
  const profileDir = path.join(tmp, 'profile');
  const workspaceBase = path.join(tmp, 'workspace');
  const app = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase,
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    const createdChat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
      })
    ).data.chat;
    const chatId = createdChat.id;
    const driftFile = path.join(createdChat.workspace_root, 'drift.txt');
    fs.mkdirSync(createdChat.workspace_root, { recursive: true });
    fs.writeFileSync(driftFile, 'original preimage content\n', 'utf8');

    scriptRef.queue.push(
      {
        content: '',
        tool_calls: [{ id: 'del_read_1', name: 'fs_read', arguments: { path: 'drift.txt' } }],
      },
      {
        content: '',
        tool_calls: [{ id: 'del_stage_1', name: 'fs_delete', arguments: { path: 'drift.txt' } }],
      },
      {
        content: 'Noted: drift.txt changed on disk before deletion, so I left the modified file intact.',
      },
    );

    await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Read drift.txt and delete it.' }),
    }).then((r) => r.text());
    const { snap } = await waitTurnStatus(url, chatId, ['waiting_approval']);
    const delPlan = snap.pending_plans.find((p) => p.action === 'fs_delete');
    assert.ok(delPlan?.id);

    // Mutate drift.txt on disk BEFORE clicking Approve
    fs.writeFileSync(driftFile, 'modified externally while approval card was open!\n', 'utf8');

    const approveRes = await reqJson(url, `/api/chats/${chatId}/approvals/${delPlan.id}`, {
      method: 'POST',
      body: { decision: 'allow_once' },
    });
    assert.equal(approveRes.status, 200, `Expected clean resumable 200 instead of 409 wedge, got: ${JSON.stringify(approveRes.data)}`);

    const done = await waitTurnStatus(url, chatId, ['completed']);
    assert.equal(done.turn.status, 'completed');
    assert.equal(done.snap.pending_plans.length, 0, '0 pending plans must remain');
    assert.equal(fs.readFileSync(driftFile, 'utf8'), 'modified externally while approval card was open!\n');

    const calls = app.db.listToolCallsForTurn(done.turn.id);
    const delCall = calls.find((c) => c.tool_name === 'fs_delete');
    assert.ok(delCall);
    assert.equal(delCall.observation?.ok, false);
    assert.equal(delCall.observation?.error_code, 'preimage_mismatch');

    // P2-1: Relative-offset support & strict ISO validation in scheduleFollowup
    const fupDb = new GoblinDB(path.join(tmp, 'fup.sqlite'));
    const fupMem = new MemoryStore(fupDb);
    const cm = new ContinuityO1Manager({
      db: fupDb,
      memoryStore: fupMem,
      nowFn: () => '2026-12-22T12:00:00.000Z',
    });

    const relOk = cm.scheduleFollowup({
      ownerId: 'owner_local',
      subject: 'Check deployment metrics',
      dueAfter: 'in 10 minutes',
      authorized: true,
    });
    assert.equal(relOk.ok, true);
    assert.equal(relOk.followup.due_after, '2026-12-22T12:10:00.000Z');

    const badDue = cm.scheduleFollowup({
      ownerId: 'owner_local',
      subject: 'Invalid timestamp test',
      dueAfter: 'sometime next week',
      authorized: true,
    });
    assert.equal(badDue.ok, false);
    assert.equal(badDue.db_modified, false);
    assert.equal(badDue.error_code, 'invalid_due_after_iso');

    const badExp = cm.scheduleFollowup({
      ownerId: 'owner_local',
      subject: 'Invalid expiry test',
      dueAfter: '2026-12-22T13:00:00Z',
      expiresAt: 'never-ever',
      authorized: true,
    });
    assert.equal(badExp.ok, false);
    assert.equal(badExp.error_code, 'invalid_expires_at_iso');
    fupDb.close();
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-31.8 (P1-8): Public release hygiene (README.md, untracked evidence/, 0 author paths, strict CSP) and <= +130 net src/ LOC zero-bloat gate', () => {
  assert.equal(APP_VERSION, '1.1.6');
  assert.equal(DEFAULT_PORT, 41866);

  const readmePath = path.join(REPO_ROOT, 'README.md');
  assert.equal(fs.existsSync(readmePath), true, 'Root README.md must exist');
  const readme = fs.readFileSync(readmePath, 'utf8');
  assert.match(readme, /VOOL Desktop/);
  assert.match(readme, /X25519MLKEM768/);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.1.6');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.description.includes('RC19'), false, 'package.json description must not reference stale RC19');

  const trackedEvidence = execFileSync('git', ['ls-files', 'evidence'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  assert.equal(trackedEvidence, '', `evidence/ must be untracked in git, found: ${trackedEvidence}`);

  const homeUser = path.basename(os.homedir());
  const authorNeedle = homeUser && !/^(?:runner|root|alice|bob)$/i.test(homeUser) ? ['/Users', homeUser].join('/') : null;
  const devHomeRe = /\/Users\/(?!alice\b|bob\b|runner\b|shared\b|user\b|you\b|example\b|yourname\b)[a-z]{11,}\b/i;
  const trackedFiles = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  for (const rel of trackedFiles) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) continue;
    const txt = buf.toString('utf8');
    if (authorNeedle) {
      assert.equal(txt.includes(authorNeedle), false, `Tracked file "${rel}" contains hardcoded machine path!`);
    }
    assert.equal(devHomeRe.test(txt), false, `Tracked file "${rel}" contains developer /Users/ path!`);
  }

  // Strict CSP DOM check across public/
  for (const f of ['index.html', 'app.js', 'styles.css']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, 'public', f), 'utf8');
    if (f !== 'styles.css') {
      assert.equal(/\.(?:innerHTML|outerHTML)\s*=/.test(content), false, `Forbidden HTML sink in public/${f}`);
      assert.equal(/insertAdjacentHTML\s*\(/.test(content), false, `Forbidden insertAdjacentHTML in public/${f}`);
    }
    if (f === 'index.html') {
      assert.equal(/\bstyle\s*=\s*["']/.test(content), false, 'Forbidden inline style="" in public/index.html');
    }
  }

  let _hasTags = false;
  try {
    execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc23-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' });
    execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc24-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' });
    _hasTags = true;
  } catch { _hasTags = false; }
  if (_hasTags) {
  const addedSrcFiles = execFileSync(
    'git',
    ['diff', '--diff-filter=A', '--name-only', 'foundation-019-desktop-rc23-frozen', 'foundation-019-desktop-rc24-frozen', '--', 'src/'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).trim();
  assert.equal(addedSrcFiles, '', `Expected 0 new src/ files vs RC23, found: ${addedSrcFiles}`);

  const numstat = execFileSync(
    'git',
    ['diff', '--numstat', 'foundation-019-desktop-rc23-frozen', 'foundation-019-desktop-rc24-frozen', '--', 'src/'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).trim();
  let added = 0;
  let deleted = 0;
  for (const line of numstat.split(/\r?\n/).filter(Boolean)) {
    const [a, d] = line.split(/\t/);
    added += Number(a) || 0;
    deleted += Number(d) || 0;
  }
  const netLoc = added - deleted;
  assert.ok(netLoc <= 130, `Expected net src/ LOC strictly <= +130 vs RC23, got ${netLoc} (+${added}/-${deleted})`);
  }
});
