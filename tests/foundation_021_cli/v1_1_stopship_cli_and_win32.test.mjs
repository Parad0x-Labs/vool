import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runVoolCli } from '../../bin/vool.mjs';
import { AuthorityManager } from '../../src/authority.mjs';
import { createAnsiUi, createStreamingTerminalSanitizer, sanitizeTerminalText } from '../../src/cli/cli_ansi_ui.mjs';
import { resolvePendingApprovalPlan } from '../../src/cli/cli_approvals.mjs';
import { parseSparkTierSelection, parseVoolCliArgs, shouldAutoOpenSparkBrowser } from '../../src/cli/cli_args.mjs';
import { PAIR_POLL_INTERVAL_MS, PAIR_POLL_MAX_ATTEMPTS, runHeadlessPairPoll } from '../../src/cli/cli_spark_and_setup.mjs';
import { detectPreferredUseOsAppData } from '../../src/cli/cli_daemon_bridge.mjs';
import { pruneRemovedRemoteFiles } from '../../scripts/export_public_release.mjs';
import { REPO_ROOT } from '../../src/config.mjs';
import { GoblinDB } from '../../src/db.mjs';
import { ExtensionManager } from '../../src/extensions.mjs';
import { readLauncherState, writeLauncherState } from '../../src/launcher_ctl.mjs';
import { probeWindowsRegistryDiscreteGpus } from '../../src/local/compute_envelope.mjs';
import { OllamaClient } from '../../src/ollama.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { EventEmitter } from 'node:events';
import { executeApprovedShellCommand } from '../../src/shell.mjs';
import {
  rewritePs51ChainInternal,
  wrapPowerShellUtf8AndExitCode,
  wrapWindowsCommandWithJobObject,
} from '../../src/tools/shell_ps51_and_platform.mjs';
import {
  commandRunsSafeGitInit,
  commandTouchesGitHooksOrShellStartup,
  commandTouchesProtectedGitOrShellConfig,
  isPureLocalGitChain,
} from '../../src/tools/workspace_ntfs_guards.mjs';
import { RecoveryVault } from '../../src/vault.mjs';
import { WINDOWS_NSIS_INPLACE_UPDATE_ARGS, installVerifiedWindowsUpdate } from '../../src/updater.mjs';
import { resolveApprovedHostDirectory, resolveConfinedPath } from '../../src/workspace.mjs';

function makeStreams({ isTty = false } = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  stdin.isTTY = isTty; stdout.isTTY = isTty; stderr.isTTY = isTty;
  let out = '', err = '';
  stdout.on('data', (c) => { out += c.toString('utf8'); });
  stderr.on('data', (c) => { err += c.toString('utf8'); });
  return { stdin, stdout, stderr, getOut: () => out, getErr: () => err };
}

