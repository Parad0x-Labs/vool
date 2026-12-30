import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { resolveEffectiveContext } from '../../src/budget.mjs';
import { runVoolCli } from '../../bin/vool.mjs';
import { REPO_ROOT } from '../../src/config.mjs';
import { computeHardwareEnvelope, invalidateCachedHostGpuProbe } from '../../src/local/compute_envelope.mjs';
import { resolveZeroSpillLocalNumCtx } from '../../src/local/kv_slot_budget.mjs';
import { computeWin32UserPathUpdate } from '../../src/routes/tauri_instance_helpers.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { buildCompactToolSchemas } from '../../src/tools.mjs';

const GiB = 1024 ** 3;

function cleanCliEnv(extra = {}) {
  const next = { ...process.env, NO_COLOR: '1', GOBLIN_SECRET_STORE: 'memory', ...extra };
  delete next.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  delete next.GOBLIN_SESSION_TOKEN;
  return next;
}

function makeCliIo({ isTty = false } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.isTTY = isTty;
  stdout.isTTY = isTty;
  stderr.isTTY = isTty;
  let out = '';
  let err = '';
  stdout.on('data', (c) => { out += c.toString('utf8'); });
  stderr.on('data', (c) => { err += c.toString('utf8'); });
  return { stdin, stdout, stderr, getStdout: () => out, getStderr: () => err };
}

async function startScriptedOllamaMock({ scriptFn = null } = {}) {
  const seenChatBodies = [];
  const unloadedModels = [];
  let runningModels = [{ name: 'qwen3.5:4b', digest: 'sha256:mock4b', size: 3_400_000_000, size_vram: 3_400_000_000, context_length: 8192 }];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : {};

    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.18.0' }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: runningModels }));
      return;
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: [{
          name: 'qwen3.5:4b',
          model: 'qwen3.5:4b',
          digest: 'sha256:mock4b',
          size: 3_400_000_000,
          details: { family: 'qwen35', parameter_size: '4.0B', quantization_level: 'Q4_K_M' },
        }],
      }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        capabilities: ['completion', 'tools'],
        details: { family: 'qwen35', parameter_size: '4.0B', quantization_level: 'Q4_K_M' },
        model_info: {
          'qwen35.context_length': 32768,
          'qwen35.block_count': 36,
          'qwen35.attention.head_count': 16,
          'qwen35.attention.head_count_kv': 4,
          'qwen35.attention.key_length': 128,
          'qwen35.attention.value_length': 128,
        },
      }));
      return;
    }
    if (req.url === '/api/generate') {
      if (body.keep_alive === 0 && body.model) {
        unloadedModels.push(body.model);
        runningModels = runningModels.filter((m) => m.name !== body.model);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: body.model || 'qwen3.5:4b', done: true }));
      return;
    }
    if (req.url === '/api/chat') {
      if (Array.isArray(body.messages) && body.messages.length === 0) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: body.model || 'qwen3.5:4b', done: true }));
        return;
      }
      seenChatBodies.push(body);
      const step = typeof scriptFn === 'function' ? scriptFn(body, seenChatBodies.length) : { content: 'PONG' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const msg = { role: 'assistant', content: step.content || '' };
      if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
        msg.tool_calls = step.tool_calls.map((tc) => ({ function: { name: tc.name, arguments: tc.arguments || {} } }));
      }
      res.write(`${JSON.stringify({ model: body.model || 'qwen3.5:4b', message: msg, done: false })}\n`);
      res.end(`${JSON.stringify({ model: body.model || 'qwen3.5:4b', message: { role: 'assistant', content: '' }, done: true, done_reason: msg.tool_calls ? 'tool_calls' : 'stop', prompt_eval_count: 512, eval_count: 12 })}\n`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  return {
    base: `http://127.0.0.1:${addr.port}`,
    seenChatBodies,
    unloadedModels,
    setRunningModels: (next) => { runningModels = next; },
    close: () => new Promise((r) => server.close(r)),
  };
}

