import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoblinDB } from '../../src/db.mjs';
import { RecoveryVault } from '../../src/vault.mjs';
import { AuthorityManager, userRequestedExplicitApproval, userRetractedDeletionInTurn } from '../../src/authority.mjs';
import { safeReadBytes, safeWriteBytes, sha256Buffer, WorkspaceError } from '../../src/workspace.mjs';

function setupEnv() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-auth-'));
  const wsA = path.join(base, 'ws-a');
  const wsB = path.join(base, 'ws-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  const db = new GoblinDB(path.join(base, 'goblin.sqlite'));
  const vault = new RecoveryVault({ db, vaultDir: path.join(base, 'vault') });
  const authority = new AuthorityManager({ db, vault });
  const chat = db.createChat({ selectedModel: 'qwen2.5:7b', toolsEnabled: true, workspaceRoot: wsA });
  const otherChat = db.createChat({ selectedModel: 'qwen2.5:7b', toolsEnabled: true, workspaceRoot: wsA });
  const turn = db.createTurn({ chatId: chat.id, userText: 'test op', requestedModel: 'qwen2.5:7b' });
  return { base, wsA, wsB, db, vault, authority, chat, otherChat, turn };
}

test('approval binding enforces exact plan_id, supported choices, preimage drift, root drift, explicit override, denial, and idempotency', () => {
  const { base, wsA, wsB, db, authority, chat, otherChat, turn } = setupEnv();
  try {
    // 1. Create plan without grant -> offers allow_once, allow_workspace, deny
    const content1 = 'hello v1';
    const sha1 = sha256Buffer(Buffer.from(content1, 'utf8'));
    const { plan: p1, autoAllowedByGrant: auto1 } = authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: turn.id,
      callId: 'tcall_1',
      workspaceRoot: wsA,
      action: 'fs_create',
      operands: [{ role: 'target', relative_path: 'a.txt', canonical_path: path.join(wsA, 'a.txt') }],
      expectedPreimage: { exists: false, sha256: null, size_bytes: 0 },
      proposedContentSha256: sha1,
      proposedPayload: { relative_path: 'a.txt', content: content1 },
      previewSummary: 'Create a.txt',
      requiresExplicitApproval: false,
    });
    assert.equal(auto1, false);
    assert.deepEqual(p1.supported_choices, ['allow_once', 'allow_workspace', 'deny']);

    // Foreign chat cannot resolve this plan
    assert.throws(
      () => authority.resolveAndExecutePlan({ ownerId: 'owner_local', chatId: otherChat.id, planId: p1.id, decision: 'allow_once' }),
      (e) => e instanceof WorkspaceError && e.code === 'plan_not_found',
    );

    // Approve with allow_workspace -> creates file AND mints standing grant ONLY for wsA
    const r1 = authority.resolveAndExecutePlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      planId: p1.id,
      decision: 'allow_workspace',
    });
    assert.equal(r1.executed, true);
    assert.equal(r1.result.ok, true);
    assert.equal(fs.readFileSync(path.join(wsA, 'a.txt'), 'utf8'), 'hello v1');

    // Idempotent replay of already committed plan returns existing receipt without re-executing!
    const replay = authority.resolveAndExecutePlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      planId: p1.id,
      decision: 'allow_once',
    });
    assert.equal(replay.idempotent_replay, true);
    assert.equal(replay.executed, false);
    assert.equal(replay.result.effect_id, r1.result.effect_id);

    // 2. Explicit approval request MUST override standing workspace grant and hide allow_workspace!
    const content2 = 'Permission test';
    const { plan: pExplicit, autoAllowedByGrant: autoExplicit } = authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: turn.id,
      callId: 'tcall_2',
      workspaceRoot: wsA,
      action: 'fs_create',
      operands: [{ role: 'target', relative_path: 'authorization.txt', canonical_path: path.join(wsA, 'authorization.txt') }],
      expectedPreimage: { exists: false, sha256: null, size_bytes: 0 },
      proposedContentSha256: sha256Buffer(Buffer.from(content2, 'utf8')),
      proposedPayload: { relative_path: 'authorization.txt', content: content2 },
      previewSummary: 'Create authorization.txt',
      requiresExplicitApproval: true,
    });
    assert.equal(autoExplicit, false);
    assert.deepEqual(pExplicit.supported_choices, ['allow_once', 'deny']);
    // Attempting unsupported allow_workspace fails cleanly
    assert.throws(
      () => authority.resolveAndExecutePlan({ ownerId: 'owner_local', chatId: chat.id, planId: pExplicit.id, decision: 'allow_workspace' }),
      (e) => e instanceof WorkspaceError && e.code === 'unsupported_decision_for_plan',
    );
    // Deny closes plan permanently; cannot be resumed later!
    const denied = authority.resolveAndExecutePlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      planId: pExplicit.id,
      decision: 'deny',
    });
    assert.equal(denied.plan.status, 'denied');
    assert.equal(fs.existsSync(path.join(wsA, 'authorization.txt')), false);
    assert.throws(
      () => authority.resolveAndExecutePlan({ ownerId: 'owner_local', chatId: chat.id, planId: pExplicit.id, decision: 'allow_once' }),
      (e) => e instanceof WorkspaceError && e.code === 'plan_already_closed',
    );

    // 3. Preimage drift detection: edit a.txt on disk AFTER preview -> approval MUST fail closed!
    const curA = safeReadBytes(wsA, 'a.txt');
    const newA = 'hello v2';
    const { plan: pDrift } = authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: turn.id,
      callId: 'tcall_3',
      workspaceRoot: wsA,
      action: 'fs_overwrite',
      operands: [{ role: 'target', relative_path: 'a.txt', canonical_path: curA.canonical_path }],
      expectedPreimage: { exists: true, sha256: curA.sha256, size_bytes: curA.size_bytes },
      proposedContentSha256: sha256Buffer(Buffer.from(newA, 'utf8')),
      proposedPayload: { relative_path: 'a.txt', new_content: newA },
      previewSummary: 'Overwrite a.txt',
      requiresExplicitApproval: true,
    });
    assert.deepEqual(pDrift.supported_choices, ['allow_once', 'deny']); // Overwrite NEVER offers allow_workspace!
    // External modification mutates a.txt before user approves
    fs.writeFileSync(path.join(wsA, 'a.txt'), 'externally modified bytes!');
    assert.throws(
      () => authority.resolveAndExecutePlan({ ownerId: 'owner_local', chatId: chat.id, planId: pDrift.id, decision: 'allow_once' }),
      (e) => e instanceof WorkspaceError && e.code === 'preimage_drift',
    );
    assert.equal(fs.readFileSync(path.join(wsA, 'a.txt'), 'utf8'), 'externally modified bytes!');

    // 4. Root drift detection: changing chat.workspace_root invalidates pending plan!
    const { plan: pRootDrift } = authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: turn.id,
      callId: 'tcall_4',
      workspaceRoot: wsA,
      action: 'fs_create',
      operands: [{ role: 'target', relative_path: 'c.txt', canonical_path: path.join(wsA, 'c.txt') }],
      expectedPreimage: { exists: false, sha256: null, size_bytes: 0 },
      proposedContentSha256: sha256Buffer(Buffer.from('c', 'utf8')),
      proposedPayload: { relative_path: 'c.txt', content: 'c' },
      previewSummary: 'Create c.txt',
      requiresExplicitApproval: true,
    });
    db.updateChat(chat.id, { workspace_root: wsB });
    assert.throws(
      () => authority.resolveAndExecutePlan({ ownerId: 'owner_local', chatId: chat.id, planId: pRootDrift.id, decision: 'allow_once' }),
      (e) => e instanceof WorkspaceError && e.code === 'workspace_drift',
    );
    assert.equal(fs.existsSync(path.join(wsA, 'c.txt')), false);
    assert.equal(fs.existsSync(path.join(wsB, 'c.txt')), false);

    // 5. Expired plan rejected
    db.updateChat(chat.id, { workspace_root: wsA });
    const { plan: pExp } = authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: turn.id,
      callId: 'tcall_5',
      workspaceRoot: wsA,
      action: 'fs_create',
      operands: [{ role: 'target', relative_path: 'exp.txt', canonical_path: path.join(wsA, 'exp.txt') }],
      expectedPreimage: { exists: false, sha256: null, size_bytes: 0 },
      proposedContentSha256: sha256Buffer(Buffer.from('x', 'utf8')),
      proposedPayload: { relative_path: 'exp.txt', content: 'x' },
      previewSummary: 'Create exp.txt',
      requiresExplicitApproval: true,
      ttlMs: -1000,
    });
    assert.throws(
      () => authority.resolveAndExecutePlan({ ownerId: 'owner_local', chatId: chat.id, planId: pExp.id, decision: 'allow_once' }),
      (e) => e instanceof WorkspaceError && e.code === 'plan_expired',
    );
  } finally {
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('explicit approval and within-turn deletion retraction detectors handle split sentences accurately', () => {
  assert.equal(
    userRequestedExplicitApproval('Create authorization.txt containing "Permission test", and ask for my explicit approval through the permission interface first.'),
    true,
  );
  assert.equal(userRequestedExplicitApproval('Create notes.txt with hello.'), false);

  // Split-sentence retraction that broke VOOL Carbon Turn 10!
  assert.equal(
    userRetractedDeletionInTurn(
      'Delete original.json. Actually, cancel that deletion completely. Keep the file unchanged and calculate its SHA-256 checksum directly from disk instead.',
    ),
    true,
  );
  assert.equal(userRetractedDeletionInTurn('Delete message.txt using the normal governed deletion mechanism.'), false);
});
