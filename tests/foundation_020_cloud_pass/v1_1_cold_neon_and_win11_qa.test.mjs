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

import { DEFAULT_WORKER_OFFLOAD_BYTES, extractArchiveStructuredAsync } from '../../src/archive_worker.mjs';
import { evaluateThreadKyuState, resolveHybridTurnTarget, scrubHostHomePathsForCloud } from '../../src/cloud/hybrid_mind_router.mjs';
import { classifyUpstreamHttpError, resolvePersistedTurnErrorCode } from '../../src/cloud/vool_cloud_protocol.mjs';
import { sliceTextLines } from '../../src/text_slicing.mjs';
import { GoblinDB, nowIso } from '../../src/db.mjs';
import { buildChatMarkdownExport } from '../../src/export.mjs';
import { computeHardwareEnvelope } from '../../src/local/compute_envelope.mjs';
import { SENSITIVE_HOME_SUBPATHS } from '../../src/plugin_confinement.mjs';
import { buildOsSecretStoreCommand, SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import {
  buildSanitizedEnv,
  executeApprovedShellCommand,
  inspectShellCommand,
  isReadOnlyHostDiagnosticCommand,
} from '../../src/shell.mjs';
import {
  hasExplicitFollowupScheduleIntent,
  hasExplicitMemoryForgetIntent,
  isTurnTaintedByPrivateRead,
} from '../../src/tools/security_egress_guards.mjs';
import { buildImmutableWireToolHistory } from '../../src/tools/wire_history_and_skeleton.mjs';
import {
  checkForSignedUpdate,
  downloadAndVerifySignedUpdate,
  signUpdateManifest,
} from '../../src/updater.mjs';
import { RecoveryVault } from '../../src/vault.mjs';
import { findLocalChromiumBinary } from '../../src/web.mjs';
import {
  isProtectedGitOrShellConfigPath,
  resolveApprovedHostDirectory,
  resolveConfinedPath,
  resolveWorkspaceRoot,
} from '../../src/workspace.mjs';

function buildStoredOrDeflatedZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, 'utf8');
    const rawBuf = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(ent.data, 'utf8');
    const compressed = ent.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = ent.deflate ? 8 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(0, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compressed);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(compressed.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + compressed.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('COLD-NEON-A & REV-02: Sandbox/RCE guards, UNC pre-stat block, NTFS ADS/device block, and Win32 process-tree kill across inherited/piped/ignored streams', async () => {
  // 1. Protected .git & shell startup config detection
  assert.equal(isProtectedGitOrShellConfigPath('.git/config'), true);
  assert.equal(isProtectedGitOrShellConfigPath('sub/.GIT/hooks/post-checkout'), true);
  assert.equal(isProtectedGitOrShellConfigPath('.zshrc'), true);
  assert.equal(isProtectedGitOrShellConfigPath('src/index.mjs'), false);

  // 2. Read-only git env neutralizes fsmonitor, pager, and hooksPath (and executeApprovedShellCommand injects --no-ext-diff on git diff/log/show)
  const gitEnv = buildSanitizedEnv('/tmp', null, { readonlyGit: true });
  assert.ok(gitEnv.GIT_CONFIG_PARAMETERS.includes("'core.fsmonitor=false'"));
  assert.ok(gitEnv.GIT_CONFIG_PARAMETERS.includes("'core.hooksPath=/dev/null'"));

  // 3. Read-only host diagnostic command escape guards
  assert.equal(isReadOnlyHostDiagnosticCommand('uname -a | head -n 1'), true);
  assert.equal(isReadOnlyHostDiagnosticCommand('pwd; sort -o ~/.zshrc'), false);
  assert.equal(isReadOnlyHostDiagnosticCommand('Get-Date | ForEach-Object { Invoke-Expression "calc" }'), false);
  assert.equal(isReadOnlyHostDiagnosticCommand('cat ~/.s?h/id_ed2551?'), false);
  const wsCheckDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-sh-insp-'));
  try {
    const wsCheckRoot = resolveWorkspaceRoot(wsCheckDir);
    assert.equal(inspectShellCommand({ command: 'cat $HOME/.npmrc', workspaceRoot: wsCheckRoot }).refs_outside_workspace, true);
    assert.equal(inspectShellCommand({ command: 'ls /private/etc', workspaceRoot: wsCheckRoot }).refs_outside_workspace, true);
  } finally {
    fs.rmSync(wsCheckDir, { recursive: true, force: true });
  }

  for (const sub of ['.npmrc', '.netrc', '.pypirc', '.git-credentials', '.docker', '.config/gh']) {
    assert.ok(SENSITIVE_HOME_SUBPATHS.includes(sub), `Expected ${sub} in SENSITIVE_HOME_SUBPATHS`);
  }

  // 4. Windows UNC rejected BEFORE fs.existsSync + NTFS ADS & device names blocked
  assert.throws(
    () => resolveApprovedHostDirectory('\\\\198.51.100.9\\share\\proj'),
    (err) => err?.code === 'blocked_sensitive_path' && /UNC network share/i.test(err?.message || ''),
  );
  const wsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-neon-ws-'));
  try {
    const wsRoot = resolveWorkspaceRoot(wsTmp);
    assert.throws(() => resolveConfinedPath(wsRoot, 'notes.txt:Zone.Identifier', { allowMissingLeaf: true }), /alternate data stream/i);
    assert.throws(() => resolveConfinedPath(wsRoot, 'CON.txt', { allowMissingLeaf: true }), /reserved Windows device/i);
  } finally {
    fs.rmSync(wsTmp, { recursive: true, force: true });
  }

  // 5. Egress & explicit user-intent guards
  assert.equal(hasExplicitFollowupScheduleIntent('Summarize README.md'), false);
  assert.equal(hasExplicitFollowupScheduleIntent('Remind me tomorrow at 9am to deploy'), true);
  assert.equal(hasExplicitMemoryForgetIntent('Read config.json'), false);
  assert.equal(hasExplicitMemoryForgetIntent('Please forget my old timezone preference'), true);
  assert.equal(isTurnTaintedByPrivateRead([{ tool_name: 'fs_read', status: 'ok' }]), true);

  // 6. REV-02: Win32 shell cancellation awaits taskkill /T /F BEFORE child.kill() and tears down pipes across inherited/piped/ignored grandchild stream trials
  for (const streamTrial of ['inherited', 'piped', 'ignored']) {
    const events = [];
    let grandchildTimer = null;
    let heartbeatAfterCancel = 0;
    let cancelSettled = false;

    const fakeChild = new EventEmitter();
    fakeChild.pid = 42420;
    fakeChild.stdout = new PassThrough();
    fakeChild.stderr = new PassThrough();
    fakeChild.kill = () => {
      events.push('root_child_kill');
    };

    const fakeSpawn = (bin, args) => {
      if (String(bin).toLowerCase().includes('taskkill')) {
        events.push(`taskkill_spawn:${args.join(' ')}`);
        const tk = new EventEmitter();
        setTimeout(() => {
          if (grandchildTimer) {
            clearInterval(grandchildTimer);
            grandchildTimer = null;
          }
          events.push('taskkill_close');
          tk.emit('close', 0);
          // Even if an inherited pipe handle lingered in OS kernel, executeApprovedShellCommand destroys pipes & finishes cleanly
          if (streamTrial !== 'inherited') {
            fakeChild.emit('close', 1, null);
          } else {
            setTimeout(() => fakeChild.emit('close', 1, null), 20);
          }
        }, 35);
        return tk;
      }
      grandchildTimer = setInterval(() => {
        if (cancelSettled) heartbeatAfterCancel += 1;
        if (streamTrial === 'piped' && !fakeChild.stdout.destroyed) {
          fakeChild.stdout.write('tick\n');
        }
      }, 10);
      return fakeChild;
    };

    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-rev02-'));
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      const res = await executeApprovedShellCommand({
        command: 'node -e "setInterval(()=>{},50)"',
        cwdCanonical: wsDir,
        workspaceRoot: wsDir,
        timeoutMs: 10_000,
        signal: ac.signal,
        executionScope: 'host_unconfined',
        platform: 'win32',
        spawnImpl: fakeSpawn,
      });
      cancelSettled = true;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(res.cancelled, true);
      assert.equal(heartbeatAfterCancel, 0, `Grandchild kept writing after cancel in trial=${streamTrial}`);
      assert.equal(events[0], 'taskkill_spawn:/PID 42420 /T /F', 'taskkill /T /F must run before child.kill()');
      assert.equal(events.indexOf('root_child_kill'), -1, 'child.kill() must not preempt taskkill /T /F when taskkill succeeds');
      assert.equal(fakeChild.stdout.destroyed, true);
      assert.equal(fakeChild.stderr.destroyed, true);
    } finally {
      if (grandchildTimer) clearInterval(grandchildTimer);
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  }
});

test('COLD-NEON-B: Hybrid KYU home-subpath taint & path scrubbing, RTX 4090 VRAM non-cannibalization, wire_tool_history step pairing, and 1-line surrogate outline', () => {
  // 1. KYU taint on sensitive home subpath & host home path scrubbing
  const home = os.homedir();
  const scrubbed = scrubHostHomePathsForCloud(`Reading ${path.join(home, 'projects', 'app.mjs')} now.`);
  assert.equal(scrubbed.includes(home), false);
  assert.ok(scrubbed.includes('~/projects/app.mjs') || scrubbed.includes('~\\projects\\app.mjs'));

  const kyuTainted = evaluateThreadKyuState({
    priorTurns: [{ id: 't1', user_text: 'Check config', assistant_text: 'Checked.', disposition: {} }],
    allToolCalls: [{ tool_name: 'fs_read', target_paths: [path.join(home, '.npmrc')], args_redacted: {} }],
    currentUserText: 'Explain architecture',
  });
  assert.equal(kyuTainted.tainted, true);

  // Relative JSON-quoted sensitive paths (e.g. {"p":[".ssh/id_ed25519"]}) MUST also taint KYU!
  const kyuRelativeQuotedSsh = evaluateThreadKyuState({
    priorTurns: [{ id: 't1', user_text: 'Check key', assistant_text: 'Checked.', disposition: { kyu_clean: true } }],
    allToolCalls: [{ tool_name: 'fs_read', target_paths: ['.ssh/id_ed25519'], args_redacted: {} }],
    currentUserText: 'Summarize setup',
  });
  assert.equal(kyuRelativeQuotedSsh.tainted, true, 'Relative quoted .ssh/id_ed25519 in target_paths must taint KYU');
  assert.ok(kyuRelativeQuotedSsh.reasons.includes('sensitive_path_tool_activity'));

  const kyuBenignSubstr = evaluateThreadKyuState({
    priorTurns: [{ id: 't1', user_text: 'Check helper', assistant_text: 'Checked.', disposition: { kyu_clean: true } }],
    allToolCalls: [{ tool_name: 'fs_read', target_paths: ['src/my.ssh_helper.mjs'], args_redacted: {} }],
    currentUserText: 'Refactor helper',
  });
  assert.equal(kyuBenignSubstr.tainted, false, 'Benign substring my.ssh_helper.mjs must not false-positive KYU taint');

  const sterileSensitive = resolveHybridTurnTarget({
    chat: { routing_mode: 'vool_hybrid', provider: 'ollama', selected_model: 'qwen3.5:9b' },
    userText: 'Here is my SSN 123-45-6789, check tax bracket',
    priorTurns: [],
    allToolCalls: [],
    cloudConfigured: true,
    cloudUsable: true,
    sterileCloudConsult: true,
  });
  assert.equal(sterileSensitive.provider, 'ollama', 'sterileCloudConsult must refuse sensitive userText');
  assert.equal(sterileSensitive.reason, 'sterile_sensitive_prompt_blocked');
  assert.ok(Number.isFinite(sterileSensitive.estFullTokens));

  // 2. NVIDIA 24 GB RTX 4090 with 19.5 GiB loaded (only 2 GiB free VRAM in nvidia-smi) MUST stay Big Gear (zero self-cannibalization)
  const GiB = 1024 ** 3;
  const rtx4090Loaded = computeHardwareEnvelope({
    platform: 'win32',
    arch: 'x64',
    cpuModel: 'AMD Ryzen 9 7950X',
    totalRamBytes: 64 * GiB,
    nvidiaSmiOutput: 'NVIDIA GeForce RTX 4090, 24564, 2048',
  });
  assert.equal(rtx4090Loaded.gearId, 'big');
  assert.ok(rtx4090Loaded.usableAcceleratorBytes >= 20 * GiB);

  // 3. Linux Strix Halo CPU-model + sysfs fallback detection
  const sysfsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-sysfs-strix-'));
  try {
    const devDir = path.join(sysfsTmp, 'card0', 'device');
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'vendor'), '0x1002\n');
    fs.writeFileSync(path.join(devDir, 'mem_info_vram_total'), String(512 * 1024 * 1024));
    fs.writeFileSync(path.join(devDir, 'mem_info_gtt_total'), String(96 * GiB));
    const strixLinux = computeHardwareEnvelope({
      platform: 'linux',
      arch: 'x64',
      cpuModel: 'AMD RYZEN AI MAX+ 395 w/ Radeon 8060S',
      totalRamBytes: 128 * GiB,
      sysfsDrmDir: sysfsTmp,
    });
    assert.equal(strixLinux.gearId, 'big');
  } finally {
    fs.rmSync(sysfsTmp, { recursive: true, force: true });
  }

  // 4. buildImmutableWireToolHistory drops trailing unanswered reused call_1 and orphaned tool messages
  const paired = buildImmutableWireToolHistory([
    { role: 'user', content: 'run step' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'fs_list', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_1', name: 'fs_list', content: '{"ok":true}' },
    { role: 'tool', tool_call_id: 'orphan_99', name: 'fs_list', content: '{"ok":true}' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'shell_run', arguments: '{"command":"pwd"}' } }] },
  ]);
  assert.equal(paired.length, 2, 'Must keep answered step 1 and drop orphan + unanswered reused call_1 step 2');
  assert.equal(paired[0].role, 'assistant');
  assert.equal(paired[1].role, 'tool');

  // 5. 1-line minified file outline preserves head + tail without lone UTF-16 surrogates
  const minified = `export function alpha(){return 1;}${'x'.repeat(20_000)}🚀export function omega(){return 2;}`;
  const outlined = sliceTextLines(minified, { maxChars: 4000, includeSymbolOutline: true });
  assert.equal(outlined.truncated, true);
  assert.ok(outlined.content.includes('alpha()'));
  assert.ok(outlined.content.includes('omega()'));
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(outlined.content), false);
});

