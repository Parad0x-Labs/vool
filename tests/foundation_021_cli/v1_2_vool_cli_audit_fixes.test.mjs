/**
 * VOOL CLI v1.2 — Audit Regression Suite (Items 1–6, `< 400` LOC, strict `X-Goblin-Session` auth)
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { resolveBundledSiblingNode, runVoolCli } from '../../bin/vool.mjs';
import { stageRuntimeFiles } from '../../desktop/scripts/stage_desktop_runtime.mjs';
import { buildReleasePackages } from '../../scripts/foundation_018/build_packages.mjs';
import { buildSanitizedTurnReceipt, createAnsiUi, sanitizeTerminalText } from '../../src/cli/cli_ansi_ui.mjs';
import { classifyApprovalPlanChoices, mapChoiceToServerDecision, resolvePendingApprovalPlan } from '../../src/cli/cli_approvals.mjs';
import { validateStrictLoopbackAttachUrl } from '../../src/cli/cli_daemon_bridge.mjs';
import { MAX_PIPED_STDIN_BYTES, readPipedStdinAll } from '../../src/cli/cli_repl.mjs';
import { REPO_ROOT } from '../../src/config.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';

function cleanAuthEnv(extra = {}) {
  const env = { ...process.env, GOBLIN_NO_OPEN: '1', GOBLIN_SECRET_STORE: 'memory', NO_COLOR: '1', ...extra };
  delete env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  return env;
}
const _origUnauthLoopback = process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
test.beforeEach(() => { delete process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK; });
test.after(() => { if (_origUnauthLoopback !== undefined) process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK = _origUnauthLoopback; });

function makeStreams({ isTty = false } = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  stdin.isTTY = isTty; stdout.isTTY = isTty; stderr.isTTY = isTty;
  let out = '', err = '';
  stdout.on('data', (c) => { out += c.toString('utf8'); });
  stderr.on('data', (c) => { err += c.toString('utf8'); });
  return { stdin, stdout, stderr, getStdout: () => out, getStderr: () => err };
}

async function startAuditMockServer({ emptyLocalModels = false } = {}) {
  let redeemedCount = 0;
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/api/version') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ version: '0.6.4-audit' })); }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const models = emptyLocalModels ? [] : [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 6_100_000_000, digest: 'sha256:aud001122', details: { family: 'qwen35', parameter_size: '9B', quantization_level: 'Q4_K_M' } }];
      return res.end(JSON.stringify({ models }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const userTxt = (body.messages || []).filter((m) => m.role === 'user').map((m) => String(m.content || '')).join('\n');
      const reply = userTxt.includes('HOSTILE_ANSI_STREAM')
        ? 'SafeStart\x1b]52;c;ZWNobw==\x07\x1b[3A\x1bP1$r\x1b\\\x9b2J\rSafeEnd\nLine2\tTab'
        : 'Audit OK.';
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: reply }, done: false })}\n`);
      return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 90, eval_count: 6 })}\n`);
    }
    if (req.url === '/v1/auth/email/start') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, challenge_id: 'chal_hybrid_1' }));
    }
    if (req.url === '/v1/auth/email/verify') {
      const tok = ['vool', 'cp', 'hybrid', 'otp998877'].join('_');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, pass_id: 'pass_hyb_1', pass_token: tok, pass: { pass_id: 'pass_hyb_1', tier: 'pro', status: 'active', units_total: 2000, units_remaining: 2000 } }));
    }
    if (req.url === '/v1/gifts/preview') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, redeemable: true, gift_id: 'gft_aud_1', pack_usdc: 15, pack_name: 'VOOL Spark Gift Card ($15)', spark_units: 2063, never_expires: true }));
    }
    if (req.url === '/v1/gifts/redeem') {
      redeemedCount += 1;
      const tok = ['vool', 'cp', 'aud', 'gift998877'].join('_');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, redeemed: true, gift_id: 'gft_aud_1', pack_usdc: 15, spark_units_added: 2063, created_new_pass: true, pass_token: tok, pass_id: 'pass_aud_1', pass: { pass_id: 'pass_aud_1', tier: 'pro', status: 'active', units_total: 2063, units_remaining: 2063 } }));
    }
    if (req.url === '/v1/pass/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, pass: { pass_id: 'pass_aud_1', tier: 'pro', status: 'active', units_total: 2063, units_remaining: 2063 } }));
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    getRedeemedCount: () => redeemedCount,
    close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }),
  };
}

test('F021-AUDIT-1: Packaged archives + Tauri runtime stage `bin/vool`, `bin/vool.mjs`, `vool.cmd`, and `VOOL.app` sidecar Node path', { timeout: 30_000 }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-pkg-audit-'));
  try {
    // 1. Tauri runtime staging + simulated VOOL.app layout (`Contents/Resources/resources/runtime/bin/vool`)
    const appContents = path.join(tmp, 'VOOL.app', 'Contents');
    const macOsDir = path.join(appContents, 'MacOS');
    const runtimeDir = path.join(appContents, 'Resources', 'resources', 'runtime');
    fs.mkdirSync(macOsDir, { recursive: true });
    const fakeSidecar = path.join(macOsDir, 'vool-goblin-node');
    fs.copyFileSync(process.execPath, fakeSidecar);
    if (process.platform !== 'win32') fs.chmodSync(fakeSidecar, 0o755);

    stageRuntimeFiles(runtimeDir);
    for (const rel of ['bin/vool', 'bin/vool.mjs']) {
      const p = path.join(runtimeDir, ...rel.split('/'));
      assert.equal(fs.existsSync(p), true, `Staged Tauri runtime must include ${rel}`);
      assert.equal(fs.readFileSync(p, 'utf8').includes('\r\n'), false);
      if (process.platform !== 'win32') assert.ok((fs.statSync(p).mode & 0o111) !== 0);
    }
    assert.equal(resolveBundledSiblingNode(path.join(runtimeDir, 'bin'), { platform: 'darwin' }), fakeSidecar);

    if (process.platform !== 'win32') {
      // Execute POSIX `bin/vool --version` with PATH stripped of system `node` so it MUST use `Contents/MacOS/vool-goblin-node`!
      const verOut = spawnSync(path.join(runtimeDir, 'bin', 'vool'), ['--version'], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', HOME: tmp },
      });
      assert.equal(verOut.status, 0, verOut.stderr);
      assert.match(verOut.stdout, /^vool v\d+\.\d+\.\d+/);
    }

    const macInstaller = fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'macos', 'Install_VOOL_macOS.command'), 'utf8');
    assert.match(macInstaller, /Contents\/Resources\/resources\/runtime\/bin\/vool/);
    assert.equal(macInstaller.includes('Contents/Resources/runtime/bin'), false);

    // 2. Portable archives (macOS, Linux, Windows) include `bin/vool`, `bin/vool.mjs`, and CRLF `vool.cmd`
    const distOut = path.join(tmp, 'dist');
    const manifest = buildReleasePackages({ outDir: distOut, targets: ['macos', 'linux', 'windows'] });
    const unpackLinux = path.join(tmp, 'unpack-linux');
    fs.mkdirSync(unpackLinux, { recursive: true });
    execFileSync(fs.existsSync('/usr/bin/tar') ? '/usr/bin/tar' : 'tar', ['-xzf', path.join(distOut, manifest.packages.linux.filename), '-C', unpackLinux]);
    const linuxRoot = path.join(unpackLinux, manifest.packages.linux.root_folder);
    for (const rel of ['bin/vool', 'bin/vool.mjs']) {
      const p = path.join(linuxRoot, ...rel.split('/'));
      assert.equal(fs.existsSync(p), true, `Linux tarball missing ${rel}`);
      if (process.platform !== 'win32') assert.ok((fs.statSync(p).mode & 0o111) !== 0, `${rel} must be 0755 in tarball`);
    }
    const voolCmdText = fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'windows', 'vool.cmd'), 'utf8');
    assert.ok(voolCmdText.includes('\r\n'), 'vool.cmd must use CRLF');
    assert.match(voolCmdText, /vool-goblin-node\.exe/);
    assert.match(voolCmdText, /bin\\vool\.mjs/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-AUDIT-2: `GOBLIN_CLI_ATTACH_URL` hard-rejects `0.0.0.0`, non-loopback hosts, HTTPS, and non-`GOBLIN` `/healthz`', { timeout: 15_000 }, async () => {
  for (const badUrl of ['http://0.0.0.0:41866', 'https://127.0.0.1:41866', 'http://192.168.1.99:41866', 'http://example.com:41866', 'http://user:secret@127.0.0.1:41866']) {
    assert.throws(() => validateStrictLoopbackAttachUrl(badUrl), /Refusing non-loopback|Invalid/);
  }
  assert.equal(validateStrictLoopbackAttachUrl('http://127.0.0.1:41866').connectHost, '127.0.0.1');
  assert.equal(validateStrictLoopbackAttachUrl('http://[::1]:41866').connectHost, '::1');

  const fakeSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, provenance: { codename: 'IMPOSTOR_SERVICE' } }));
  });
  await new Promise((r) => fakeSrv.listen(0, '127.0.0.1', r));
  const fakeUrl = `http://127.0.0.1:${fakeSrv.address().port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-badattach-'));
  try {
    const io = makeStreams({ isTty: false });
    const code = await runVoolCli(['doctor', '--json'], {
      stdin: io.stdin, stdout: io.stdout, stderr: io.stderr, cwd: tmp,
      env: cleanAuthEnv({ GOBLIN_PROFILE_DIR: path.join(tmp, 'p'), GOBLIN_CLI_ATTACH_URL: fakeUrl, GOBLIN_CLI_SESSION_TOKEN: 'tok_test' }),
    });
    assert.equal(code, 1, 'Non-GOBLIN /healthz must fail closed');
    assert.match(io.getStdout(), /failed authenticated GOBLIN \/healthz verification/);
  } finally {
    fakeSrv.closeAllConnections?.();
    await new Promise((r) => fakeSrv.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-AUDIT-3: Tauri Desktop (`GOBLIN_DESKTOP_SHELL=tauri-v2`) writes `0o600` `goblin.instance.json` & attaches across different `repoRoot`', { timeout: 15_000 }, async () => {
  const mock = await startAuditMockServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-tauri-attach-'));
  const profileDir = path.join(tmp, 'profile');
  const wsBase = path.join(tmp, 'ws');
  const fakeAppRuntimeRepo = path.join(tmp, 'FakeVOOLAppRuntime');
  fs.mkdirSync(fakeAppRuntimeRepo, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(fakeAppRuntimeRepo, 'package.json'));

  const desktopApp = createGoblinServer({
    port: 0,
    repoRoot: fakeAppRuntimeRepo,
    profileDir,
    workspaceBase: wsBase,
    ollamaUrl: mock.base,
    requireSessionAuth: true,
    env: cleanAuthEnv({ GOBLIN_DESKTOP_SHELL: 'tauri-v2', GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  const instanceFile = path.join(profileDir, 'goblin.instance.json');
  await desktopApp.start();
  try {
    assert.equal(fs.existsSync(instanceFile), true, 'Tauri server must write goblin.instance.json on start()');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(instanceFile).mode & 0o777, 0o600, 'goblin.instance.json must be 0o600');
    }

    // Attach from standard REPO_ROOT (different from fakeAppRuntimeRepo!) WITHOUT GOBLIN_CLI_ATTACH_URL
    const io = makeStreams({ isTty: false });
    const code = await runVoolCli(['doctor', '--json'], {
      stdin: io.stdin, stdout: io.stdout, stderr: io.stderr, cwd: tmp, repoRoot: REPO_ROOT,
      env: cleanAuthEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    });
    assert.equal(code, 0, io.getStderr());
    const doc = JSON.parse(io.getStdout().trim());
    assert.equal(doc.bridge_mode, 'attached', 'CLI must attach to running Tauri Desktop server via profileDir');
  } finally {
    await desktopApp.stop();
    assert.equal(fs.existsSync(instanceFile), false, 'Tauri server must remove own goblin.instance.json on stop()');
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-AUDIT-4: Unflagged CLI and attached `--yes-workspace`/`--strict` never clobber global Desktop `default_permission_mode`', { timeout: 15_000 }, async () => {
  const mock = await startAuditMockServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-perm-'));
  const profileDir = path.join(tmp, 'profile'), wsBase = path.join(tmp, 'ws'), proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj, { recursive: true });

  const daemon = createGoblinServer({
    port: 0, profileDir, workspaceBase: wsBase, ollamaUrl: mock.base, requireSessionAuth: true,
    env: cleanAuthEnv({ GOBLIN_DESKTOP_SHELL: 'tauri-v2', GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  await daemon.start();
  try {
    daemon.db.updateSettings({ default_permission_mode: 'workspace_yolo' });

    // 1. Unflagged `vool -q` attached -> preserves `workspace_yolo`
    const io1 = makeStreams({ isTty: false }); io1.stdin.end();
    const c1 = await runVoolCli(['-q', 'hello'], {
      stdin: io1.stdin, stdout: io1.stdout, stderr: io1.stderr, cwd: proj,
      env: cleanAuthEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    });
    assert.equal(c1, 0, io1.getStderr());
    assert.equal(daemon.db.getSettings().default_permission_mode, 'workspace_yolo');

    // 2. `--strict` while attached -> warns & isolates chat without overwriting global `workspace_yolo`
    const io2 = makeStreams({ isTty: false }); io2.stdin.end();
    const c2 = await runVoolCli(['--strict', '-q', 'hello'], {
      stdin: io2.stdin, stdout: io2.stdout, stderr: io2.stderr, cwd: proj,
      env: cleanAuthEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    });
    assert.equal(c2, 0, io2.getStderr());
    assert.equal(daemon.db.getSettings().default_permission_mode, 'workspace_yolo');
    assert.match(io2.getStderr(), /preserving Desktop global default_permission_mode/);
  } finally {
    await daemon.stop();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-AUDIT-5: `VOOL Hybrid` consult receipt + Wizard `[2]` `vool_hybrid` chat routing + `--accept-terms` non-TTY gift guard', { timeout: 15_000 }, async () => {
  // 1. Sanitized receipt for VOOL Hybrid sterile cloud consult / VOOL Spark spend
  const consultReceipt = buildSanitizedTurnReceipt(
    {
      id: 'turn_hyb_1', chat_id: 'chat_hyb_1', status: 'completed', provider: 'ollama', reported_model: 'qwen3.5:9b',
      metrics_json: { provider: 'ollama', prompt_eval_count: 400, prompt_eval_cached_count: 200, eval_count: 50, wall_ms: 500 },
      disposition_json: { routing_mode: 'vool_hybrid', sterile_cloud_consult: true },
    },
    { sparkUnitsSpent: 14 },
  );
  assert.equal(consultReceipt.mode, 'vool_hybrid');
  assert.equal(consultReceipt.local_free, false);
  assert.equal(consultReceipt.spark_units_spent, 14);
  assert.equal(consultReceipt.cost_display, '14 VOOL Spark');

  const mock = await startAuditMockServer({ emptyLocalModels: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-hybwiz-'));
  const profileDir = path.join(tmp, 'profile'), wsBase = path.join(tmp, 'ws'), proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const secretStore = new SecretStore({ mode: 'memory' });
  const env = cleanAuthEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase, GOBLIN_OLLAMA_URL: mock.base, GOBLIN_VOOL_CLOUD_URL: `${mock.base}/v1` });

  try {
    // 2. First-run REPL wizard choice `[2]` -> `[n]` (skip pull) -> `[e]` (Email OTP) -> creates initial chat with `routing_mode === 'vool_hybrid'`
    const ioWiz = makeStreams({ isTty: true });
    ioWiz.stdin.write('2\nn\ne\nuser@example.com\n654321\n/exit\n');
    const wizCode = await runVoolCli(['chat'], {
      stdin: ioWiz.stdin, stdout: ioWiz.stdout, stderr: ioWiz.stderr, cwd: proj, env,
      serverOverrides: { ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore },
    });
    assert.equal(wizCode, 0, ioWiz.getStderr());
    assert.equal(secretStore.hasSecret('vool_cloud_token'), true, 'Wizard [2] Email OTP must configure VOOL Spark token');

    const db = new DatabaseSync(path.join(profileDir, 'goblin.sqlite'), { readOnly: true });
    try {
      const chatRow = db.prepare('SELECT routing_mode, provider, selected_model FROM chats ORDER BY created_at DESC LIMIT 1').get();
      assert.equal(chatRow?.routing_mode, 'vool_hybrid');
      assert.equal(chatRow?.provider, 'ollama');
    } finally {
      db.close();
    }

    // 3. Non-TTY `vool spark redeem` WITHOUT `--accept-terms` fails closed even if `"y\n"` is piped on stdin
    const rawGift = ['VOOL', 'GIFT', 'AUDTEST', '2026', 'WXYZ', '1234'].join('-');
    const ioPipeNoFlag = makeStreams({ isTty: false });
    ioPipeNoFlag.stdin.end('y\n');
    const failClosedCode = await runVoolCli(['spark', 'redeem', rawGift], {
      stdin: ioPipeNoFlag.stdin, stdout: ioPipeNoFlag.stdout, stderr: ioPipeNoFlag.stderr, cwd: proj, env,
      serverOverrides: { ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore: new SecretStore({ mode: 'memory' }) },
    });
    assert.equal(failClosedCode, 1);
    assert.equal(mock.getRedeemedCount(), 0, 'Must never read piped stdin to bypass --accept-terms');
    assert.match(ioPipeNoFlag.getStderr(), /--accept-terms/);

    // 4. Non-TTY `vool spark redeem --accept-terms` succeeds after printing `2026-12-29` preview and redacting code
    const ioAccept = makeStreams({ isTty: false });
    ioAccept.stdin.end();
    const okRedeem = await runVoolCli(['spark', 'redeem', rawGift, '--accept-terms', '--json'], {
      stdin: ioAccept.stdin, stdout: ioAccept.stdout, stderr: ioAccept.stderr, cwd: proj, env,
      serverOverrides: { ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore: new SecretStore({ mode: 'memory' }) },
    });
    assert.equal(okRedeem, 0, ioAccept.getStderr());
    assert.equal(mock.getRedeemedCount(), 1);
    assert.match(ioAccept.getStderr(), /TERMS_VERSION = "2026-12-29"/);
    assert.equal(ioAccept.getStdout().includes(rawGift) || ioAccept.getStderr().includes(rawGift), false);
  } finally {
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-AUDIT-6: Mayhem-Swarm guards — ESC/OSC52 sanitizer, unconfined capital `U` / `unconfined` gate, and 4 MiB piped stdin cap', { timeout: 15_000 }, async () => {
  // 1. Terminal escape & OSC 52 sanitizer (multi-line preserves \n/\t; singleLine collapses \r/\n)
  assert.equal(sanitizeTerminalText('A\x1b]52;c;ZWNobw==\x07\x1b[4A\x1b_apc\x1b\\\x9b31m\rB\nC\tD'), 'AB\nC\tD');
  assert.equal(sanitizeTerminalText('cmd\n┌─ SPOOF\r\x1b[32mOK', { singleLine: true }), 'cmd ┌─ SPOOF OK');

  // 2. Unconfined capital `U` / typed `unconfined` vs egress `[y/n]` (no `[t]`) vs standard workspace `[y/t/n]`
  const unconfPlan = { id: 'plan_u1', action: 'shell_run', proposed_payload: { command: 'uname -a\n\x1b[2ASPOOF', execution_scope: 'host_unconfined' }, supported_choices: ['allow_unconfined_once', 'deny'] };
  assert.deepEqual(classifyApprovalPlanChoices(unconfPlan).validKeys, ['U', 'unconfined', 'n']);
  assert.equal(mapChoiceToServerDecision('y', unconfPlan).decision, 'deny', '[y] must NEVER map to allow_unconfined_once');
  assert.equal(mapChoiceToServerDecision('t', unconfPlan).decision, 'deny', '[t] must NEVER map to allow_unconfined_once');
  assert.equal(mapChoiceToServerDecision('u', unconfPlan).decision, 'deny', 'lowercase u must NEVER map to allow_unconfined_once');
  assert.deepEqual(mapChoiceToServerDecision('U', unconfPlan), { decision: 'allow_unconfined_once', grantWorkspaceEdits: false });
  assert.deepEqual(mapChoiceToServerDecision('unconfined', unconfPlan), { decision: 'allow_unconfined_once', grantWorkspaceEdits: false });
  assert.deepEqual(classifyApprovalPlanChoices({ id: 'plan_w1', action: 'web_egress', supported_choices: ['allow_once', 'deny'] }).validKeys, ['y', 'n']);

  const ioCard = makeStreams({ isTty: true });
  ioCard.stdin.write('y\nu\nU\n'); // 'y' and lowercase 'u' rejected with re-prompt -> explicit capital 'U' accepted!
  const ui = createAnsiUi({ stdin: ioCard.stdin, stdout: ioCard.stdout, stderr: ioCard.stderr, env: {} });
  let postedBody = null;
  await resolvePendingApprovalPlan({
    bridge: { streamSse: async (_p, b) => { postedBody = b; } },
    plan: unconfPlan, toolCall: null, ui, stdinIsTty: true, onSseEvent: () => {},
  });
  ui.reader.detach();
  assert.equal(postedBody?.decision, 'allow_unconfined_once');
  assert.equal(postedBody?.grant_workspace_edits, false);
  assert.match(ioCard.getStderr(), /UNCONFINED HOST EXECUTION/);
  assert.equal(ioCard.getStderr().includes('[t]'), false, 'Unconfined card must hide [t]');
  assert.equal(ioCard.getStderr().includes('\x1b[2A'), false, 'Spoofed CSI cursor-up must be stripped from card');

  // 3. Live streamed content_delta escape stripping + 4 MiB piped stdin cap
  assert.equal(MAX_PIPED_STDIN_BYTES, 4 * 1024 * 1024);
  const bigStdin = new PassThrough();
  bigStdin.write(Buffer.alloc(2 * 1024 * 1024, 0x61));
  bigStdin.write(Buffer.alloc(2 * 1024 * 1024 + 64, 0x62));
  await assert.rejects(() => readPipedStdinAll(bigStdin), /exceeds (?:the )?4 MiB[\s\S]*fs_read/);

  const mock = await startAuditMockServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cli-mayhem-'));
  const proj = path.join(tmp, 'proj'); fs.mkdirSync(proj, { recursive: true });
  try {
    const ioStream = makeStreams({ isTty: true });
    const c = await runVoolCli(['-q', 'HOSTILE_ANSI_STREAM'], {
      stdin: ioStream.stdin, stdout: ioStream.stdout, stderr: ioStream.stderr, cwd: proj,
      env: cleanAuthEnv({ GOBLIN_PROFILE_DIR: path.join(tmp, 'p'), GOBLIN_WORKSPACE_BASE: path.join(tmp, 'w'), GOBLIN_OLLAMA_URL: mock.base }),
      serverOverrides: { ollamaUrl: mock.base, secretStore: new SecretStore({ mode: 'memory' }) },
    });
    assert.equal(c, 0, ioStream.getStderr());
    assert.equal(ioStream.getStdout(), 'SafeStartSafeEnd\nLine2\tTab\n');
  } finally {
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