test('V-011 & V-012: Un-mocked OllamaClient.checkHealth(), server autoStartEngineFn(), and POST /api/ollama/unload runtime cap reset', { timeout: 20_000 }, async () => {
  const mock = await startScriptedOllamaMock();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v011-wake-'));
  const emptyRoots = {
    applicationsDirs: [path.join(tmp, 'no-apps')],
    cliBins: [path.join(tmp, 'no-bin', process.platform === 'win32' ? 'ollama.exe' : 'ollama')],
  };

  // 1. Live Ollama: checkHealth() and un-mocked srv.ollama.autoStartEngineFn() succeed over real HTTP
  const srvUp = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'p1'),
    workspaceBase: path.join(tmp, 'ws1'),
    ollamaUrl: mock.base,
    allowScanAutoStart: true,
    setupFsRootsOverride: emptyRoots,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const startedUp = await srvUp.start();
  try {
    const health = await srvUp.ollama.checkHealth(1500);
    assert.equal(health.ok, true);
    assert.equal(health.version, '0.18.0');
    assert.equal(await srvUp.ollama.autoStartEngineFn(), true);

    // 2. V-012: Seed runtime OOM step-down cap (4096) and call POST /api/ollama/unload -> unloads models AND clears runtime caps
    srvUp.ollama.safeNumCtxByModel.set('qwen3.5:4b', 4096);
    srvUp.ollama.steppedDownModels.add('qwen3.5:4b::sha256:mock4b::13');
    assert.equal(srvUp.ollama.getSafeNumCtxCap('qwen3.5:4b'), 4096);

    const unloadRes = await fetch(`${startedUp.url}/api/ollama/unload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goblin-Session': srvUp.sessionToken },
      body: '{}',
    });
    assert.equal(unloadRes.status, 200);
    const unloadJson = await unloadRes.json();
    assert.equal(unloadJson.ok, true);
    assert.deepEqual(unloadJson.unloaded, ['qwen3.5:4b']);
    assert.deepEqual(mock.unloadedModels, ['qwen3.5:4b']);
    assert.equal(srvUp.ollama.getSafeNumCtxCap('qwen3.5:4b'), null, 'POST /api/ollama/unload must clear stale 4096 runtime context cap');
    assert.equal(srvUp.ollama.steppedDownModels.size, 0);
  } finally {
    await srvUp.stop();
    await mock.close();
  }

  // 3. Offline Ollama with no installed binary: detectInstalledLocalApps runs without ReferenceError and returns false cleanly
  const srvDown = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'p2'),
    workspaceBase: path.join(tmp, 'ws2'),
    ollamaUrl: 'http://127.0.0.1:1',
    allowScanAutoStart: true,
    setupFsRootsOverride: emptyRoots,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  try {
    const downHealth = await srvDown.ollama.checkHealth(400);
    assert.equal(downHealth.ok, false);
    assert.equal(await srvDown.ollama.autoStartEngineFn(), false);
  } finally {
    srvDown.db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V-001 & V-008: 8 GB Windows GPU envelope eliminates resident-VRAM self-cannibalization while preserving 8192 tool-turn floor', () => {
  invalidateCachedHostGpuProbe();
  // 1. V-008: 8 GB RTX 4060 before vs after Ollama loads qwen3.5:4b/qwen2.5-coder:7b into VRAM
  const idle8Gb = computeHardwareEnvelope({
    platform: 'win32',
    arch: 'x64',
    totalRamBytes: 32 * GiB,
    nvidiaSmiOutput: 'NVIDIA GeForce RTX 4060, 8192, 6800, 8.9\n',
  });
  const loaded8Gb = computeHardwareEnvelope({
    platform: 'win32',
    arch: 'x64',
    totalRamBytes: 32 * GiB,
    nvidiaSmiOutput: 'NVIDIA GeForce RTX 4060, 8192, 420, 8.9\n',
  });
  assert.equal(idle8Gb.gearId, 'low');
  assert.equal(loaded8Gb.gearId, 'low');
  assert.equal(
    loaded8Gb.usableAcceleratorBytes,
    idle8Gb.usableAcceleratorBytes,
    'Resident Ollama VRAM usage must never self-cannibalize usableAcceleratorBytes on 10-minute probe refresh',
  );
  assert.ok(loaded8Gb.usableAcceleratorGib >= 6.4 && loaded8Gb.usableAcceleratorGib < 6.8);

  // Edge case: asymmetric 8 GB System RAM + 8 GB dGPU on Windows still enforces hostCommitCap (< 5.2 GiB)
  const asym8Gb = computeHardwareEnvelope({
    platform: 'win32',
    arch: 'x64',
    totalRamBytes: 8 * GiB,
    nvidiaSmiOutput: 'NVIDIA GeForce GTX 1080, 8192, 7100, 6.1\n',
  });
  assert.equal(asym8Gb.asymmetricHostRamTight, true);
  assert.ok(asym8Gb.usableAcceleratorBytes < idle8Gb.usableAcceleratorBytes);

  // 2. V-001: Under tight usable VRAM (3.5 GiB), tool-enabled turns keep >= 8192 num_ctx so 20 tool schemas never hit >4096 pre-flight failure
  const tightModelInfo = {
    provider: 'ollama',
    name: 'qwen3.5:4b',
    size_bytes: Math.round(3.25 * GiB),
    context_length: 32768,
    context_length_verified: true,
    usable_vram_bytes: Math.round(3.5 * GiB),
    details: { parameter_size: '4.0B' },
    kv_geometry: { blockCount: 36, fullAttnLayers: 36, headCountKv: 4, kDim: 128, vDim: 128, recurrentStateBytes: 0 },
  };
  const toolCtx = resolveEffectiveContext({
    modelInfo: tightModelInfo,
    toolsEnabled: true,
    localMemoryBytes: 8 * GiB,
    platform: 'win32',
    systemRamBytes: 32 * GiB,
  });
  const chatOnlyCtx = resolveZeroSpillLocalNumCtx({
    nativeCtx: 32768,
    paramsB: 4,
    modelBytes: tightModelInfo.size_bytes,
    memBudget: 8 * GiB,
    usableVramBytes: tightModelInfo.usable_vram_bytes,
    kvGeometry: tightModelInfo.kv_geometry,
    toolsEnabled: false,
  });
  assert.equal(toolCtx.effective_context, 8192, 'Tool-enabled local turn must preserve >= 8192 context so compact tool schemas fit');
  assert.equal(chatOnlyCtx.effective, 4096, 'Chat-only turn without tool schemas may still step down to 4096');
  assert.equal(buildCompactToolSchemas().length >= 15, true);
});

test('V-004: `vool -q` completes without hanging when non-TTY stdin pipe is left open, while preserving piped <stdin_context>', { timeout: 15_000 }, async () => {
  const mock = await startScriptedOllamaMock();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v004-stdin-'));
  const profileDir = path.join(tmp, 'profile');
  const wsBase = path.join(tmp, 'ws');
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj, { recursive: true });

  const daemon = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase: wsBase,
    ollamaUrl: mock.base,
    requireSessionAuth: true,
    env: cleanCliEnv({ GOBLIN_DESKTOP_SHELL: 'tauri-v2', GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  await daemon.start();
  try {
    // 1. Open, unwritten non-TTY stdin pipe (no .end() ever called!) returns within < 4s instead of hanging forever
    const openIo = makeCliIo({ isTty: false });
    const t0 = Date.now();
    const codeOpen = await runVoolCli(['-q', 'Reply with PONG'], {
      stdin: openIo.stdin,
      stdout: openIo.stdout,
      stderr: openIo.stderr,
      cwd: proj,
      env: cleanCliEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(codeOpen, 0, openIo.getStderr());
    assert.match(openIo.getStdout(), /PONG/);
    assert.ok(elapsedMs < 5000, `Expected non-TTY idle pipe to detach quickly, took ${elapsedMs}ms`);

    // 2. Active piped stdin still attaches <stdin_context> cleanly
    const pipedIo = makeCliIo({ isTty: false });
    pipedIo.stdin.write('diff --git a/app.mjs b/app.mjs\n+export const READY = true;\n');
    pipedIo.stdin.end();
    const codePiped = await runVoolCli(['-q', 'Summarize diff'], {
      stdin: pipedIo.stdin,
      stdout: pipedIo.stdout,
      stderr: pipedIo.stderr,
      cwd: proj,
      env: cleanCliEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    });
    assert.equal(codePiped, 0, pipedIo.getStderr());
    const lastReq = mock.seenChatBodies[mock.seenChatBodies.length - 1];
    const lastUserMsg = lastReq.messages.filter((m) => m.role === 'user').pop();
    assert.match(String(lastUserMsg?.content || ''), /<stdin_context>[\s\S]*READY = true[\s\S]*<\/stdin_context>/);
  } finally {
    await daemon.stop();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V-006, V-007 & V-009: `!stdin.isTTY` policy auto-denial attribution, `system_info` permissions truth, and `--full-yolo` per-chat isolation', { timeout: 25_000 }, async () => {
  let queue = [];
  const seenToolResults = [];
  const mock = await startScriptedOllamaMock({
    scriptFn: (body) => {
      for (const m of body.messages || []) {
        if (m.role === 'tool') seenToolResults.push(m.content);
      }
      return queue.length > 0 ? queue.shift() : { content: 'DONE' };
    },
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v006-009-'));
  const profileDir = path.join(tmp, 'profile');
  const wsBase = path.join(tmp, 'ws');
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'obsolete.txt'), 'recoverable-content\n', 'utf8');

  const daemon = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase: wsBase,
    ollamaUrl: mock.base,
    requireSessionAuth: true,
    env: cleanCliEnv({ GOBLIN_DESKTOP_SHELL: 'tauri-v2', GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const started = await daemon.start();
  try {
    assert.equal(daemon.db.getSettings().default_permission_mode, 'standard');

    // 1. Conflicting CLI permission flags fail fast with exit code 2
    const badIo = makeCliIo({ isTty: false });
    badIo.stdin.end();
    const badCode = await runVoolCli(['--yolo', '--full-yolo', '-q', 'hi'], {
      stdin: badIo.stdin, stdout: badIo.stdout, stderr: badIo.stderr, cwd: proj,
      env: cleanCliEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    });
    assert.equal(badCode, 2);

    // 2. V-007 & V-009 (standard mode): system_info reports approvals=true; !stdin.isTTY auto-denial records denied_non_interactive_policy (NOT denied_by_user)
    queue = [
      { tool_calls: [{ name: 'system_info', arguments: { scope: 'self' } }] },
      { tool_calls: [{ name: 'fs_write', arguments: { path: 'blocked.txt', content: 'nope\n' } }] },
      { content: 'Governance blocked write in non-interactive mode.' },
    ];
    const denyIo = makeCliIo({ isTty: false });
    denyIo.stdin.end();
    const denyCode = await runVoolCli(['--json', '-q', 'Check self info then write blocked.txt'], {
      stdin: denyIo.stdin, stdout: denyIo.stdout, stderr: denyIo.stderr, cwd: proj,
      env: cleanCliEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    });
    assert.equal(denyCode, 1, 'Auto-denied non-TTY write must exit 1');
    assert.equal(fs.existsSync(path.join(proj, 'blocked.txt')), false);

    const jsonLines = denyIo.getStdout().trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const receipt = jsonLines.find((e) => e.type === 'turn_receipt');
    assert.ok(receipt);
    assert.equal(receipt.governance_denied, true);

    const lastTurn1 = daemon.db.getTurn(receipt.turn_id);
    const turnCalls1 = daemon.db.listToolCallsForTurn(receipt.turn_id);
    const sysCall1 = turnCalls1.find((c) => c.tool_name === 'system_info');
    const writeCall1 = turnCalls1.find((c) => c.tool_name === 'fs_write');
    assert.equal(sysCall1.observation.self.permissions.file_delete_requires_approval, true);
    assert.equal(sysCall1.observation.self.permissions.shell_run_requires_approval, true);
    assert.equal(writeCall1.status, 'denied');
    assert.equal(writeCall1.permission_decision, 'denied_non_interactive_policy');
    assert.equal(writeCall1.observation.denied_by_user, false);
    assert.equal(writeCall1.observation.auto_denied_non_interactive, true);
    assert.match(writeCall1.observation.message, /Auto-denied by non-interactive CLI policy/);
    assert.match(lastTurn1.disposition.execution_summary.summary_line, /Action auto-denied by non-interactive CLI policy/);

    // 3. V-006 & V-009 (--full-yolo): system_info reports approvals=false; Vault fs_delete + shell_run succeed per-chat while global Desktop mode stays 'standard'
    seenToolResults.length = 0;
    const echoCmd = process.platform === 'win32' ? 'cmd /c echo FULL_YOLO_OK' : 'printf FULL_YOLO_OK';
    queue = [
      { tool_calls: [{ name: 'system_info', arguments: { scope: 'self' } }] },
      { tool_calls: [{ name: 'fs_delete', arguments: { path: 'obsolete.txt' } }] },
      { tool_calls: [{ name: 'shell_run', arguments: { command: echoCmd } }] },
      { content: 'Deleted to vault and executed command.' },
    ];
    const fullIo = makeCliIo({ isTty: false });
    fullIo.stdin.end();
    const fullCode = await runVoolCli(['--json', '--full-yolo', '-q', 'Inspect permissions, delete obsolete.txt, and run echo'], {
      stdin: fullIo.stdin, stdout: fullIo.stdout, stderr: fullIo.stderr, cwd: proj,
      env: cleanCliEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    });
    assert.equal(fullCode, 0, fullIo.getStderr());
    assert.equal(fs.existsSync(path.join(proj, 'obsolete.txt')), false, 'fs_delete must move file to Recovery Vault under --full-yolo');
    assert.equal(daemon.db.getSettings().default_permission_mode, 'standard', '--full-yolo must NEVER mutate Desktop global default_permission_mode');

    const fullLines = fullIo.getStdout().trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const fullReceipt = fullLines.find((e) => e.type === 'turn_receipt');
    assert.equal(fullReceipt.governance_denied, undefined);
    const chatSnap2 = await (await fetch(`${started.url}/api/chats/${fullReceipt.chat_id}`, {
      headers: { 'X-Goblin-Session': daemon.sessionToken },
    })).json();
    assert.equal(chatSnap2.chat.permission_mode_override, 'host_yolo');
    const turnCalls2 = daemon.db.listToolCallsForTurn(fullReceipt.turn_id);
    const sysCall2 = turnCalls2.find((c) => c.tool_name === 'system_info');
    const shellCall2 = turnCalls2.find((c) => c.tool_name === 'shell_run');
    assert.equal(sysCall2.observation.self.permissions.effective_permission_mode, 'host_yolo');
    assert.equal(sysCall2.observation.self.permissions.file_delete_requires_approval, false);
    assert.equal(sysCall2.observation.self.permissions.shell_run_requires_approval, false);
    assert.equal(shellCall2.status, 'ok');
    assert.match(String(shellCall2.observation.stdout || ''), /FULL_YOLO_OK/);

    // Refusal check on invalid permission_mode_override HTTP payload
    const badPatch = await fetch(`${started.url}/api/chats/${fullReceipt.chat_id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Goblin-Session': daemon.sessionToken },
      body: JSON.stringify({ permission_mode_override: 'invalid_mode' }),
    });
    assert.equal(badPatch.status, 400);
  } finally {
    await daemon.stop();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V-003 & V-010: Windows user PATH unexpanded deduplication and cross-OS run_node_tests.mjs runner', () => {
  const fakeEnv = { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local', USERPROFILE: 'C:\\Users\\alice' };
  const targetBin = 'C:\\Users\\alice\\AppData\\Local\\VOOL\\resources\\runtime\\bin';

  // Preserves unexpanded %USERPROFILE% entries and appends when absent
  const added = computeWin32UserPathUpdate('%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Tools', targetBin, fakeEnv);
  assert.equal(added.changed, true);
  assert.equal(added.nextPath, `%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Tools;${targetBin}`);

  // Case-insensitive + trailing-backslash + %LOCALAPPDATA% deduplication
  const dup = computeWin32UserPathUpdate('%LOCALAPPDATA%\\vool\\resources\\runtime\\bin\\;C:\\Tools', targetBin, fakeEnv);
  assert.equal(dup.changed, false);

  // Cross-OS runner executes a real node:test suite without POSIX inline env syntax
  const childEnv = { ...process.env };
  delete childEnv.GOBLIN_SECRET_STORE;
  const run = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'run_node_tests.mjs'), 'tests/foundation_003/execution_truth.test.mjs'],
    { cwd: REPO_ROOT, encoding: 'utf8', env: childEnv, timeout: 25_000, windowsHide: true },
  );
  assert.equal(run.status, 0, run.stderr || run.stdout);
});
