import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { APP_VERSION, DEFAULT_PORT, REPO_ROOT } from '../../src/config.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { OpenRouterClient } from '../../src/openrouter.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { hasSandboxExec, inspectShellCommand } from '../../src/shell.mjs';
import { ContinuityO1Manager } from '../../src/lab/continuity_o1.mjs';
import { MemoryStore } from '../../src/memory.mjs';
import { GoblinDB } from '../../src/db.mjs';
import { buildEvidenceClaimLedger } from '../../src/lab/evidence_ledger.mjs';

function listenEphemeral(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)),
  );
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body !== undefined ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

async function readSse(res) {
  const raw = await res.text();
  const events = [];
  let curEvent = 'message';
  for (const block of raw.split('\n\n')) {
    const lines = block.split('\n').filter(Boolean);
    if (!lines.length) continue;
    let dataLine = '';
    curEvent = 'message';
    for (const l of lines) {
      if (l.startsWith('event:')) curEvent = l.slice(6).trim();
      else if (l.startsWith('data:')) dataLine += l.slice(5).trim();
    }
    if (dataLine) {
      try {
        events.push({ event: curEvent, data: JSON.parse(dataLine) });
      } catch {
        events.push({ event: curEvent, data: dataLine });
      }
    }
  }
  return { status: res.status, raw, events };
}

function createScriptedOllama(scriptRef) {
  return http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:rc23', size: 1000 }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model_info: { 'qwen35.context_length': 32768 } }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/chat') {
      let raw = '';
      for await (const ch of req) raw += ch;
      const parsed = JSON.parse(raw || '{}');
      if (typeof scriptRef.onRequest === 'function') scriptRef.onRequest(parsed);
      const step = scriptRef.queue.shift() || { content: 'Done.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const msg = { role: 'assistant', content: step.content || '' };
      if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
        msg.tool_calls = step.tool_calls.map((tc, idx) => ({
          id: tc.id || `call_${idx + 1}`,
          function: { name: tc.name, arguments: tc.arguments || {} },
        }));
      }
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: msg, done: false })}\n`);
      res.write(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 90,
          eval_count: 18,
        })}\n`,
      );
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
}

