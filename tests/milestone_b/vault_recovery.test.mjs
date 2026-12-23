import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoblinDB } from '../../src/db.mjs';
import { RecoveryVault } from '../../src/vault.mjs';
import { safeReadBytes, safeWriteBytes, sha256Buffer, WorkspaceError } from '../../src/workspace.mjs';

test('governed delete and named restore handle exact bytes, absent targets, unrelated later deletions, conflicts, and ambiguity safely', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-vault-'));
  const ws = path.join(base, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const db = new GoblinDB(path.join(base, 'goblin.sqlite'));
  const vault = new RecoveryVault({ db, vaultDir: path.join(base, 'vault') });

  try {
    // Seed an unrelated file (batches.tsv) that MUST NEVER be touched by an absent named restore!
    const tsvBytes = Buffer.from('id\tval\n1\t42\n', 'utf8');
    safeWriteBytes(ws, 'batches.tsv', tsvBytes, { mode: 'create_only' });
    const tsvSha = sha256Buffer(tsvBytes);

    // Negative control 1 (VOOL Carbon P0 reproduction): named restore of absent dispatch.md with NO matching deletion
    assert.throws(
      () =>
        vault.resolveRestoreCandidate({
          ownerId: 'owner_local',
          workspaceRoot: ws,
          rawPath: 'dispatch.md',
        }),
      (e) => e instanceof WorkspaceError && e.code === 'no_matching_deletion',
    );
    // Unrelated batches.tsv MUST remain 100% untouched!
    assert.equal(fs.existsSync(path.join(ws, 'batches.tsv')), true);
    assert.equal(safeReadBytes(ws, 'batches.tsv').sha256, tsvSha);

    // Create two files: alpha.txt and beta.txt; delete alpha.txt FIRST, then beta.txt LATER
    const alphaBytes = Buffer.from('Alpha exact bytes \r\n\u2603', 'utf8');
    const betaBytes = Buffer.from('Beta exact bytes', 'utf8');
    const aWrite = safeWriteBytes(ws, 'alpha.txt', alphaBytes, { mode: 'create_only' });
    const bWrite = safeWriteBytes(ws, 'beta.txt', betaBytes, { mode: 'create_only' });

    const delAlpha = vault.deleteFile({
      ownerId: 'owner_local',
      chatId: 'chat_1',
      turnId: 'turn_1',
      planId: 'plan_1',
      workspaceRoot: ws,
      relativePath: 'alpha.txt',
      expectedSha256: aWrite.sha256,
    });
    assert.equal(delAlpha.verified_absent, true);
    assert.equal(fs.existsSync(path.join(ws, 'alpha.txt')), false);

    const delBeta = vault.deleteFile({
      ownerId: 'owner_local',
      chatId: 'chat_1',
      turnId: 'turn_2',
      planId: 'plan_2',
      workspaceRoot: ws,
      relativePath: 'beta.txt',
      expectedSha256: bWrite.sha256,
    });
    assert.equal(delBeta.verified_absent, true);
    assert.equal(fs.existsSync(path.join(ws, 'beta.txt')), false);

    // Negative control 2: Named restore of alpha.txt MUST restore alpha.txt (NOT newer beta.txt!)
    const restoredAlpha = vault.restoreFile({
      ownerId: 'owner_local',
      turnId: 'turn_3',
      planId: 'plan_3',
      workspaceRoot: ws,
      relativePath: 'alpha.txt',
    });
    assert.equal(restoredAlpha.deletion_id, delAlpha.deletion_id);
    assert.equal(restoredAlpha.byte_identical, true);
    assert.deepEqual(safeReadBytes(ws, 'alpha.txt').buffer, alphaBytes);
    assert.equal(fs.existsSync(path.join(ws, 'beta.txt')), false);

    // Negative control 3: Conflicting file currently exists at beta.txt -> refuse safely, preserve conflict bytes!
    const conflictBytes = Buffer.from('NEW CONFLICTING CONTENT', 'utf8');
    safeWriteBytes(ws, 'beta.txt', conflictBytes, { mode: 'create_only' });
    assert.throws(
      () =>
        vault.restoreFile({
          ownerId: 'owner_local',
          turnId: 'turn_4',
          planId: 'plan_4',
          workspaceRoot: ws,
          relativePath: 'beta.txt',
        }),
      (e) => e instanceof WorkspaceError && e.code === 'restore_conflict_exists',
    );
    assert.deepEqual(safeReadBytes(ws, 'beta.txt').buffer, conflictBytes);

    // Negative control 4: Multiple un-restored deletions for the same path -> ambiguous without deletion_id!
    const dup1 = safeWriteBytes(ws, 'dup.txt', Buffer.from('version 1', 'utf8'), { mode: 'create_only' });
    const d1 = vault.deleteFile({
      ownerId: 'owner_local',
      chatId: 'chat_1',
      turnId: 'turn_5',
      planId: 'plan_5',
      workspaceRoot: ws,
      relativePath: 'dup.txt',
      expectedSha256: dup1.sha256,
    });
    const dup2 = safeWriteBytes(ws, 'dup.txt', Buffer.from('version 2', 'utf8'), { mode: 'create_only' });
    const d2 = vault.deleteFile({
      ownerId: 'owner_local',
      chatId: 'chat_1',
      turnId: 'turn_6',
      planId: 'plan_6',
      workspaceRoot: ws,
      relativePath: 'dup.txt',
      expectedSha256: dup2.sha256,
    });
    assert.throws(
      () => vault.resolveRestoreCandidate({ ownerId: 'owner_local', workspaceRoot: ws, rawPath: 'dup.txt' }),
      (e) => e instanceof WorkspaceError && e.code === 'ambiguous_deletions' && e.details.candidates.length === 2,
    );
    // Supplying exact deletion_id d1 restores version 1 cleanly!
    const restDup1 = vault.restoreFile({
      ownerId: 'owner_local',
      turnId: 'turn_7',
      planId: 'plan_7',
      workspaceRoot: ws,
      relativePath: 'dup.txt',
      deletionId: d1.deletion_id,
    });
    assert.equal(restDup1.deletion_id, d1.deletion_id);
    assert.equal(fs.readFileSync(path.join(ws, 'dup.txt'), 'utf8'), 'version 1');
    assert.ok(d2.deletion_id !== d1.deletion_id);
  } finally {
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
