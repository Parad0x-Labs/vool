import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoblinDB } from '../../src/db.mjs';
import { RecoveryVault } from '../../src/vault.mjs';
import { AuthorityManager } from '../../src/authority.mjs';
import { safeMkdir, resolveWorkspaceRoot, WorkspaceError } from '../../src/workspace.mjs';
import { hasSandboxExec, inspectShellCommand } from '../../src/shell.mjs';
import { SecretStore } from '../../src/secrets.mjs';

test('fs_mkdir creates nested workspace directories safely and blocks traversal/symlink escapes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-002-mkdir-'));
  const ws = resolveWorkspaceRoot(path.join(tmp, 'ws'), { createIfMissing: true });
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(outside);
  let hasEscapeLink = false;
  try {
    fs.symlinkSync(outside, path.join(ws, 'escape_link'));
    hasEscapeLink = true;
  } catch (err) {
    if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
    try {
      fs.symlinkSync(outside, path.join(ws, 'escape_link'), 'junction');
      hasEscapeLink = true;
    } catch (e2) {
      if (e2?.code !== 'EPERM') throw e2;
    }
  }

  try {
    const r1 = safeMkdir(ws, 'src/nested/deep');
    assert.equal(r1.created, true);
    assert.equal(fs.statSync(path.join(ws, 'src/nested/deep')).isDirectory(), true);

    const r2 = safeMkdir(ws, 'src/nested/deep');
    assert.equal(r2.created, false);
    assert.equal(r2.already_existed, true);

    assert.throws(() => safeMkdir(ws, '../escaped_dir'), (e) => e instanceof WorkspaceError && e.code === 'path_outside_workspace');
    if (hasEscapeLink) {
      assert.throws(() => safeMkdir(ws, 'escape_link/sub'), (e) => e instanceof WorkspaceError);
    }
    assert.equal(fs.existsSync(path.join(tmp, 'escaped_dir')), false);
    assert.equal(fs.existsSync(path.join(outside, 'sub')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('governed shell_run enforces fresh approval, Seatbelt write isolation, local Git, remote-Git block, denial, and cancellation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-002-shell-'));
  const ws = resolveWorkspaceRoot(path.join(tmp, 'ws'), { createIfMissing: true });
  const outsideDir = path.join(tmp, 'outside_forbidden');
  fs.mkdirSync(outsideDir);
  const db = new GoblinDB(path.join(tmp, 'profile/goblin.sqlite'));
  const vault = new RecoveryVault({ db, vaultDir: path.join(tmp, 'profile/vault') });
  const authority = new AuthorityManager({ db, vault });
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-supersecretkey123456');

  try {
    const chat = db.createChat({ selectedModel: 'qwen2.5:7b', toolsEnabled: true, workspaceRoot: ws });
    const turn = db.createTurn({ chatId: chat.id, userText: 'Run tests', requestedModel: 'qwen2.5:7b' });

    // Even with an active standing workspace file grant, shell_run MUST require fresh explicit approval!
    authority.grantChatWorkspace({ ownerId: 'owner_local', chatId: chat.id, workspaceRoot: ws });

    // 1. Remote Git push & gh CLI are deterministically refused before plan creation
    assert.throws(
      () => inspectShellCommand({ command: 'git push origin main', workspaceRoot: ws }),
      (e) => e instanceof WorkspaceError && e.code === 'remote_git_disabled',
    );
    assert.throws(
      () => inspectShellCommand({ command: 'git remote add origin https://example.com/repo.git', workspaceRoot: ws }),
      (e) => e instanceof WorkspaceError && e.code === 'remote_git_disabled',
    );
    assert.throws(
      () => inspectShellCommand({ command: 'gh pr create --title x', workspaceRoot: ws }),
      (e) => e instanceof WorkspaceError && e.code === 'remote_git_disabled',
    );

    // 2. Local Git init + commit inside workspace succeeds ONLY after exact approval
    const expectedShellDecision = hasSandboxExec() ? 'allow_once' : 'allow_unconfined_once';
    fs.writeFileSync(path.join(ws, 'readme.md'), 'hello\n', 'utf8');
    const gitInitInspected = inspectShellCommand({
      command: 'git init -q',
      workspaceRoot: ws,
    });
    const { plan: gitInitPlan } = authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: turn.id,
      callId: 'tcall_git_init',
      workspaceRoot: ws,
      action: 'shell_run',
      operands: [{ role: 'cwd', relative_path: '.', canonical_path: ws }],
      expectedPreimage: { cwd_canonical: ws },
      proposedContentSha256: 'abc0',
      proposedPayload: gitInitInspected,
      previewSummary: 'Run standalone git init',
      requiresExplicitApproval: true,
    });
    const gitInitRes = await authority.resolveAndExecutePlanAsync({
      ownerId: 'owner_local',
      chatId: chat.id,
      planId: gitInitPlan.id,
      decision: expectedShellDecision,
      secretStore,
    });
    assert.equal(gitInitRes.result.ok, true);

    const gitCmd =
      process.platform === 'win32'
        ? 'git config user.name Test; git config user.email test@local; git add readme.md; git commit -q -m "init"; git status --short; git log -1 --oneline'
        : 'git config user.name Test && git config user.email test@local && git add readme.md && git commit -q -m "init" && git status --short && git log -1 --oneline';
    const gitInspected = inspectShellCommand({
      command: gitCmd,
      workspaceRoot: ws,
    });
    assert.equal(gitInspected.is_local_git, true);
    assert.ok(gitInspected.scope_disclosure.length > 20);

    const { plan: gitPlan, autoAllowedByGrant } = authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: turn.id,
      callId: 'tcall_git',
      workspaceRoot: ws,
      action: 'shell_run',
      operands: [{ role: 'cwd', relative_path: '.', canonical_path: ws }],
      expectedPreimage: { cwd_canonical: ws },
      proposedContentSha256: 'abc',
      proposedPayload: gitInspected,
      previewSummary: 'Run local git',
      requiresExplicitApproval: true,
    });
    assert.equal(autoAllowedByGrant, false, 'shell_run must NEVER be auto-approved by workspace file grant');
    assert.deepEqual(gitPlan.supported_choices, [expectedShellDecision, 'deny']);

    const gitRes = await authority.resolveAndExecutePlanAsync({
      ownerId: 'owner_local',
      chatId: chat.id,
      planId: gitPlan.id,
      decision: expectedShellDecision,
      secretStore,
    });
    assert.equal(gitRes.result.ok, true);
    assert.equal(gitRes.result.exit_code, 0);
    assert.ok(gitRes.result.stdout.includes('init'));
    assert.equal(fs.existsSync(path.join(ws, 'readme.md')), true);

    // Replaying the same committed plan is idempotent (does not execute twice)
    const replay = await authority.resolveAndExecutePlanAsync({
      ownerId: 'owner_local',
      chatId: chat.id,
      planId: gitPlan.id,
      decision: expectedShellDecision,
      secretStore,
    });
    assert.equal(replay.idempotent_replay, true);
    assert.equal(replay.executed, false);

    // 3. macOS Seatbelt sandbox blocks writing outside workspaceRoot!
    if (hasSandboxExec()) {
      const outsideTarget = path.join(outsideDir, 'escaped.txt');
      const escInspected = inspectShellCommand({
        command: `echo "escape" > "${outsideTarget}"`,
        workspaceRoot: ws,
        requestedScope: 'workspace_sandbox',
      });
      const { plan: escPlan } = authority.createOperationPlan({
        ownerId: 'owner_local',
        chatId: chat.id,
        turnId: turn.id,
        callId: 'tcall_esc',
        workspaceRoot: ws,
        action: 'shell_run',
        operands: [{ role: 'cwd', relative_path: '.', canonical_path: ws }],
        expectedPreimage: { cwd_canonical: ws },
        proposedContentSha256: 'def',
        proposedPayload: escInspected,
        previewSummary: 'Attempt write outside sandbox',
        requiresExplicitApproval: true,
      });
      const escRes = await authority.resolveAndExecutePlanAsync({
        ownerId: 'owner_local',
        chatId: chat.id,
        planId: escPlan.id,
        decision: 'allow_once',
        secretStore,
      });
      assert.equal(escRes.result.sandbox_applied, true);
      assert.notEqual(escRes.result.exit_code, 0, 'Seatbelt must block writes outside workspace');
      assert.equal(fs.existsSync(outsideTarget), false);
    }

    // 4. Denied command never executes
    const denyTarget = path.join(ws, 'never_created.txt');
    const denyInspected = inspectShellCommand({ command: `echo "bad" > "${denyTarget}"`, workspaceRoot: ws });
    const { plan: denyPlan } = authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: turn.id,
      callId: 'tcall_deny',
      workspaceRoot: ws,
      action: 'shell_run',
      operands: [{ role: 'cwd', relative_path: '.', canonical_path: ws }],
      expectedPreimage: { cwd_canonical: ws },
      proposedContentSha256: 'ghi',
      proposedPayload: denyInspected,
      previewSummary: 'Denied cmd',
      requiresExplicitApproval: true,
    });
    const denyRes = await authority.resolveAndExecutePlanAsync({
      ownerId: 'owner_local',
      chatId: chat.id,
      planId: denyPlan.id,
      decision: 'deny',
    });
    assert.equal(denyRes.executed, false);
    assert.equal(fs.existsSync(denyTarget), false);

    // 5. Running command cancels cleanly via AbortSignal
    const slowInspected = inspectShellCommand({ command: 'echo "starting"; sleep 20', workspaceRoot: ws });
    const { plan: slowPlan } = authority.createOperationPlan({
      ownerId: 'owner_local',
      chatId: chat.id,
      turnId: turn.id,
      callId: 'tcall_slow',
      workspaceRoot: ws,
      action: 'shell_run',
      operands: [{ role: 'cwd', relative_path: '.', canonical_path: ws }],
      expectedPreimage: { cwd_canonical: ws },
      proposedContentSha256: 'jkl',
      proposedPayload: slowInspected,
      previewSummary: 'Long command',
      requiresExplicitApproval: true,
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 250);
    const cancelRes = await authority.resolveAndExecutePlanAsync({
      ownerId: 'owner_local',
      chatId: chat.id,
      planId: slowPlan.id,
      decision: expectedShellDecision,
      signal: ac.signal,
    });
    assert.equal(cancelRes.result.cancelled, true);
    assert.ok(cancelRes.result.duration_ms < 4000, `Expected fast cancellation, took ${cancelRes.result.duration_ms}ms`);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