test('F019-30.1 (R6-01): Fail-closed Action PIN gate returns 403 action_pin_not_configured when no PIN is set, sets PIN when set_action_pin=true, and rejects wrong PIN with 403 invalid_action_pin', async () => {
  const scriptRef = { queue: [] };
  const mockOllama = createScriptedOllama(scriptRef);
  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc23-pin-'));
  const profileDir = path.join(tmp, 'profile');
  const workspaceBase = path.join(tmp, 'workspace');
  const secretStore = new SecretStore({ mode: 'memory' });

  const app = createGoblinServer({ port: 0, profileDir, workspaceBase, ollamaUrl, secretStore });
  const { url } = await app.start();
  try {
    await app.extensionManager.upsertManagedSkill({
      skillsDir: path.join(profileDir, 'skills'),
      id: 'pin-demo',
      description: 'PIN-protected test skill',
      instructions: '# PIN Demo\nUse `scripts/vault_op.mjs`.',
      write_entrypoints: ['scripts/vault_op.mjs'],
      pin_entrypoints: ['scripts/vault_op.mjs'],
      files: [{ path: 'scripts/vault_op.mjs', content: 'process.stdout.write("PIN_OP_EXECUTED\\n");\n' }],
      enable: true,
      auto_authorize_skill_run: true,
    });

    const chat = (await reqJson(url, '/api/chats', { method: 'POST', body: { selected_model: 'qwen3.5:9b' } })).data.chat;
    scriptRef.queue.push(
      {
        tool_calls: [
          {
            name: 'ext_skill_run',
            arguments: { skill_id: 'pin-demo', entrypoint: 'scripts/vault_op.mjs', mode: 'write', args: [] },
          },
        ],
      },
      { content: 'PIN action completed.' },
    );

    const sse1 = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Run vault_op' }),
      }),
    );
    const appr1 = sse1.events.find((e) => e.event === 'approval_required');
    assert.ok(appr1, 'PIN entrypoint must pause for approval');
    const planId1 = appr1.data.plan.id;
    assert.equal(appr1.data.plan.proposed_payload.pin_required, true);

    // 1. No Action PIN configured AND set_action_pin !== true -> MUST fail closed with 403 action_pin_not_configured!
    const noPinRes = await reqJson(url, `/api/chats/${chat.id}/approvals/${planId1}`, {
      method: 'POST',
      body: { decision: 'allow_once' },
    });
    assert.equal(noPinRes.status, 403);
    assert.equal(noPinRes.data.error_code, 'action_pin_not_configured');
    assert.equal(app.authority.getPlan(planId1).status, 'pending', 'Plan must remain pending after 403 block');

    // 2. Invalid PIN format with set_action_pin: true -> 400 invalid_action_pin_format
    const badFmtRes = await reqJson(url, `/api/chats/${chat.id}/approvals/${planId1}`, {
      method: 'POST',
      body: { decision: 'allow_once', set_action_pin: true, action_pin: '12ab' },
    });
    assert.equal(badFmtRes.status, 400);
    assert.equal(badFmtRes.data.error_code, 'invalid_action_pin_format');

    // 3. Valid set_action_pin: true + 4-6 digit PIN -> configures PIN and executes plan!
    const setOkSse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/approvals/${planId1}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once', set_action_pin: true, action_pin: '4829' }),
      }),
    );
    assert.equal(setOkSse.status, 200);
    assert.equal(app.authority.getPlan(planId1).status, 'committed');

    // 4. Second PIN-protected plan: wrong PIN -> 403 invalid_action_pin; right PIN -> 200 committed
    scriptRef.queue.push(
      {
        tool_calls: [
          {
            name: 'ext_skill_run',
            arguments: { skill_id: 'pin-demo', entrypoint: 'scripts/vault_op.mjs', mode: 'write', args: [] },
          },
        ],
      },
      { content: 'Second PIN action completed.' },
    );
    const sse2 = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Run vault_op again' }),
      }),
    );
    const planId2 = sse2.events.find((e) => e.event === 'approval_required').data.plan.id;

    const wrongPinRes = await reqJson(url, `/api/chats/${chat.id}/approvals/${planId2}`, {
      method: 'POST',
      body: { decision: 'allow_once', action_pin: '0000' },
    });
    assert.equal(wrongPinRes.status, 403);
    assert.equal(wrongPinRes.data.error_code, 'invalid_action_pin');

    const rightPinSse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/approvals/${planId2}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once', action_pin: '4829' }),
      }),
    );
    assert.equal(rightPinSse.status, 200);
    assert.equal(app.authority.getPlan(planId2).status, 'committed');
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-30.2 (R6-02): Non-UTC timezone offsets (+02:00, -05:00) canonicalize to UTC Z in continuity_followups, fire on time in pumpDueFollowups, and heal legacy rows on startup', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc23-tz-'));
  const profileDir = path.join(tmp, 'profile');
  const workspaceBase = path.join(tmp, 'workspace');
  const secretStore = new SecretStore({ mode: 'memory' });

  const app = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase,
    ollamaUrl: 'http://127.0.0.1:1',
    secretStore,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
    allowTestClock: true,
  });
  const { url } = await app.start();
  try {
    await reqJson(url, '/api/continuity/test-clock', {
      method: 'POST',
      body: { now_iso: '2026-12-22T07:40:00.000Z' },
    });

    const sched = app.continuity.scheduleFollowup({
      ownerId: app.config.ownerId,
      subject: 'Standup reminder offset test',
      triggerMode: 'after_time',
      dueAfter: '2026-12-22T09:43:03+02:00',
      expiresAt: '2026-12-23T02:43:03-05:00',
      authorized: true,
    });
    assert.equal(sched.ok, true);
    assert.equal(sched.followup.due_after, '2026-12-22T07:43:03.000Z');
    assert.equal(sched.followup.expires_at, '2026-12-23T07:43:03.000Z');

    const rawRow = app.db.db.prepare('SELECT due_after, expires_at FROM continuity_followups WHERE id = ?').get(sched.followup.id);
    assert.equal(rawRow.due_after, '2026-12-22T07:43:03.000Z');
    assert.equal(rawRow.expires_at, '2026-12-23T07:43:03.000Z');

    // Before due time (07:43:02Z): must NOT fire
    await reqJson(url, '/api/continuity/test-clock', {
      method: 'POST',
      body: { now_iso: '2026-12-22T07:43:02.000Z' },
    });
    const earlyPump = await reqJson(url, '/api/notifications/pump', { method: 'POST', body: {} });
    assert.equal(earlyPump.data.fired.length, 0);

    // Right after due time (07:43:04Z): MUST fire in pumpDueFollowups!
    await reqJson(url, '/api/continuity/test-clock', {
      method: 'POST',
      body: { now_iso: '2026-12-22T07:43:04.000Z' },
    });
    const duePump = await reqJson(url, '/api/notifications/pump', { method: 'POST', body: {} });
    assert.equal(duePump.data.fired.length, 1);
    assert.equal(duePump.data.fired[0].ref_id, sched.followup.id);
  } finally {
    await app.stop();
  }

  // Startup migration check: legacy non-Z pending rows heal automatically when ContinuityO1Manager boots
  const db2 = new GoblinDB(path.join(profileDir, 'goblin.sqlite'));
  try {
    db2.db
      .prepare(
        `INSERT INTO continuity_followups (
          id, owner_id, subject, normalized_topic, topic_hash,
          sensitivity, permission_state, trigger_mode, due_after, expires_at,
          status, created_at, updated_at
        ) VALUES ('fup_legacy_tz', 'owner_local', 'Legacy offset row', 'legacy_offset_row', 'hash_leg', 'ordinary', 'authorized', 'after_time', '2026-12-22T11:15:00+02:00', '2026-12-22T18:00:00-05:00', 'pending', '2026-12-22T07:00:00.000Z', '2026-12-22T07:00:00.000Z')`,
      )
      .run();
    const mem2 = new MemoryStore(db2);
    new ContinuityO1Manager({ db: db2, memoryStore: mem2 });
    const healed = db2.db.prepare('SELECT due_after, expires_at FROM continuity_followups WHERE id = ?').get('fup_legacy_tz');
    assert.equal(healed.due_after, '2026-12-22T09:15:00.000Z');
    assert.equal(healed.expires_at, '2026-12-22T23:00:00.000Z');
  } finally {
    db2.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-30.3 (R6-03): Scratchpad / auto-granted shell_run streams incremental shell_output SSE chunks live before tool_call_result', async () => {
  const scriptRef = {
    queue: [
      {
        tool_calls: [
          {
            name: 'shell_run',
            arguments: {
              command:
                process.platform === 'win32'
                  ? 'Write-Output LIVE_CHUNK_1; Start-Sleep -Milliseconds 120; Write-Output LIVE_CHUNK_2'
                  : 'printf "LIVE_CHUNK_1\\n"; sleep 0.12; printf "LIVE_CHUNK_2\\n"',
            },
          },
        ],
      },
      { content: 'Streamed shell output complete.' },
    ],
  };
  const mockOllama = createScriptedOllama(scriptRef);
  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc23-shellstream-'));

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    if (!hasSandboxExec()) {
      await reqJson(url, '/api/settings', { method: 'PATCH', body: { default_permission_mode: 'host_yolo' } });
    }
    const chat = (await reqJson(url, '/api/chats', { method: 'POST', body: { selected_model: 'qwen3.5:9b' } })).data.chat;
    const sse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Run streaming printf in scratchpad' }),
      }),
    );

    assert.equal(sse.events.some((e) => e.event === 'approval_required'), false, 'Scratchpad shell_run must auto-execute');
    const firstShellIdx = sse.events.findIndex((e) => e.event === 'shell_output');
    const toolResIdx = sse.events.findIndex((e) => e.event === 'tool_call_result');
    assert.ok(firstShellIdx !== -1, 'Expected live shell_output SSE events on auto-granted shell_run');
    assert.ok(toolResIdx !== -1, 'Expected tool_call_result SSE event');
    assert.ok(firstShellIdx < toolResIdx, `Expected shell_output (${firstShellIdx}) before tool_call_result (${toolResIdx})`);

    const combinedChunks = sse.events
      .filter((e) => e.event === 'shell_output')
      .map((e) => e.data.text || '')
      .join('');
    assert.ok(combinedChunks.includes('LIVE_CHUNK_1'));
    assert.ok(combinedChunks.includes('LIVE_CHUNK_2'));
    assert.ok(sse.events[firstShellIdx].data.plan_id, 'shell_output event must carry plan_id');
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-30.4 (R6-10): Read-only local Git commands auto-execute with 0 popups in standard mode, mutating/chained Git still requires approval, and workspace tree reports git_status', async () => {
  const scriptRef = { queue: [] };
  const mockOllama = createScriptedOllama(scriptRef);
  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc23-git-'));
  const repoDir = path.join(tmp, 'ext-git-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.js'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'feat: initial'], { cwd: repoDir, stdio: 'ignore' });

  // Unit assertions on inspectShellCommand
  for (const okCmd of ['git status', 'git status --short', 'git diff', 'git log -n 3', 'git show HEAD', 'git rev-parse --short HEAD', 'git branch', 'git branch --show-current', 'git branch -vv']) {
    const ins = inspectShellCommand({ command: okCmd, workspaceRoot: repoDir });
    assert.equal(ins.is_readonly_local_git, true, `Expected is_readonly_local_git=true for: ${okCmd}`);
  }
  for (const mutCmd of [
    'git commit -m "x"',
    'git add .',
    'git init',
    'git branch -D feat',
    'git branch -d feat',
    'git branch -m old new',
    'git branch new-branch-name',
    'git checkout -b feat',
    'git reset --hard',
    'git tag v1.0',
    'git status && echo pwn',
    'git status; ls',
    'git status | cat',
    'git diff > out.patch',
    'git diff --output=/tmp/x',
    'git diff --output=inside.patch',
    'git diff --ext-diff',
    'git -c diff.external=sh diff',
  ]) {
    const ins = inspectShellCommand({ command: mutCmd, workspaceRoot: repoDir });
    assert.equal(ins.is_readonly_local_git, false, `Expected is_readonly_local_git=false for: ${mutCmd}`);
  }

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    const chat = (await reqJson(url, '/api/chats', { method: 'POST', body: { selected_model: 'qwen3.5:9b' } })).data.chat;
    // Bind external host Git repo (NOT a managed scratchpad, and 0 standing grants!)
    const bindRes = await reqJson(url, `/api/chats/${chat.id}/workspace`, { method: 'POST', body: { path: repoDir } });
    assert.equal(bindRes.status, 200);

    // Clean repo git_status
    const treeClean = await reqJson(url, `/api/chats/${chat.id}/workspace/tree`);
    assert.deepEqual(treeClean.data.git_status, { branch: 'main', dirty_count: 0 });

    // Dirty repo git_status (1 modified + 1 untracked = 2 dirty)
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 2;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'hello\n', 'utf8');
    const treeDirty = await reqJson(url, `/api/chats/${chat.id}/workspace/tree`);
    assert.deepEqual(treeDirty.data.git_status, { branch: 'main', dirty_count: 2 });
    const chatGet = await reqJson(url, `/api/chats/${chat.id}`);
    assert.deepEqual(chatGet.data.git_status, { branch: 'main', dirty_count: 2 });

    // Read-only git commands auto-execute with 0 approval popups in standard mode
    scriptRef.queue.push(
      {
        tool_calls: [
          { name: 'shell_run', arguments: { command: 'git status --short' } },
          { name: 'shell_run', arguments: { command: 'git diff' } },
          { name: 'shell_run', arguments: { command: 'git log -n 3' } },
          { name: 'shell_run', arguments: { command: 'git branch --show-current' } },
        ],
      },
      { content: 'Inspected git state cleanly.' },
    );
    const roSse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Check git status, diff, log, and current branch.' }),
      }),
    );
    assert.equal(roSse.events.some((e) => e.event === 'approval_required'), false, 'Read-only git commands must not prompt in standard mode');
    const roResults = roSse.events.filter((e) => e.event === 'tool_call_result');
    assert.equal(roResults.length, 4);
    assert.ok(roResults.every((r) => r.data.tool_call.status === 'ok'));

    // Explicit user confirmation request MUST still pause for approval!
    scriptRef.queue.push({ tool_calls: [{ name: 'shell_run', arguments: { command: 'git status' } }] });
    const explicitSse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Ask me for approval before running git status.' }),
      }),
    );
    assert.equal(explicitSse.events.some((e) => e.event === 'approval_required'), true);
    await reqJson(url, `/api/chats/${chat.id}/cancel`, { method: 'POST', body: {} });

    // Strict mode MUST also pause for approval!
    await reqJson(url, '/api/settings', { method: 'PATCH', body: { default_permission_mode: 'strict' } });
    scriptRef.queue.push({ tool_calls: [{ name: 'shell_run', arguments: { command: 'git status' } }] });
    const strictSse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Check git status.' }),
      }),
    );
    assert.equal(strictSse.events.some((e) => e.event === 'approval_required'), true);
    await reqJson(url, `/api/chats/${chat.id}/cancel`, { method: 'POST', body: {} });

    // Back to standard mode: mutating git command MUST still pause for approval!
    await reqJson(url, '/api/settings', { method: 'PATCH', body: { default_permission_mode: 'standard' } });
    scriptRef.queue.push({ tool_calls: [{ name: 'shell_run', arguments: { command: 'git commit -a -m "mutating"' } }] });
    const mutSse = await readSse(
      await fetch(`${url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Commit all changes.' }),
      }),
    );
    assert.equal(mutSse.events.some((e) => e.event === 'approval_required'), true);
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-30.5 (R6-09): A02 trust_workspace contract preserved, isolated scratchpad auto-allows fs_overwrite, and allow_workspace on fs_overwrite upgrades to workspace_yolo without fs_delete', async () => {
  const scriptRef = { queue: [] };
  const mockOllama = createScriptedOllama(scriptRef);
  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc23-overwrite-'));
  const boundDir = path.join(tmp, 'bound-project');
  fs.mkdirSync(boundDir, { recursive: true });
  fs.writeFileSync(path.join(boundDir, 'mod.js'), 'v1\n', 'utf8');

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    // 1. Isolated scratchpad auto-allows fs_create AND fs_overwrite with 0 popups
    const scratchChat = (await reqJson(url, '/api/chats', { method: 'POST', body: { selected_model: 'qwen3.5:9b' } })).data.chat;
    scriptRef.queue.push(
      { tool_calls: [{ name: 'fs_write', arguments: { path: 'draft.txt', content: 'first\n' } }] },
      { tool_calls: [{ name: 'fs_write', arguments: { path: 'draft.txt', content: 'second\n', overwrite: true } }] },
      { content: 'Scratchpad rewrite done.' },
    );
    const scratchSse = await readSse(
      await fetch(`${url}/api/chats/${scratchChat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Create and rewrite draft.txt' }),
      }),
    );
    assert.equal(scratchSse.events.some((e) => e.event === 'approval_required'), false);
    assert.equal(fs.readFileSync(path.join(scratchChat.workspace_root, 'draft.txt'), 'utf8'), 'second\n');

    // 2. Bound host folder: A02 contract (trust_workspace has fs_overwrite: false), but fs_overwrite card offers allow_workspace!
    const hostChat = (await reqJson(url, '/api/chats', { method: 'POST', body: { selected_model: 'qwen3.5:9b' } })).data.chat;
    await reqJson(url, `/api/chats/${hostChat.id}/workspace`, { method: 'POST', body: { path: boundDir } });
    const gTrust = (
      await reqJson(url, `/api/chats/${hostChat.id}/workspace-grant`, {
        method: 'POST',
        body: { mode: 'trust_workspace' },
      })
    ).data.workspace_grant;
    assert.equal(gTrust.mode, 'trust_workspace');
    assert.equal(gTrust.allowed_actions.includes('fs_overwrite'), false, 'A02 contract must remain intact');

    scriptRef.queue.push(
      { tool_calls: [{ name: 'fs_read', arguments: { path: 'mod.js' } }] },
      { tool_calls: [{ name: 'fs_write', arguments: { path: 'mod.js', content: 'v2\n', overwrite: true } }] },
      { content: 'Updated mod.js to v2.' },
    );
    const ovSse1 = await readSse(
      await fetch(`${url}/api/chats/${hostChat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Rewrite mod.js to v2' }),
      }),
    );
    const appr = ovSse1.events.find((e) => e.event === 'approval_required');
    assert.ok(appr, 'trust_workspace must still ask once on first fs_overwrite');
    assert.ok(appr.data.plan.supported_choices.includes('allow_workspace'), 'fs_overwrite must offer allow_workspace');

    const resumeSse = await readSse(
      await fetch(`${url}/api/chats/${hostChat.id}/approvals/${appr.data.plan.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_workspace' }),
      }),
    );
    assert.equal(resumeSse.status, 200);
    assert.equal(fs.readFileSync(path.join(boundDir, 'mod.js'), 'utf8'), 'v2\n');

    // Grant is now upgraded to workspace_yolo WITHOUT fs_delete!
    const afterChat = (await reqJson(url, `/api/chats/${hostChat.id}`)).data;
    assert.equal(afterChat.workspace_grant.mode, 'workspace_yolo');
    assert.equal(afterChat.workspace_grant.allow_vault_delete, false);
    assert.equal(afterChat.workspace_grant.allowed_actions.includes('fs_overwrite'), true);
    assert.equal(afterChat.workspace_grant.allowed_actions.includes('fs_delete'), false);

    // Subsequent fs_overwrite auto-commits with 0 popups, while fs_delete STILL prompts!
    scriptRef.queue.push(
      { tool_calls: [{ name: 'fs_read', arguments: { path: 'mod.js' } }] },
      { tool_calls: [{ name: 'fs_write', arguments: { path: 'mod.js', content: 'v3\n', overwrite: true } }] },
      { tool_calls: [{ name: 'fs_delete', arguments: { path: 'mod.js' } }] },
    );
    const ovSse2 = await readSse(
      await fetch(`${url}/api/chats/${hostChat.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Rewrite mod.js to v3 then delete it' }),
      }),
    );
    assert.equal(fs.readFileSync(path.join(boundDir, 'mod.js'), 'utf8'), 'v3\n');
    const delAppr = ovSse2.events.find((e) => e.event === 'approval_required');
    assert.ok(delAppr, 'fs_delete must remain approval-gated');
    assert.equal(delAppr.data.plan.action, 'fs_delete');
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-30.6 (R6-04, R6-05, R6-07, R6-08, R6-11): Skill exit-code ledger, model_changes in JSON audit export, 2-retry OpenRouter stream drop, model alias/deleted_files/auto-attachments, and close_paused_continuation vs L09', async () => {
  // 1. R6-04: evidence_ledger verifies ext_skill_run exit codes
  const skillLedgerOk = buildEvidenceClaimLedger({
    assistantText: 'secret_guard finished with exit code 1 due to a staged .env file.',
    toolCalls: [
      {
        call_index: 1,
        tool_name: 'ext_skill_run',
        status: 'failed',
        observation: { ok: false, skill_id: 'git-pilot', entrypoint: 'scripts/secret_guard.mjs', exit_code: 1 },
      },
    ],
  });
  assert.equal(skillLedgerOk.verified_count, 1);
  assert.equal(skillLedgerOk.contradicted_count, 0);
  assert.equal(skillLedgerOk.claims[0].status, 'verified_by_receipt');

  const skillLedgerBad = buildEvidenceClaimLedger({
    assistantText: 'secret_guard passed cleanly with exit code 0.',
    toolCalls: [
      {
        call_index: 1,
        tool_name: 'ext_skill_run',
        status: 'failed',
        observation: { ok: false, skill_id: 'git-pilot', entrypoint: 'scripts/secret_guard.mjs', exit_code: 1 },
      },
    ],
  });
  assert.equal(skillLedgerBad.contradicted_count, 1);

  // 2. R6-07: OpenRouterClient recovers across 2 consecutive mid-stream drops (400ms + 800ms) on attempt #3
  let streamHits = 0;
  const dropServer = http.createServer((req, res) => {
    if (req.url !== '/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    streamHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (streamHits <= 2) {
      res.write(
        `data: ${JSON.stringify({
          id: `drop-${streamHits}`,
          choices: [{ index: 0, delta: { reasoning: 'thinking...' }, finish_reason: null }],
        })}\n\n`,
      );
      setTimeout(() => res.end(), 10);
      return;
    }
    res.write(
      `data: ${JSON.stringify({
        id: 'ok-3',
        model: 'openai/gpt-5.4',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Recovered on retry #2!' }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'ok-3',
        model: 'openai/gpt-5.4',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 50, completion_tokens: 6 },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const dropUrl = await listenEphemeral(dropServer);
  try {
    const orSecret = new SecretStore({ mode: 'memory' });
    orSecret.setSecret('openrouter_api_key', 'sk-or-v1-rc23-retry-test-000000');
    const client = new OpenRouterClient({ baseUrl: dropUrl, secretStore: orSecret });
    const out = await client.streamChat({
      model: 'openai/gpt-5.4',
      messages: [{ role: 'user', content: 'ping' }],
      onDelta: () => {},
    });
    assert.equal(streamHits, 3);
    assert.equal(out.retryCount, 2);
    assert.equal(out.contentText, 'Recovered on retry #2!');
  } finally {
    await closeServer(dropServer);
  }

  // 3. R6-05, R6-08, R6-11 server integration checks
  const receivedPayloads = [];
  const scriptRef = {
    queue: [],
    onRequest: (p) => receivedPayloads.push(p),
  };
  const mockOllama = createScriptedOllama(scriptRef);
  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc23-polish-'));

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    // R6-08a: POST /api/chats and PATCH /api/chats/:id accept `model` alias
    const created = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { provider: 'ollama', model: 'qwen3.5:9b', title: 'Alias Chat' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.chat.selected_model, 'qwen3.5:9b');
    const chatId = created.data.chat.id;

    const patched = await reqJson(url, `/api/chats/${chatId}`, {
      method: 'PATCH',
      body: { model: 'qwen3.5:9b-alt' },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.chat.selected_model, 'qwen3.5:9b-alt');
    await reqJson(url, `/api/chats/${chatId}`, { method: 'PATCH', body: { selected_model: 'qwen3.5:9b' } });

    // Verify R6-05 JSON audit export includes `model_changes` recorded by the PATCH model switches above
    const auditRes = await reqJson(url, `/api/chats/${chatId}/export?format=json`);
    assert.equal(auditRes.status, 200);
    assert.ok(Array.isArray(auditRes.data.model_changes));
    assert.equal(auditRes.data.model_changes.length, 2);
    assert.equal(auditRes.data.model_changes[1].to_model, 'ollama:qwen3.5:9b');

    // R6-08b: GET /api/chats/:id includes `deleted_files` from RecoveryVault
    const tDel = app.db.createTurn({ chatId, userText: 'delete temp.txt', requestedModel: 'qwen3.5:9b' });
    app.db.updateTurn(tDel.id, { status: 'completed' });
    fs.mkdirSync(created.data.chat.workspace_root, { recursive: true });
    fs.writeFileSync(path.join(created.data.chat.workspace_root, 'temp.txt'), 'trashed\n', 'utf8');
    app.vault.deleteFile({
      ownerId: app.config.ownerId,
      chatId,
      turnId: tDel.id,
      planId: 'plan_del_test',
      workspaceRoot: created.data.chat.workspace_root,
      relativePath: 'temp.txt',
      expectedSha256: 'c6c22e6fce9aeea2f019b7f31c76c81652ed9c0b678eadccc676e39182b37c57',
    });
    const chatState = await reqJson(url, `/api/chats/${chatId}`);
    assert.equal(chatState.status, 200);
    assert.ok(Array.isArray(chatState.data.deleted_files));
    assert.equal(chatState.data.deleted_files.length, 1);
    assert.equal(chatState.data.deleted_files[0].relative_path, 'temp.txt');

    // R6-08c: Omitted `attachment_ids` binds pending attachments; explicit `attachment_ids: []` binds none
    const att1 = (
      await reqJson(url, `/api/chats/${chatId}/attachments`, {
        method: 'POST',
        body: { filename: 'note1.txt', mime_type: 'text/plain', content_base64: Buffer.from('ATTACHMENT_ONE_BODY').toString('base64') },
      })
    ).data.attachment;
    assert.ok(att1.id);

    // Explicit `attachment_ids: []` -> attaches none, leaves att1 pending
    scriptRef.queue.push({ content: 'No attachment bound.' });
    await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hello without attachment', attachment_ids: [] }),
      }),
    );
    const afterEmptyArr = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(afterEmptyArr.pending_attachments.length, 1, 'Explicit attachment_ids: [] must leave pending attachment unbound');

    // Omitted `attachment_ids` -> automatically binds pending att1 to the new turn!
    scriptRef.queue.push({ content: 'Read attached note1.' });
    const autoBindSse = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Summarize my pending attachment' }),
      }),
    );
    const doneTurnId = autoBindSse.events.find((e) => e.event === 'turn_done').data.turn.id;
    const afterOmitted = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(afterOmitted.pending_attachments.length, 0, 'Omitted attachment_ids must consume pending attachment');
    assert.equal(afterOmitted.attachments_by_turn[doneTurnId]?.length, 1);
    assert.equal(afterOmitted.attachments_by_turn[doneTurnId][0].id, att1.id);

    // R6-11: Raw POST /messages without close_paused_continuation preserves L09 (409), while close_paused_continuation: true supersedes cleanly!
    const pausedTurn = app.db.createTurn({ chatId, userText: 'Long 18-step task', requestedModel: 'qwen3.5:9b' });
    app.db.updateTurn(pausedTurn.id, { status: 'needs_continuation', error_code: 'step_budget_reached' });

    const rawBlocked = await reqJson(url, `/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: { text: 'Raw call without flag' },
    });
    assert.equal(rawBlocked.status, 409, 'L09 contract: raw POST without close_paused_continuation must return 409');
    assert.equal(rawBlocked.data.active_owner.phase, 'needs_continuation');

    scriptRef.queue.push({ content: 'Superseded paused continuation in 1 Enter press!' });
    const superSse = await readSse(
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'New prompt from composer', close_paused_continuation: true }),
      }),
    );
    assert.equal(superSse.status, 200);
    assert.equal(app.db.getTurn(pausedTurn.id).status, 'cancelled');
    assert.equal(app.db.getTurn(pausedTurn.id).error_code, 'superseded_by_new_message');
    const finalDone = superSse.events.find((e) => e.event === 'turn_done');
    assert.ok(finalDone);
    assert.equal(finalDone.data.turn.assistant_text, 'Superseded paused continuation in 1 Enter press!');
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-30.7: Smart Message Timestamps (<time class="msg-smart-clock"> Today / Yesterday / Older + Sent -> Replied hover title), strict CSP, and RC23 <= +95 net src/ LOC zero-bloat gate', () => {
  // 1. Strict CSP & zero inline style / innerHTML check across public/
  const publicDir = path.join(REPO_ROOT, 'public');
  for (const name of fs.readdirSync(publicDir)) {
    if (!/\.(html|js|mjs|css)$/.test(name)) continue;
    const raw = fs.readFileSync(path.join(publicDir, name), 'utf8');
    if (name.endsWith('.html')) {
      assert.equal(/\sstyle\s*=\s*["']/i.test(raw), false, `${name} must contain zero inline style="" attributes`);
    }
    if (name.endsWith('.js') || name.endsWith('.mjs')) {
      const noComments = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.equal(/\.\s*(innerHTML|outerHTML)\s*=/.test(noComments), false, `${name} must not assign innerHTML/outerHTML`);
      assert.equal(/insertAdjacentHTML\s*\(/.test(noComments), false, `${name} must not call insertAdjacentHTML`);
      assert.equal(/setAttribute\s*\(\s*['"]style['"]/.test(noComments), false, `${name} must not set inline style`);
    }
  }

  // 2. Extract and verify formatSmartMessageTimestamp + <time class="msg-smart-clock"> builders from public/app.js
  const appJs = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
  const startIdx = appJs.indexOf('function resolveTimestampLocale()');
  const endIdx = appJs.indexOf('function formatWorkspaceGitBadgeInfo(');
  assert.ok(startIdx !== -1 && endIdx > startIdx, 'Smart timestamp helpers must exist in public/app.js');
  const snippet = appJs.slice(startIdx, endIdx);

  const makeMockDoc = () => ({
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        className: '',
        dateTime: '',
        title: '',
        textContent: '',
        attrs: {},
        removeAttribute(k) {
          delete this.attrs[k];
        },
      };
    },
  });

  const ctx = vm.createContext({
    Intl,
    Date,
    Number,
    Math,
    String,
    Boolean,
    navigator: { language: 'en-GB' }, // deterministic 24h English locale
    getActiveUiLanguage: () => 'en',
    document: makeMockDoc(),
    window: {},
  });
  vm.runInContext(snippet, ctx);

  const nowRef = new Date(2026, 11, 22, 14, 0, 0); // Local Dec 22, 2026 14:00:00
  const todayIso = new Date(2026, 11, 22, 9, 30, 15).toISOString();
  const yesterdayIso = new Date(2026, 11, 21, 23, 14, 5).toISOString();
  const olderSameYearIso = new Date(2026, 11, 20, 18, 5, 0).toISOString();
  const olderDiffYearIso = new Date(2025, 11, 20, 18, 5, 0).toISOString();

  const fmtToday = ctx.window.formatSmartMessageTimestamp(todayIso, nowRef);
  const fmtYesterday = ctx.window.formatSmartMessageTimestamp(yesterdayIso, nowRef);
  const fmtSameYear = ctx.window.formatSmartMessageTimestamp(olderSameYearIso, nowRef);
  const fmtDiffYear = ctx.window.formatSmartMessageTimestamp(olderDiffYearIso, nowRef);

  assert.match(fmtToday, /^0?9:30(?:\s?[AP]M)?$/i);
  assert.match(fmtYesterday, /^Yesterday · 23:14$/);
  assert.match(fmtSameYear, /^(?:20 Dec|Dec 20) · 18:05$/);
  assert.match(fmtDiffYear, /^(?:20 Dec 2025|Dec 20, 2025) · 18:05$/);

  const asstClock = vm.runInContext(
    `buildAssistantSmartClock(${JSON.stringify({
      created_at: '2026-12-22T07:30:00.000Z',
      completed_at: '2026-12-22T07:30:04.200Z',
      metrics: { end_to_end_wall_ms: 4200 },
    })})`,
    ctx,
  );
  assert.equal(asstClock.tagName, 'TIME');
  assert.ok(asstClock.className.includes('msg-smart-clock'));
  assert.equal(asstClock.dateTime, '2026-12-22T07:30:04.200Z');
  assert.match(asstClock.title, /^Sent: .+ → Replied: .+ \(4\.2s\)$/);

  // Verify everyday-more-meta 3-dots overflow menu remains intact
  assert.ok(appJs.includes("className: 'everyday-more-meta'"), '3-dots overflow menu must remain intact');

  // 3. RC23 Release Identity & Hard Zero-Bloat Gates vs foundation-019-desktop-rc22-frozen
  assert.equal(APP_VERSION, '1.0.6');
  assert.equal(DEFAULT_PORT, 41866);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.0.6');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  let _hasTags = false;
  try {
    execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc22-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' });
    execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc23-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' });
    _hasTags = true;
  } catch { _hasTags = false; }
  if (_hasTags) {
  const cargoDiff = execFileSync('git', ['diff', 'foundation-019-desktop-rc22-frozen', 'foundation-019-desktop-rc23-frozen', '--', 'desktop/src-tauri/Cargo.toml'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const addedCargoDeps = cargoDiff
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++') && !l.startsWith('+version ='));
  assert.deepEqual(addedCargoDeps, [], 'Must add 0 new Rust crates in Cargo.toml');

  const addedFilesRaw = execFileSync('git', ['diff', '--diff-filter=A', '--name-only', 'foundation-019-desktop-rc22-frozen', 'foundation-019-desktop-rc23-frozen', '--', 'src/'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  assert.equal(addedFilesRaw, '', `Must add 0 new src/ files vs RC22, found: ${addedFilesRaw}`);

  const numstat = execFileSync('git', ['diff', '--numstat', 'foundation-019-desktop-rc22-frozen', 'foundation-019-desktop-rc23-frozen', '--', 'src/'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  let added = 0;
  let deleted = 0;
  for (const line of numstat.split(/\r?\n/).filter(Boolean)) {
    const [a, d] = line.split(/\t/);
    added += Number(a) || 0;
    deleted += Number(d) || 0;
  }
  const netLoc = added - deleted;
  assert.ok(netLoc <= 95, `Expected net src/ LOC strictly <= +95 vs RC22, got ${netLoc} (+${added}/-${deleted})`);

  const orDiff = execFileSync('git', ['diff', 'foundation-019-desktop-rc22-frozen', 'foundation-019-desktop-rc23-frozen', '--', 'src/openrouter.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(orDiff.includes('resolveOpenRouterCacheStrategy'), false, 'resolveOpenRouterCacheStrategy must remain untouched');
  assert.equal(orDiff.includes('#formatMessages'), false, '#formatMessages must remain untouched');
  }
});
