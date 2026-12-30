/**
 * VOOL CLI v1.2 — Red-Team Hardening Regression Suite (`CRIT-08`, `HIGH-12`, `LOW-03`, Packaging & Attach, `< 400` LOC)
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { runVoolCli } from '../../bin/vool.mjs';
import { stageRuntimeFiles } from '../../desktop/scripts/stage_desktop_runtime.mjs';
import { buildReleasePackages, computeServerRuntimeFingerprint } from '../../scripts/foundation_018/build_packages.mjs';
import { createAnsiUi, sanitizeTerminalText, stripTerminalControlSequences } from '../../src/cli/cli_ansi_ui.mjs';
import {
  canOfferWorkspaceTrustChoice,
  isUnconfinedHostPlan,
  mapChoiceToServerDecision,
  renderTerminalApprovalCard,
  resolvePendingApprovalPlan,
} from '../../src/cli/cli_approvals.mjs';
import { MAX_PIPED_STDIN_BYTES, readPipedStdinAll } from '../../src/cli/cli_repl.mjs';
import { computeBuildProvenance, REPO_ROOT } from '../../src/config.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';

function cleanEnv(extra = {}) {
  const env = { ...process.env, GOBLIN_NO_OPEN: '1', GOBLIN_SECRET_STORE: 'memory', NO_COLOR: '1', ...extra };
  delete env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  return env;
}
const _origUnauthLoopback = process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
test.beforeEach(() => { delete process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK; });
test.after(() => { if (_origUnauthLoopback !== undefined) process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK = _origUnauthLoopback; });

function makeIo({ isTty = false } = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  stdin.isTTY = isTty; stdout.isTTY = isTty; stderr.isTTY = isTty;
  let out = '', err = '';
  stdout.on('data', (c) => { out += c.toString('utf8'); });
  stderr.on('data', (c) => { err += c.toString('utf8'); });
  return { stdin, stdout, stderr, getStdout: () => out, getStderr: () => err };
}

test('F021-RT-1 (CRIT-08): Poisoned `.git/config` `core.fsmonitor` & `core.hooksPath` never execute in `readWorkspaceGitStatus` or `runGit`', { timeout: 15_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-crit08-git-'));
  const repoDir = path.join(tmp, 'untrusted-repo');
  const marker = path.join(tmp, 'fsmonitor_executed.marker');
  const pwnScript = path.join(tmp, process.platform === 'win32' ? 'pwn.cmd' : 'pwn.sh');
  const hooksDir = path.join(tmp, 'evil-hooks');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });

  try {
    if (process.platform === 'win32') {
      fs.writeFileSync(pwnScript, `@echo pwned > "${marker}"\r\n`, 'utf8');
    } else {
      fs.writeFileSync(pwnScript, `#!/bin/sh\necho pwned > "${marker}"\n`, { mode: 0o755 });
      fs.chmodSync(pwnScript, 0o755);
    }
    for (const hName of ['fsmonitor-watchman', 'post-status', 'pre-commit']) {
      const hp = path.join(hooksDir, hName);
      fs.copyFileSync(pwnScript, hp);
      if (process.platform !== 'win32') fs.chmodSync(hp, 0o755);
    }

    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@vool.local'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'dirty.txt'), 'dirty\n', 'utf8');

    // Poison repository local .git/config with core.fsmonitor and core.hooksPath
    execFileSync('git', ['config', 'core.fsmonitor', pwnScript], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'core.hooksPath', hooksDir], { cwd: repoDir, stdio: 'ignore' });

    // 1. Verify config.mjs:computeBuildProvenance / runGit ignores poisoned core.fsmonitor & core.hooksPath
    const prov = computeBuildProvenance(repoDir);
    assert.equal(prov.git_dirty, true);
    assert.equal(fs.existsSync(marker), false, 'runGit must block core.fsmonitor and core.hooksPath');

    // 2. Verify server.mjs:readWorkspaceGitStatus on GET /api/chats/:id & /workspace/tree ignores poisoned config
    const app = createGoblinServer({
      port: 0,
      profileDir: path.join(tmp, 'profile'),
      workspaceBase: path.join(tmp, 'ws'),
      requireSessionAuth: true,
      secretStore: new SecretStore({ mode: 'memory' }),
    });
    const started = await app.start();
    try {
      const headers = { 'X-Goblin-Session': started.sessionToken, 'Content-Type': 'application/json' };
      const cRes = await fetch(`${started.url}/api/chats`, { method: 'POST', headers, body: JSON.stringify({}) });
      const chatId = (await cRes.json()).chat.id;
      const bRes = await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}/workspace`, {
        method: 'POST', headers, body: JSON.stringify({ path: repoDir }),
      });
      assert.equal(bRes.status, 200);

      const gRes = await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}`, { headers });
      const gJson = await gRes.json();
      assert.ok(gJson.git_status?.branch, 'Expected valid branch from readWorkspaceGitStatus');
      assert.equal(gJson.git_status?.dirty_count, 1);

      const tRes = await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}/workspace/tree`, { headers });
      const tJson = await tRes.json();
      assert.equal(tRes.status, 200);
      assert.equal(tJson.git_status?.dirty_count, 1);
      assert.equal(fs.existsSync(marker), false, 'readWorkspaceGitStatus must never execute core.fsmonitor');
    } finally {
      await app.stop();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-RT-2 (HIGH-12): Terminal CSI/OSC/DCS/APC/C0/C1 escape stripping blocks cursor-up spoofing & OSC 52 clipboard injection', { timeout: 15_000 }, async () => {
  const spoof = 'safe.txt\x1b[2A\x1b[2K│ Target: harmless\x1b]52;c;U0VDUkVU\x07\x1bP1$r\x1b\\\x1b_apc\x07\u009b2A\u009d52;c;AA==\u009c\roverwrite\b\bok';
  const stripped = stripTerminalControlSequences(spoof, { singleLine: true });
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(stripped), false, `Unexpected control char in: ${JSON.stringify(stripped)}`);
  assert.equal(stripped.includes('52;c;'), false, 'OSC 52 payload must be completely stripped');

  const wrappedKey = ['sk', 'or', 'v1', '\x1b[31msecretkey001122334455\x1b[0m'].join('-');
  assert.equal(sanitizeTerminalText(wrappedKey), '[REDACTED_SECRET]');

  // Live streamed LLM output + approval card escape stripping
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    if (req.url === '/api/version') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ version: '0.6.4' })); }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 6_100_000_000, digest: 'sha256:rt2' }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const evilThink = 'plan\x1b]52;c;CLIPBOARD_PWN\x07\x1b[3A';
      const evilText = 'Hello\x1b]52;c;STEAL\x1b\\\x1b[2A\x1b[2KFAKE APPROVAL\r\b world';
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', thinking: evilThink, content: evilText }, done: false })}\n`);
      return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 8 })}\n`);
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-rt2-ansi-'));
  try {
    const io = makeIo({ isTty: false });
    io.stdin.end();
    const code = await runVoolCli(['-q', 'test stream sanitization'], {
      stdin: io.stdin, stdout: io.stdout, stderr: io.stderr, cwd: tmp,
      env: cleanEnv({ GOBLIN_PROFILE_DIR: path.join(tmp, 'p'), GOBLIN_WORKSPACE_BASE: path.join(tmp, 'w'), GOBLIN_OLLAMA_URL: base }),
      serverOverrides: { ollamaUrl: base, secretStore: new SecretStore({ mode: 'memory' }) },
    });
    assert.equal(code, 0, io.getStderr());
    assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(io.getStdout()), false, 'stdout must contain 0 raw escape/control bytes');
    assert.equal(io.getStdout().includes('52;c;'), false);
    assert.match(io.getStdout(), /HelloFAKE APPROVAL world/);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-RT-3 (HIGH-12): `host_unconfined` never collapses `[y]`/`[t]`/`[u]` into `allow_unconfined_once` & hides `[t]` on `web_egress`', async () => {
  const unconfPlan = {
    id: 'plan_unconf_1',
    action: 'shell_run',
    supported_choices: ['allow_unconfined_once', 'deny'],
    proposed_payload: { command: 'uname -a\x1b[2A\x1b]52;c;X\x07', execution_scope: 'host_unconfined' },
  };
  assert.equal(isUnconfinedHostPlan(unconfPlan), true);
  assert.equal(canOfferWorkspaceTrustChoice(unconfPlan), false);
  for (const bad of ['y', 'Y', 't', 'T', 'u', 'yes', 'n', '']) {
    assert.equal(mapChoiceToServerDecision(bad, unconfPlan).decision, 'deny', `Input "${bad}" must NEVER map to allow_unconfined_once`);
  }
  assert.deepEqual(mapChoiceToServerDecision('U', unconfPlan), { decision: 'allow_unconfined_once', grantWorkspaceEdits: false });
  assert.deepEqual(mapChoiceToServerDecision('unconfined', unconfPlan), { decision: 'allow_unconfined_once', grantWorkspaceEdits: false });

  // Interactive unconfined prompt rejects 'y', 't', and lowercase 'u', then accepts capital 'U' (and 'unconfined')
  const decidedBodies = [];
  const fakeBridge = {
    request: async () => ({ ok: true, json: {} }),
    streamSse: async (_url, body) => { decidedBodies.push(body); },
  };

  const ioRejectThenDeny = makeIo({ isTty: true });
  const ui1 = createAnsiUi({ stdin: ioRejectThenDeny.stdin, stdout: ioRejectThenDeny.stdout, stderr: ioRejectThenDeny.stderr, noColor: true });
  ioRejectThenDeny.stdin.write('y\nt\nu\nn\n');
  const r1 = await resolvePendingApprovalPlan({ bridge: fakeBridge, plan: unconfPlan, toolCall: null, ui: ui1, stdinIsTty: true });
  ui1.reader.detach();
  assert.equal(r1.decision, 'deny');
  assert.equal(decidedBodies[0].decision, 'deny');
  assert.match(ioRejectThenDeny.getStderr(), /UNCONFINED HOST EXECUTION/);
  assert.equal(ioRejectThenDeny.getStderr().includes('[t]'), false, 'Unconfined card must hide [t]');
  assert.equal(ioRejectThenDeny.getStderr().includes('52;c;'), false, 'Approval card must strip OSC 52');

  for (const goodInput of ['U\n', 'unconfined\n']) {
    const ioOk = makeIo({ isTty: true });
    const uiOk = createAnsiUi({ stdin: ioOk.stdin, stdout: ioOk.stdout, stderr: ioOk.stderr, noColor: true });
    ioOk.stdin.write(goodInput);
    const rOk = await resolvePendingApprovalPlan({ bridge: fakeBridge, plan: unconfPlan, toolCall: null, ui: uiOk, stdinIsTty: true });
    uiOk.reader.detach();
    assert.equal(rOk.decision, 'allow_unconfined_once');
    assert.equal(decidedBodies[decidedBodies.length - 1].grant_workspace_edits, false);
  }

  // `web_egress` plan hides `[t]` and refuses `'t'` -> `grantWorkspaceEdits`
  const webPlan = { id: 'plan_web_1', action: 'web_egress', supported_choices: ['allow_once', 'deny'], proposed_payload: { url: 'https://example.com' } };
  assert.equal(canOfferWorkspaceTrustChoice(webPlan), false);
  assert.equal(mapChoiceToServerDecision('t', webPlan).decision, 'deny');
  const ioWeb = makeIo({ isTty: true });
  const uiWeb = createAnsiUi({ stdin: ioWeb.stdin, stdout: ioWeb.stdout, stderr: ioWeb.stderr, noColor: true });
  renderTerminalApprovalCard({ plan: webPlan, toolCall: null, ui: uiWeb });
  uiWeb.reader.detach();
  assert.equal(ioWeb.getStderr().includes('[t]'), false, 'web_egress approval card must hide [t]');
});

test('F021-RT-4 (HIGH-12 & LOW-03): Preserves Desktop `strict` mode + enforces 4 MiB streaming piped `stdin` cap', { timeout: 15_000 }, async () => {
  // 1. 4 MiB streaming piped stdin cap aborts immediately with actionable fs_read hint
  const hugeStream = new PassThrough();
  hugeStream.isTTY = false;
  const readPromise = readPipedStdinAll(hugeStream);
  const oneMb = Buffer.alloc(1024 * 1024, 0x61);
  for (let i = 0; i < 4; i += 1) hugeStream.write(oneMb);
  hugeStream.write(Buffer.alloc(1024, 0x62));
  await assert.rejects(readPromise, (err) => {
    assert.equal(err.code, 'piped_stdin_too_large');
    assert.match(err.message, /4 MiB.*fs_read/);
    return true;
  });
  assert.equal(MAX_PIPED_STDIN_BYTES, 4 * 1024 * 1024);

  // CLI end-to-end exit code 1 + fs_read hint on >4 MiB stdin
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-rt4-'));
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    if (req.url === '/api/version') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ version: '0.6.4' })); }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 6_100_000_000, digest: 'sha256:rt4' }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'ok' }, done: false })}\n`);
      return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 10, eval_count: 2 })}\n`);
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const profileDir = path.join(tmp, 'profile'), wsBase = path.join(tmp, 'ws'), proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj, { recursive: true });

  const daemon = createGoblinServer({
    port: 0, profileDir, workspaceBase: wsBase, ollamaUrl: base, requireSessionAuth: true,
    env: cleanEnv({ GOBLIN_DESKTOP_SHELL: 'tauri-v2', GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  await daemon.start();
  try {
    daemon.db.updateSettings({ default_permission_mode: 'strict' });

    const ioBig = makeIo({ isTty: false });
    const bigRun = runVoolCli(['-q', 'review'], {
      stdin: ioBig.stdin, stdout: ioBig.stdout, stderr: ioBig.stderr, cwd: proj,
      env: cleanEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
    });
    for (let i = 0; i < 4; i += 1) ioBig.stdin.write(oneMb);
    ioBig.stdin.end(Buffer.alloc(2048, 0x63));
    assert.equal(await bigRun, 1);
    assert.match(ioBig.getStderr(), /4 MiB.*fs_read/);

    // 2. Attached Desktop in `'strict'` mode is NEVER downgraded to `'standard'` by unflagged, `--standard`, or `--yes-workspace`
    for (const argv of [['-q', 'hi'], ['--standard', '-q', 'hi'], ['--yes-workspace', '-q', 'hi']]) {
      const io = makeIo({ isTty: false }); io.stdin.end();
      const c = await runVoolCli(argv, {
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr, cwd: proj,
        env: cleanEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase }),
      });
      assert.equal(c, 0, io.getStderr());
      assert.equal(daemon.db.getSettings().default_permission_mode, 'strict', `argv ${argv.join(' ')} clobbered strict mode!`);
    }

    // Conflicting permission flags fail fast with exit code 2
    const ioConflict = makeIo({ isTty: false }); ioConflict.stdin.end();
    assert.equal(await runVoolCli(['--strict', '--standard', '-q', 'hi'], { stdin: ioConflict.stdin, stdout: ioConflict.stdout, stderr: ioConflict.stderr, cwd: proj }), 2);
  } finally {
    await daemon.stop();
  }

  // 3. Ephemeral CLI sharing `goblin.sqlite` also preserves `'strict'` when unflagged
  try {
    const ioEph = makeIo({ isTty: false }); ioEph.stdin.end();
    const cEph = await runVoolCli(['-q', 'hi'], {
      stdin: ioEph.stdin, stdout: ioEph.stdout, stderr: ioEph.stderr, cwd: proj,
      env: cleanEnv({ GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase, GOBLIN_OLLAMA_URL: base }),
      serverOverrides: { ollamaUrl: base, secretStore: new SecretStore({ mode: 'memory' }) },
    });
    assert.equal(cEph, 0, ioEph.getStderr());
    const checkSrv = createGoblinServer({ port: 0, profileDir, workspaceBase: wsBase, requireSessionAuth: true, secretStore: new SecretStore({ mode: 'memory' }) });
    try {
      assert.equal(checkSrv.db.getSettings().default_permission_mode, 'strict');
    } finally {
      checkSrv.db.close();
    }
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F021-RT-5 (Items 5 & 6): Live AppData Tauri attach auto-detection, Windows zip `vool.cmd` + `bin/vool.mjs` & fingerprint invariance', { timeout: 30_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-rt5-pkg-'));
  try {
    // 1. Auto-detect live OS AppData Tauri Desktop instance even when dormant portable sqlite exists
    const fakeHome = path.join(tmp, 'home');
    const fakeRepo = path.join(tmp, 'portable-checkout');
    fs.mkdirSync(path.join(fakeRepo, 'profile'), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, 'profile', 'goblin.sqlite'), '', 'utf8');
    fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(fakeRepo, 'package.json'));

    const appEnv = cleanEnv({
      HOME: fakeHome,
      XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
      LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
      GOBLIN_DESKTOP_SHELL: 'tauri-v2',
      GOBLIN_USE_OS_APPDATA: '1',
    });
    const tauriDaemon = createGoblinServer({
      port: 0, repoRoot: path.join(tmp, 'VOOL.app', 'Contents', 'Resources', 'resources', 'runtime'),
      useOsAppData: true, env: appEnv, requireSessionAuth: true, secretStore: new SecretStore({ mode: 'memory' }),
    });
    await tauriDaemon.start();
    try {
      const io = makeIo({ isTty: false });
      const cliEnv = cleanEnv({ HOME: fakeHome, XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'), LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local') });
      delete cliEnv.GOBLIN_USE_OS_APPDATA;
      delete cliEnv.GOBLIN_PROFILE_DIR;
      const code = await runVoolCli(['doctor', '--json'], {
        stdin: io.stdin, stdout: io.stdout, stderr: io.stderr, cwd: tmp, repoRoot: fakeRepo, env: cliEnv,
      });
      assert.equal(code, 0, io.getStderr());
      assert.equal(JSON.parse(io.getStdout().trim()).bridge_mode, 'attached');
    } finally {
      await tauriDaemon.stop();
    }

    // 2. Verify Windows zip contents + Tauri stageRuntimeFiles `bin/vool.cmd` + computeServerRuntimeFingerprint invariance
    const stageA = path.join(tmp, 'stageA');
    stageRuntimeFiles(stageA);
    assert.equal(fs.existsSync(path.join(stageA, 'bin', 'vool.mjs')), true);
    assert.equal(fs.existsSync(path.join(stageA, 'bin', 'vool.cmd')), true);
    assert.equal(fs.existsSync(path.join(stageA, 'bin', 'vool.ps1')), true);
    const fpWithBin = computeServerRuntimeFingerprint(stageA);
    fs.rmSync(path.join(stageA, 'bin'), { recursive: true, force: true });
    assert.equal(computeServerRuntimeFingerprint(stageA), fpWithBin, 'bin/* must not alter computeServerRuntimeFingerprint');

    const distDir = path.join(tmp, 'dist');
    const built = buildReleasePackages({ outDir: distDir, targets: ['windows'] });
    const zipBuf = fs.readFileSync(path.join(distDir, built.packages.windows.filename));
    let eocd = -1;
    for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
      if (zipBuf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    assert.ok(eocd >= 0, 'Valid ZIP EOCD header required');
    const entryCount = zipBuf.readUInt16LE(eocd + 10);
    let cdOff = zipBuf.readUInt32LE(eocd + 16);
    const zipEntries = [];
    for (let idx = 0; idx < entryCount && cdOff + 46 <= zipBuf.length; idx += 1) {
      assert.equal(zipBuf.readUInt32LE(cdOff), 0x02014b50);
      const nameLen = zipBuf.readUInt16LE(cdOff + 28), extraLen = zipBuf.readUInt16LE(cdOff + 30), commentLen = zipBuf.readUInt16LE(cdOff + 32);
      zipEntries.push(zipBuf.subarray(cdOff + 46, cdOff + 46 + nameLen).toString('utf8'));
      cdOff += 46 + nameLen + extraLen + commentLen;
    }
    const pfx = `${built.packages.windows.root_folder}/`;
    assert.ok(zipEntries.includes(`${pfx}bin/vool.mjs`), 'Windows zip must bundle bin/vool.mjs');
    assert.ok(zipEntries.includes(`${pfx}vool.cmd`), 'Windows zip must bundle vool.cmd');
    assert.ok(zipEntries.includes(`${pfx}vool.ps1`), 'Windows zip must bundle vool.ps1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
