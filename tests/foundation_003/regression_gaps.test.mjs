import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoblinDB } from '../../src/db.mjs';
import { RecoveryVault } from '../../src/vault.mjs';
import { MemoryStore } from '../../src/memory.mjs';
import { executeApprovedShellCommand, hasSandboxExec, inspectShellCommand } from '../../src/shell.mjs';
import { resolveConfinedPath, WorkspaceError } from '../../src/workspace.mjs';

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('Package E: named restore across multiple deleted targets restores exact named file (not merely latest undo) and survives restart', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-003-multi-restore-'));
  const dbPath = path.join(tmp, 'profile', 'goblin.sqlite');
  const vaultDir = path.join(tmp, 'profile', 'vault');
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const wsReal = fs.realpathSync.native(ws);

  const files = {
    'alpha.txt': Buffer.from('Alpha exact bytes\r\nLine 2', 'utf8'),
    'beta.txt': Buffer.from('Beta exact bytes — UTF-8 ✓', 'utf8'),
    'gamma.txt': Buffer.from('Gamma latest deleted file.', 'utf8'),
  };
  for (const [name, buf] of Object.entries(files)) {
    fs.writeFileSync(path.join(wsReal, name), buf);
  }

  let db = new GoblinDB(dbPath);
  let vault = new RecoveryVault({ db, vaultDir });
  const chat = db.createChat({ ownerId: 'owner_local', title: 'Restore test', selectedModel: 'm', workspaceRoot: wsReal });
  const turn = db.createTurn({ chatId: chat.id, userText: 'Delete all three', requestedModel: 'm' });

  try {
    // Delete alpha, then beta, then gamma (gamma is latest!)
    const delA = vault.deleteFile({ ownerId: 'owner_local', chatId: chat.id, turnId: turn.id, planId: 'pA', workspaceRoot: wsReal, relativePath: 'alpha.txt', expectedSha256: sha(files['alpha.txt']) });
    const delB = vault.deleteFile({ ownerId: 'owner_local', chatId: chat.id, turnId: turn.id, planId: 'pB', workspaceRoot: wsReal, relativePath: 'beta.txt', expectedSha256: sha(files['beta.txt']) });
    const delC = vault.deleteFile({ ownerId: 'owner_local', chatId: chat.id, turnId: turn.id, planId: 'pC', workspaceRoot: wsReal, relativePath: 'gamma.txt', expectedSha256: sha(files['gamma.txt']) });
    assert.ok(delA.verified_absent && delB.verified_absent && delC.verified_absent);

    // Simulate full server restart (reopen DB + Vault)
    db.close();
    db = new GoblinDB(dbPath);
    vault = new RecoveryVault({ db, vaultDir });

    // Restore alpha.txt specifically (NOT latest gamma.txt!)
    const candA = vault.resolveRestoreCandidate({ ownerId: 'owner_local', workspaceRoot: wsReal, rawPath: 'alpha.txt' });
    assert.equal(candA.deletion_id, delA.deletion_id);
    const resA = vault.restoreFile({ ownerId: 'owner_local', turnId: turn.id, planId: 'pRA', workspaceRoot: wsReal, relativePath: 'alpha.txt', deletionId: candA.deletion_id });
    assert.equal(resA.byte_identical, true);
    assert.deepEqual(fs.readFileSync(path.join(wsReal, 'alpha.txt')), files['alpha.txt']);
    assert.equal(fs.existsSync(path.join(wsReal, 'beta.txt')), false, 'Unrequested beta.txt must stay absent');
    assert.equal(fs.existsSync(path.join(wsReal, 'gamma.txt')), false, 'Unrequested gamma.txt must stay absent');

    // Restore beta.txt next cleanly
    const candB = vault.resolveRestoreCandidate({ ownerId: 'owner_local', workspaceRoot: wsReal, rawPath: 'beta.txt' });
    const resB = vault.restoreFile({ ownerId: 'owner_local', turnId: turn.id, planId: 'pRB', workspaceRoot: wsReal, relativePath: 'beta.txt', deletionId: candB.deletion_id });
    assert.equal(resB.byte_identical, true);
    assert.deepEqual(fs.readFileSync(path.join(wsReal, 'beta.txt')), files['beta.txt']);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Package E: personal memory SQLite audit (fictional rejection, cross-chat recall, forget wipes values while retaining transcripts, restart survival)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-003-mem-audit-'));
  const dbPath = path.join(tmp, 'profile', 'goblin.sqlite');
  let db = new GoblinDB(dbPath);
  let memory = new MemoryStore({ db });

  try {
    const chatA = db.createChat({ ownerId: 'owner_local', title: 'Chat A', selectedModel: 'm' });
    const turnA = db.createTurn({ chatId: chatA.id, userText: 'Remember my permanent preference: evidence before conclusions. For a fictional story, imagine I own a submarine.', requestedModel: 'm' });
    db.updateTurn(turnA.id, { assistant_text: 'Saved preference; did not store fictional submarine.', status: 'completed' });

    // Fictional submarine rejected
    const bad = memory.rememberFromTurn({
      ownerId: 'owner_local',
      chatId: chatA.id,
      turnId: turnA.id,
      entries: [{ key: 'vehicle', value: 'submarine', source_quote: 'For a fictional story, imagine I own a submarine.' }],
      currentUserText: turnA.user_text,
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.errors[0].code, 'fictional_premise_rejected');

    // Real preference saved
    const good = memory.rememberFromTurn({
      ownerId: 'owner_local',
      chatId: chatA.id,
      turnId: turnA.id,
      entries: [{ key: 'pref_evidence', value: 'evidence before conclusions', source_quote: 'Remember my permanent preference: evidence before conclusions.' }],
      currentUserText: turnA.user_text,
    });
    assert.equal(good.ok, true);

    // Restart persistence + cross-chat recall
    db.close();
    db = new GoblinDB(dbPath);
    memory = new MemoryStore({ db });
    const recalled = memory.recall({ ownerId: 'owner_local' });
    assert.equal(recalled.entries.length, 1);
    assert.equal(recalled.entries[0].key, 'pref_evidence');

    // Forget wipes active value & source_quote in raw SQLite while keeping Chat A transcript intact!
    const fg = memory.forget({ ownerId: 'owner_local', key: 'pref_evidence' });
    assert.equal(fg.ok, true);
    assert.equal(memory.recall({ ownerId: 'owner_local' }).entries.length, 0);
    const rawRow = db.db.prepare('SELECT mem_value, source_quote, status, forgotten_at FROM personal_memory WHERE mem_key = ?').get('pref_evidence');
    assert.equal(rawRow.status, 'forgotten');
    assert.equal(rawRow.mem_value, '');
    assert.equal(rawRow.source_quote, '');
    assert.ok(rawRow.forgotten_at);

    const preservedTurn = db.getTurn(turnA.id);
    assert.match(preservedTurn.user_text, /evidence before conclusions/);
    assert.equal(preservedTurn.assistant_text, 'Saved preference; did not store fictional submarine.');
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Package E: terminal subdirectory file-size listing works under Seatbelt, remote git push stays blocked, and cross-workspace symlink escape is refused', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-003-term-'));
  const wsA = path.join(tmp, 'wsA');
  const wsB = path.join(tmp, 'wsB');
  fs.mkdirSync(path.join(wsA, 'SubDir'), { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  const wsAReal = fs.realpathSync.native(wsA);
  const wsBReal = fs.realpathSync.native(wsB);

  fs.writeFileSync(path.join(wsAReal, 'SubDir', 'alpha.txt'), '1234567890'); // 10 bytes
  fs.writeFileSync(path.join(wsAReal, 'SubDir', 'beta.json'), '{"total":136}'); // 13 bytes
  fs.writeFileSync(path.join(wsBReal, 'secret.txt'), 'OTHER_WORKSPACE_SECRET');
  let hasEscapeLink = false;
  try {
    fs.symlinkSync(path.join(wsBReal, 'secret.txt'), path.join(wsAReal, 'escape-link.txt'));
    hasEscapeLink = true;
  } catch (err) {
    if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
  }

  try {
    // Cross-workspace symlink escape refused
    if (hasEscapeLink) {
      assert.throws(
        () => resolveConfinedPath(wsAReal, 'escape-link.txt'),
        (err) => err instanceof WorkspaceError && (err.code === 'symlink_not_allowed' || err.code === 'path_outside_workspace'),
      );
    }
    assert.throws(
      () => resolveConfinedPath(wsAReal, '../wsB/secret.txt'),
      (err) => err instanceof WorkspaceError && err.code === 'path_outside_workspace',
    );

    // Remote Git push still blocked deterministically
    assert.throws(
      () => inspectShellCommand({ command: 'git push origin main', workspaceRoot: wsAReal }),
      (err) => err instanceof WorkspaceError && err.code === 'remote_git_disabled',
    );

    // Governed terminal lists individual subdirectory file sizes faithfully
    const plan = inspectShellCommand({
      command:
        process.platform === 'win32'
          ? 'Get-Location; Get-ChildItem SubDir | ForEach-Object { "$($_.Name) $($_.Length)" }'
          : 'pwd && ls -la SubDir',
      cwd: '.',
      workspaceRoot: wsAReal,
      requestedScope: hasSandboxExec() ? 'workspace_sandbox' : 'host_unconfined',
    });
    const out = await executeApprovedShellCommand({
      command: plan.command,
      cwdCanonical: plan.cwd_canonical,
      workspaceRoot: plan.workspace_root,
      executionScope: plan.execution_scope,
    });
    assert.equal(out.ok, true);
    assert.equal(out.exit_code, 0);
    assert.ok(out.stdout.includes('alpha.txt') && out.stdout.includes('10'));
    assert.ok(out.stdout.includes('beta.json') && out.stdout.includes('13'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
