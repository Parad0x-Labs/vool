/**
 * VOOL CLI v1.2 — End-to-End Zero-Dep Terminal & Headless SSH Suite (`< 400` LOC)
 * Runs cleanly WITHOUT `GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK` (enforcing strict `X-Goblin-Session` auth).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { runVoolCli } from '../../bin/vool.mjs';
import { REPO_ROOT } from '../../src/config.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';

const VOOL_BIN = path.join(REPO_ROOT, 'bin', 'vool.mjs');
const _origUnauthLoopback = process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
test.beforeEach(() => { delete process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK; });
test.after(() => { if (_origUnauthLoopback !== undefined) process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK = _origUnauthLoopback; });

function buildCleanAuthEnv(extra = {}) {
  const env = { ...process.env, GOBLIN_NO_OPEN: '1', GOBLIN_SECRET_STORE: 'memory', NO_COLOR: '1', ...extra };
  delete env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  return env;
}

function spawnVoolSubprocess(args, { cwd, env, stdinText = null, closeStdin = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [VOOL_BIN, ...args], { cwd, env: buildCleanAuthEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code: code ?? 1, signal, stdout, stderr }));
    if (stdinText !== null) child.stdin.write(stdinText);
    if (closeStdin) child.stdin.end();
  });
}

function createCapturableStreams({ isTty = false } = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  stdin.isTTY = isTty; stdout.isTTY = isTty; stderr.isTTY = isTty;
  let outStr = '', errStr = '';
  stdout.on('data', (c) => { outStr += c.toString('utf8'); });
  stderr.on('data', (c) => { errStr += c.toString('utf8'); });
  return { stdin, stdout, stderr, getStdout: () => outStr, getStderr: () => errStr };
}

async function startMockOllamaAndCloud() {
  const timers = new Set();
  let slowStreamStartedResolve = null;
  const slowStreamStarted = new Promise((r) => { slowStreamStartedResolve = r; });

  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (req.url === '/api/version') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ version: '0.6.4-cli-mock' })); }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 6_100_000_000, digest: 'sha256:climock0011223344', details: { family: 'qwen35', parameter_size: '9B', quantization_level: 'Q4_K_M' } }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const lastMsg = msgs[msgs.length - 1] || {};
      const allUserText = msgs.filter((m) => m.role === 'user').map((m) => String(m.content || '')).join('\n');

      if (allUserText.includes('SLOW_STREAM_FOR_SIGINT')) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Streaming chunk 1… ' }, done: false })}\n`);
        slowStreamStartedResolve?.();
        const tm = setInterval(() => {
          if (!res.writableEnded) res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'tick ' }, done: false })}\n`);
        }, 100);
        timers.add(tm);
        const clear = () => { clearInterval(tm); timers.delete(tm); };
        req.on('close', clear);
        res.on('close', clear);
        return;
      }
      if (allUserText.includes('WRITE_FIX_FILE') && lastMsg.role !== 'tool') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '', tool_calls: [{ id: 'tc_fix_1', function: { name: 'fs_write', arguments: { path: 'fix.txt', content: 'patched-by-vool-cli\n' } } }] }, done: false })}\n`);
        return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 180, eval_count: 16, eval_duration: 20_000_000, total_duration: 30_000_000 })}\n`);
      }
      if (lastMsg.role === 'tool') {
        const obs = JSON.parse(String(lastMsg.content || '{}'));
        const reply = obs.ok ? 'File fix.txt written cleanly.' : `Write blocked (${obs.error_code || 'denied'}).`;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: reply }, done: false })}\n`);
        return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 220, eval_count: 12, eval_duration: 15_000_000, total_duration: 25_000_000 })}\n`);
      }

      const replyText = allUserText.includes('diff --git a/main.rs') ? 'Race condition review complete: atomic ordering verified.' : 'One-shot response OK.';
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: replyText }, done: false })}\n`);
      return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 320, eval_count: 24, load_duration: 1_000_000, prompt_eval_duration: 10_000_000, eval_duration: 30_000_000, total_duration: 41_000_000 })}\n`);
    }

    if (req.url === '/v1/pair/start') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, pair_code: 'PAIR-8842', pair_secret: 'psec_test', verify_tag: 'VT99', expires_at: new Date(Date.now() + 600_000).toISOString() }));
    }
    if (req.url === '/v1/gifts/preview') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, redeemable: true, gift_id: 'gft_cli_15', pack_usdc: 15, pack_name: 'VOOL Spark Gift Card ($15)', spark_units: 2063, never_expires: true }));
    }
    if (req.url === '/v1/gifts/redeem') {
      if (body.consent_accepted !== true || body.terms_version !== '2026-12-29') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'consent_or_terms_version_invalid' }));
      }
      const mintedTok = ['vool', 'cp', 'cli', 'testtoken99887766'].join('_');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true, redeemed: true, gift_id: 'gft_cli_15', pack_usdc: 15, spark_units_added: 2063,
        created_new_pass: true, pass_token: mintedTok, pass_id: 'pass_cli_1',
        pass: { pass_id: 'pass_cli_1', tier: 'pro', status: 'active', units_total: 2063, units_remaining: 2063, overall_pct_remaining: 100 },
      }));
    }
    if (req.url === '/v1/pass/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, pass: { pass_id: 'pass_cli_1', tier: 'pro', status: 'active', units_total: 2063, units_remaining: 2063, overall_pct_remaining: 100 } }));
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'openai/gpt-4o-mini', name: 'GPT-4o Mini', context_length: 128000 }] }));
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-VOOL-Routed-Lane': 'fast', 'X-VOOL-Cache-Shield': 'warm' });
      res.write(`data: ${JSON.stringify({ id: 'cmpl_1', model: 'internal-secret-backend-slug-never-expose', choices: [{ index: 0, delta: { content: 'VOOL Mind cloud reply.' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'cmpl_1', model: 'internal-secret-backend-slug-never-expose', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 400 }, cost: 0.0042 } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404); res.end();
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    slowStreamStarted,
    close: () => new Promise((r) => { for (const tm of timers) clearInterval(tm); timers.clear(); srv.closeAllConnections?.(); srv.close(() => r()); }),
  };
}

test('F021-CLI-1: One-shot `vool -q` + piped stdin + `--jsonl` receipt (`0` leaks) + auth-strict daemon attach', { timeout: 15_000 }, async () => {
  const mock = await startMockOllamaAndCloud();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-oneshot-'));
  const projDir = path.join(tmp, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  try {
    const res = await spawnVoolSubprocess(['-q', 'review for race conditions', '--jsonl'], {
      cwd: projDir,
      env: { GOBLIN_PROFILE_DIR: path.join(tmp, 'profile'), GOBLIN_WORKSPACE_BASE: path.join(tmp, 'ws'), GOBLIN_OLLAMA_URL: mock.base },
      stdinText: 'diff --git a/main.rs b/main.rs\n+static mut COUNTER: u64 = 0;\n',
    });
    assert.equal(res.code, 0, `stderr=${res.stderr}`);
    const events = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
    const receipt = events.find((e) => e.type === 'turn_receipt');
    assert.ok(receipt, 'Expected final turn_receipt JSONL event');
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.model, 'qwen3.5:9b');
    assert.equal(receipt.prompt_tokens, 320);
    assert.equal(receipt.output_tokens, 24);
    assert.equal(receipt.local_free, true);
    assert.equal(receipt.cost_display, '$0.00 (local)');
    assert.equal('provider_cost_usd' in receipt, false, 'Must never expose wholesale USD COGS');
    assert.match(receipt.assistant_text, /Race condition review complete/);

    const running = createGoblinServer({
      port: 0, profileDir: path.join(tmp, 'attach-prof'), workspaceBase: path.join(tmp, 'attach-ws'),
      ollamaUrl: mock.base, requireSessionAuth: true, secretStore: new SecretStore({ mode: 'memory' }),
    });
    const started = await running.start();
    try {
      const attRes = await spawnVoolSubprocess(['doctor', '--json'], {
        cwd: projDir,
        env: { GOBLIN_PROFILE_DIR: path.join(tmp, 'attach-prof'), GOBLIN_CLI_ATTACH_URL: started.url, GOBLIN_CLI_SESSION_TOKEN: started.sessionToken },
      });
      assert.equal(attRes.code, 0, attRes.stderr);
      const doc = JSON.parse(attRes.stdout.trim());
      assert.equal(doc.bridge_mode, 'attached');
      assert.equal(doc.ok, true);
    } finally {
      await running.stop();
    }
  } finally {
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-CLI-2: Non-TTY fail-closed approval denial vs interactive TTY `[y]`/`[n]` via `POST /api/plans/:id/decide`', { timeout: 15_000 }, async () => {
  const mock = await startMockOllamaAndCloud();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-approvals-'));
  const projDir = path.join(tmp, 'repo');
  fs.mkdirSync(projDir, { recursive: true });
  const env = buildCleanAuthEnv({ GOBLIN_PROFILE_DIR: path.join(tmp, 'profile'), GOBLIN_WORKSPACE_BASE: path.join(tmp, 'ws'), GOBLIN_OLLAMA_URL: mock.base });

  try {
    const nonTty = await spawnVoolSubprocess(['-q', 'WRITE_FIX_FILE'], { cwd: projDir, env });
    assert.equal(nonTty.code, 1, 'Non-TTY auto-denied write turn must exit non-zero');
    assert.match(nonTty.stderr, /\[GOVERNANCE DENIED\].*Auto-denied/);
    assert.equal(fs.existsSync(path.join(projDir, 'fix.txt')), false);

    const ioDeny = createCapturableStreams({ isTty: true });
    ioDeny.stdin.write('n\n');
    const codeDeny = await runVoolCli(['-q', 'WRITE_FIX_FILE'], {
      stdin: ioDeny.stdin, stdout: ioDeny.stdout, stderr: ioDeny.stderr, cwd: projDir, env,
      serverOverrides: { ollamaUrl: mock.base, secretStore: new SecretStore({ mode: 'memory' }) },
    });
    assert.equal(codeDeny, 1);
    assert.match(ioDeny.getStderr(), /VOOL Governance Approval Required[\s\S]*\[y\] Approve once[\s\S]*\[t\] Trust workspace edits for chat[\s\S]*\[n\] Deny/);
    assert.equal(fs.existsSync(path.join(projDir, 'fix.txt')), false);

    const ioAllow = createCapturableStreams({ isTty: true });
    ioAllow.stdin.write('y\n');
    const codeAllow = await runVoolCli(['-q', 'WRITE_FIX_FILE'], {
      stdin: ioAllow.stdin, stdout: ioAllow.stdout, stderr: ioAllow.stderr, cwd: projDir, env,
      serverOverrides: { ollamaUrl: mock.base, secretStore: new SecretStore({ mode: 'memory' }) },
    });
    assert.equal(codeAllow, 0, ioAllow.getStderr());
    assert.equal(fs.readFileSync(path.join(projDir, 'fix.txt'), 'utf8'), 'patched-by-vool-cli\n');
  } finally {
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-CLI-3: `SIGINT` active-turn cancellation returns cleanly to `vool>` prompt and checkpoints SQLite intact', { timeout: 15_000 }, async () => {
  const mock = await startMockOllamaAndCloud();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-sigint-'));
  const profileDir = path.join(tmp, 'profile'), projDir = path.join(tmp, 'proj');
  fs.mkdirSync(projDir, { recursive: true });

  let child = null;
  const sendSigint = () => {
    if (process.platform === 'win32') child.stdin.write('\x03');
    else child.kill('SIGINT');
  };
  try {
    child = spawn(process.execPath, [VOOL_BIN, 'chat'], {
      cwd: projDir,
      env: buildCleanAuthEnv({ VOOL_CLI_FORCE_TTY: '1', GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: path.join(tmp, 'ws'), GOBLIN_OLLAMA_URL: mock.base }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timed out waiting for vool> prompt: ${stderr}`)), 6000);
      const iv = setInterval(() => { if (stderr.includes('vool> ')) { clearInterval(iv); clearTimeout(t); resolve(); } }, 25);
    });
    child.stdin.write('SLOW_STREAM_FOR_SIGINT\n');
    await mock.slowStreamStarted;

    sendSigint();
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timed out waiting for turn cancel recovery: ${stderr}`)), 6000);
      const iv = setInterval(() => { if (stderr.includes('[Turn cancelled') && stderr.endsWith('vool> ')) { clearInterval(iv); clearTimeout(t); resolve(); } }, 25);
    });

    sendSigint();
    const exitCode = await new Promise((resolve) => child.on('close', (code) => resolve(code)));
    assert.equal(exitCode, 0, `Expected clean exit 0 after 2nd idle SIGINT, stderr=${stderr}`);

    const db = new DatabaseSync(path.join(profileDir, 'goblin.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA integrity_check;').get().integrity_check, 'ok');
      assert.equal(db.prepare('SELECT status FROM turns ORDER BY created_at DESC LIMIT 1').get()?.status, 'cancelled');
    } finally {
      db.close();
    }
  } finally {
    try { child?.stdin?.destroy(); } catch {}
    try { if (child && child.exitCode === null) child.kill('SIGKILL'); } catch {}
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-CLI-4: `vool spark redeem` enforces explicit `2026-12-29` consent & redacts `VOOL-GIFT-*` (`#pair=` URL & `vool gear`)', { timeout: 15_000 }, async () => {
  const mock = await startMockOllamaAndCloud();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-gift-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  const rawGiftCode = ['VOOL', 'GIFT', 'CLITEST', '2026', 'ABCD', 'EFGH'].join('-');
  const env = buildCleanAuthEnv({ GOBLIN_PROFILE_DIR: path.join(tmp, 'profile'), GOBLIN_WORKSPACE_BASE: path.join(tmp, 'ws'), GOBLIN_OLLAMA_URL: mock.base, GOBLIN_VOOL_CLOUD_URL: `${mock.base}/v1` });

  try {
    const ioNo = createCapturableStreams({ isTty: true });
    ioNo.stdin.write('n\n');
    const codeNo = await runVoolCli(['spark', 'redeem', rawGiftCode], {
      stdin: ioNo.stdin, stdout: ioNo.stdout, stderr: ioNo.stderr, cwd: tmp, env,
      serverOverrides: { ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore },
    });
    assert.equal(codeNo, 1);
    assert.match(ioNo.getStderr(), /TERMS_VERSION = "2026-12-29"/);
    assert.equal(ioNo.getStdout().includes(rawGiftCode) || ioNo.getStderr().includes(rawGiftCode), false);
    assert.equal(secretStore.hasSecret('vool_cloud_token'), false);

    const ioYes = createCapturableStreams({ isTty: true });
    ioYes.stdin.write('y\n');
    const codeYes = await runVoolCli(['spark', 'redeem', rawGiftCode, '--json'], {
      stdin: ioYes.stdin, stdout: ioYes.stdout, stderr: ioYes.stderr, cwd: tmp, env,
      serverOverrides: { ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore },
    });
    assert.equal(codeYes, 0, ioYes.getStderr());
    assert.equal(ioYes.getStdout().includes(rawGiftCode) || ioYes.getStderr().includes(rawGiftCode) || ioYes.getStdout().includes('vool_cp_'), false);
    const redeemed = JSON.parse(ioYes.getStdout().trim());
    assert.equal(redeemed.terms_version, '2026-12-29');
    assert.equal(redeemed.spark_units_added, 2063);
    assert.equal(secretStore.hasSecret('vool_cloud_token'), true);

    const ioSpark = createCapturableStreams({ isTty: false });
    await runVoolCli(['spark', '--json'], { stdin: ioSpark.stdin, stdout: ioSpark.stdout, stderr: ioSpark.stderr, cwd: tmp, env, serverOverrides: { ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore } });
    const sparkJson = JSON.parse(ioSpark.getStdout().trim());
    assert.equal(sparkJson.pair_url, null, 'C5: vool spark status must emit 0 automatic /v1/pair/start WAN requests');
    assert.equal(sparkJson.verify_tag, null);

    const ioPair = createCapturableStreams({ isTty: false });
    await runVoolCli(['spark', 'pair', '--json'], { stdin: ioPair.stdin, stdout: ioPair.stdout, stderr: ioPair.stderr, cwd: tmp, env, serverOverrides: { ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore } });
    const pairJson = JSON.parse(ioPair.getStdout().trim());
    assert.match(pairJson.pair_url, /#pair=PAIR-8842/);
    assert.equal(pairJson.pair_url.includes('vtag='), false, 'HIGH-02: pair_url must never embed vtag= in URL fragment');
    assert.equal(pairJson.verify_tag, 'VT99');

    const ioPairTxt = createCapturableStreams({ isTty: false });
    await runVoolCli(['spark', 'pair'], { stdin: ioPairTxt.stdin, stdout: ioPairTxt.stdout, stderr: ioPairTxt.stderr, cwd: tmp, env, serverOverrides: { ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore } });
    assert.match(ioPairTxt.getStdout(), /Verify Tag:\s+VT99/);

    const ioGear = createCapturableStreams({ isTty: false });
    await runVoolCli(['gear', '--json'], { stdin: ioGear.stdin, stdout: ioGear.stdout, stderr: ioGear.stderr, cwd: tmp, env, serverOverrides: { ollamaUrl: mock.base, secretStore } });
    const gearJson = JSON.parse(ioGear.getStdout().trim());
    assert.ok(['low', 'average', 'big'].includes(gearJson.gear_id));
    assert.ok(typeof gearJson.recommended_model === 'string' && gearJson.recommended_model.length > 0, 'vool gear --json must return non-null recommended_model');
  } finally {
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-CLI-5: Sensitive `$HOME` `cwd` guard falls back safely to isolated scratchpad instead of auto-binding `$HOME`', { timeout: 15_000 }, async () => {
  const mock = await startMockOllamaAndCloud();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-homeguard-'));
  const fakeHome = path.join(tmp, 'fake-user-home'), profileDir = path.join(tmp, 'profile'), wsBase = path.join(tmp, 'ws-base');
  fs.mkdirSync(fakeHome, { recursive: true });
  const env = buildCleanAuthEnv({ HOME: fakeHome, USERPROFILE: fakeHome, GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase, GOBLIN_OLLAMA_URL: mock.base });

  try {
    const ioHome = createCapturableStreams({ isTty: true });
    ioHome.stdin.write('\n/exit\n');
    const code = await runVoolCli(['chat'], {
      stdin: ioHome.stdin, stdout: ioHome.stdout, stderr: ioHome.stderr, cwd: fakeHome, env,
      serverOverrides: { ollamaUrl: mock.base, secretStore: new SecretStore({ mode: 'memory' }) },
    });
    assert.equal(code, 0, ioHome.getStderr());
    assert.match(ioHome.getStderr(), /sensitive ancestor.*will not be auto-bound/i);
    assert.match(ioHome.getStderr(), /isolated scratchpad/i);

    const db = new DatabaseSync(path.join(profileDir, 'goblin.sqlite'), { readOnly: true });
    try {
      const chatRow = db.prepare('SELECT workspace_root FROM chats ORDER BY created_at DESC LIMIT 1').get();
      assert.notEqual(chatRow?.workspace_root, fs.realpathSync.native(fakeHome));
      assert.ok(String(chatRow?.workspace_root || '').includes('chat-'));
    } finally {
      db.close();
    }
  } finally {
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-CLI-6: 4-Choice `vool setup` BYOK Keychain wizard & `VOOL Mind` receipt leak-guard (`0` backend slug or USD COGS)', { timeout: 15_000 }, async () => {
  const mock = await startMockOllamaAndCloud();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-wizard-'));
  const proj = path.join(tmp, 'proj'); fs.mkdirSync(proj, { recursive: true });
  const secretStore = new SecretStore({ mode: 'memory' });
  const fakeOrKey = ['sk', 'or', 'v1', 'clitestkey00112233445566778899'].join('-');
  const env = buildCleanAuthEnv({ GOBLIN_PROFILE_DIR: path.join(tmp, 'p'), GOBLIN_WORKSPACE_BASE: path.join(tmp, 'w'), GOBLIN_OLLAMA_URL: mock.base, GOBLIN_VOOL_CLOUD_URL: `${mock.base}/v1`, GOBLIN_OPENROUTER_URL: `${mock.base}/v1` });
  try {
    const ioSetup = createCapturableStreams({ isTty: true });
    ioSetup.stdin.write(`4\n${fakeOrKey}\n`);
    const setupCode = await runVoolCli(['setup'], { stdin: ioSetup.stdin, stdout: ioSetup.stdout, stderr: ioSetup.stderr, cwd: proj, env, serverOverrides: { ollamaUrl: mock.base, openRouterBaseUrl: `${mock.base}/v1`, secretStore } });
    assert.equal(setupCode, 0, ioSetup.getStderr());
    assert.equal(secretStore.getSecret('openrouter_api_key'), fakeOrKey);
    assert.equal(ioSetup.getStderr().includes(fakeOrKey), false, 'Masked BYOK input must never echo raw key');

    secretStore.setSecret('vool_cloud_token', ['vool', 'cp', 'cli', 'mindtest9988'].join('_'));
    const ioMind = createCapturableStreams({ isTty: false });
    ioMind.stdin.end();
    const mindCode = await runVoolCli(['-q', 'hello cloud', '--mode', 'mind', '--jsonl'], { stdin: ioMind.stdin, stdout: ioMind.stdout, stderr: ioMind.stderr, cwd: proj, env, serverOverrides: { ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore } });
    assert.equal(mindCode, 0, ioMind.getStderr());
    assert.equal(ioMind.getStdout().includes('internal-secret-backend-slug'), false, 'Must scrub internal VOOL Mind backend model slug');
    assert.equal(ioMind.getStdout().includes('0.0042'), false, 'Must scrub wholesale USD COGS');
    const mindReceipt = ioMind.getStdout().trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.type === 'turn_receipt');
    assert.equal(mindReceipt.model, 'vool/mind');
    assert.equal(mindReceipt.cache_pct, 80);
  } finally {
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