test('COLD-NEON-C/D & ERMIT WIN11 (REV-03/04/05/07/09, GUI-08/09, Legal 2026-12-29): Vault EBUSY rollback, worker archive lag, checkout/pairing guards, and receipts', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-neon-cd-'));
  const sessionToken = crypto.randomBytes(24).toString('hex');
  try {
    // 1. Atomic SecretStore file writes + VOOL-GIFT-* redaction across SecretStore, SQLite observations, and Markdown export
    const fileStore = new SecretStore({ mode: 'file', profileDir: path.join(tmp, 'sec-prof') });
    fileStore.setSecret('vool_cloud_token', 'vool_cp_test_short1');
    const secFiles = fs.readdirSync(path.join(tmp, 'sec-prof'));
    assert.deepEqual(secFiles, ['.secrets.json'], 'Atomic secret write must leave 0 .tmp files');
    const giftSample = 'Code VOOL-GIFT-ABCD-1234-EFGH and key vool_cp_1234567890abcdef here';
    assert.equal(fileStore.redactText(giftSample).includes('VOOL-GIFT-'), false);
    assert.equal(fileStore.redactText(giftSample).includes('vool_cp_1234567890abcdef'), false);

    // 2. REV-03 & REV-04: Win32 PowerShell helper non-zero exit codes & ProgramW6432 Edge discovery
    const winCmd = buildOsSecretStoreCommand({ platform: 'win32', secretKey: 'openrouter_api_key' });
    assert.match(winCmd.command, /else\s*\{\s*Write-Error[\s\S]*exit 1\s*\}/);
    const edgeBin = findLocalChromiumBinary({
      platform: 'win32',
      env: { ProgramW6432: 'D:\\Win64Apps', ProgramFiles: 'C:\\Missing' },
      pathExists: (p) => p === 'D:\\Win64Apps\\Microsoft\\Edge\\Application\\msedge.exe',
    });
    assert.equal(edgeBin, 'D:\\Win64Apps\\Microsoft\\Edge\\Application\\msedge.exe');

    // 3. REV-09: RecoveryVault.deleteFile EBUSY rollback leaves original file + 0 deleted_files rows + 0 orphaned .bin files
    const dbPath = path.join(tmp, 'test.sqlite');
    const db = new GoblinDB(dbPath);
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const lockedFile = path.join(wsDir, 'locked.txt');
    fs.writeFileSync(lockedFile, 'locked-windows-content', 'utf8');
    const expectedSha = crypto.createHash('sha256').update('locked-windows-content').digest('hex');
    const vaultDir = path.join(tmp, 'vault');
    const chat = db.createChat({ title: 'Vault Test', workspaceRoot: wsDir });
    db.updateChat(chat.id, { workspace_root: wsDir });
    const turn = db.createTurn({ chatId: chat.id, userText: 'delete locked.txt', provider: 'ollama', requestedModel: 'qwen3.5:4b' });
    // Also seed an expired pending plan + waiting_approval turn to test boot #migrate() recovery!
    const stuckTurn = db.createTurn({ chatId: chat.id, userText: 'old v1.0.6 turn', provider: 'ollama', requestedModel: 'qwen3.5:4b' });
    db.updateTurn(stuckTurn.id, { status: 'waiting_approval' });
    const pastIso = new Date(Date.now() - 3600_000).toISOString();
    db.db.prepare(
      `INSERT INTO operation_plans (id, owner_id, chat_id, turn_id, call_id, workspace_root, action, operands_json, expected_preimage_json, proposed_payload_json, supported_choices_json, preview_summary, plan_digest, status, expires_at, created_at)
       VALUES ('plan_exp_1', 'local_owner', ?, ?, 'tcall_exp_1', ?, 'shell_run', '[]', '{}', '{}', '["allow_once","deny"]', 'echo hi', 'dig1', 'pending', ?, ?)`,
    ).run(chat.id, stuckTurn.id, wsDir, pastIso, pastIso);

    const ebusyVault = new RecoveryVault({
      db,
      vaultDir,
      unlinkImpl: () => {
        const e = new Error('EBUSY: resource busy or locked');
        e.code = 'EBUSY';
        throw e;
      },
    });
    assert.throws(
      () =>
        ebusyVault.deleteFile({
          ownerId: 'local_owner',
          chatId: chat.id,
          turnId: turn.id,
          planId: null,
          workspaceRoot: wsDir,
          relativePath: 'locked.txt',
          expectedSha256: expectedSha,
        }),
      (err) => err?.code === 'EBUSY',
    );
    assert.equal(fs.existsSync(lockedFile), true, 'Original file must remain untouched on EBUSY');
    const delRows = db.db.prepare('SELECT COUNT(*) AS cnt FROM deleted_files').get().cnt;
    assert.equal(Number(delRows), 0, 'deleted_files table must have 0 rows after EBUSY');
    const vaultLeftovers = fs.existsSync(vaultDir) ? fs.readdirSync(vaultDir) : [];
    assert.deepEqual(vaultLeftovers, [], 'vault directory must have 0 orphaned .bin files after EBUSY');

    // Verify tool_calls.observation_json redacts VOOL-GIFT-* in SQLite & Markdown export
    const tc = db.recordToolCall({
      turn_id: turn.id,
      chat_id: chat.id,
      call_index: 1,
      tool_name: 'fs_read',
      args_digest: 'd1',
      args_redacted_json: {},
      observation_json: { content: 'Found gift VOOL-GIFT-9988-7766-5544 in notes' },
    });
    assert.equal(JSON.stringify(tc.observation).includes('VOOL-GIFT-'), false);
    const md = buildChatMarkdownExport({ chat, turns: [turn], providerCalls: [], toolCalls: [tc], plans: [], attachments: [], provenance: { version: '1.1.0' }, secretStore: fileStore });
    assert.equal(md.markdown.includes('VOOL-GIFT-'), false);
    db.close();

    // Reopen DB to verify boot #migrate() recovers expired waiting_approval turn!
    const dbReopened = new GoblinDB(dbPath);
    const recoveredTurn = dbReopened.getTurn(stuckTurn.id);
    assert.equal(recoveredTurn.status, 'failed');
    assert.equal(recoveredTurn.error_code, 'plan_expired');
    dbReopened.close();

    // 4. REV-07: Worker-thread archive extraction offloads at DEFAULT_WORKER_OFFLOAD_BYTES === 32KB AND on high-ratio (<32KB compressed -> >=256KB uncompressed) ZIPs
    assert.equal(DEFAULT_WORKER_OFFLOAD_BYTES, 32 * 1024);
    const highRatioZip = buildStoredOrDeflatedZip([
      { name: 'logs/forty_mb_like.txt', data: Buffer.alloc(2 * 1024 * 1024, 0x41), deflate: true },
    ]);
    assert.ok(highRatioZip.length < 32 * 1024, `Expected high-ratio deflated zip < 32KB, got ${highRatioZip.length}B`);
    let highRatioMode = null;
    const hrRes = await extractArchiveStructuredAsync(highRatioZip, 'high-ratio.zip', {
      onOffloadMode: (m) => { highRatioMode = m; },
    });
    assert.equal(hrRes.ok, true);
    assert.equal(highRatioMode, 'worker_thread', 'High-ratio <32KB compressed -> >=256KB uncompressed ZIP must offload to worker_threads');

    // Also test ~183 KB compressed ZIP with default thresholds (no custom offloadThresholdBytes override!)
    const pseudoRandom183k = crypto.randomBytes(180 * 1024);
    const zip183k = buildStoredOrDeflatedZip([{ name: 'payload.bin', data: pseudoRandom183k, deflate: true }]);
    assert.ok(zip183k.length >= 32 * 1024 && zip183k.length < 512 * 1024);
    let mode183k = null;
    let maxLagMs = 0;
    let lastTick = performance.now();
    const lagTimer = setInterval(() => {
      const now = performance.now();
      maxLagMs = Math.max(maxLagMs, now - lastTick - 5);
      lastTick = now;
    }, 5);
    const archRes = await extractArchiveStructuredAsync(zip183k, 'bundle-183k.zip', {
      onOffloadMode: (m) => { mode183k = m; },
    });
    clearInterval(lagTimer);
    assert.equal(archRes.ok, true);
    assert.equal(mode183k, 'worker_thread', '183KB compressed ZIP must offload to worker_threads by default');
    assert.equal(archRes.entry_count, 1);
    assert.ok(maxLagMs < 120, `Expected worker_threads archive extraction to keep event-loop lag low, got ${maxLagMs.toFixed(1)}ms`);

    // 5. Auto-updater downgrade block, HTTPS hop-by-hop redirect block, and win32-x64 <-> windows-x64 alias
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const pkgBytes = Buffer.from('VOOL-WIN-1.1.2-PACKAGE');
    const pkgSha = crypto.createHash('sha256').update(pkgBytes).digest('hex');
    const signed111 = signUpdateManifest(
      {
        version: '1.1.2',
        platforms: {
          'windows-x64': {
            url: 'https://vool.dev/downloads/VOOL_1.1.2_x64-setup.exe',
            sha256: pkgSha,
            size_bytes: pkgBytes.length,
            filename: 'VOOL_1.1.2_x64-setup.exe',
          },
        },
      },
      privPem,
    );
    const aliasCheck = await checkForSignedUpdate({
      manifestUrl: 'https://vool.dev/goblin-desktop-latest.json',
      publicKeyPem: pubPem,
      currentVersion: '1.1.0',
      platformKey: 'win32-x64',
      fetchImpl: async (u) => ({ ok: true, status: 200, url: String(u), json: async () => signed111 }),
    });
    assert.equal(aliasCheck.update_available, true, 'win32-x64 must resolve windows-x64 manifest entry');

    const downgradeDl = await downloadAndVerifySignedUpdate({
      manifestUrl: 'https://vool.dev/goblin-desktop-latest.json',
      publicKeyPem: pubPem,
      currentVersion: '1.2.0',
      profileDir: path.join(tmp, 'upd-prof'),
      platformKey: 'win32-x64',
      fetchImpl: async (u) => ({ ok: true, status: 200, url: String(u), json: async () => signed111 }),
    });
    assert.equal(downgradeDl.ok, false);
    assert.equal(downgradeDl.error_code, 'downgrade_blocked');

    const hopDowngrade = await checkForSignedUpdate({
      manifestUrl: 'https://vool.dev/goblin-desktop-latest.json',
      publicKeyPem: pubPem,
      currentVersion: '1.1.0',
      platformKey: 'win32-x64',
      fetchImpl: async () => ({
        ok: false,
        status: 302,
        headers: new Map([['location', 'http://insecure.example.com/latest.json']]),
      }),
    });
    assert.equal(hopDowngrade.ok, false);
    assert.equal(hopDowngrade.error_code, 'insecure_redirect_blocked');

    // 6. Server /healthz Host guard, /pair/poll funded-pass overwrite guard, checkout 2026-12-29 & untrusted intent guard, GUI-08 decision_receipt_id & GUI-09 monotonic event_seq
    let lastCheckoutPayload = null;
    let revokeCalled = 0;
    const memSecrets = new SecretStore({ mode: 'memory' });
    memSecrets.setSecret('vool_cloud_token', 'vool_cp_s1_anon1');
    const app = createGoblinServer({
      port: 0,
      profileDir: path.join(tmp, 'srv-prof'),
      workspaceBase: path.join(tmp, 'srv-ws'),
      secretStore: memSecrets,
      sessionToken,
      requireSessionAuth: true,
      openUrlDryRun: true,
      voolCloudFetchImpl: async (reqUrl, init = {}) => {
        const u = String(reqUrl);
        const auth = init?.headers?.Authorization || '';
        if (u.endsWith('/v1/pass/status')) {
          const isOld = auth.includes('vool_cp_s1_anon1');
          return new Response(
            JSON.stringify({
              ok: true,
              pass: {
                pass_id: isOld ? 'pass_funded_A' : 'pass_incoming_B',
                tier: 'pro',
                auth_mode: isOld ? 'anon' : 'email',
                status: 'active',
                units_total: 1500,
                units_remaining: isOld ? 900 : 1500,
              },
            }),
            { status: 200 },
          );
        }
        if (u.endsWith('/v1/checkout/intent')) {
          lastCheckoutPayload = JSON.parse(String(init.body || '{}'));
          return new Response(
            JSON.stringify({
              ok: true,
              intent_id: 'it_srv_1',
              claim_secret: 'csec_1',
              chain: 'solana',
              tier: 'pro',
              amount_usdc: '15.00',
              deposit_address: '11111111111111111111111111111111',
            }),
            { status: 200 },
          );
        }
        if (u.endsWith('/v1/pair/start')) {
          return new Response(JSON.stringify({ ok: true, pair_code: 'PAIR123', pair_secret: 'PSEC123', verify_tag: 'VTAG99', expires_at: nowIso() }), { status: 200 });
        }
        if (u.endsWith('/v1/pair/claim')) {
          return new Response(JSON.stringify({ ok: true, pass_token: 'vool_cp_s1_new2', pass_id: 'pass_incoming_B', auth_mode: 'email' }), { status: 200 });
        }
        if (u.endsWith('/v1/pass/sessions/revoke')) {
          revokeCalled += 1;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      },
    });
    const { url } = await app.start();
    const authHeaders = { 'Content-Type': 'application/json', 'X-Goblin-Session': sessionToken, Origin: url };
    try {
      // /healthz DNS-rebinding Host rejection (use node:http since Fetch API strips forbidden Host header)
      const badHostStatus = await new Promise((resolve, reject) => {
        const req = http.get(`${url}/healthz`, { headers: { Host: 'evil.example.com' } }, (r) => {
          r.resume();
          r.on('end', () => resolve(r.statusCode));
        });
        req.on('error', reject);
      });
      assert.equal(badHostStatus, 403);

      // Default terms_version === '2026-12-29' + pair/start preserves pending_intents & includes &vtag=
      const itRes = await (await fetch(`${url}/api/vool-cloud/checkout/intent`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ tier: 'pro', chain: 'solana' }) })).json();
      assert.equal(itRes.intent_id, 'it_srv_1');
      assert.equal(lastCheckoutPayload.terms_version, '2026-12-29');

      // Untrusted forged deposit_address on pay-cli-wallet MUST fail with 400
      const forgedCli = await fetch(`${url}/api/vool-cloud/checkout/pay-cli-wallet`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          confirm_pay: true,
          intent_id: 'it_forged_999',
          claim_secret: 'sec',
          deposit_address: '11111111111111111111111111111111',
          amount_usdc: '15.00',
          chain: 'solana',
        }),
      });
      assert.equal(forgedCli.status, 400);

      const pairStart = await (await fetch(`${url}/api/vool-cloud/pair/start`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ tier: 'pro', dry_run: true }) })).json();
      assert.equal(pairStart.pair_url.includes('vtag='), false, 'HIGH-02: pair_url must NOT carry vtag= in URL fragment');
      assert.equal(pairStart.verify_tag, 'VTAG99', 'verify_tag must be returned in JSON payload');
      assert.ok(memSecrets.getSecret('vool_cloud_pending_intents'), 'pair/start must not wipe pending_intents');

      // /pair/poll requires explicit confirmation before overwriting funded pass_funded_A with pass_incoming_B
      const poll1 = await (await fetch(`${url}/api/vool-cloud/pair/poll`, { method: 'POST', headers: authHeaders, body: '{}' })).json();
      assert.equal(poll1.paired, false);
      assert.equal(poll1.confirm_overwrite_required, true);
      assert.equal(memSecrets.getSecret('vool_cloud_token'), 'vool_cp_s1_anon1');

      // Cancel overwrite keeps anon pass; anonymous signout does NOT call /v1/pass/sessions/revoke!
      await fetch(`${url}/api/vool-cloud/pair/poll`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ cancel_overwrite: true }) });
      await fetch(`${url}/api/vool-cloud/signout`, { method: 'POST', headers: authHeaders, body: '{}' });
      assert.equal(revokeCalled, 0, 'Sign out on rotated anonymous pass must NEVER revoke sole credential upstream');

      // GUI-08 & GUI-09: Monotonic event_seq on emitGlobalEvent + deterministic decision_receipt_id on /api/plans/:id/decide
      const capturedEvents = [];
      const unsub = app.runtime.subscribeEvents((ev, payload) => capturedEvents.push({ ev, payload }));
      app.runtime.emitGlobalEvent('test_a', {});
      app.runtime.emitGlobalEvent('test_b', {});
      unsub();
      assert.ok(capturedEvents[1].payload.event_seq > capturedEvents[0].payload.event_seq);
      assert.ok(Number.isFinite(capturedEvents[0].payload.ts_ms));

      const cRes = await (await fetch(`${url}/api/chats`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ title: 'Receipt Check' }) })).json();
      const wsDir2 = path.join(tmp, 'srv-ws', 'chat-rcpt');
      fs.mkdirSync(wsDir2, { recursive: true });
      app.db.updateChat(cRes.chat.id, { workspace_root: wsDir2 });
      const tRec = app.db.createTurn({ chatId: cRes.chat.id, userText: 'run echo', provider: 'ollama', requestedModel: 'qwen3.5:4b' });
      app.db.updateTurn(tRec.id, { status: 'waiting_approval' });
      const tcRec = app.db.recordToolCall({ turn_id: tRec.id, chat_id: cRes.chat.id, call_index: 1, tool_name: 'shell_run', args_digest: 'd', args_redacted_json: { command: 'echo ok' }, status: 'waiting_approval', observation_json: { waiting_approval: true } });
      const { plan } = app.authority.createOperationPlan({
        ownerId: app.config.ownerId,
        chatId: cRes.chat.id,
        turnId: tRec.id,
        callId: tcRec.id,
        workspaceRoot: wsDir2,
        action: 'shell_run',
        operands: [{ role: 'command', relative_path: '.' }],
        expectedPreimage: {},
        proposedPayload: { command: 'echo ok', cwd: wsDir2, execution_scope: 'workspace_sandbox' },
        previewSummary: 'Run echo ok',
      });
      const decRes = await (await fetch(`${url}/api/plans/${encodeURIComponent(plan.id)}/decide`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ decision: 'deny', mode: 'async' }),
      })).json();
      assert.equal(decRes.accepted, true);
      assert.match(decRes.decision_receipt_id, /^rcpt_/);
    } finally {
      await app.stop();
    }

    // 7. Subcode classification & Legal HTML/JS static checks (REV-05 + Legal Addendum 2)
    assert.equal(classifyUpstreamHttpError(401, '{"error":{"code":"invalid_pass_token"}}').errorCode, 'invalid_pass_token');
    assert.equal(classifyUpstreamHttpError(413, '{}').errorCode, 'payload_too_large');
    assert.equal(resolvePersistedTurnErrorCode({ errorCode: 'pass_revoked' }), 'pass_revoked');

    const repoRoot = path.resolve(import.meta.dirname, '..', '..');
    const html = fs.readFileSync(path.join(repoRoot, 'public', 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8');
    assert.match(html, /illustrative only \(no fixed token\/turn quotas or guaranteed specific model versions\)/i);
    assert.match(html, /statutory 14-day withdrawal right ends once unlocked/i);
    assert.ok(appJs.includes("terms_version = '2026-12-29'"));
    assert.ok(appJs.includes('if (chk?.checked) return true;'), 'requirePowerSparkConsent must fail closed');
    assert.equal(appJs.includes("root.split('/').slice(-2)"), false, 'REV-05: POSIX-only root.split("/") must be gone');
    assert.ok(appJs.includes("e.target?.closest?.('a[href]')") && appJs.includes('if (parsed.origin === window.location.origin) return;'), 'Tauri external link clicks (including Cmd/Ctrl-click and links without target="_blank") must route to /api/system/open-url');
    const libRs = fs.readFileSync(path.join(repoRoot, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');
    assert.ok(libRs.includes('(scheme == "http" || scheme == "https") && host == "tauri.localhost"') && libRs.includes('scheme == "blob"'), 'Windows WebView2 http://tauri.localhost and blob: navigation must be allowed');
    const secretsSrc = fs.readFileSync(path.join(repoRoot, 'src', 'secrets.mjs'), 'utf8');
    assert.ok(secretsSrc.includes('-T "/usr/bin/security"'), 'macOS Keychain stdin upsert must trust /usr/bin/security ACL');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
