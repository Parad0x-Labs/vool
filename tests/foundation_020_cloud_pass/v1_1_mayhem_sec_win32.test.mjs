import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import { extractArchiveStructuredAsync } from '../../src/archive_worker.mjs';
import { ingestAttachmentAsync } from '../../src/attachments.mjs';
import { AuthorityManager } from '../../src/authority.mjs';
import { GoblinDB } from '../../src/db.mjs';
import { buildZipBuffer, compileWorkspaceArchiveBuffer, readZipEntries } from '../../src/doc_formats.mjs';
import { computeHardwareEnvelope } from '../../src/local/compute_envelope.mjs';
import { buildLegacyTierCompat, resolveLocalGear } from '../../src/local/gear_catalog.mjs';
import {
  computeEffectiveWindowsSafeCommitBytes,
  estimateRequiredCommitBytes,
  resolveZeroSpillLocalNumCtx,
} from '../../src/local/kv_slot_budget.mjs';
import { OllamaClient } from '../../src/ollama.mjs';
import { escapeSbplPath, escapeSeatbeltString } from '../../src/plugin_confinement.mjs';
import { ACTION_PIN_SECRET_KEY, SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import {
  buildSeatbeltProfile,
  executeApprovedShellCommand,
  inspectShellCommand,
  rewritePowerShell51AndChain,
  wrapWindowsCommandWithJobObject,
} from '../../src/shell.mjs';
import {
  checkForSignedUpdate,
  installVerifiedMacOsUpdate,
  resolveEffectiveAppVersion,
  signUpdateManifest,
} from '../../src/updater.mjs';
import { RecoveryVault } from '../../src/vault.mjs';
import {
  extractMentionedDomains,
  fetchJsonSafe,
  isPrivateOrReservedIp,
  MAX_WEB_SEARCH_QUERY_CHARS,
  webSearch,
} from '../../src/web.mjs';
import {
  isProtectedGitOrShellConfigPath,
  PROTECTED_SHELL_STARTUP_BASENAMES,
  resolveApprovedHostDirectory,
  resolveConfinedPath,
  sha256Buffer,
} from '../../src/workspace.mjs';
import {
  buildZeroPiiRustFlags,
  resolveReleaseDesktopBinaryPath,
  scanBinaryForPiiPaths,
} from '../../desktop/scripts/build_tauri_zero_pii.mjs';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

test('MAYHEM-2A-1: Seatbelt, confinement, UNC/drive/trailing-dot, IPv6 SSRF, O(N) domains & Win32 PS5.1/JobObject', async () => {
  const savedUnauthEnv = process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  delete process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  assert.equal(process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK, undefined);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-2a-sec-'));
  try {
    const ws = path.join(tmp, 'ws'), fakeHome = path.join(tmp, 'home'), rawBind = path.join(tmp, 'bind-target');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(rawBind, { recursive: true });
    const bindDir = fs.realpathSync.native(rawBind);

    assert.throws(() => escapeSeatbeltString('/tmp/bad\nline'));
    assert.throws(() => escapeSbplPath('/tmp/bad\rline'));
    assert.throws(() => escapeSbplPath('/tmp/bad\0nul'));
    const sb = buildSeatbeltProfile({ workspaceRoot: ws, homeDir: fakeHome });
    assert.equal(sb.includes('(subpath "/dev")'), false);
    assert.ok(sb.includes('(literal "/dev/null")') && sb.includes('(literal "/dev/dtracehelper")'));
    const allowWsIdx = sb.indexOf('(allow file-write*');
    assert.ok(allowWsIdx > 0 && sb.indexOf(`${path.basename(ws)}/.git")`) > allowWsIdx);
    assert.ok(sb.indexOf(`${path.basename(ws)}/.vscode")`) > allowWsIdx && sb.indexOf('.zshrc")') > allowWsIdx);

    for (const b of ['Microsoft.PowerShell_profile.ps1', 'profile.ps1', 'config.fish', '.zlogout', '.bash_logout', '.gitconfig', '.gitmodules', '.vscode/tasks.json']) {
      assert.ok(PROTECTED_SHELL_STARTUP_BASENAMES.has(b));
      assert.equal(isProtectedGitOrShellConfigPath(b), true);
    }
    const hookInspect = inspectShellCommand({ command: 'echo pwn > .git/hooks/pre-commit', workspaceRoot: ws });
    assert.equal(hookInspect.requiresExplicitApproval, true);

    const db = new GoblinDB(path.join(tmp, 'auth.sqlite'));
    const vault = new RecoveryVault({ db, vaultDir: path.join(tmp, 'vault') });
    const auth = new AuthorityManager({ db, vault, profileDir: path.join(tmp, 'prof'), workspaceBase: path.join(tmp, 'wsbase') });
    const chat = db.createChat({ ownerId: 'owner_local', title: 'Auth', toolsEnabled: true, workspaceRoot: ws });
    const turn = db.createTurn({ chatId: chat.id, userText: 'bind', requestedModel: 'm' });
    const bindPlan = auth.createOperationPlan({
      ownerId: 'owner_local', chatId: chat.id, turnId: turn.id, callId: 'c1', workspaceRoot: ws,
      action: 'workspace_bind', operands: [], expectedPreimage: {},
      proposedPayload: { target_path: bindDir, previous_workspace_root: ws }, previewSummary: 'bind',
    });
    auth.executeApprovedPlan({ plan: bindPlan.plan, decision: 'allow_once', grantWorkspaceEdits: true });
    assert.equal(auth.getActiveChatShellGrant({ ownerId: 'owner_local', chatId: chat.id, executionScope: 'workspace_sandbox', commandBin: '*' }), null);

    fs.writeFileSync(path.join(bindDir, 'note.txt'), 'v1', 'utf8');
    const owPlan = auth.createOperationPlan({
      ownerId: 'owner_local', chatId: chat.id, turnId: turn.id, callId: 'c2', workspaceRoot: bindDir,
      action: 'fs_overwrite', operands: [{ relative_path: 'note.txt' }],
      expectedPreimage: { sha256: sha256Buffer(Buffer.from('v1')) },
      proposedContentSha256: sha256Buffer(Buffer.from('v2')),
      proposedPayload: { relative_path: 'note.txt', new_content: 'v2' }, previewSummary: 'ow',
    });
    auth.executeApprovedPlan({ plan: owPlan.plan, decision: 'allow_workspace' });
    const activeGrant = auth.getActiveWorkspaceGrant({ ownerId: 'owner_local', chatId: chat.id, workspaceRoot: bindDir });
    assert.equal(activeGrant.mode, 'trust_workspace');
    assert.ok(activeGrant.allowed_actions.includes('fs_overwrite'));

    const macAppDataProf = path.join(fakeHome, 'Library', 'Application Support', 'VOOL-Goblin', 'profile');
    fs.mkdirSync(macAppDataProf, { recursive: true });
    assert.throws(() => resolveApprovedHostDirectory(macAppDataProf, { env: { HOME: fakeHome }, platform: 'darwin' }), (e) => e?.code === 'blocked_sensitive_path');
    assert.throws(() => resolveConfinedPath(ws, '\\\\192.168.1.5\\share\\x.txt'), (e) => e?.code === 'path_outside_workspace');
    assert.throws(() => resolveConfinedPath(ws, 'D:\\outside\\secret.txt'), (e) => e?.code === 'path_outside_workspace');
    assert.throws(() => resolveConfinedPath(ws, '.git./config'), (e) => e?.code === 'invalid_path_segment');
    assert.throws(() => resolveConfinedPath(ws, 'tasks.json.'), (e) => e?.code === 'invalid_path_segment');

    for (const ip of ['64:ff9b::7f00:1', '64:ff9b:1::ac10:1', '2002:7f00:0001::1', '2001:0000:4136:e378:8000:63bf:3fff:fdd2', '::127.0.0.1', 'fec0::1', '::ffff:169.254.169.254']) {
      assert.equal(isPrivateOrReservedIp(ip), true);
    }
    assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);
    assert.throws(() => db.updateSettings({ web_search_endpoint: 'http://127.0.0.1:9999/search' }));
    assert.throws(() => db.updateSettings({ web_search_endpoint: 'http://[64:ff9b::7f00:1]/search' }));
    await assert.rejects(() => fetchJsonSafe('http://127.0.0.1:9999/secret.json'), (e) => e?.code === 'ssrf_blocked');

    let capturedSearchUrl = '';
    await webSearch({
      query: `site:docs.python.org ${'q'.repeat(2400)}`, adapter: 'public_default',
      fetchImpl: async (u) => { capturedSearchUrl = String(u); return new Response('', { status: 200 }); },
    });
    assert.ok(decodeURIComponent(capturedSearchUrl.split('q=')[1] || '').length <= MAX_WEB_SEARCH_QUERY_CHARS);
    const t0 = performance.now();
    assert.deepEqual(extractMentionedDomains(`${'a.'.repeat(25_000)}!`), []);
    assert.ok(performance.now() - t0 < 80);

    // MED-13 (BPW-05) & HIGH-23: PowerShell 5.1 rewrites + Win32 Job Object + post-exit pipe-drain grace timer
    assert.ok(rewritePowerShell51AndChain('Set-Location "C:\\My Project\\" && dir').startsWith('Set-Location "C:\\My Project\\"; if (-not $?)'));
    const pairedInner = rewritePowerShell51AndChain('node -e "console.log(\\"hi && bye\\")" && dir');
    assert.ok(pairedInner.includes('`"hi && bye`"') && pairedInner.endsWith('; dir'));
    assert.ok(!rewritePowerShell51AndChain('(cmd1 && cmd2) || echo fallback').includes('&&'));
    assert.ok(!rewritePowerShell51AndChain('& { stepA && stepB }').includes('&&'));
    assert.ok(rewritePowerShell51AndChain("'C:\\Tools\\node.exe' -v").startsWith("& 'C:\\Tools\\node.exe'"));
    assert.ok(rewritePowerShell51AndChain('"C:/Tools/node.exe" -v').startsWith('& "C:/Tools/node.exe"'));
    assert.ok(wrapWindowsCommandWithJobObject('Write-Output ok').includes('0x2000'));

    const drainStart = performance.now();
    const drainRes = await executeApprovedShellCommand({
      command: 'echo orphan', cwdCanonical: ws, workspaceRoot: ws, executionScope: 'host_unconfined', platform: 'win32',
      spawnImpl: () => {
        const fake = new EventEmitter();
        fake.pid = 4242; fake.stdin = new PassThrough(); fake.stdout = new PassThrough(); fake.stderr = new PassThrough();
        setTimeout(() => { fake.stdout.write('drained-ok\n'); fake.emit('exit', 0, null); }, 20);
        return fake;
      },
    });
    assert.equal(drainRes.ok, true);
    assert.equal(drainRes.stdout.trim(), 'drained-ok');
    assert.ok(performance.now() - drainStart < 1500);
    db.close();
  } finally {
    if (savedUnauthEnv !== undefined) process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK = savedUnauthEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MAYHEM-2A-2: Action PIN 5-fail lockout & fail-closed 503, DPAPI/vault crash safety, pairing & server routes', async () => {
  const savedUnauthEnv = process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  delete process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-2a-pin-'));
  let srv = null;
  try {
    const vDbPath = path.join(tmp, 'vault-reconcile.sqlite'), rawVws = path.join(tmp, 'vws');
    fs.mkdirSync(rawVws, { recursive: true });
    const vWs = fs.realpathSync.native(rawVws), vDb = new GoblinDB(vDbPath);
    fs.writeFileSync(path.join(vWs, 'secret_doc.txt'), 'locked-bytes', 'utf8');
    const lockedVault = new RecoveryVault({
      db: vDb, vaultDir: path.join(tmp, 'vvault'),
      unlinkImpl: (fullPath) => { const err = new Error(`EBUSY: '${fullPath}'`); err.code = 'EBUSY'; throw err; },
    });
    assert.throws(
      () => lockedVault.deleteFile({
        ownerId: 'owner_local', chatId: 'c1', turnId: 't1', planId: null,
        workspaceRoot: vWs, relativePath: 'secret_doc.txt', expectedSha256: sha256Buffer(Buffer.from('locked-bytes')),
      }),
      (err) => err?.code === 'EBUSY' && !err.message.includes(vWs) && err.message.includes('secret_doc.txt'),
    );
    const ghostBin = path.join(tmp, 'vvault', 'del_crash1.bin');
    fs.writeFileSync(ghostBin, 'after-unlink', 'utf8');
    vDb.db.prepare(
      `INSERT INTO deleted_files (id, owner_id, chat_id, turn_id, workspace_root, canonical_path, relative_path, size_bytes, sha256, vault_file, status, deleted_at)
       VALUES ('del_crash1', 'owner_local', 'c1', 't1', ?, ?, 'gone.txt', 12, ?, ?, 'pending_unlink', '2026-12-29T00:00:00Z')`,
    ).run(vWs, path.join(vWs, 'gone.txt'), sha256Buffer(Buffer.from('after-unlink')), ghostBin);
    vDb.close();
    const vDbReopened = new GoblinDB(vDbPath);
    assert.equal(vDbReopened.db.prepare("SELECT status FROM deleted_files WHERE id = 'del_crash1'").get()?.status, 'deleted');
    vDbReopened.close();

    const corruptProf = path.join(tmp, 'corrupt-prof');
    fs.mkdirSync(corruptProf, { recursive: true });
    fs.writeFileSync(path.join(corruptProf, '.secrets.json'), '{corrupt-json', 'utf8');
    const fileSecrets = new SecretStore({ mode: 'file', profileDir: corruptProf });
    assert.throws(() => fileSecrets.setSecret('exa_api_key', 'exa_live_1234567890'), (e) => e?.code === 'secret_vault_read_failed');

    const sessionToken = crypto.randomBytes(32).toString('hex');
    const memSecrets = new SecretStore({ mode: 'memory' });
    memSecrets.setSecret('ext:custom-skill:API_TOKEN', 'super_secret_ext_tok_987654');
    memSecrets.warmKnownSecrets();
    assert.equal(memSecrets.redactText('leak: super_secret_ext_tok_987654'), 'leak: [REDACTED_SECRET]');
    memSecrets.setSecret('vool_cloud_token', 'vool_cp_s1_livetoken123456');
    memSecrets.setSecret('vool_cloud_token_backup_ring', JSON.stringify([{ token: 'vool_cp_prev_1' }]));

    srv = createGoblinServer({
      port: 0, profileDir: path.join(tmp, 'srv-prof'), workspaceBase: path.join(tmp, 'srv-ws'),
      secretStore: memSecrets, sessionToken, openUrlDryRun: true, freeDiskBytesOverride: 512 * MiB,
      hardwareAdviceOverride: { platform: 'win32', arch: 'x64', totalRamBytes: 8 * GiB, gpuVramBytes: 8 * GiB },
      voolCloudFetchImpl: async (u) => String(u).endsWith('/v1/pair/start')
        ? new Response(JSON.stringify({ ok: true, pair_code: 'ABCD-1234', pair_secret: 'sec', verify_tag: '7788', expires_at: '2026-12-30T00:00:00Z' }), { status: 200 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    const { port } = await srv.start();
    const base = `http://127.0.0.1:${port}`, hdrs = { 'Content-Type': 'application/json', 'X-Goblin-Session': sessionToken };

    assert.equal((await fetch(`${base}/api/settings`)).status, 401);
    const pairRes = await (await fetch(`${base}/api/vool-cloud/pair/start`, { method: 'POST', headers: hdrs, body: '{}' })).json();
    assert.equal(pairRes.pair_url.includes('vtag='), false);
    await fetch(`${base}/api/vool-cloud/signout`, { method: 'POST', headers: hdrs, body: '{}' });
    assert.ok(memSecrets.getSecret('vool_cloud_token_backup_ring'));
    await fetch(`${base}/api/vool-cloud/signout`, { method: 'POST', headers: hdrs, body: JSON.stringify({ keep_backup_ring: false }) });
    assert.equal(memSecrets.getSecret('vool_cloud_token_backup_ring'), null);

    const chatId = (await (await fetch(`${base}/api/chats`, { method: 'POST', headers: hdrs, body: JSON.stringify({ tools_enabled: true }) })).json()).chat.id;
    const goodWs = path.join(tmp, 'good-ws');
    fs.mkdirSync(goodWs, { recursive: true });
    fs.writeFileSync(path.join(goodWs, 'page.html'), '<h1>Hi</h1>', 'utf8');
    assert.ok((await fetch(`${base}/api/chats/${chatId}/workspace`, { method: 'POST', headers: hdrs, body: JSON.stringify({ path: path.join(tmp, 'srv-prof') }) })).status >= 400);
    await fetch(`${base}/api/chats/${chatId}/workspace`, { method: 'POST', headers: hdrs, body: JSON.stringify({ path: goodWs }) });

    assert.equal((await fetch(`${base}/api/chats/${chatId}/workspace-html-preview?path=page.html`, { headers: { 'X-Goblin-Session': sessionToken, 'Sec-Fetch-Dest': 'document' } })).status, 403);
    const htmlIframe = await fetch(`${base}/api/chats/${chatId}/workspace-html-preview?path=page.html`, { headers: { 'X-Goblin-Session': sessionToken, 'Sec-Fetch-Dest': 'iframe' } });
    assert.equal(htmlIframe.status, 200);
    const csp = htmlIframe.headers.get('content-security-policy') || '';
    assert.ok(csp.includes('sandbox allow-scripts') && csp.includes("form-action 'none'") && !csp.includes('allow-same-origin'));

    const waitTurn = srv.db.createTurn({ chatId, userText: 'wait', requestedModel: 'm' });
    srv.db.updateTurn(waitTurn.id, { status: 'waiting_approval' });
    await fetch(`${base}/api/chats/${chatId}`, { method: 'PATCH', headers: hdrs, body: JSON.stringify({ tools_enabled: false }) });
    assert.equal(srv.db.getTurn(waitTurn.id).status, 'cancelled');

    assert.equal((await fetch(`${base}/api/security/action-pin`, { method: 'POST', headers: hdrs, body: JSON.stringify({ new_pin: '4826' }) })).status, 200);
    for (let i = 1; i <= 4; i++) {
      assert.equal((await fetch(`${base}/api/vool-cloud/checkout/pay-keychain`, { method: 'POST', headers: hdrs, body: JSON.stringify({ action_pin: '0000' }) })).status, 403);
    }
    const fifth = await fetch(`${base}/api/vool-cloud/checkout/pay-keychain`, { method: 'POST', headers: hdrs, body: JSON.stringify({ action_pin: '0000' }) });
    assert.equal(fifth.status, 429);
    assert.ok((await fifth.json()).retry_after_seconds >= 290);
    srv.db.resetActionPinFailures();

    memSecrets.memoryMap.delete(ACTION_PIN_SECRET_KEY);
    for (const ep of ['/api/vool-cloud/checkout/pay-keychain', '/api/vool-cloud/checkout/pay-cli-wallet', '/api/security/action-pin']) {
      const r503 = await fetch(`${base}${ep}`, { method: 'POST', headers: hdrs, body: JSON.stringify({ action_pin: '4826', confirm_pay: true }) });
      assert.equal(r503.status, 503);
      assert.equal((await r503.json()).error_code, 'credential_store_locked_or_unavailable');
    }
    const lowDiskPull = await fetch(`${base}/api/ollama/pull`, { method: 'POST', headers: hdrs, body: JSON.stringify({ model: 'qwen3.5:4b' }) });
    assert.equal(lowDiskPull.status, 507);
  } finally {
    if (savedUnauthEnv !== undefined) process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK = savedUnauthEnv;
    if (srv) await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MAYHEM-2A-3: WDDM 8GB gear/escalate/MLX, warmModelSlot commit guard, ZIP/GZ safety & Zero-PII updater/build', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-2a-gear-'));
  let srv2 = null;
  try {
    const win16Ram8Gpu = computeHardwareEnvelope({
      platform: 'win32', arch: 'x64', totalRamBytes: 16 * GiB, nvidiaSmiOutput: 'NVIDIA GeForce RTX 4060, 8192, 6350, 8.9',
    });
    assert.equal(win16Ram8Gpu.gearId, 'low');
    const winGear = resolveLocalGear(win16Ram8Gpu);
    assert.equal(winGear.champion.tag, 'qwen3.5:4b');
    assert.ok(winGear.champion.hybrid_escalate_tokens <= Math.floor(winGear.champion.safe_num_ctx * 0.75));
    assert.equal(winGear.champion.mlx_hint.includes('MLX'), false);
    assert.equal(JSON.stringify(buildLegacyTierCompat(win16Ram8Gpu)).includes('MLX'), false);
    assert.equal(resolveLocalGear({ gearId: 'average', usableAcceleratorGib: 7.2 }).champion.hybrid_escalate_tokens, 6144);
    assert.ok(resolveZeroSpillLocalNumCtx({ nativeCtx: 131072, paramsB: 14, modelBytes: 0, memBudget: 24 * GiB, usableVramBytes: 15.5 * GiB }).effective < 32768);
    assert.ok(estimateRequiredCommitBytes('command-r:latest', null, { numCtx: 8192 }) > 18 * GiB);
    assert.equal(computeEffectiveWindowsSafeCommitBytes({ freeVirtualBytes: 16 * GiB, freePhysicalBytes: 0.5 * GiB, totalPhysicalBytes: 8 * GiB }), 2 * GiB);
    assert.equal(computeEffectiveWindowsSafeCommitBytes({ freeVirtualBytes: Math.round(4.75 * GiB), freePhysicalBytes: Math.round(1.4 * GiB), totalPhysicalBytes: 8 * GiB }), Math.round(2.9 * GiB));

    const tok = crypto.randomBytes(32).toString('hex');
    srv2 = createGoblinServer({
      port: 0, profileDir: path.join(tmp, 'p2'), workspaceBase: path.join(tmp, 'w2'),
      secretStore: new SecretStore({ mode: 'memory' }), sessionToken: tok, freeDiskBytesOverride: 80 * GiB,
      hardwareAdviceOverride: { platform: 'win32', arch: 'x64', totalRamBytes: 8 * GiB, gpuVramBytes: 8 * GiB },
    });
    const { port } = await srv2.start();
    const pullOversized = await fetch(`http://127.0.0.1:${port}/api/ollama/pull`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Goblin-Session': tok }, body: JSON.stringify({ model: 'qwen3.5:9b' }),
    });
    assert.equal(pullOversized.status, 409);

    const client = new OllamaClient('http://127.0.0.1:9', { freeCommitProbe: () => 2 * GiB });
    client.listRunning = async () => [{ name: 'qwen3.5:4b', size: 3 * GiB, size_vram: 3 * GiB }];
    let unloadedTag = null;
    client.unloadOtherLoadedModels = async (active) => { unloadedTag = active; return { unloaded: ['qwen3.5:4b'] }; };
    const warmRes = await client.warmModelSlot('command-r:latest', { numCtx: 8192 });
    assert.equal(unloadedTag, 'command-r:latest');
    assert.equal(warmRes.skipped_reason, 'insufficient_commit_headroom');

    let last4bBody = null;
    const srv4b = http.createServer(async (req, res) => {
      if (req.url === '/api/ps') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ models: [] })); }
      if (req.url === '/api/tags') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:4b', size: Math.round(3.45 * GiB) }] })); }
      if (req.url === '/api/chat') {
        let raw = ''; for await (const c of req) raw += c;
        last4bBody = JSON.parse(raw);
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        return res.end(`${JSON.stringify({ model: 'qwen3.5:4b', message: { role: 'assistant', content: 'ok' }, done: true })}\n`);
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => srv4b.listen(0, '127.0.0.1', r));
    try {
      const c4bOk = new OllamaClient(`http://127.0.0.1:${srv4b.address().port}`, { freeCommitProbe: () => Math.round(3.85 * GiB) });
      const w4b = await c4bOk.warmModelSlot('qwen3.5:4b', { numCtx: 12288 });
      assert.equal(w4b.warmed, true);
      assert.equal(w4b.num_ctx, 8192);
      await c4bOk.streamChat({ model: 'qwen3.5:4b', messages: [{ role: 'user', content: 'hi' }], options: { num_ctx: 12288 } });
      assert.equal(last4bBody?.options?.num_ctx, 8192);

      const c4bMid = new OllamaClient(`http://127.0.0.1:${srv4b.address().port}`, { freeCommitProbe: () => Math.round(2.4 * GiB) });
      await c4bMid.streamChat({ model: 'qwen3.5:4b', messages: [{ role: 'user', content: 'hi' }], options: { num_ctx: 8192 } });
      assert.equal(last4bBody?.options?.num_ctx, 4096, '< 3.4 GiB Windows safe commit steps qwen3.5:4b down to num_ctx=4096');

      const c4bLow = new OllamaClient(`http://127.0.0.1:${srv4b.address().port}`, { freeCommitProbe: () => Math.round(1.5 * GiB) });
      await assert.rejects(
        () => c4bLow.streamChat({ model: 'qwen3.5:4b', messages: [{ role: 'user', content: 'hi' }], options: { num_ctx: 8192 } }),
        (err) => /Prevented Windows out-of-memory/.test(err.message) && !err.message.includes('Switch to qwen3.5:4b'),
      );
    } finally {
      await new Promise((r) => srv4b.close(r));
    }

    const eightMb = Buffer.alloc(8 * MiB, 0x41);
    const spoofZip = Buffer.from(buildZipBuffer([{ path: 'a.txt', data: eightMb }, { path: 'b.txt', data: eightMb }, { path: 'c.txt', data: eightMb }]));
    let pos = 0;
    while ((pos = spoofZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), pos)) !== -1) { spoofZip.writeUInt32LE(16, pos + 24); pos += 46; }
    const parsedZip = readZipEntries(spoofZip);
    assert.ok(parsedZip.total_uncompressed_bytes <= 16 * MiB && parsedZip.entries[2].error);

    const dbAtt = new GoblinDB(path.join(tmp, 'att.sqlite')), cAtt = dbAtt.createChat({ ownerId: 'owner_local', title: 'Att' });
    const attCfg = { attachmentsDir: path.join(tmp, 'atts') };
    const zipAtt = await ingestAttachmentAsync({ db: dbAtt, config: attCfg, chatId: cAtt.id, filename: 'spoof.zip', buffer: spoofZip });
    assert.equal(zipAtt.status, 'warning');

    const validGz6mb = Buffer.from(zlib.gzipSync(Buffer.alloc(6 * MiB, 0x42)));
    let validMode = null, spoofMode = null;
    const validParsed = await extractArchiveStructuredAsync(validGz6mb, 'ok.gz', { onOffloadMode: (m) => { validMode = m; } });
    assert.equal(validMode, 'worker_thread');
    assert.equal(validParsed.ok, true);
    const spoofIsizeGz = Buffer.from(validGz6mb);
    spoofIsizeGz.writeUInt32LE(64, spoofIsizeGz.length - 4);
    await extractArchiveStructuredAsync(spoofIsizeGz, 'spoof.gz', { onOffloadMode: (m) => { spoofMode = m; } });
    assert.equal(spoofMode, 'worker_thread');

    const gzAtt = await ingestAttachmentAsync({ db: dbAtt, config: attCfg, chatId: cAtt.id, filename: 'big.gz', buffer: zlib.gzipSync(Buffer.alloc(17 * MiB, 0x43)) });
    assert.equal(gzAtt.kind, 'archive');
    assert.equal(gzAtt.status, 'error');

    const packWs = path.join(tmp, 'pack-ws');
    fs.mkdirSync(packWs, { recursive: true });
    fs.writeFileSync(path.join(packWs, 'huge.bin'), Buffer.alloc(11 * MiB, 0x55));
    assert.throws(() => compileWorkspaceArchiveBuffer(packWs, 'out.gz', 'huge.bin'));
    assert.throws(() => compileWorkspaceArchiveBuffer(packWs, 'out.gz', '../att.sqlite'));
    dbAtt.close();

    assert.equal(resolveEffectiveAppVersion('1.1.0', '1.0.9'), '1.0.9');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const signedManifest = signUpdateManifest({
      version: '1.1.0', published_at: '2026-12-29T00:00:00Z',
      platforms: { 'win32-x64': { url: 'https://vool.dev/VOOL_1.1.0_x64-setup.exe', filename: 'VOOL_1.1.0_x64-setup.exe', sha256: 'a'.repeat(64), size_bytes: 1024 } },
    }, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const upd = await checkForSignedUpdate({
      manifestUrl: 'https://vool.dev/releases/goblin-desktop-latest.json',
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
      currentVersion: '1.1.0', desktopBinaryVersion: '1.0.9', platformKey: 'win32-x64',
      fetchImpl: async () => new Response(JSON.stringify(signedManifest), { status: 200 }),
    });
    assert.equal(upd.update_available, true);
    assert.equal(upd.current_version, '1.0.9');
    assert.ok(installVerifiedMacOsUpdate.toString().includes('codesign'));

    const mockHome = path.resolve('/mock/home/dev'), mockRepo = path.resolve('/mock/repo'), mockCargo = path.resolve('/mock/home/dev/.cargo');
    const rf = buildZeroPiiRustFlags({ homeDir: '/mock/home/dev', repoRoot: '/mock/repo', cargoHome: '/mock/home/dev/.cargo' });
    assert.ok(rf.includes(`--remap-path-prefix=${mockHome}=/vool`) && rf.includes(`--remap-path-prefix=${mockRepo}=/vool-src`) && rf.includes(`--remap-path-prefix=${mockCargo}=/cargo`));
    const dirtyBin = path.join(tmp, 'fake.bin');
    fs.writeFileSync(dirtyBin, Buffer.from('abc\0' + ['', 'Users', 'alice', 'main.rs'].join('/'), 'utf8'));
    assert.equal(scanBinaryForPiiPaths(dirtyBin).ok, false);
    const relBin = resolveReleaseDesktopBinaryPath();
    if (fs.existsSync(relBin)) assert.equal(scanBinaryForPiiPaths(relBin).ok, true);
  } finally {
    if (srv2) await srv2.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