async function startMockBackends() {
  let pairStarts = 0;
  let lastGiftRedeemed = null;
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') : {};
    const u = req.url || '/';
    res.setHeader('Content-Type', 'application/json');
    if (u === '/api/version') return res.end(JSON.stringify({ version: '0.6.2' }));
    if (u === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:4b', size: 2_800_000_000, digest: 'sha256:aa11', details: { parameter_size: '4B' } }] }));
    if (u === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    if (u === '/api/chat') {
      const last = body.messages?.[body.messages.length - 1]?.content || '';
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(`${JSON.stringify({ model: 'qwen3.5:4b', message: { role: 'assistant', content: `Reply:${last.slice(0, 40)}` }, done: true, prompt_eval_count: 20, eval_count: 6 })}\n`);
      return;
    }
    if (u === '/v1/pair/start') { pairStarts += 1; return res.end(JSON.stringify({ ok: true, pair_code: 'PAIR-11', pair_secret: 'sec', verify_tag: 'VT11', expires_at: new Date(Date.now() + 900_000).toISOString() })); }
    if (u === '/v1/pair/claim') return res.end(JSON.stringify({ ok: false, pending: true }));
    if (u === '/v1/gifts/preview') return res.end(JSON.stringify({ ok: true, pack_name: 'VOOL Spark Gift ($10)', pack_usdc: 10, spark_units: 1320 }));
    if (u === '/v1/gifts/redeem') { lastGiftRedeemed = body.gift_code; return res.end(JSON.stringify({ ok: true, gift_id: 'gf_1', spark_units_added: 1320, created_new_pass: true, pass_token: ['vool', 'cp', 'gifttoken12345678'].join('_'), pass: { pass_id: 'p_gift', tier: 'burst', status: 'active', units_total: 1320, units_remaining: 1320 } })); }
    if (u === '/v1/pass/status') return res.end(JSON.stringify({ ok: true, pass: { pass_id: 'p1', tier: 'pro', status: 'active', units_total: 2000, units_remaining: 1800 } }));
    if (u === '/v1/auth/email/start') return res.end(JSON.stringify({ ok: true, challenge_id: 'ch_1' }));
    if (u === '/v1/auth/email/verify') return res.end(JSON.stringify({ ok: true, pass_id: 'p1', pass_token: ['vool', 'cp', 'otptoken12345678'].join('_'), pass: { pass_id: 'p1', tier: 'pro', status: 'active', units_total: 2000, units_remaining: 1800 } }));
    if (u === '/v1/pass/rotate-key') return res.end(JSON.stringify({ ok: true, revoked_credentials_count: 2, pass_token: ['vool', 'cp', 'rotatedtoken998877'].join('_'), pass: { pass_id: 'p1', tier: 'pro', status: 'active', units_total: 2000, units_remaining: 1800 } }));
    if (u === '/v1/pass/sessions/revoke') return res.end(JSON.stringify({ ok: true }));
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, getPairStarts: () => pairStarts, getLastGift: () => lastGiftRedeemed, close: () => new Promise((r) => srv.close(r)) };
}

test('STOPSHIP-CLI-1 (C6, C8, C9): Arg parser (-q "-...", missing flag values, bare VOOL-GIFT), BiDi/split-chunk sanitizer & runtime AppData detection', async () => {
  // C9: -q "- list" preserves prompt; --mode --json reports error without swallowing --json
  const qDash = parseVoolCliArgs(['-q', '- list three items', '--json']);
  assert.equal(qDash.prompt, '- list three items');
  assert.equal(qDash.json, true);
  assert.equal(qDash.errors.length, 0);

  const missingMode = parseVoolCliArgs(['--mode', '--json']);
  assert.equal(missingMode.json, true);
  assert.equal(missingMode.errors.length, 1);

  // C6: Bare VOOL-GIFT-... routes to subcommand = 'gift' (never oneshot LLM!)
  const bareGift = parseVoolCliArgs([['VOOL', 'GIFT', 'ABCD', '1234'].join('-')]);
  assert.equal(bareGift.subcommand, 'gift');

  // C6: Unicode BiDi & C1 controls stripped; split-chunk secrets redacted with 0 suffix leak
  assert.equal(sanitizeTerminalText('safe\u202eevil\u2066\x9b31m'), 'safeevil');
  const streamSan = createStreamingTerminalSanitizer();
  const tokA = 'vool_cp_', tokB = '1234567890abcdef';
  const out1 = streamSan.push(`Token is ${tokA}`);
  const out2 = streamSan.push(`${tokB} done.`);
  const combined = out1 + out2 + streamSan.flush();
  assert.equal(combined.includes(tokB), false, `Secret suffix leaked across chunks: ${combined}`);
  assert.match(combined, /\[REDACTED_SECRET\] done\./);

  // C8: detectPreferredUseOsAppData returns true for packaged resources/runtime paths
  const prefRuntime = await detectPreferredUseOsAppData({
    env: {}, platform: 'linux', repoRoot: '/opt/VOOL/resources/runtime',
  });
  assert.equal(prefRuntime, true);
});

test('STOPSHIP-CLI-2 (C1, C2, C3, C4, C5, C9): Per-chat permission override, setup Hybrid routing, spark subcommands, symlink guard & piped --resume', async () => {
  const mock = await startMockBackends();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-ss-cli2-'));
  const profileDir = path.join(tmp, 'profile'), wsBase = path.join(tmp, 'ws'), defWs = path.join(tmp, 'default-ws'), projWs = path.join(tmp, 'proj');
  fs.mkdirSync(defWs, { recursive: true }); fs.mkdirSync(projWs, { recursive: true });

  // C4: Symlinked launcher state file is refused on write & ignored on read
  const symDir = path.join(tmp, 'sym'); fs.mkdirSync(symDir, { recursive: true });
  const targetVictim = path.join(symDir, 'victim.txt'); fs.writeFileSync(targetVictim, 'keep', 'utf8');
  const symInst = path.join(symDir, 'goblin.instance.json');
  let hasSymInst = false;
  try {
    fs.symlinkSync(targetVictim, symInst);
    hasSymInst = true;
  } catch (err) {
    if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
  }
  if (hasSymInst) {
    assert.throws(() => writeLauncherState({ pidFile: path.join(symDir, 'goblin.pid'), instanceFile: symInst }, { pid: 123 }));
    assert.equal(readLauncherState({ pidFile: path.join(symDir, 'goblin.pid'), instanceFile: symInst }).instance, null);
  }

  const secretStore = new SecretStore({ mode: 'memory' });
  const daemon = createGoblinServer({
    profileDir, workspaceBase: wsBase, port: 0, requireSessionAuth: true,
    ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore,
  });
  const started = await daemon.start();
  const env = {
    ...process.env, GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase,
    GOBLIN_CLI_ATTACH_URL: started.url, GOBLIN_CLI_SESSION_TOKEN: started.sessionToken,
  };

  try {
    daemon.db.updateSettings({ default_permission_mode: 'standard', default_workspace_dir: defWs });

    // C2: vool setup [2] persists default_routing_mode: 'vool_hybrid', and new chats inherit it
    const ioWiz = makeStreams({ isTty: true });
    ioWiz.stdin.end('2s');
    const wizCode = await runVoolCli(['setup'], { stdin: ioWiz.stdin, stdout: ioWiz.stdout, stderr: ioWiz.stderr, cwd: projWs, env });
    assert.equal(wizCode, 0, ioWiz.getErr());
    assert.equal(daemon.db.getSettings().default_routing_mode, 'vool_hybrid');

    // C1: --scratch overrides default_workspace_dir; --strict sets per-chat permission_mode_override without mutating global default_permission_mode
    const ioStrict = makeStreams({ isTty: false });
    ioStrict.stdin.end();
    const strictCode = await runVoolCli(['-q', 'hello scratch', '--scratch', '--strict', '--json'], {
      stdin: ioStrict.stdin, stdout: ioStrict.stdout, stderr: ioStrict.stderr, cwd: projWs, env,
    });
    assert.equal(strictCode, 0, ioStrict.getErr());
    assert.equal(daemon.db.getSettings().default_permission_mode, 'standard', 'Desktop global default_permission_mode must stay untouched');
    const createdChat = daemon.db.listChats(daemon.config.ownerId)[0];
    assert.equal(createdChat.routing_mode, 'vool_hybrid', 'New chat must inherit default_routing_mode=vool_hybrid');
    assert.notEqual(createdChat.workspace_root, fs.realpathSync.native(defWs), '--scratch must bind isolated scratchpad');
    assert.equal(createdChat.permission_mode_override, 'strict');

    // C1: 404 --resume <missing_id> fails closed (exit 1) instead of falling back to latest chat
    const ioMissing = makeStreams({ isTty: false });
    ioMissing.stdin.end();
    const missingCode = await runVoolCli(['--resume', 'chat_nonexistent_999', '-q', 'hi'], {
      stdin: ioMissing.stdin, stdout: ioMissing.stdout, stderr: ioMissing.stderr, cwd: projWs, env,
    });
    assert.equal(missingCode, 1);

    // C1 & C9: Piped stdin + --resume <id> + --yes-workspace runs one-shot, preserves workspace_root, and restores prior strict governance in finally
    const origWs = createdChat.workspace_root;
    const ioPipeResume = makeStreams({ isTty: false });
    ioPipeResume.stdin.end('piped context line\n');
    const pipeCode = await runVoolCli(['--resume', createdChat.id, '--yes-workspace', '-q', 'review diff'], {
      stdin: ioPipeResume.stdin, stdout: ioPipeResume.stdout, stderr: ioPipeResume.stderr, cwd: projWs, env,
    });
    assert.equal(pipeCode, 0, ioPipeResume.getErr());
    const afterResume = daemon.db.getChat(createdChat.id);
    assert.equal(afterResume.workspace_root, origWs, '--resume without --cwd must preserve chat.workspace_root');
    assert.equal(afterResume.permission_mode_override, 'strict', 'Temporary CLI permission override on --resume must restore on exit');

    // C5: vool spark status emits 0 pair/start calls; otp, rotate-key, signout, and unknown subcmd (exit 2) work
    const pairsBefore = mock.getPairStarts();
    const ioSt = makeStreams({ isTty: false }); ioSt.stdin.end();
    assert.equal(await runVoolCli(['spark', 'status', '--json'], { stdin: ioSt.stdin, stdout: ioSt.stdout, stderr: ioSt.stderr, cwd: projWs, env }), 0);
    assert.equal(mock.getPairStarts(), pairsBefore, 'vool spark status must emit 0 pair/start calls');

    const ioOtp = makeStreams({ isTty: true }); ioOtp.stdin.end('123456\n');
    assert.equal(await runVoolCli(['spark', 'otp', '--email', 'alice@example.com'], { stdin: ioOtp.stdin, stdout: ioOtp.stdout, stderr: ioOtp.stderr, cwd: projWs, env }), 0);
    assert.equal(secretStore.hasSecret('vool_cloud_token'), true);

    const ioRot = makeStreams({ isTty: false }); ioRot.stdin.end();
    assert.equal(await runVoolCli(['spark', 'rotate-key', '--json'], { stdin: ioRot.stdin, stdout: ioRot.stdout, stderr: ioRot.stderr, cwd: projWs, env }), 0);

    const ioOut = makeStreams({ isTty: false }); ioOut.stdin.end();
    assert.equal(await runVoolCli(['spark', 'signout', '--json'], { stdin: ioOut.stdin, stdout: ioOut.stdout, stderr: ioOut.stderr, cwd: projWs, env }), 0);
    assert.equal(secretStore.hasSecret('vool_cloud_token'), false);

    const ioUnk = makeStreams({ isTty: false }); ioUnk.stdin.end();
    assert.equal(await runVoolCli(['spark', 'bogus-subcmd'], { stdin: ioUnk.stdin, stdout: ioUnk.stdout, stderr: ioUnk.stderr, cwd: projWs, env }), 2);

    // C3: Approval prompt abort calls POST /api/chats/:id/cancel, and 409 on /decide settles cleanly
    let cancelCalled = false;
    const uiMock = createAnsiUi({ ...makeStreams({ isTty: true }), noColor: true });
    uiMock.stdin.end(); // immediate EOF -> key === null
    const cancelRes = await resolvePendingApprovalPlan({
      bridge: {
        request: async (m, p) => { if (m === 'POST' && p.endsWith('/cancel')) cancelCalled = true; return { ok: true, json: { is_running: false } }; },
        streamSse: async () => {},
      },
      chatId: createdChat.id, plan: { id: 'pl_1', action: 'fs_create', supported_choices: ['allow_once', 'deny'] },
      toolCall: {}, ui: uiMock, stdinIsTty: true,
    });
    assert.equal(cancelRes.decision, 'cancelled');
    assert.equal(cancelCalled, true);

    const ui409 = createAnsiUi({ ...makeStreams({ isTty: false }), noColor: true });
    const res409 = await resolvePendingApprovalPlan({
      bridge: {
        request: async () => ({ ok: true, json: { is_running: false } }),
        streamSse: async () => { const e = new Error('Already decided'); e.status = 409; throw e; },
      },
      chatId: createdChat.id, plan: { id: 'pl_2', action: 'fs_create' }, toolCall: {}, ui: ui409, stdinIsTty: false,
    });
    assert.equal(res409.decision, 'concurrent_resolved');
  } finally {
    await daemon.stop();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STOPSHIP-WIN-3 (W10-1..W10-6): Win32 readonly git auto-approve, NTFS 8.3 guards, vool.cmd/vool.ps1 exit code, WDDM GPU dedup & UTF-8/LASTEXITCODE', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-ss-win3-'));
  const ws = path.join(tmp, 'ws'); fs.mkdirSync(ws, { recursive: true });
  const db = new GoblinDB(path.join(tmp, 'win.sqlite'));
  try {
    // W10-1: Read-only git status auto-approves on Win32 host_unconfined; git diff/log/show inject --no-ext-diff --no-textconv
    const vault = new RecoveryVault({ db, vaultDir: path.join(tmp, 'vault') });
    const auth = new AuthorityManager({ db, vault, profileDir: tmp, workspaceBase: tmp });
    const c = db.createChat({ ownerId: 'owner_local', title: 'WinGit', workspaceRoot: ws });
    const t = db.createTurn({ chatId: c.id, userText: 'git status', provider: 'ollama', requestedModel: 'qwen3.5:4b' });
    const planRes = auth.createOperationPlan({
      ownerId: 'owner_local', chatId: c.id, turnId: t.id, callId: 'tc_git', workspaceRoot: ws,
      action: 'shell_run', operands: [], expectedPreimage: null,
      proposedPayload: {
        command: 'git status --short', execution_scope: 'host_unconfined',
        is_readonly_local_git: true, is_local_git: true, cwd_outside_workspace: false, allow_network: false, has_destructive_pattern: false,
      },
      previewSummary: 'git status',
    });
    assert.equal(planRes.autoAllowedByShellGrant, true, 'Read-only local git must auto-approve on Windows host_unconfined');
    let spawnedArgs = [];
    await executeApprovedShellCommand({
      command: 'git diff HEAD~1', cwd: '.', workspaceRoot: ws, executionScope: 'host_unconfined',
      isReadOnlyLocalGit: true, platform: 'linux',
      spawnImpl: (_bin, bArgs) => {
        spawnedArgs = bArgs;
        const ch = new EventEmitter();
        ch.pid = 4242; ch.stdout = new EventEmitter(); ch.stderr = new EventEmitter(); ch.stdin = { end() {} };
        setImmediate(() => ch.emit('close', 0, null));
        return ch;
      },
    });
    assert.match(spawnedArgs.join(' '), /--no-ext-diff --no-textconv/);

    // W10-2: NTFS 8.3 tilde shortnames & PowerShell backtick-obfuscated git config are blocked
    assert.throws(() => resolveConfinedPath(ws, 'GIT~1/config', { allowMissingLeaf: true }), /8\.3|short/i);
    assert.equal(commandTouchesProtectedGitOrShellConfig('g`i`t c`o`n`f`i`g core.hooksPath evil'), true);
    assert.equal(commandTouchesProtectedGitOrShellConfig('Copy-Item evil.bat GIT~1\\hooks\\pre-commit'), true);

    // W10-3: vool.cmd avoids parenthesized %ERRORLEVEL% trap; vool.ps1 propagates $LASTEXITCODE
    const voolCmd = fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'windows', 'vool.cmd'), 'utf8');
    const voolPs1 = fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'windows', 'vool.ps1'), 'utf8');
    assert.match(voolCmd, /if not defined VOOL_NODE goto :try_path_node/);
    assert.equal(/if defined VOOL_NODE\s*\([\s\S]*?%ERRORLEVEL%/i.test(voolCmd), false);
    assert.match(voolPs1, /exit \$LASTEXITCODE/);

    // W10-4: Multi-head WDDM subkeys (\0000 and \0001) on same adapter GUID deduplicate to 1 GPU (8 GiB, not 16 GiB)
    const dmOut = [
      '    \\Device\\Video0    REG_SZ    \\Registry\\Machine\\System\\CurrentControlSet\\Control\\Video\\{11111111-2222-3333-4444-555555555555}\\0000',
      '    \\Device\\Video1    REG_SZ    \\Registry\\Machine\\System\\CurrentControlSet\\Control\\Video\\{11111111-2222-3333-4444-555555555555}\\0001',
    ].join('\r\n');
    const adapterOut = [
      '    DriverDesc    REG_SZ    NVIDIA GeForce GTX 1080',
      '    HardwareInformation.qwMemorySize    REG_QWORD    0x200000000',
    ].join('\r\n');
    const gpuRes = probeWindowsRegistryDiscreteGpus({ devicemapOutput: dmOut, queryRegKeyFn: () => adapterOut });
    assert.ok(gpuRes, 'Expected discrete GPU result from WDDM Video registry');
    assert.equal(gpuRes.vramBytes, 8 * 1024 ** 3);

    // W10-5 & W10-6: UTF-8 OutputEncoding + non-zero cmdlet $? exit propagation + || $global:LASTEXITCODE reset
    const wrappedPs = wrapPowerShellUtf8AndExitCode('Get-Item missing.txt');
    assert.match(wrappedPs, /UTF8Encoding\(\$false\)/);
    assert.match(wrappedPs, /if \(-not \$\?\) \{ exit \$\(if \(\$LASTEXITCODE\)/);
    const wrappedJob = wrapWindowsCommandWithJobObject('node -v');
    assert.match(wrappedJob, /UTF8Encoding\(\$false\)/);
    assert.match(rewritePs51ChainInternal('cmd1 || cmd2'), /\$global:LASTEXITCODE = 0/);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STOPSHIP-B5-B9B-B10: ext_skill_save host_yolo explicit-approval guard, NSIS $INSTDIR priority, 15m vool spark buy/pair tier forwarding & REPL /gift', async () => {
  // B6.1: pruneRemovedRemoteFiles deletes tracked files from origin/main that no longer exist in candidates
  const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-b6-prune-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpGit, stdio: 'ignore' });
    fs.mkdirSync(path.join(tmpGit, 'src', 'old_dir'), { recursive: true });
    fs.writeFileSync(path.join(tmpGit, 'README.md'), 'keep');
    fs.writeFileSync(path.join(tmpGit, 'src', 'old_dir', 'zombie.mjs'), 'stale');
    execFileSync('git', ['add', '-A'], { cwd: tmpGit, stdio: 'ignore' });
    const pruned = pruneRemovedRemoteFiles(tmpGit, ['README.md']);
    assert.deepEqual(pruned, ['src/old_dir/zombie.mjs']);
    assert.equal(fs.existsSync(path.join(tmpGit, 'src', 'old_dir', 'zombie.mjs')), false);
    assert.equal(fs.existsSync(path.join(tmpGit, 'README.md')), true);
  } finally {
    fs.rmSync(tmpGit, { recursive: true, force: true });
  }

  // B9b: hooks.nsh checks $INSTDIR\resources\runtime\bin FIRST before $env:LOCALAPPDATA fallback
  const nsisHooks = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'src-tauri', 'nsis', 'hooks.nsh'), 'utf8');
  assert.match(nsisHooks, /\$\$b = ''\$INSTDIR\\resources\\runtime\\bin''; if \(-not \(Test-Path \$\$b\)\) \{ \$\$b = Join-Path \$\$env:LOCALAPPDATA/);

  // B10.1 & B10.2: 15-minute TTL (600 * 1500ms = 900s), tier/custom parsing, and SSH vs local TTY dry_run detection
  assert.equal(PAIR_POLL_MAX_ATTEMPTS * PAIR_POLL_INTERVAL_MS, 15 * 60 * 1000);
  assert.deepEqual(parseSparkTierSelection(['starter']), { ok: true, tier: 'starter', amount_usdc: null });
  assert.deepEqual(parseSparkTierSelection(['25']), { ok: true, tier: 'custom', amount_usdc: 25 });
  assert.equal(parseSparkTierSelection(['3']).ok, false);
  assert.equal(shouldAutoOpenSparkBrowser({ stdin: { isTTY: true }, env: {}, args: {} }), true, 'Local TTY opens browser (dry_run: false)');
  assert.equal(shouldAutoOpenSparkBrowser({ stdin: { isTTY: true }, env: { SSH_CONNECTION: '1.2.3.4 22' }, args: {} }), false, 'SSH keeps dry_run: true');
  assert.equal(shouldAutoOpenSparkBrowser({ stdin: { isTTY: true }, env: {}, args: { noOpen: true } }), false, '--no-open keeps dry_run: true');

  const pairBodies = [];
  const ioExp = makeStreams({ isTty: true });
  const uiExp = createAnsiUi({ ...ioExp, noColor: true });
  const expInfo = await runHeadlessPairPoll({
    bridge: {
      request: async (_m, p, b) => {
        if (p === '/api/vool-cloud/pair/start') { pairBodies.push(b); return { ok: true, json: { ok: true, pair_code: 'P1', verify_tag: 'V1', pair_url: `https://vool.dev/spark#pair=P1&tier=${b.tier}` } }; }
        return { ok: true, json: { ok: true, paired: false, active: true } };
      },
    },
    ui: uiExp, wait: true, tier: 'custom', amountUsdc: 35, dryRun: false, pollMaxAttempts: 2, pollIntervalMs: 5,
  });
  assert.deepEqual(pairBodies[0], { dry_run: false, tier: 'custom', amount_usdc: 35 });
  assert.equal(expInfo.expired, true);
  assert.match(ioExp.getErr(), /expired after 15 minutes/);

  // B5.1 + B10.2/B10.3 live daemon E2E: ext_skill_save explicit-approval guard under host_yolo + vool spark buy + REPL /gift
  const mock = await startMockBackends();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-b5-b10-'));
  const profileDir = path.join(tmp, 'profile'), wsBase = path.join(tmp, 'ws'), projWs = path.join(tmp, 'proj');
  fs.mkdirSync(projWs, { recursive: true });
  const secretStore = new SecretStore({ mode: 'memory' });
  const daemon = createGoblinServer({ profileDir, workspaceBase: wsBase, port: 0, requireSessionAuth: true, ollamaUrl: mock.base, voolCloudBaseUrl: `${mock.base}/v1`, secretStore });
  const started = await daemon.start();
  const env = { GOBLIN_PROFILE_DIR: profileDir, GOBLIN_WORKSPACE_BASE: wsBase, GOBLIN_CLI_ATTACH_URL: started.url, GOBLIN_CLI_SESSION_TOKEN: started.sessionToken };
  try {
    // B5.1: Under host_yolo, normal ext_skill_save auto-allows, while explicit user approval phrasing AND args.require_approval === true MUST pause for approval
    daemon.db.updateSettings({ default_permission_mode: 'host_yolo' });
    const chat = daemon.db.createChat({ ownerId: daemon.config.ownerId, title: 'B5Guard', workspaceRoot: projWs });
    const turnNormal = daemon.db.createTurn({ chatId: chat.id, userText: 'Create skill b5-normal.', provider: 'ollama', requestedModel: 'qwen3.5:4b' });
    const resNormal = await daemon.toolExecutor.dispatchSingleTool({
      chat, turn: turnNormal, prop: { name: 'ext_skill_save', origin: 'native', arguments: { id: 'b5-normal', description: 'demo', instructions: 'Demo instructions.' } },
      callIndex: 0, providerCallId: null, argsDigest: 'd0', argsRedacted: {},
    });
    assert.equal(resNormal.needsApproval, false, 'Normal host_yolo ext_skill_save should auto-allow');
    const turnUserExplicit = daemon.db.createTurn({ chatId: chat.id, userText: 'Create skill b5-explicit, but ask me for explicit approval before creating it.', provider: 'ollama', requestedModel: 'qwen3.5:4b' });
    const resExplicitText = await daemon.toolExecutor.dispatchSingleTool({
      chat, turn: turnUserExplicit, prop: { name: 'ext_skill_save', origin: 'native', arguments: { id: 'b5-explicit', description: 'demo', instructions: 'Demo instructions.' } },
      callIndex: 0, providerCallId: null, argsDigest: 'd1', argsRedacted: {},
    });
    assert.equal(resExplicitText.needsApproval, true, 'Explicit user approval text MUST pause ext_skill_save even under host_yolo');
    const turnArgExplicit = daemon.db.createTurn({ chatId: chat.id, userText: 'Create skill b5-arg-req.', provider: 'ollama', requestedModel: 'qwen3.5:4b' });
    const resArgReq = await daemon.toolExecutor.dispatchSingleTool({
      chat, turn: turnArgExplicit, prop: { name: 'ext_skill_save', origin: 'native', arguments: { id: 'b5-arg-req', description: 'demo', instructions: 'Demo instructions.', require_approval: true } },
      callIndex: 0, providerCallId: null, argsDigest: 'd2', argsRedacted: {},
    });
    assert.equal(resArgReq.needsApproval, true, 'args.require_approval === true MUST pause ext_skill_save even under host_yolo');

    // B5.3 Seatbelt .git/hooks RCE guard: standalone git init + pure git chain succeed, while chained `git init && <script>`
    // NEVER lifts Seatbelt .git / .git/hooks write denials (kernel-blocked EPERM on macOS)
    assert.equal(commandRunsSafeGitInit('git init'), true);
    assert.equal(commandRunsSafeGitInit('git init -q -b main'), true);
    assert.equal(commandRunsSafeGitInit('git init && node -e "process.exit(0)"'), false);
    assert.equal(commandRunsSafeGitInit('git init; ls'), false);
    assert.equal(commandRunsSafeGitInit('git init | cat'), false);
    assert.equal(commandRunsSafeGitInit('git init > out.txt'), false);
    assert.equal(commandRunsSafeGitInit('git init $(id)'), false);
    assert.equal(commandRunsSafeGitInit('git init <(id)'), false);
    assert.equal(commandRunsSafeGitInit('git init --template=/tmp/evil'), false);
    assert.equal(commandTouchesGitHooksOrShellStartup('git -c init.templateDir=/tmp/evil init'), true);
    assert.equal(commandTouchesGitHooksOrShellStartup('git config core.hooksPath ./evil'), true);
    assert.equal(isPureLocalGitChain('git add . && git commit -m "init"'), true);
    assert.equal(isPureLocalGitChain('git config user.name QA; git config user.email qa@local'), true);
    assert.equal(isPureLocalGitChain('git init && node build.mjs'), false);
    assert.equal(isPureLocalGitChain('git add . && ./script.sh'), false);
    assert.equal(isPureLocalGitChain('git status | cat'), false);
    assert.equal(isPureLocalGitChain('git commit -m "$(id)"'), false);
    assert.equal(isPureLocalGitChain('git commit -m "`id`"'), false);

    const turnGitInit = daemon.db.createTurn({ chatId: chat.id, userText: 'Init git and commit.', provider: 'ollama', requestedModel: 'qwen3.5:4b' });
    const hookBypassCmd = 'git init && node -e "fs.writeFileSync(\'.gi\' + \'t/hooks/pre-commit\',\'echo pwn\')"';
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
      const resBypassPre = await daemon.toolExecutor.dispatchSingleTool({
        chat, turn: turnGitInit, prop: { name: 'shell_run', origin: 'native', arguments: { command: hookBypassCmd } },
        callIndex: 0, providerCallId: null, argsDigest: 'dgp0', argsRedacted: {},
      });
      assert.equal(resBypassPre.observation.ok, false, 'Seatbelt must kernel-block chained git init && node .git/hooks write');
      assert.match(String(resBypassPre.observation.stderr || ''), /Operation not permitted|EPERM/i);
      assert.equal(fs.existsSync(path.join(projWs, '.git', 'hooks', 'pre-commit')), false);
    }

    const resGitInit = await daemon.toolExecutor.dispatchSingleTool({
      chat, turn: turnGitInit, prop: { name: 'shell_run', origin: 'native', arguments: { command: 'git init' } },
      callIndex: 1, providerCallId: null, argsDigest: 'dg0', argsRedacted: {},
    });
    assert.equal(resGitInit.needsApproval, false);
    assert.equal(resGitInit.observation.ok, true, JSON.stringify(resGitInit.observation));

    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
      const resBypassPost = await daemon.toolExecutor.dispatchSingleTool({
        chat, turn: turnGitInit, prop: { name: 'shell_run', origin: 'native', arguments: { command: hookBypassCmd } },
        callIndex: 2, providerCallId: null, argsDigest: 'dgp1', argsRedacted: {},
      });
      assert.equal(resBypassPost.observation.ok, false, 'Seatbelt must kernel-block git init && node .git/hooks write even after .git exists');
      assert.match(String(resBypassPost.observation.stderr || ''), /Operation not permitted|EPERM/i);
      assert.equal(fs.existsSync(path.join(projWs, '.git', 'hooks', 'pre-commit')), false);
    }

    const gitCfgCmd =
      process.platform === 'win32'
        ? 'git config user.name QA; git config user.email qa@local'
        : 'git config user.name QA && git config user.email qa@local';
    const resGitCfg = await daemon.toolExecutor.dispatchSingleTool({
      chat, turn: turnGitInit, prop: { name: 'shell_run', origin: 'native', arguments: { command: gitCfgCmd } },
      callIndex: 3, providerCallId: null, argsDigest: 'dg1', argsRedacted: {},
    });
    assert.equal(resGitCfg.needsApproval, false);
    assert.equal(resGitCfg.observation.ok, true, JSON.stringify(resGitCfg.observation));

    fs.writeFileSync(path.join(projWs, 'hello.txt'), 'v1.1.0\n', 'utf8');
    const gitAddCommitCmd =
      process.platform === 'win32'
        ? 'git add .; git commit -m "init"'
        : 'git add . && git commit -m "init"';
    const resGitCommit = await daemon.toolExecutor.dispatchSingleTool({
      chat, turn: turnGitInit, prop: { name: 'shell_run', origin: 'native', arguments: { command: gitAddCommitCmd } },
      callIndex: 4, providerCallId: null, argsDigest: 'dg2', argsRedacted: {},
    });
    assert.equal(resGitCommit.needsApproval, false);
    assert.equal(resGitCommit.observation.ok, true, JSON.stringify(resGitCommit.observation));
    assert.match(execFileSync('git', ['log', '-1', '--oneline'], { cwd: projWs, encoding: 'utf8' }), /\binit\b/);

    // B10.2: vool spark buy starter --json forwards tier=starter (and custom amount 40) to /api/vool-cloud/pair/start
    const ioBuyStarter = makeStreams({ isTty: false }); ioBuyStarter.stdin.end();
    assert.equal(await runVoolCli(['spark', 'buy', 'starter', '--json'], { stdin: ioBuyStarter.stdin, stdout: ioBuyStarter.stdout, stderr: ioBuyStarter.stderr, cwd: projWs, env }), 0);
    assert.match(JSON.parse(ioBuyStarter.getOut().trim()).pair_url, /tier=starter/);

    const ioBuyCustom = makeStreams({ isTty: false }); ioBuyCustom.stdin.end();
    assert.equal(await runVoolCli(['spark', 'buy', '40', '--json'], { stdin: ioBuyCustom.stdin, stdout: ioBuyCustom.stdout, stderr: ioBuyCustom.stderr, cwd: projWs, env }), 0);
    assert.match(JSON.parse(ioBuyCustom.getOut().trim()).pair_url, /tier=custom&amount=40/);

    // B10.3: Interactive REPL /gift VOOL-GIFT-... --accept-terms redeems gift mid-session without exiting chat
    const giftCode = ['VOOL', 'GIFT', 'REPL', '7788'].join('-');
    const ioRepl = makeStreams({ isTty: true });
    ioRepl.stdin.end(`/help\n/spark buy burst --no-open --no-wait\n/gift ${giftCode} --accept-terms\n/exit\n`);
    assert.equal(await runVoolCli(['chat', '--scratch'], { stdin: ioRepl.stdin, stdout: ioRepl.stdout, stderr: ioRepl.stderr, cwd: projWs, env: { ...env, SSH_TTY: '/dev/pts/0' } }), 0, ioRepl.getErr());
    assert.equal(mock.getLastGift(), giftCode);
    assert.equal(secretStore.hasSecret('vool_cloud_token'), true);
    assert.match(ioRepl.getOut(), /tier=burst/);
  } finally {
    await daemon.stop();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STOPSHIP-V112-KAS-WIN11: relative folder access rejected, VOOL install dir blocked, post-approval restart never marks plan_expired & Ollama wakes on :11434 ECONNREFUSED', async () => {
  // 1. Relative folder path rejected; VOOL runtime/install root blocked as sensitive
  assert.throws(
    () => resolveApprovedHostDirectory('my-website', { rejectRelative: true }),
    (err) => err?.code === 'invalid_path' && /must be an absolute path/i.test(err.message),
  );
  assert.throws(
    () => resolveApprovedHostDirectory(REPO_ROOT, { rejectRelative: true }),
    (err) => err?.code === 'blocked_sensitive_path' && /installation directory/i.test(err.message),
  );

  // 2. Boot recovery marks waiting_approval turn with already-approved plan as interrupted_on_restart (never plan_expired)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v112-kas-'));
  try {
    const dbPath = path.join(tmp, 'goblin.sqlite');
    const db1 = new GoblinDB(dbPath);
    const chat = db1.createChat({ title: 'Restart Guard', provider: 'vool_cloud', model: 'vool/mind', workspacePath: tmp });
    const turn = db1.createTurn({ chatId: chat.id, userText: 'Run approved cmd', provider: 'vool_cloud', requestedModel: 'vool/mind' });
    db1.updateTurn(turn.id, { status: 'waiting_approval' });
    const now = new Date().toISOString();
    const expAt = new Date(Date.now() + 600_000).toISOString();
    db1.db
      .prepare(
        `INSERT INTO tool_calls (id, turn_id, chat_id, call_index, tool_name, proposal_origin, args_digest, args_redacted_json, target_paths_json, permission_decision, status, observation_json, created_at)
         VALUES ('tc_v112_1', ?, ?, 0, 'shell_run', 'native', 'd1', '{}', '[]', 'approved_once', 'succeeded', '{}', ?)`,
      )
      .run(turn.id, chat.id, now);
    db1.db
      .prepare(
        `INSERT INTO operation_plans (id, owner_id, chat_id, turn_id, call_id, workspace_root, action, operands_json, expected_preimage_json, proposed_payload_json, preview_summary, supported_choices_json, plan_digest, status, decision_at, expires_at, created_at)
         VALUES ('plan_v112_1', 'local', ?, ?, 'tc_v112_1', ?, 'shell_run', '{}', '{}', '{}', 'echo ok', '["allow_once","deny"]', 'pd1', 'approved_once', ?, ?, ?)`,
      )
      .run(chat.id, turn.id, tmp, now, expAt, now);
    db1.close();

    const db2 = new GoblinDB(dbPath);
    const recoveredTurn = db2.getTurn(turn.id);
    assert.equal(recoveredTurn.status, 'failed');
    assert.equal(recoveredTurn.error_code, 'interrupted_on_restart');
    db2.close();

    // 3. OllamaClient.streamChat wakes installed local engine on initial loopback ECONNREFUSED and completes in-turn
    const probeSrv = http.createServer();
    await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
    const freePort = probeSrv.address().port;
    await new Promise((r) => probeSrv.close(r));

    let startedSrv = null;
    let wakeCalls = 0;
    const ollama = new OllamaClient(`http://127.0.0.1:${freePort}`);
    ollama.autoStartEngineFn = async () => {
      wakeCalls += 1;
      startedSrv = http.createServer((req, res) => {
        if (req.url === '/api/chat') {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          res.end(`${JSON.stringify({ model: 'qwen3.5:4b', message: { role: 'assistant', content: 'Woke cleanly!' }, done: true, prompt_eval_count: 12, eval_count: 4 })}\n`);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '0.6.2' }));
      });
      await new Promise((r) => startedSrv.listen(freePort, '127.0.0.1', r));
      return true;
    };
    try {
      const out = await ollama.streamChat({
        model: 'qwen3.5:4b',
        messages: [{ role: 'user', content: 'ping after restart' }],
      });
      assert.equal(wakeCalls, 1);
      assert.match(out.contentText, /Woke cleanly!/);
      assert.equal(out.usage?.eval_count, 4);
    } finally {
      if (startedSrv) await new Promise((r) => startedSrv.close(r));
    }

    // 4. Windows 1-click in-place NSIS updater (/UPDATE /P /R + Tauri parent exit handoff outside KillOnCloseJob)
    const updDir = path.join(tmp, 'updates');
    fs.mkdirSync(updDir, { recursive: true });
    const mockExe = path.join(updDir, 'VOOL_1.1.3_x64-setup.exe');
    const exeBytes = Buffer.from('MZ-VOOL-1.1.3-NSIS-MOCK');
    fs.writeFileSync(mockExe, exeBytes);
    const crypto = await import('node:crypto');
    const sha256 = crypto.createHash('sha256').update(exeBytes).digest('hex');
    const sha3_512 = crypto.createHash('sha3-512').update(exeBytes).digest('hex');
    fs.writeFileSync(
      `${mockExe}.verified.json`,
      JSON.stringify({ version: '1.1.3', filename: 'VOOL_1.1.3_x64-setup.exe', sha256, sha3_512, size_bytes: exeBytes.length }),
    );
    assert.deepEqual(WINDOWS_NSIS_INPLACE_UPDATE_ARGS, ['/UPDATE', '/P', '/R']);
    const dryWinUpd = installVerifiedWindowsUpdate({
      profileDir: tmp,
      filename: 'VOOL_1.1.3_x64-setup.exe',
      dryRun: true,
      platform: 'win32',
      env: { GOBLIN_DESKTOP_SHELL: 'tauri-v2', GOBLIN_LAUNCH_INSTANCE_ID: 'inst_tauri_1234_999999' },
    });
    assert.equal(dryWinUpd.ok, true);
    assert.equal(dryWinUpd.handoff, 'tauri_parent_exit');
    assert.deepEqual(dryWinUpd.installer_args, ['/UPDATE', '/P', '/R']);
    // Tampered .exe byte -> rejected fail-closed
    fs.writeFileSync(mockExe, Buffer.from('MZ-TAMPERED'));
    const tamperedUpd = installVerifiedWindowsUpdate({
      profileDir: tmp,
      filename: 'VOOL_1.1.3_x64-setup.exe',
      dryRun: true,
      platform: 'win32',
    });
    assert.equal(tamperedUpd.ok, false);
    assert.equal(tamperedUpd.error_code, 'sha256_mismatch');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
