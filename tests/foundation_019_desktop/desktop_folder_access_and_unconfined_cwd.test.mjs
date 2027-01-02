import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { APP_VERSION } from '../../src/config.mjs';
import { extractScopedGrantExecutable } from '../../src/authority.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { inspectShellCommand } from '../../src/shell.mjs';
import { buildExecutionSummary, compactObservationForWire } from '../../src/tools.mjs';
import { resolveApprovedHostDirectory, safeListDirectory } from '../../src/workspace.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...(opts.headers || {}) },
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : null };
}

async function postSse(baseUrl, pathname, body = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, text };
}

async function startScriptedOllama(handler) {
  const requests = [];
  const srv = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.40.19-f19-mock' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: [
            {
              name: 'qwen3.5:9b',
              model: 'qwen3.5:9b',
              size: 6_000_000_000,
              digest: 'sha256:f19desktop00112233445566778899aa',
              details: { family: 'qwen35', parameter_size: '9B', quantization_level: 'NVFP4' },
            },
          ],
        }),
      );
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools', 'thinking'],
          model_info: { 'qwen35.context_length': 32768 },
        }),
      );
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      const step = handler(body, requests.length);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (step.toolCalls) {
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: step.toolCalls.map((tc, i) => ({
                id: tc.id || `tc_${requests.length}_${i + 1}`,
                function: { name: tc.name, arguments: tc.arguments || {} },
              })),
            },
            done: false,
          })}\n`,
        );
      } else {
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: { role: 'assistant', content: step.content || 'Done.' },
            done: false,
          })}\n`,
        );
      }
      return res.end(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 350,
          prompt_eval_cached_count: 250,
          eval_count: 18,
          load_duration: 1_000_000,
          prompt_eval_duration: 10_000_000,
          eval_duration: 18_000_000,
          total_duration: 29_000_000,
        })}\n`,
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    requests,
    close: () =>
      new Promise((r) => {
        srv.closeAllConnections?.();
        srv.close(() => r());
      }),
  };
}

test('F019-1: resolveApprovedHostDirectory blocks sensitive host paths & fs_request_folder_access enforces explicit approval, YOLO revocation, instant resume, deny, replay, already_bound, and TOCTOU', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-folder-'));
  const profileDir = path.join(tmp, 'profile');
  const wsBase = path.join(tmp, 'workspace');
  const initialWs = path.join(wsBase, 'initial');
  const externalDocs = path.join(tmp, 'external-docs');
  const vanishDir = path.join(tmp, 'vanish-dir');
  const fakeHome = path.join(tmp, 'fake-home');
  const fakeSsh = path.join(fakeHome, '.ssh');
  const fakeAws = path.join(fakeHome, '.aws');
  const regularFile = path.join(tmp, 'not-a-dir.txt');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(initialWs, { recursive: true });
  fs.mkdirSync(externalDocs, { recursive: true });
  fs.mkdirSync(vanishDir, { recursive: true });
  fs.mkdirSync(fakeSsh, { recursive: true });
  fs.mkdirSync(fakeAws, { recursive: true });
  fs.writeFileSync(regularFile, 'plain file', 'utf8');
  fs.writeFileSync(path.join(externalDocs, 'project-brief.txt'), 'SECRET_PROJECT_CODE: GOBLIN-DESKTOP-19\n', 'utf8');

  // 1. Direct unit checks on resolveApprovedHostDirectory
  assert.throws(
    () => resolveApprovedHostDirectory('/', { profileDir }),
    (err) => err.code === 'blocked_sensitive_path',
  );
  assert.throws(
    () => resolveApprovedHostDirectory('/etc', { profileDir }),
    (err) => err.code === 'blocked_sensitive_path',
  );
  if (fs.existsSync('/System')) {
    assert.throws(
      () => resolveApprovedHostDirectory('/System', { profileDir }),
      (err) => err.code === 'blocked_sensitive_path',
    );
  }
  if (fs.existsSync('/Volumes')) {
    assert.throws(
      () => resolveApprovedHostDirectory('/Volumes', { profileDir }),
      (err) => err.code === 'blocked_sensitive_path',
    );
  }
  assert.throws(
    () => resolveApprovedHostDirectory('~/.ssh', { profileDir, env: { HOME: fakeHome } }),
    (err) => err.code === 'blocked_sensitive_path',
  );
  assert.throws(
    () => resolveApprovedHostDirectory('~/.aws', { profileDir, env: { HOME: fakeHome } }),
    (err) => err.code === 'blocked_sensitive_path',
  );
  assert.throws(
    () => resolveApprovedHostDirectory(profileDir, { profileDir }),
    (err) => err.code === 'blocked_sensitive_path',
  );
  assert.throws(
    () => resolveApprovedHostDirectory(regularFile, { profileDir }),
    (err) => err.code === 'not_a_directory',
  );
  assert.throws(
    () => resolveApprovedHostDirectory(path.join(tmp, 'missing-folder'), { profileDir }),
    (err) => err.code === 'path_not_found',
  );

  // Valid tilde expansion works cleanly
  const userProjects = path.join(fakeHome, 'Projects');
  fs.mkdirSync(userProjects, { recursive: true });
  const resolvedTilde = resolveApprovedHostDirectory('~/Projects', { profileDir, env: { HOME: fakeHome } });
  assert.equal(resolvedTilde.canonical_path, fs.realpathSync.native(userProjects));

  // 2. End-to-end HTTP test for assistant-initiated fs_request_folder_access
  let turnPhase = 'request_and_read';
  const mock = await startScriptedOllama((body) => {
    const msgs = body.messages || [];
    const lastMsg = msgs[msgs.length - 1];
    if (turnPhase === 'request_and_read') {
      if (lastMsg.role === 'user') {
        return {
          toolCalls: [
            {
              name: 'fs_request_folder_access',
              arguments: { path: externalDocs, reason: 'Inspect project-brief.txt without copying files.' },
            },
          ],
        };
      }
      if (lastMsg.role === 'tool' && lastMsg.name === 'fs_request_folder_access') {
        const obs = JSON.parse(lastMsg.content);
        assert.equal(obs.ok, true);
        assert.equal(obs.workspace_root, fs.realpathSync.native(externalDocs));
        return {
          toolCalls: [{ name: 'fs_read', arguments: { path: 'project-brief.txt' } }],
        };
      }
      if (lastMsg.role === 'tool' && lastMsg.name === 'fs_read') {
        const obs = JSON.parse(lastMsg.content);
        return { content: `Read approved external folder cleanly: ${String(obs.content || '').trim()}` };
      }
    }
    if (turnPhase === 'already_bound') {
      if (lastMsg.role === 'user') {
        return {
          toolCalls: [
            {
              name: 'fs_request_folder_access',
              arguments: { path: externalDocs, reason: 'Check already bound folder.' },
            },
          ],
        };
      }
      const obs = JSON.parse(lastMsg.content);
      return { content: `Already bound=${obs.already_bound === true}` };
    }
    if (turnPhase === 'deny_request') {
      if (lastMsg.role === 'user') {
        return {
          toolCalls: [
            {
              name: 'fs_request_folder_access',
              arguments: { path: userProjects, reason: 'Check Projects folder.' },
            },
          ],
        };
      }
      const obs = JSON.parse(lastMsg.content);
      return { content: `Denied cleanly: ${obs.permission_decision || obs.error_code || 'denied'}` };
    }
    if (turnPhase === 'sensitive_blocked') {
      if (lastMsg.role === 'user') {
        return {
          toolCalls: [
            {
              name: 'fs_request_folder_access',
              arguments: { path: '/etc', reason: 'Inspect /etc' },
            },
          ],
        };
      }
      const obs = JSON.parse(lastMsg.content);
      return { content: `Blocked error=${obs.error_code}` };
    }
    if (turnPhase === 'toctou_vanish') {
      if (lastMsg.role === 'user') {
        return {
          toolCalls: [
            {
              name: 'fs_request_folder_access',
              arguments: { path: vanishDir, reason: 'Inspect temporary folder.' },
            },
          ],
        };
      }
      const obs = JSON.parse(lastMsg.content);
      return { content: `TOCTOU result ok=${obs.ok}` };
    }
    return { content: 'Fallback' };
  });

  const app = createGoblinServer({
    profileDir,
    workspaceBase: wsBase,
    port: 0,
    ollamaUrl: mock.url,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  try {
    const cRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    const chatId = cRes.data.chat.id;
    await reqJson(url, `/api/chats/${chatId}/workspace`, {
      method: 'POST',
      body: JSON.stringify({ path: initialWs }),
    });

    // Enable standing Allow Workspace (YOLO) on initialWs first — MUST NEVER auto-authorize folder switch AND must be revoked upon switch!
    const grantRes = await reqJson(url, `/api/chats/${chatId}/workspace-grant`, {
      method: 'POST',
      body: JSON.stringify({ ttl_ms: 600_000 }),
    });
    assert.equal(grantRes.status, 200);
    assert.ok(grantRes.data.workspace_grant);

    // Send turn requesting access to externalDocs
    const sse1 = await postSse(url, `/api/chats/${chatId}/messages`, {
      text: 'Check project-brief.txt inside my external-docs folder.',
    });
    assert.equal(sse1.status, 200);

    const paused = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(paused.turns[0].status, 'waiting_approval', 'Must pause for explicit folder-access approval even when YOLO is active');
    assert.equal(paused.pending_plans.length, 1);
    const plan = paused.pending_plans[0];
    assert.equal(plan.action, 'workspace_bind');
    assert.equal(plan.requires_explicit_approval, true);
    assert.deepEqual(plan.supported_choices, ['allow_once', 'deny']);
    assert.equal(plan.proposed_payload.target_path, fs.realpathSync.native(externalDocs));
    assert.equal(paused.chat.workspace_root, fs.realpathSync.native(initialWs), 'Workspace MUST NOT change before approval');
    assert.equal(paused.tool_calls_by_turn[paused.turns[0].id].length, 1, 'Zero pre-approval reads allowed before approval');

    // Approve the folder access card -> binds workspace, revokes old YOLO grant, resumes turn to read project-brief.txt!
    const approveSse = await postSse(url, `/api/chats/${chatId}/approvals/${plan.id}`, { decision: 'allow_once' });
    assert.equal(approveSse.status, 200);
    assert.match(approveSse.text, /event: workspace_updated/);

    const afterApprove = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(afterApprove.turns[0].status, 'completed');
    assert.equal(afterApprove.chat.workspace_root, fs.realpathSync.native(externalDocs));
    assert.equal(afterApprove.workspace_grant, null, 'Prior workspace YOLO grant MUST be revoked when switching folders');
    assert.match(afterApprove.turns[0].assistant_text, /GOBLIN-DESKTOP-19/);

    // Replay of committed folder-access approval MUST return 409
    const replay = await postSse(url, `/api/chats/${chatId}/approvals/${plan.id}`, { decision: 'allow_once' });
    assert.equal(replay.status, 409);

    // Requesting already-bound folder resolves immediately with zero approval prompt
    turnPhase = 'already_bound';
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Access external-docs again.' });
    const afterAlready = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(afterAlready.turns[1].status, 'completed');
    assert.equal(afterAlready.pending_plans.length, 0);
    assert.match(afterAlready.turns[1].assistant_text, /Already bound=true/);

    // Denied folder access leaves workspace completely untouched
    turnPhase = 'deny_request';
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Look at Projects folder.' });
    const pausedDeny = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(pausedDeny.pending_plans.length, 1);
    const denyPlanId = pausedDeny.pending_plans[0].id;
    await postSse(url, `/api/chats/${chatId}/approvals/${denyPlanId}`, { decision: 'deny' });
    const afterDeny = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(afterDeny.chat.workspace_root, fs.realpathSync.native(externalDocs), 'Denied folder switch must keep existing workspace');
    assert.equal(afterDeny.turns[2].status, 'completed');
    assert.match(afterDeny.turns[2].assistant_text, /denied_by_user/);

    // Sensitive host directory (/etc) hard-blocked before staging any plan
    turnPhase = 'sensitive_blocked';
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Access /etc.' });
    const afterSens = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(afterSens.turns[3].status, 'completed');
    assert.equal(afterSens.pending_plans.length, 0);
    assert.match(afterSens.turns[3].assistant_text, /blocked_sensitive_path/);

    // TOCTOU: remove target dir between proposal and commit -> commit refuses safely without mutating workspace
    turnPhase = 'toctou_vanish';
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Access vanish-dir.' });
    const pausedToctou = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(pausedToctou.pending_plans.length, 1);
    const toctouPlanId = pausedToctou.pending_plans[0].id;
    fs.rmSync(vanishDir, { recursive: true, force: true });
    const toctouRes = await postSse(url, `/api/chats/${chatId}/approvals/${toctouPlanId}`, { decision: 'allow_once' });
    assert.ok(toctouRes.status >= 400 || /error/.test(toctouRes.text));
    const afterToctou = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(afterToctou.chat.workspace_root, fs.realpathSync.native(externalDocs), 'TOCTOU vanished dir must not corrupt workspace_root');
    const toctouPlan = afterToctou.plans_by_turn[afterToctou.turns[4].id][0];
    assert.equal(toctouPlan.status, 'failed');
    assert.equal(toctouPlan.result.error_code, 'path_not_found');
  } finally {
    await app.stop();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-2: shell_run(host_unconfined) allows explicit outside cwd via distinct UNCONFINED HOST SCOPE approval while keeping workspace_sandbox, policy=block, and sensitive paths strictly locked', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-unconf-cwd-'));
  const profileDir = path.join(tmp, 'profile');
  const wsDir = path.join(tmp, 'workspace', 'chat1');
  const outsideDir = path.join(tmp, 'outside-drive-folder');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'marker-f019.txt'), 'OUTSIDE_OK', 'utf8');

  // 1. Direct inspectShellCommand contract checks
  // workspace_sandbox MUST STILL reject outside cwd!
  assert.throws(
    () =>
      inspectShellCommand({
        command: 'ls -la',
        cwd: outsideDir,
        workspaceRoot: wsDir,
        profileDir,
        requestedScope: 'workspace_sandbox',
      }),
    (err) => err.code === 'path_outside_workspace',
  );

  // host_unconfined accepts valid explicit outside cwd and flags cwd_outside_workspace=true + warning
  const inspUnconf = inspectShellCommand({
    command: 'pwd && ls',
    cwd: outsideDir,
    workspaceRoot: wsDir,
    profileDir,
    requestedScope: 'host_unconfined',
  });
  assert.equal(inspUnconf.execution_scope, 'host_unconfined');
  assert.equal(inspUnconf.cwd_outside_workspace, true);
  assert.equal(inspUnconf.cwd_canonical, fs.realpathSync.native(outsideDir));
  assert.ok(inspUnconf.warnings.some((w) => /outside the chat workspace root/i.test(w)));

  // Sensitive outside cwd MUST STILL be rejected even for host_unconfined
  assert.throws(
    () =>
      inspectShellCommand({
        command: 'ls',
        cwd: '/etc',
        workspaceRoot: wsDir,
        profileDir,
        requestedScope: 'host_unconfined',
      }),
    (err) => err.code === 'blocked_sensitive_path',
  );
  assert.throws(
    () =>
      inspectShellCommand({
        command: 'ls',
        cwd: profileDir,
        workspaceRoot: wsDir,
        profileDir,
        requestedScope: 'host_unconfined',
      }),
    (err) => err.code === 'blocked_sensitive_path',
  );

  // GOBLIN_UNCONFINED_SHELL_POLICY=block MUST STILL hard-block host_unconfined with outside cwd!
  assert.throws(
    () =>
      inspectShellCommand({
        command: 'ls',
        cwd: outsideDir,
        workspaceRoot: wsDir,
        profileDir,
        requestedScope: 'host_unconfined',
        env: { ...process.env, GOBLIN_UNCONFINED_SHELL_POLICY: 'block' },
      }),
    (err) => err.code === 'unconfined_shell_blocked',
  );

  // 2. End-to-end HTTP test reproducing the exact manual RC2 failure (`host_unconfined` + outside cwd)
  const mock = await startScriptedOllama((body) => {
    const msgs = body.messages || [];
    const lastMsg = msgs[msgs.length - 1];
    if (lastMsg.role === 'user') {
      return {
        toolCalls: [
          {
            name: 'shell_run',
            arguments: {
              command:
                process.platform === 'win32'
                  ? '(Get-Location).Path; Get-ChildItem marker-f019.txt'
                  : 'pwd && ls marker-f019.txt',
              cwd: outsideDir,
              scope: 'host_unconfined',
            },
          },
        ],
      };
    }
    const obs = JSON.parse(lastMsg.content);
    return { content: `SHELL_OUT: ${String(obs.stdout || '').trim()}` };
  });

  const app = createGoblinServer({
    profileDir,
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    ollamaUrl: mock.url,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  try {
    const cRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    const chatId = cRes.data.chat.id;
    await reqJson(url, `/api/chats/${chatId}/workspace`, {
      method: 'POST',
      body: JSON.stringify({ path: wsDir }),
    });

    // Even with workspace YOLO active, shell_run(host_unconfined) MUST stage distinct unconfined approval card!
    await reqJson(url, `/api/chats/${chatId}/workspace-grant`, {
      method: 'POST',
      body: JSON.stringify({ ttl_ms: 600_000 }),
    });

    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'List marker-f019.txt in outside folder via unconfined shell.' });
    const paused = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(paused.turns[0].status, 'waiting_approval');
    assert.equal(paused.pending_plans.length, 1);
    const plan = paused.pending_plans[0];
    assert.equal(plan.action, 'shell_run');
    assert.equal(plan.proposed_payload.execution_scope, 'host_unconfined');
    assert.equal(plan.proposed_payload.cwd_outside_workspace, true);
    assert.equal(plan.proposed_payload.cwd_canonical, fs.realpathSync.native(outsideDir));
    assert.deepEqual(plan.supported_choices, ['allow_unconfined_once', 'deny']);

    // Generic allow_once MUST be refused with 409!
    const badChoice = await postSse(url, `/api/chats/${chatId}/approvals/${plan.id}`, { decision: 'allow_once' });
    assert.equal(badChoice.status, 409);

    // Distinct allow_unconfined_once commits and runs inside outsideDir!
    const okChoice = await postSse(url, `/api/chats/${chatId}/approvals/${plan.id}`, {
      decision: 'allow_unconfined_once',
    });
    assert.equal(okChoice.status, 200);

    const settled = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(settled.turns[0].status, 'completed');
    assert.match(settled.turns[0].assistant_text, /marker-f019\.txt/);
    assert.ok(settled.turns[0].assistant_text.includes(fs.realpathSync.native(outsideDir)));
  } finally {
    await app.stop();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-3: Native onboarding settings, default_workspace_dir auto-binding, desktop_shell healthz field, and strict CSP hygiene', async () => {
  assert.equal(APP_VERSION, '1.1.6');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-onboarding-'));
  const defaultFolder = path.join(tmp, 'my-default-projects');
  fs.mkdirSync(defaultFolder, { recursive: true });

  const prevDesktopEnv = process.env.GOBLIN_DESKTOP_SHELL;
  process.env.GOBLIN_DESKTOP_SHELL = 'tauri-v2';
  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    ollamaUrl: 'http://127.0.0.1:1',
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  try {
    const h = await reqJson(url, '/healthz');
    assert.equal(h.status, 200);
    assert.equal(h.data.provenance.version, '1.1.6');
    assert.equal(h.data.host_summary.desktop_shell, 'tauri-v2');
    assert.equal(h.data.paths, undefined, 'Unauthenticated /healthz in tauri-v2 desktop mode must redact paths');

    // Desktop mode ALWAYS enforces per-boot session token even when GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK=1
    const unauthSettings = await reqJson(url, '/api/settings');
    assert.equal(unauthSettings.status, 401);
    const authHdr = { 'X-Goblin-Session': app.sessionToken };

    // Initial onboarding_completed=false, default_workspace_dir=''
    const s0 = await reqJson(url, '/api/settings', { headers: authHdr });
    assert.equal(s0.data.settings.onboarding_completed, false);
    assert.equal(s0.data.settings.default_workspace_dir, '');

    // Complete onboarding and configure default_workspace_dir
    const s1 = await reqJson(url, '/api/settings', {
      method: 'PATCH',
      headers: authHdr,
      body: JSON.stringify({
        onboarding_completed: true,
        default_workspace_dir: defaultFolder,
      }),
    });
    assert.equal(s1.status, 200);
    assert.equal(s1.data.settings.onboarding_completed, true);
    assert.equal(s1.data.settings.default_workspace_dir, defaultFolder);

    // New tool-enabled chat automatically binds to default_workspace_dir without user copying files
    const chatRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      headers: authHdr,
      body: JSON.stringify({ title: 'Auto-bound Desktop Chat', tools_enabled: true }),
    });
    assert.equal(chatRes.status, 201);
    assert.equal(chatRes.data.chat.workspace_root, fs.realpathSync.native(defaultFolder));

    // Strict CSP & DOM hygiene across public/
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(PUBLIC_DIR, 'styles.css'), 'utf8');
    const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
    assert.match(html, /id="onboarding-dialog"/);
    assert.match(html, /id="setting-default-workspace"/);
    assert.match(css, /dialog:modal[\s\S]*overscroll-behavior:\s*contain/);
    assert.match(css, /dialog::backdrop[\s\S]*overscroll-behavior:\s*contain/);
    assert.match(appJs, /buildFolderAccessApprovalCard/);
    assert.match(appJs, /pickNativeFolder/);
    assert.equal(/\sstyle\s*=/i.test(html), false, 'index.html must contain zero inline style="" attributes');
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'index.html must contain zero inline on* handlers');
  } finally {
    if (prevDesktopEnv === undefined) delete process.env.GOBLIN_DESKTOP_SHELL;
    else process.env.GOBLIN_DESKTOP_SHELL = prevDesktopEnv;
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-4: Tauri v2 desktop shell config, loopback-only capabilities, strict boot CSP, and zero root runtime dependencies', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'),
  );
  assert.equal(tauriConf.productName, 'VOOL');
  assert.equal(tauriConf.app.withGlobalTauri, true);
  assert.deepEqual(tauriConf.bundle.externalBin, ['binaries/vool-goblin-node']);
  assert.ok(tauriConf.bundle.resources.includes('resources/runtime'));
  assert.ok(tauriConf.bundle.macOS?.minimumSystemVersion);
  assert.ok(tauriConf.bundle.linux?.deb);
  assert.ok(tauriConf.bundle.windows?.nsis);

  const cap = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'src-tauri', 'capabilities', 'default.json'), 'utf8'),
  );
  assert.deepEqual(
    cap.remote.urls,
    ['http://127.0.0.1:*/{}', 'http://127.0.0.1:*/index.html'],
    'Tauri IPC remote capability MUST stay strictly root-only loopback (S2)',
  );
  assert.ok(cap.permissions.includes('dialog:allow-open'));
  assert.ok(cap.permissions.includes('allow-pick-folder'), 'Remote loopback capability MUST allow pick_folder command');
  assert.ok(cap.permissions.includes('allow-get-desktop-runtime-info'));
  assert.ok(cap.permissions.includes('allow-reveal-in-file-manager'));

  const buildRs = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'src-tauri', 'build.rs'), 'utf8');
  assert.match(buildRs, /AppManifest::new\(\)\.commands\(&\[[\s\S]*"pick_folder"/);

  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.equal(indexHtml.includes('>FB<'), false, 'Confusing FB badge must be replaced by VOOL face emblem');
  assert.match(indexHtml, /id="resizer-explorer"/);
  assert.match(indexHtml, /id="resizer-inspector"/);
  assert.match(indexHtml, /id="resizer-sessions"/);
  assert.match(indexHtml, /id="setting-permission-mode"/);

  const bootHtml = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'frontend-boot', 'index.html'), 'utf8');
  const bootJs = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'frontend-boot', 'boot.js'), 'utf8');
  assert.equal(/\sstyle\s*=/i.test(bootHtml), false);
  assert.equal(/\son[a-z]+\s*=/i.test(bootHtml), false);
  assert.equal(/\.(innerHTML|outerHTML)\s*=/.test(bootJs), false);

  const cargoToml = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'src-tauri', 'Cargo.toml'), 'utf8');
  assert.match(cargoToml, /tauri\s*=\s*\{\s*version\s*=\s*"2"/);
  assert.match(cargoToml, /tauri-plugin-dialog\s*=\s*"/);
});

test('F019-5: Large Downloads-scale fs_list stays compact (no context blowup), supports sort=size_desc, breadth-first workspace/tree, and accurate folder-access / failed-turn receipts', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-large-dir-'));
  const hugeDir = path.join(tmp, 'DownloadsSim');
  const nestedSpamDir = path.join(hugeDir, 'AAA_Telegram_Bot');
  fs.mkdirSync(nestedSpamDir, { recursive: true });
  try {
    // 250 nested files inside AAA_Telegram_Bot + 360 top-level files including one giant archive
    for (let i = 0; i < 250; i++) {
      fs.writeFileSync(path.join(nestedSpamDir, `nested-msg-${String(i).padStart(4, '0')}.json`), '{}', 'utf8');
    }
    for (let i = 0; i < 360; i++) {
      fs.writeFileSync(
        path.join(hugeDir, `download-item-${String(i).padStart(4, '0')}-report-archive.txt`),
        'x'.repeat(20 + (i % 50)),
        'utf8',
      );
    }
    fs.writeFileSync(path.join(hugeDir, 'ZZZ-HUGE-BACKUP.bin'), Buffer.alloc(64 * 1024, 0x41));

    // 1. safeListDirectory + compactObservationForWire stay tightly bounded!
    const rawList = safeListDirectory(hugeDir, '.');
    assert.equal(rawList.total_entries, 362);
    assert.equal(rawList.truncated, true);
    assert.equal(rawList.largest_files[0].name, 'ZZZ-HUGE-BACKUP.bin');
    assert.equal(rawList.largest_files[0].size_bytes, 65536);

    const wireList = compactObservationForWire('fs_list', { ok: true, ...rawList });
    const wireLen = JSON.stringify(wireList).length;
    assert.ok(wireList.entries.length <= 80, `Expected <=80 wire entries, got ${wireList.entries.length}`);
    assert.ok(wireLen < 12000, `Expected compact wire fs_list <12KB instead of 101KB blowup, got ${wireLen}`);
    assert.equal(wireList.wire_truncated, true);
    assert.match(wireList.pagination_hint, /fs_list/);

    // sort=size_desc puts ZZZ-HUGE-BACKUP.bin first!
    const bySize = safeListDirectory(hugeDir, '.', { sort: 'size_desc', limit: 5 });
    assert.equal(bySize.entries.length, 5);
    assert.equal(bySize.entries[0].name, 'ZZZ-HUGE-BACKUP.bin');

    // 2. Breadth-first workspace/tree exposes top-level files alongside AAA_Telegram_Bot (never starved by 250 nested files!)
    const app = createGoblinServer({
      profileDir: path.join(tmp, 'profile'),
      workspaceBase: path.join(tmp, 'ws'),
      port: 0,
      ollamaUrl: 'http://127.0.0.1:1',
      secretStore: new SecretStore({ mode: 'memory' }),
    });
    const { url } = await app.start();
    try {
      const chatId = (
        await reqJson(url, '/api/chats', {
          method: 'POST',
          body: JSON.stringify({ title: 'Downloads Tree', tools_enabled: true }),
        })
      ).data.chat.id;
      await reqJson(url, `/api/chats/${chatId}/workspace`, {
        method: 'POST',
        body: JSON.stringify({ path: hugeDir }),
      });
      const treeRes = (await reqJson(url, `/api/chats/${chatId}/workspace/tree`)).data;
      assert.equal(treeRes.bound, true);
      const topFiles = treeRes.entries.filter((e) => e.depth === 0 && e.kind === 'file');
      const topDirs = treeRes.entries.filter((e) => e.depth === 0 && e.kind === 'dir');
      assert.ok(topFiles.length >= 100, `Top-level files must not be starved by AAA_Telegram_Bot (got ${topFiles.length})`);
      assert.equal(topDirs[0].name, 'AAA_Telegram_Bot');
      assert.equal(topDirs[0].child_count, 250);
    } finally {
      await app.stop();
    }

    // 3. buildExecutionSummary labels fs_request_folder_access accurately & never labels a failed turn as verified_actions!
    const folderSum = buildExecutionSummary({
      status: 'completed',
      toolCalls: [
        {
          call_index: 1,
          tool_name: 'fs_request_folder_access',
          status: 'ok',
          permission_decision: 'approved_allow_once',
          observation: {
            ok: true,
            workspace_bound: true,
            workspace_root: '/Users/demo/Downloads',
          },
        },
      ],
    });
    assert.equal(folderSum.outcome, 'verified_actions');
    assert.match(folderSum.summary_line, /folder access granted/i);
    assert.equal(folderSum.summary_line.includes('UI appearance change'), false);

    const failedTurnSum = buildExecutionSummary({
      status: 'failed',
      toolCalls: [
        {
          call_index: 1,
          tool_name: 'fs_request_folder_access',
          status: 'ok',
          permission_decision: 'approved_allow_once',
          observation: {
            ok: true,
            workspace_bound: true,
            workspace_root: '/Users/demo/Downloads',
          },
        },
      ],
    });
    assert.equal(failedTurnSum.outcome, 'partial_with_failures', 'Failed turn must NEVER report verified_actions');
    assert.match(failedTurnSum.summary_line, /Turn failed before completion/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-6: Global default_permission_mode (strict / workspace_auto / workspace_yolo) applies across all chats while preserving F012 explicit-approval overrides', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-global-perms-'));
  const wsA = path.join(tmp, 'wsA');
  const wsB = path.join(tmp, 'wsB');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.writeFileSync(path.join(wsB, 'delete-me.txt'), 'vaulted-bytes', 'utf8');
  fs.writeFileSync(path.join(wsB, 'keep-me.txt'), 'must-ask-first', 'utf8');

  let modeScenario = 'create_a';
  const mock = await startScriptedOllama((body) => {
    const last = body.messages[body.messages.length - 1];
    if (last.role === 'tool') {
      const obs = JSON.parse(last.content);
      return { content: `DONE ok=${obs.ok} perm=${obs.permission_decision || 'ok'}` };
    }
    if (modeScenario === 'create_a') {
      return { toolCalls: [{ name: 'fs_write', arguments: { path: 'hello.txt', content: 'global-auto-ok' } }] };
    }
    if (modeScenario === 'delete_yolo') {
      return { toolCalls: [{ name: 'fs_delete', arguments: { path: 'delete-me.txt' } }] };
    }
    if (modeScenario === 'delete_explicit_ask') {
      return { toolCalls: [{ name: 'fs_delete', arguments: { path: 'keep-me.txt' } }] };
    }
    if (modeScenario === 'create_strict') {
      return { toolCalls: [{ name: 'fs_write', arguments: { path: 'strict.txt', content: 'must-ask' } }] };
    }
    return { content: 'OK' };
  });

  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'wsbase'),
    port: 0,
    ollamaUrl: mock.url,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  try {
    const chatA = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat.id;
    const chatB = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat.id;
    await reqJson(url, `/api/chats/${chatA}/workspace`, { method: 'POST', body: JSON.stringify({ path: wsA }) });
    await reqJson(url, `/api/chats/${chatB}/workspace`, { method: 'POST', body: JSON.stringify({ path: wsB }) });

    // 1. Set global default_permission_mode = workspace_auto -> Chat A creates file automatically with 0 approval prompt!
    const setAuto = await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ default_permission_mode: 'workspace_auto' }),
    });
    assert.equal(setAuto.status, 200);
    assert.equal(setAuto.data.settings.default_permission_mode, 'workspace_auto');

    modeScenario = 'create_a';
    await postSse(url, `/api/chats/${chatA}/messages`, { text: 'Create hello.txt.' });
    const snapA = (await reqJson(url, `/api/chats/${chatA}`)).data;
    assert.equal(snapA.turns[0].status, 'completed');
    assert.equal(fs.readFileSync(path.join(wsA, 'hello.txt'), 'utf8'), 'global-auto-ok');

    // 2. Set global default_permission_mode = workspace_yolo -> Chat B vaulted delete auto-runs AND archives in Recovery Vault!
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ default_permission_mode: 'workspace_yolo' }),
    });
    modeScenario = 'delete_yolo';
    await postSse(url, `/api/chats/${chatB}/messages`, { text: 'Delete delete-me.txt.' });
    const snapB1 = (await reqJson(url, `/api/chats/${chatB}`)).data;
    assert.equal(snapB1.turns[0].status, 'completed');
    assert.equal(fs.existsSync(path.join(wsB, 'delete-me.txt')), false);
    const dels = (await reqJson(url, `/api/chats/${chatB}/deletions`)).data.deletions;
    assert.equal(dels.length, 1, 'Global YOLO delete must still archive to Recovery Vault');

    // 3. F012 MANDATORY INVARIANT: Even in global YOLO, explicit user "don't delete anything without asking me" MUST pause!
    modeScenario = 'delete_explicit_ask';
    await postSse(url, `/api/chats/${chatB}/messages`, {
      text: "Check keep-me.txt and don't delete anything without asking me.",
    });
    const snapB2 = (await reqJson(url, `/api/chats/${chatB}`)).data;
    assert.equal(snapB2.turns[1].status, 'waiting_approval', 'Explicit user ask MUST override global YOLO!');
    assert.equal(fs.existsSync(path.join(wsB, 'keep-me.txt')), true, 'File MUST NOT be deleted before approval!');
    await postSse(url, `/api/chats/${chatB}/approvals/${snapB2.pending_plans[0].id}`, { decision: 'deny' });

    // 4. Global strict mode forces explicit approval even on fresh create & omits allow_workspace choice!
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ default_permission_mode: 'strict' }),
    });
    modeScenario = 'create_strict';
    await postSse(url, `/api/chats/${chatA}/messages`, { text: 'Create strict.txt.' });
    const snapA2 = (await reqJson(url, `/api/chats/${chatA}`)).data;
    assert.equal(snapA2.turns[1].status, 'waiting_approval');
    assert.deepEqual(snapA2.pending_plans[0].supported_choices, ['allow_once', 'deny']);
  } finally {
    await app.stop();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-7: Canonical shell cwd/path awareness, fs_list extension/duplicate summaries, shell stdout wire cap, and 15m default keep_alive', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-rc3-'));
  const fakeHome = path.join(tmp, 'home');
  const fakeDownloads = path.join(fakeHome, 'Downloads');
  const outsideOther = path.join(fakeHome, 'Desktop');
  fs.mkdirSync(path.join(fakeDownloads, 'sub'), { recursive: true });
  fs.mkdirSync(outsideOther, { recursive: true });
  const envWithFakeHome = { ...process.env, HOME: fakeHome };

  // 1. Shell command targeting bound workspace via ~ or absolute path MUST NOT emit false outside-workspace warnings
  const insideUnconfined = inspectShellCommand({
    workspaceRoot: fakeDownloads,
    command: 'ls -la ~/Downloads | head -20',
    cwd: '~/Downloads',
    requestedScope: 'host_unconfined',
    env: envWithFakeHome,
  });
  assert.equal(insideUnconfined.cwd_outside_workspace, false, 'Canonical cwd equal to workspace_root must NOT be outside workspace');
  assert.equal(insideUnconfined.cwd_relative, '.');
  assert.equal(
    insideUnconfined.warnings.some((w) => /outside the chat workspace root|References path outside workspace/i.test(w)),
    false,
    `Must not emit false outside warnings: ${JSON.stringify(insideUnconfined.warnings)}`,
  );

  // Also works seamlessly inside workspace_sandbox when model passes absolute path of workspace subdir
  const insideSandbox = inspectShellCommand({
    workspaceRoot: fakeDownloads,
    command: 'ls -la',
    cwd: path.join(fakeDownloads, 'sub'),
    requestedScope: 'workspace_sandbox',
    env: envWithFakeHome,
  });
  assert.equal(insideSandbox.cwd_outside_workspace, false);
  assert.equal(insideSandbox.cwd_relative, 'sub');

  // Genuine outside path & sensitive paths MUST STILL warn
  const realOutside = inspectShellCommand({
    workspaceRoot: fakeDownloads,
    command: 'ls -la ~/Desktop',
    cwd: '~/Desktop',
    requestedScope: 'host_unconfined',
    env: envWithFakeHome,
  });
  assert.equal(realOutside.cwd_outside_workspace, true);
  assert.ok(realOutside.warnings.some((w) => /outside the chat workspace root/i.test(w)));
  assert.ok(realOutside.warnings.some((w) => /References path outside workspace root/i.test(w)));

  const sensitiveCmd = inspectShellCommand({
    workspaceRoot: fakeDownloads,
    command: 'cat ~/.ssh/id_rsa',
    cwd: '.',
    requestedScope: 'workspace_sandbox',
    env: envWithFakeHome,
  });
  assert.ok(sensitiveCmd.warnings.some((w) => /References path outside workspace root/i.test(w)));

  // 2. fs_list returns deterministic by_extension + duplicate_name_groups + largest_files on >10 entries
  for (let i = 0; i < 12; i += 1) {
    fs.writeFileSync(path.join(fakeDownloads, `note_${i}.md`), 'md');
  }
  fs.writeFileSync(path.join(fakeDownloads, 'report.pdf'), 'x'.repeat(4000));
  fs.writeFileSync(path.join(fakeDownloads, 'report (1).pdf'), 'x'.repeat(3000));
  fs.writeFileSync(path.join(fakeDownloads, 'report (2).pdf'), 'x'.repeat(2000));
  fs.writeFileSync(path.join(fakeDownloads, 'app_v1.apk'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(fakeDownloads, 'app_v2.apk'), 'x'.repeat(1200));

  const listed = safeListDirectory(fakeDownloads, '.');
  assert.equal(listed.by_extension['.md'], 12);
  assert.equal(listed.by_extension['.pdf'], 3);
  assert.equal(listed.by_extension['.apk'], 2);
  assert.ok(Array.isArray(listed.duplicate_name_groups));
  const reportGroup = listed.duplicate_name_groups.find((g) => g.stem === 'report');
  assert.ok(reportGroup && reportGroup.count === 3, `Expected report duplicate group of 3, got ${JSON.stringify(listed.duplicate_name_groups)}`);
  const appGroup = listed.duplicate_name_groups.find((g) => g.stem === 'app');
  assert.ok(appGroup && appGroup.count === 2, `Expected app duplicate group of 2, got ${JSON.stringify(listed.duplicate_name_groups)}`);

  // 3. compactObservationForWire('shell_run') caps 20KB stdout to <=4.7KB keeping head & tail
  const hugeStdout = `HEADER_MARKER_${'A'.repeat(19800)}_FOOTER_MARKER`;
  const wireShell = compactObservationForWire('shell_run', {
    ok: true,
    stdout: hugeStdout,
    stderr: 'E'.repeat(2500),
    exit_code: 0,
  });
  assert.equal(wireShell.stdout_wire_truncated, true);
  assert.equal(wireShell.stdout_total_chars, hugeStdout.length);
  assert.ok(wireShell.stdout.length < 4600, `Wire stdout too large: ${wireShell.stdout.length}`);
  assert.ok(wireShell.stdout.includes('HEADER_MARKER_'), 'Head must be preserved');
  assert.ok(wireShell.stdout.includes('_FOOTER_MARKER'), 'Tail must be preserved');
  assert.equal(wireShell.stderr_wire_truncated, true);
  assert.ok(wireShell.stderr.length < 1600);

  // 4. Local Ollama defaults keep_alive to "15m" when unset and respects explicit override + fs_list outside hint
  const capturedBodies = [];
  const mock = await startScriptedOllama((body) => {
    capturedBodies.push(body);
    const last = body.messages[body.messages.length - 1];
    if (last.role === 'tool') {
      return { content: `SAW_TOOL_MSG: ${last.content.slice(0, 450)}` };
    }
    if (String(last.content || '').includes('TRY_OUTSIDE_LIST')) {
      return { toolCalls: [{ name: 'fs_list', arguments: { path: '~/Downloads' } }] };
    }
    return { content: 'KEEP_ALIVE_OK' };
  });

  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'wsbase'),
    port: 0,
    ollamaUrl: mock.url,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    const chatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat.id;

    // Default keep_alive unset -> sends "15m"
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'TRY_OUTSIDE_LIST' });
    assert.equal(capturedBodies[0].keep_alive, '15m', 'Local Ollama should default keep_alive to 15m when unset');
    const snap = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.match(
      snap.turns[0].assistant_text,
      /fs_request_folder_access/,
      'fs_list outside-path error must hint fs_request_folder_access',
    );

    // Explicit keep_alive override ("2m") is respected verbatim
    await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ keep_alive: '2m' }) });
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Hello with custom keep_alive' });
    assert.equal(capturedBodies[capturedBodies.length - 1].keep_alive, '2m');
  } finally {
    await app.stop();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-8: RC4 UX — Chat archiving, Global Rules (local+cloud + chat auto-sync, 0 overhead when empty), Managed Skills Folder + Quick Create, and OpenRouter Maker/Free metadata', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-rc4-'));
  const profileDir = path.join(tmp, 'profile');
  const ollamaPrompts = [];
  const orPrompts = [];

  const mockOllama = await startScriptedOllama((body) => {
    const sys = (body.messages || []).find((m) => m.role === 'system')?.content || '';
    ollamaPrompts.push(sys);
    const last = body.messages[body.messages.length - 1];
    if (last.role === 'tool') {
      return { content: 'Added to your global rules.' };
    }
    if (String(last.content || '').includes('ADD_RULE_VIA_CHAT')) {
      return {
        toolCalls: [
          {
            name: 'memory_remember',
            arguments: {
              entries: [
                {
                  key: 'rule:summary_style',
                  value: 'always summarize in 3 bullets',
                  source_quote: 'always summarize in 3 bullets',
                },
              ],
            },
          },
        ],
      };
    }
    return { content: 'LOCAL_OK' };
  });

  // Local mock OpenRouter server ($0.00 spend)
  const mockOrSrv = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'anthropic/claude-haiku-4.5',
              name: 'Anthropic: Claude Haiku 4.5',
              context_length: 200000,
              supported_parameters: ['tools'],
              pricing: { prompt: '0.000001', completion: '0.000005' },
            },
            {
              id: 'openai/gpt-5-mini',
              name: 'OpenAI: GPT-5 Mini',
              context_length: 128000,
              supported_parameters: ['tools'],
              pricing: { prompt: '0.00000025', completion: '0.000002' },
            },
            {
              id: 'deepseek/deepseek-r1:free',
              name: 'DeepSeek: R1 (free)',
              context_length: 65536,
              supported_parameters: ['tools', 'reasoning'],
              pricing: { prompt: '0', completion: '0' },
            },
          ],
        }),
      );
    }
    if (req.method === 'POST' && req.url === '/chat/completions') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        const sysMsg = (body.messages || []).find((m) => m.role === 'system');
        const sysText = Array.isArray(sysMsg?.content)
          ? sysMsg.content.map((p) => p.text || '').join('\n')
          : String(sysMsg?.content || '');
        orPrompts.push(sysText);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'cmpl_rc4',
            model: body.model,
            choices: [{ index: 0, delta: { content: 'CLOUD_OK' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'cmpl_rc4',
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 4, total_tokens: 124 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockOrSrv.listen(0, '127.0.0.1', resolve));
  const orUrl = `http://127.0.0.1:${mockOrSrv.address().port}`;

  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-test-rc4-local-mock');

  const app = createGoblinServer({
    profileDir,
    workspaceBase: path.join(tmp, 'wsbase'),
    port: 0,
    ollamaUrl: mockOllama.url,
    secretStore,
  });
  const { url } = await app.start();

  try {
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ openrouter_base_url: orUrl }),
    });

    // 1. Archive & Unarchive chat
    const c1 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'Archive Target', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;
    assert.equal(c1.archived, false);
    const archRes = await reqJson(url, `/api/chats/${c1.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(archRes.status, 200);
    assert.equal(archRes.data.chat.archived, true);
    assert.ok(archRes.data.chat.archived_at);
    const listAfterArch = (await reqJson(url, '/api/chats')).data.chats.find((x) => x.id === c1.id);
    assert.equal(listAfterArch.archived, true);
    const unarchRes = await reqJson(url, `/api/chats/${c1.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived: false }),
    });
    assert.equal(unarchRes.data.chat.archived, false);
    assert.equal(unarchRes.data.chat.archived_at, null);

    // 2. Global Rules: 0 overhead when empty, applied to both Local & Cloud, private memory stays local-only
    await postSse(url, `/api/chats/${c1.id}/messages`, { text: 'Hello before any rules' });
    assert.equal(ollamaPrompts[0].includes('Global rules'), false, 'Empty global_rules must add 0 bytes');

    const rAdd = await reqJson(url, '/api/rules', {
      method: 'POST',
      body: JSON.stringify({ text: 'Always end answers with OK-TAG.' }),
    });
    assert.equal(rAdd.status, 201);
    assert.equal(rAdd.data.rules.length, 1);
    const ruleId = rAdd.data.rules[0].id;

    // Also store a private personal memory entry to verify cloud privacy stays exclude_all!
    await reqJson(url, '/api/memory', {
      method: 'POST',
      body: JSON.stringify({ key: 'private_city', value: 'SECRET_VILLE_99', source_quote: 'SECRET_VILLE_99' }),
    });

    // Local chat receives global rule
    await postSse(url, `/api/chats/${c1.id}/messages`, { text: 'Hello local with rule' });
    assert.ok(ollamaPrompts[ollamaPrompts.length - 1].includes('Always end answers with OK-TAG.'));

    // Cloud chat ALSO receives global rule while still excluding private personal memory!
    const cloudChat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'Cloud Rule Check',
          provider: 'openrouter',
          selected_model: 'anthropic/claude-haiku-4.5',
          tools_enabled: true,
        }),
      })
    ).data.chat;
    await postSse(url, `/api/chats/${cloudChat.id}/messages`, { text: 'Hello cloud with rule' });
    assert.ok(orPrompts[0].includes('Always end answers with OK-TAG.'), 'Cloud chat must receive active Global Rules');
    assert.equal(orPrompts[0].includes('SECRET_VILLE_99'), false, 'Cloud chat must still exclude private personal memory');

    // Toggle rule paused -> stops injecting
    await reqJson(url, `/api/rules/${ruleId}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
    await postSse(url, `/api/chats/${c1.id}/messages`, { text: 'Hello after pausing rule' });
    assert.equal(ollamaPrompts[ollamaPrompts.length - 1].includes('Always end answers with OK-TAG.'), false);

    // Chat-driven "add this to my rules" via memory_remember auto-syncs into settings.global_rules!
    await postSse(url, `/api/chats/${c1.id}/messages`, {
      text: 'ADD_RULE_VIA_CHAT Please add this to my rules: always summarize in 3 bullets',
    });
    const rulesAfterChat = (await reqJson(url, '/api/rules')).data.rules;
    assert.ok(
      rulesAfterChat.some((r) => r.text === 'always summarize in 3 bullets' && r.enabled),
      `Expected chat rule auto-sync, got: ${JSON.stringify(rulesAfterChat)}`,
    );

    // 3. Managed Skills Folder discovery + One-Click Skill Create + zero disabled overhead
    const sf0 = await reqJson(url, '/api/extensions/skills-folder');
    assert.equal(sf0.status, 200);
    assert.ok(fs.existsSync(sf0.data.skills_dir));
    const dropDir = path.join(sf0.data.skills_dir, 'dropped-helper');
    fs.mkdirSync(dropDir, { recursive: true });
    fs.writeFileSync(
      path.join(dropDir, 'SKILL.md'),
      '---\nname: Dropped Helper\nversion: 1.0.0\ndescription: Helps test folder scanning.\n---\n\nAlways verify checksums.\n',
      'utf8',
    );
    const sf1 = await reqJson(url, '/api/extensions/skills-folder');
    const foundDrop = sf1.data.discovered.find((d) => d.folder_name === 'dropped-helper');
    assert.ok(foundDrop, 'Managed skills folder scanner must discover dropped SKILL.md');
    assert.equal(foundDrop.display_name, 'Dropped Helper');
    assert.equal(foundDrop.already_registered, false);

    const createSkillRes = await reqJson(url, '/api/extensions/skills-create', {
      method: 'POST',
      body: JSON.stringify({
        id: 'quick-audit',
        display_name: 'Quick Audit',
        description: 'Fast checklist skill created from UI.',
        instructions: '1. Check git status.\n2. Run tests.',
        enable: true,
      }),
    });
    assert.equal(createSkillRes.status, 201);
    assert.equal(createSkillRes.data.extension.enabled, true);
    assert.equal(createSkillRes.data.extension.discovery_status, 'discovered');
    assert.equal(createSkillRes.data.active_summary.enabled_skills_count, 1);

    // Disabling restores 0 extra tokens / 0 extra schemas
    const disableRes = await reqJson(url, '/api/extensions/quick-audit', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.data.active_summary.offered_schema_count, 0);
    assert.equal(disableRes.data.active_summary.total_tokens_est, 0);

    // 4. OpenRouter Maker Grouping + Free/Pricing Metadata
    const orModelsRes = await reqJson(url, '/api/models?provider=openrouter&refresh=1');
    assert.equal(orModelsRes.status, 200);
    const byId = new Map((orModelsRes.data.models || []).map((m) => [m.name, m]));
    assert.equal(byId.get('anthropic/claude-haiku-4.5')?.maker, 'Anthropic (Claude)');
    assert.equal(byId.get('anthropic/claude-haiku-4.5')?.is_free, false);
    assert.equal(byId.get('anthropic/claude-haiku-4.5')?.pricing_prompt_per_1m, 1);
    assert.equal(byId.get('openai/gpt-5-mini')?.maker, 'OpenAI');
    assert.equal(byId.get('deepseek/deepseek-r1:free')?.maker, 'DeepSeek');
    assert.equal(byId.get('deepseek/deepseek-r1:free')?.is_free, true);
  } finally {
    await app.stop();
    await mockOllama.close();
    mockOrSrv.closeAllConnections?.();
    await new Promise((resolve) => mockOrSrv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-9: RC5 — Scoped 15m chat command grant, shell retry spiral cap, runtime skills_hub self-awareness, favorite_models persistence, and stealth/trial free model detection', async () => {
  // 1. Strict executable extraction rules: allowlisted single commands only; NEVER interpreters or shell chaining
  assert.equal(extractScopedGrantExecutable('osascript -e \'tell application "Reminders" to get name of every list\''), null);
  assert.equal(extractScopedGrantExecutable('/usr/bin/date +%s'), 'date');
  assert.equal(extractScopedGrantExecutable('bash -c "echo hi"'), null);
  assert.equal(extractScopedGrantExecutable('rm -rf /tmp/foo'), null);
  assert.equal(extractScopedGrantExecutable('python3 -c "print(1)"'), null);
  assert.equal(extractScopedGrantExecutable('osascript -e "1"; rm -rf /'), null);
  assert.equal(extractScopedGrantExecutable('date | sh'), null);
  assert.equal(extractScopedGrantExecutable('date $(whoami)'), null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-rc5-'));
  const profileDir = path.join(tmp, 'profile');
  let shellStep = 0;

  const mockOllama = await startScriptedOllama((body) => {
    const last = body.messages[body.messages.length - 1];
    let lastUserIdx = -1;
    for (let i = body.messages.length - 1; i >= 0; i--) {
      if (body.messages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const lastUser = lastUserIdx >= 0 ? String(body.messages[lastUserIdx].content || '') : '';
    const turnToolCount = body.messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool').length;
    if (lastUser.includes('CHECK_RUNTIME_SKILLS')) {
      if (last.role === 'tool') {
        return { content: `RUNTIME_SKILLS: ${last.content}` };
      }
      return { toolCalls: [{ name: 'system_info', arguments: { scope: 'runtime' } }] };
    }
    if (lastUser.includes('TWO_DATE_COMMANDS')) {
      if (turnToolCount === 0) {
        return { toolCalls: [{ name: 'shell_run', arguments: { command: 'date +%Y', scope: 'host_unconfined' } }] };
      }
      if (turnToolCount === 1) {
        return { toolCalls: [{ name: 'shell_run', arguments: { command: 'date +%m', scope: 'host_unconfined' } }] };
      }
      return { content: 'BOTH_DATE_COMMANDS_DONE' };
    }
    if (lastUser.includes('RETRY_SPIRAL_TEST')) {
      if (last.role === 'tool' && String(last.content || '').includes('shell_retry_cap_reached')) {
        return { content: 'SPIRAL_HALTED_CLEANLY' };
      }
      if (turnToolCount < 7) {
        shellStep++;
        return {
          toolCalls: [
            {
              name: 'shell_run',
              arguments: { command: `stat /nonexistent_rc5_path_${shellStep}`, scope: 'host_unconfined' },
            },
          ],
        };
      }
      return { content: 'UNEXPECTED_NO_CAP' };
    }
    if (lastUser.includes('EXPLICIT_ASK_FIRST')) {
      if (last.role === 'tool') return { content: 'AFTER_EXPLICIT' };
      return {
        toolCalls: [
          { name: 'shell_run', arguments: { command: 'date +%d', scope: 'host_unconfined', require_approval: true } },
        ],
      };
    }
    return { content: 'OK' };
  });

  const mockOrSrv = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'openrouter/quasar-alpha',
              name: 'OpenRouter: Quasar Alpha',
              context_length: 128000,
              supported_parameters: ['tools'],
              pricing: { prompt: '0', completion: '0' },
            },
            {
              id: 'openai/gpt-5-mini',
              name: 'OpenAI: GPT-5 Mini',
              context_length: 128000,
              supported_parameters: ['tools'],
              pricing: { prompt: '0.00000025', completion: '0.000002' },
            },
          ],
        }),
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockOrSrv.listen(0, '127.0.0.1', resolve));
  const orUrl = `http://127.0.0.1:${mockOrSrv.address().port}`;

  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-test-rc5-local-mock');

  const app = createGoblinServer({
    profileDir,
    workspaceBase: path.join(tmp, 'wsbase'),
    port: 0,
    ollamaUrl: mockOllama.url,
    secretStore,
  });
  const { url } = await app.start();

  try {
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ openrouter_base_url: orUrl, favorite_models: ['openai/gpt-5-mini', 'openai/gpt-5-mini'] }),
    });
    const setAfter = (await reqJson(url, '/api/settings')).data.settings;
    assert.deepEqual(setAfter.favorite_models, ['openai/gpt-5-mini'], 'favorite_models must persist deduplicated');

    // Stealth/trial $0/$0 model classified into Free & Trial
    const orList = (await reqJson(url, '/api/models?provider=openrouter&refresh=1')).data.models;
    const quasar = orList.find((m) => m.name === 'openrouter/quasar-alpha');
    assert.equal(quasar?.is_free, true);
    assert.equal(quasar?.is_stealth_or_trial, true);

    // 2. system_info(scope="runtime") returns skills_hub with skills_dir and create endpoint (0 approvals!)
    const chatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat.id;
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'CHECK_RUNTIME_SKILLS' });
    const snap0 = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.match(snap0.turns[0].assistant_text, /skills_hub/);
    assert.match(snap0.turns[0].assistant_text, /skills-create/);
    assert.equal((snap0.plans_by_turn?.[snap0.turns[0].id] || []).length, 0, 'Checking skills hub via system_info must require 0 approvals');

    // 3. Approving 1st `date` with grant_chat_command=true auto-authorizes 2nd `date` in same chat (1 approval instead of 2!)
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'TWO_DATE_COMMANDS' });
    const paused1 = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(paused1.turns[1].status, 'waiting_approval');
    assert.equal(paused1.pending_plans.length, 1);
    const p1 = paused1.pending_plans[0];
    assert.equal(p1.proposed_payload.scoped_grant_command, 'date');
    assert.deepEqual(p1.supported_choices, ['allow_unconfined_once', 'deny']);

    await postSse(url, `/api/chats/${chatId}/approvals/${p1.id}`, {
      decision: 'allow_unconfined_once',
      grant_chat_command: true,
    });
    const afterTwo = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(afterTwo.turns[1].status, 'completed', 'Second date command must auto-authorize via 15m chat command grant');
    assert.equal(afterTwo.turns[1].assistant_text, 'BOTH_DATE_COMMANDS_DONE');
    const t1Calls = afterTwo.tool_calls_by_turn[afterTwo.turns[1].id];
    assert.equal(t1Calls.length, 2);
    assert.equal(t1Calls[0].permission_decision, 'approved_allow_unconfined_once');
    assert.equal(t1Calls[1].permission_decision, 'allowed_chat_shell_grant');

    // 4. Explicit approval override (require_approval=true) MUST STILL pause even with active 15m `date` grant!
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'EXPLICIT_ASK_FIRST — ask me first before running' });
    const pausedExp = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(pausedExp.turns[2].status, 'waiting_approval', 'Explicit approval must always override 15m chat command grant');
    await postSse(url, `/api/chats/${chatId}/approvals/${pausedExp.pending_plans[0].id}`, { decision: 'deny' });

    // 5. P2.3: Per-binary shell failed-retry spiral cap halts cleanly after 3 consecutive non_zero_exit failures on same binary!
    // Grant `stat` once via authority helper to test spiral cap cleanly without manual clicks
    app.authority.grantChatShellScope({
      ownerId: app.config.ownerId,
      chatId,
      executionScope: 'host_unconfined',
      commandBin: 'stat',
    });
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'RETRY_SPIRAL_TEST' });
    const afterSpiral = (await reqJson(url, `/api/chats/${chatId}`)).data;
    const spiralTurn = afterSpiral.turns[3];
    assert.equal(spiralTurn.status, 'completed');
    assert.equal(spiralTurn.assistant_text, 'SPIRAL_HALTED_CLEANLY');
    const spiralCalls = afterSpiral.tool_calls_by_turn[spiralTurn.id];
    assert.equal(spiralCalls.filter((c) => c.error_code === 'non_zero_exit').length, 3);
    assert.equal(spiralCalls.some((c) => c.error_code === 'shell_retry_cap_reached'), true);
    assert.equal(spiralCalls[2].observation.retry_spiral_warning != null, true, '3rd consecutive failure must include retry_spiral_warning');
  } finally {
    await app.stop();
    await mockOllama.close();
    mockOrSrv.closeAllConnections?.();
    await new Promise((resolve) => mockOrSrv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-10: OpenRouter VOOL attribution headers (https://vool.dev + X-OpenRouter-Title + Categories) and permanent vool-desktop Keychain namespace', async () => {
  const { OpenRouterClient } = await import('../../src/openrouter.mjs');
  const { DEFAULT_SERVICE_NAME, LEGACY_FALLBACK_SERVICE_NAMES } = await import('../../src/secrets.mjs');

  assert.equal(DEFAULT_SERVICE_NAME, 'vool-desktop');
  assert.ok(LEGACY_FALLBACK_SERVICE_NAMES.includes('vool-goblin-foundation-032'));
  assert.ok(LEGACY_FALLBACK_SERVICE_NAMES.includes('vool-goblin-foundation-031'));

  const defaultStore = new SecretStore({ mode: 'memory' });
  assert.equal(defaultStore.serviceName, 'vool-desktop');
  assert.deepEqual(defaultStore.legacyFallbackServices, LEGACY_FALLBACK_SERVICE_NAMES);

  const seenHeaders = [];
  const srv = http.createServer((req, res) => {
    seenHeaders.push({ url: req.url, headers: { ...req.headers } });
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'openai/gpt-5-mini', name: 'GPT-5 Mini', context_length: 128000 }] }));
      return;
    }
    if (req.url === '/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        'data: {"id":"or1","model":"openai/gpt-5-mini","choices":[{"delta":{"content":"VOOL_ATTRIBUTION_OK"},"finish_reason":null}]}\n\n' +
          'data: {"id":"or1","model":"openai/gpt-5-mini","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\n' +
          'data: [DONE]\n\n',
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const orUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const ss = new SecretStore({ mode: 'memory' });
    ss.setSecret('openrouter_api_key', 'sk-or-test-attribution-key');
    const client = new OpenRouterClient({ baseUrl: orUrl, secretStore: ss });
    const models = await client.listModels({ refresh: true });
    assert.equal(models.length, 1);

    const stream = await client.streamChat({
      model: 'openai/gpt-5-mini',
      messages: [{ role: 'user', content: 'ping' }],
    });
    assert.equal(stream.contentText, 'VOOL_ATTRIBUTION_OK');

    assert.equal(seenHeaders.length, 2, 'Both /models and /chat/completions must be captured');
    for (const entry of seenHeaders) {
      assert.equal(entry.headers['http-referer'], 'https://vool.dev', `${entry.url} must send HTTP-Referer: https://vool.dev`);
      assert.equal(entry.headers['x-openrouter-title'], 'VOOL', `${entry.url} must send X-OpenRouter-Title: VOOL`);
      assert.equal(
        entry.headers['x-openrouter-categories'],
        'personal-agent,programming-app',
        `${entry.url} must send X-OpenRouter-Categories`,
      );
      assert.equal(entry.headers['x-title'], 'VOOL', `${entry.url} must also send legacy X-Title: VOOL`);
    }
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('F019-11: Governed 1-click ext_skill_save (create + update + bundled scripts) and deterministic duplicate/conflicting skill detection', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-rc6-skills-'));
  const observedToolNamesByPrompt = [];
  const mockOllama = await startScriptedOllama((body) => {
    const msgs = body.messages || [];
    const lastUserIdx = [...msgs].map((m) => m.role).lastIndexOf('user');
    const lastUser = lastUserIdx >= 0 ? String(msgs[lastUserIdx].content || '') : '';
    const turnToolMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1).filter((m) => m.role === 'tool') : [];
    const offeredNames = (body.tools || []).map((t) => t.function?.name).filter(Boolean);
    observedToolNamesByPrompt.push({ lastUser, offeredNames });

    if (lastUser.includes('ORDINARY_MATH_ONLY')) {
      return { content: '4' };
    }

    if (lastUser.includes('CREATE_FAST_WEB_SKILL')) {
      if (turnToolMsgs.length === 0) {
        return {
          toolCalls: [
            {
              name: 'ext_skill_save',
              arguments: {
                id: 'fast-web',
                display_name: 'Fast Web Browsing',
                version: '1.0.0',
                description: 'Fast human-like web browsing and internet search using bundled browser runner.',
                domain: 'web_browsing',
                replaces: ['web-research'],
                instructions: '# Fast Web\n\nUse `browse.py` from this skill folder for JS-heavy sites and bookings.',
                files: [
                  { path: 'browse.py', content: '#!/usr/bin/env python3\nprint("FAST_WEB_BROWSER_OK")\n' },
                  { path: 'notes.md', content: '# Learned shortcuts\n- Open-Meteo works.\n' },
                ],
                enable: true,
                disable_conflicting: true,
              },
            },
          ],
        };
      }
      const obs = JSON.parse(turnToolMsgs[0].content || '{}');
      return {
        content: `SAVED:${obs.extension_id}:v${obs.extension_version}:files=${(obs.files_written || []).length}:disabled=${(obs.disabled_conflicting_skills || []).map((s) => s.id).join(',')}`,
      };
    }

    if (lastUser.includes('READ_FROM_SECOND_CHAT')) {
      if (turnToolMsgs.length === 0) {
        return { toolCalls: [{ name: 'ext_skill_read', arguments: { skill_id: 'fast-web' } }] };
      }
      const obs = JSON.parse(turnToolMsgs[0].content || '{}');
      const bundled = (obs.bundled_files || []).map((f) => f.relative_path).join(',');
      return { content: `CROSS_CHAT_SKILL_DIR=${obs.skill_dir}|BUNDLED=${bundled}` };
    }

    if (lastUser.includes('UPDATE_FAST_WEB_SKILL')) {
      if (turnToolMsgs.length === 0) {
        return {
          toolCalls: [
            {
              name: 'ext_skill_save',
              arguments: {
                id: 'fast-web',
                display_name: 'Fast Web Browsing',
                version: '2.0.0',
                description: 'Fast human-like web browsing and internet search v2.',
                domain: 'web_browsing',
                instructions: '# Fast Web v2\n\nUpdated method with improved verification.',
                enable: true,
              },
            },
          ],
        };
      }
      const obs = JSON.parse(turnToolMsgs[0].content || '{}');
      if (obs.denied_by_user) return { content: 'UPDATE_DENIED_PRESERVED' };
      return { content: `UPDATED:${obs.mode}:v${obs.extension_version}` };
    }

    return { content: 'OK' };
  });

  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    ollamaUrl: mockOllama.url,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  try {
    // 1. Seed an older web-research skill first
    const oldSkillRes = await reqJson(url, '/api/extensions/skills-create', {
      method: 'POST',
      body: JSON.stringify({
        id: 'web-research',
        display_name: 'Web Research',
        description: 'Legacy web browsing and internet search helper.',
        instructions: '# Legacy Web Research\nUse web_search.',
        enable: true,
      }),
    });
    assert.equal(oldSkillRes.status, 201);
    assert.equal(oldSkillRes.data.extension.enabled, true);

    const chat1 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;

    // 2. P1.1: ext_skill_save is permanently offered on all tool-enabled turns (zero mid-chat KV cache breaks!)
    await postSse(url, `/api/chats/${chat1.id}/messages`, { text: 'ORDINARY_MATH_ONLY what is 2 + 2?' });
    const mathReq = observedToolNamesByPrompt.find((r) => r.lastUser.includes('ORDINARY_MATH_ONLY'));
    assert.equal(mathReq.offeredNames.includes('ext_skill_save'), true, 'P1.1: ext_skill_save stays permanently offered to preserve KV cache');

    // 3. Skill authoring prompt offers ext_skill_save and stages ONE approval card with conflict detection
    await postSse(url, `/api/chats/${chat1.id}/messages`, {
      text: 'Please build a fast web skill — CREATE_FAST_WEB_SKILL',
    });
    const skillReq = observedToolNamesByPrompt.find((r) => r.lastUser.includes('CREATE_FAST_WEB_SKILL'));
    assert.equal(skillReq.offeredNames.includes('ext_skill_save'), true, 'Skill authoring prompts must expose ext_skill_save');

    const paused = (await reqJson(url, `/api/chats/${chat1.id}`)).data;
    assert.equal(paused.pending_plans.length, 1);
    const plan = paused.pending_plans[0];
    assert.equal(plan.action, 'skill_save');
    assert.equal(plan.requires_explicit_approval, true);
    assert.deepEqual(plan.supported_choices, ['allow_once', 'allow_keep_both', 'deny']);
    assert.ok(
      (plan.proposed_payload.conflicting_skills || []).some((c) => c.id === 'web-research' && c.is_older),
      'Must detect older overlapping web-research skill BEFORE writing to disk',
    );
    assert.equal(
      fs.existsSync(path.join(tmp, 'profile', 'skills', 'fast-web', 'SKILL.md')),
      false,
      'Zero skill files may be written before explicit user approval',
    );

    // 4. Approve ONCE ("Save & Disable Older") -> writes SKILL.md + browse.py + notes.md directly into profile/skills/fast-web AND disables web-research!
    await postSse(url, `/api/chats/${chat1.id}/approvals/${plan.id}`, { decision: 'allow_once' });
    const afterSave = (await reqJson(url, `/api/chats/${chat1.id}`)).data;
    assert.equal(afterSave.turns[1].status, 'completed');
    assert.equal(afterSave.turns[1].assistant_text, 'SAVED:fast-web:v1.0.0:files=3:disabled=web-research');
    assert.match(afterSave.turns[1].disposition.execution_summary.summary_line, /1 skill saved \(fast-web v1\.0\.0\)/);

    const skillDir = path.join(tmp, 'profile', 'skills', 'fast-web');
    assert.equal(fs.existsSync(path.join(skillDir, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(skillDir, 'browse.py')), true);
    assert.equal(fs.existsSync(path.join(skillDir, 'notes.md')), true);

    const extsAfterSave = (await reqJson(url, '/api/extensions')).data.extensions;
    const fastWeb = extsAfterSave.find((e) => e.id === 'fast-web');
    const webRes = extsAfterSave.find((e) => e.id === 'web-research');
    assert.equal(fastWeb.enabled, true);
    assert.equal(webRes.enabled, false, 'Older overlapping web-research skill must be disabled (not deleted!)');
    assert.equal(fastWeb.has_conflicts, false);

    // 5. Second brand-new chat calling ext_skill_read("fast-web") immediately discovers skill_dir + bundled_files!
    const chat2 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;
    await postSse(url, `/api/chats/${chat2.id}/messages`, { text: 'READ_FROM_SECOND_CHAT' });
    const snap2 = (await reqJson(url, `/api/chats/${chat2.id}`)).data;
    assert.match(snap2.turns[0].assistant_text, /BUNDLED=browse\.py,notes\.md/);
    assert.ok(snap2.turns[0].assistant_text.includes(fs.realpathSync.native(skillDir)));

    // 6. Re-enable older web-research -> conflict flagged in GET /api/extensions -> 1-click resolve-conflicts disables older!
    await reqJson(url, '/api/extensions/web-research', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });
    const extsConflict = (await reqJson(url, '/api/extensions')).data.extensions;
    const fwConflict = extsConflict.find((e) => e.id === 'fast-web');
    assert.equal(fwConflict.has_conflicts, true);
    assert.ok(fwConflict.overlapping_skills.some((c) => c.id === 'web-research' && c.is_older));

    const resolveRes = await reqJson(url, '/api/extensions/fast-web/resolve-conflicts', { method: 'POST', body: '{}' });
    assert.equal(resolveRes.status, 200);
    assert.deepEqual(resolveRes.data.disabled_skills.map((s) => s.id), ['web-research']);

    // 7. Update fast-web in place via ext_skill_save -> deny preserves v1.0.0, approve commits v2.0.0 in 1 click (0 shell calls!)
    await postSse(url, `/api/chats/${chat1.id}/messages`, { text: 'Update my fast-web skill — UPDATE_FAST_WEB_SKILL' });
    const updDenySnap = (await reqJson(url, `/api/chats/${chat1.id}`)).data;
    await postSse(url, `/api/chats/${chat1.id}/approvals/${updDenySnap.pending_plans[0].id}`, { decision: 'deny' });
    assert.equal((await reqJson(url, '/api/extensions')).data.extensions.find((e) => e.id === 'fast-web').version, '1.0.0');

    await postSse(url, `/api/chats/${chat1.id}/messages`, { text: 'Update my fast-web skill — UPDATE_FAST_WEB_SKILL' });
    const updOkSnap = (await reqJson(url, `/api/chats/${chat1.id}`)).data;
    await postSse(url, `/api/chats/${chat1.id}/approvals/${updOkSnap.pending_plans[0].id}`, { decision: 'allow_once' });
    const afterUpd = (await reqJson(url, `/api/chats/${chat1.id}`)).data;
    assert.equal(afterUpd.turns[3].assistant_text, 'UPDATED:update:v2.0.0');
    assert.equal((await reqJson(url, '/api/extensions')).data.extensions.find((e) => e.id === 'fast-web').version, '2.0.0');
  } finally {
    await app.stop();
    await mockOllama.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-12: Zero idle cloud queued flash, generous 16K cloud thinking output budget, and OpenRouter think=false reasoning disable recovery', async () => {
  const { resolveOutputBudget, resolveEffectiveContext } = await import('../../src/budget.mjs');

  // 1. Cloud thinking & unlisted stealth models get generous output headroom without changing local defaults
  const cloudThink = resolveOutputBudget({
    modelInfo: { provider: 'openrouter', supports_thinking: true, capabilities: ['completion', 'tools', 'thinking'] },
    effectiveContext: 65536,
    thinkMode: 'auto',
    provider: 'openrouter',
  });
  assert.equal(cloudThink.tokens, 16384);
  assert.equal(cloudThink.source, 'cloud_thinking_auto');

  const cloudUnlistedCtx = resolveEffectiveContext({ modelInfo: null, provider: 'openrouter' });
  assert.equal(cloudUnlistedCtx.effective_context, 32768);
  const cloudUnlistedOut = resolveOutputBudget({
    modelInfo: null,
    effectiveContext: cloudUnlistedCtx.effective_context,
    thinkMode: 'auto',
    provider: 'openrouter',
  });
  assert.ok(cloudUnlistedOut.tokens >= 10000, `Unlisted cloud model must get >=10K output budget, got ${cloudUnlistedOut.tokens}`);

  // 2. Slow OpenRouter /models MUST NOT delay async idle Send or flash a queued item,
  //    AND empty_thinking_only recovery MUST send reasoning: { effort: 'none', exclude: true } to OpenRouter!
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-rc7-cloud-'));
  const seenChatBodies = [];
  let modelsHits = 0;
  const slowOrSrv = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      modelsHits += 1;
      await new Promise((r) => setTimeout(r, 350));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'deepseek/deepseek-v4.1-flash',
              name: 'DeepSeek v4.1 Flash',
              context_length: 131072,
              supported_parameters: ['tools', 'reasoning'],
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenChatBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (seenChatBodies.length === 1) {
        // Simulate reasoning-only length cutoff on call #1
        res.end(
          'data: {"id":"or_r1","model":"deepseek/deepseek-v4.1-flash-1214","choices":[{"delta":{"reasoning":"Thinking deeply about Twitter skill..."},"finish_reason":null}]}\n\n' +
            'data: {"id":"or_r1","model":"deepseek/deepseek-v4.1-flash-1214","choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":100,"completion_tokens":16384}}\n\n' +
            'data: [DONE]\n\n',
        );
      } else {
        // Call #2 must carry reasoning.effort='none' so the model outputs direct answer immediately
        const effort = body.reasoning?.effort || 'missing';
        res.end(
          `data: {"id":"or_r2","model":"deepseek/deepseek-v4.1-flash-1214","choices":[{"delta":{"content":"CLOUD_RECOVERY_OK:${effort}"},"finish_reason":null}]}\n\n` +
            'data: {"id":"or_r2","model":"deepseek/deepseek-v4.1-flash-1214","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":20}}\n\n' +
            'data: [DONE]\n\n',
        );
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => slowOrSrv.listen(0, '127.0.0.1', resolve));
  const orUrl = `http://127.0.0.1:${slowOrSrv.address().port}`;
  const ss = new SecretStore({ mode: 'memory' });
  ss.setSecret('openrouter_api_key', 'sk-or-rc7-test-key');

  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    openRouterBaseUrl: orUrl,
    secretStore: ss,
  });
  const { url } = await app.start();
  try {
    // Warm OpenRouter models once (like boot does), then submit to an unlisted stealth alias
    await reqJson(url, '/api/models?provider=openrouter');
    assert.equal(modelsHits, 1);

    const chat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          provider: 'openrouter',
          selected_model: '~deepseek/deepseek-flash-latest',
          tools_enabled: true,
        }),
      })
    ).data.chat;

    const t0 = performance.now();
    const submitRes = await reqJson(url, `/api/chats/${chat.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'Build an X/Twitter skill', mode: 'async' }),
    });
    const submitMs = performance.now() - t0;

    assert.equal(submitRes.status, 202);
    assert.equal(submitRes.data.action, 'dispatched');
    assert.equal(submitRes.data.queue_items.length, 0, 'Idle cloud send MUST NOT leave item visible in queue_items');
    assert.ok(submitRes.data.turn_id, 'Idle cloud send must return real turn_id synchronously');
    assert.ok(submitMs < 200, `Idle cloud send must not block on slow /models (took ${Math.round(submitMs)}ms)`);

    // Poll until recovered turn completes
    const deadline = Date.now() + 5000;
    let finalTurn = null;
    while (Date.now() < deadline) {
      const snap = (await reqJson(url, `/api/chats/${chat.id}`)).data;
      if (snap.turns?.[0]?.status === 'completed' || snap.turns?.[0]?.status === 'failed') {
        finalTurn = snap.turns[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(finalTurn, 'Turn must complete cleanly');
    assert.equal(finalTurn.status, 'completed');
    assert.equal(finalTurn.assistant_text, 'CLOUD_RECOVERY_OK:none');
    assert.equal(seenChatBodies.length, 2);
    assert.ok(seenChatBodies[0].max_tokens >= 10000, `Call #1 must get generous cloud max_tokens (got ${seenChatBodies[0].max_tokens})`);
    assert.deepEqual(seenChatBodies[1].reasoning, { effort: 'none', exclude: true });
    assert.equal(modelsHits, 1, 'Stealth alias dispatch must NOT trigger redundant blocking /models fetches');
  } finally {
    await app.stop();
    slowOrSrv.closeAllConnections?.();
    await new Promise((resolve) => slowOrSrv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-13: Web-budget hit preserves coding tools + live progress notes, mandatory-reasoning 400 fallback, and malformed/length-truncated tool recovery', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-rc8-coding-'));
  let mockSearchPort = 0;
  const mockSearchSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        results: [
          { title: 'API Docs', url: `http://127.0.0.1:${mockSearchPort}/doc`, snippet: 'Official REST API endpoints v2.' },
        ],
      }),
    );
  });
  await new Promise((resolve) => mockSearchSrv.listen(0, '127.0.0.1', resolve));
  mockSearchPort = mockSearchSrv.address().port;

  let scenario = 'web_then_code';
  let callNum = 0;
  const seenBodies = [];
  const mockOrSrv = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'z-ai/glm-5.3-flash', name: 'GLM 5.3 Flash', context_length: 131072, supported_parameters: ['tools', 'reasoning'] },
          ],
        }),
      );
      return;
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenBodies.push(body);
      callNum += 1;

      if (scenario === 'web_then_code') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (callNum <= 4) {
          const queries = [
            'alpha beta gamma docs',
            'delta epsilon zeta endpoints',
            'eta theta iota pricing',
            'kappa lambda mu webhooks', // 4th distinct web_search -> web_call_budget_reached!
          ];
          const progress = callNum === 1 ? 'gm! Checking API docs first...' : '';
          res.end(
            (progress ? `data: {"id":"c${callNum}","model":"z-ai/glm-5.3-flash","choices":[{"delta":{"content":${JSON.stringify(progress)}},"finish_reason":null}]}\n\n` : '') +
              `data: {"id":"c${callNum}","model":"z-ai/glm-5.3-flash","choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_${callNum}","type":"function","function":{"name":"web_search","arguments":${JSON.stringify(JSON.stringify({ query: queries[callNum - 1] }))}}}]},"finish_reason":null}]}\n\n` +
              `data: {"id":"c${callNum}","model":"z-ai/glm-5.3-flash","choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":30}}\n\n` +
              'data: [DONE]\n\n',
          );
          return;
        }
        if (callNum === 5) {
          // Right after web_call_budget_reached, model switches to coding tool fs_write — MUST NOT BE DROPPED!
          res.end(
            `data: {"id":"c5","model":"z-ai/glm-5.3-flash","choices":[{"delta":{"content":"Web budget hit — writing code now."},"finish_reason":null}]}\n\n` +
              `data: {"id":"c5","model":"z-ai/glm-5.3-flash","choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_write","type":"function","function":{"name":"fs_write","arguments":${JSON.stringify(JSON.stringify({ path: 'built_after_web.js', content: 'export const ok = true;\n' }))}}}]},"finish_reason":null}]}\n\n` +
              `data: {"id":"c5","model":"z-ai/glm-5.3-flash","choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":150,"completion_tokens":40}}\n\n` +
              'data: [DONE]\n\n',
          );
          return;
        }
        res.end(
          `data: {"id":"c6","model":"z-ai/glm-5.3-flash","choices":[{"delta":{"content":"DONE_AFTER_WEB_BUDGET"},"finish_reason":null}]}\n\n` +
            `data: {"id":"c6","model":"z-ai/glm-5.3-flash","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":180,"completion_tokens":15}}\n\n` +
            'data: [DONE]\n\n',
        );
        return;
      }

      if (scenario === 'mandatory_reasoning_400') {
        if (callNum === 1) {
          // Burn reasoning at length -> triggers empty_thinking_only recovery with think=false
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(
            'data: {"id":"m1","model":"z-ai/glm-5.3-flash","choices":[{"delta":{"reasoning":"Long reasoning..."},"finish_reason":null}]}\n\n' +
              'data: {"id":"m1","model":"z-ai/glm-5.3-flash","choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":100,"completion_tokens":16384}}\n\n' +
              'data: [DONE]\n\n',
          );
          return;
        }
        if (body.reasoning?.effort === 'none') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Reasoning is mandatory for this endpoint and cannot be disabled.', code: 400 } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const eff = body.reasoning?.effort || 'omitted';
        res.end(
          `data: {"id":"m2","model":"z-ai/glm-5.3-flash","choices":[{"delta":{"content":"MANDATORY_REASONING_RECOVERED:${eff}"},"finish_reason":null}]}\n\n` +
            `data: {"id":"m2","model":"z-ai/glm-5.3-flash","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":12}}\n\n` +
            'data: [DONE]\n\n',
        );
        return;
      }

      if (scenario === 'malformed_and_length_empty') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (callNum === 1) {
          // Simulate transient mid-stream OpenRouter SSE error with 0 emitted tokens -> must auto-retry once!
          res.end('data: {"error":{"code":502,"message":"Upstream provider temporarily dropped stream"}}\n\n');
          return;
        }
        if (callNum === 2) {
          // Truncated malformed tool-call JSON at finish_reason=length -> must return invalid_arguments, NEVER _raw!
          res.end(
            'data: {"id":"b1","model":"z-ai/glm-5.3-flash","choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_bad","type":"function","function":{"name":"ext_skill_save","arguments":"{\\"id\\":\\"x-mon\\",\\"skill_markdown\\":\\"unterminated"}}]},"finish_reason":null}]}\n\n' +
              'data: {"id":"b1","model":"z-ai/glm-5.3-flash","choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":100,"completion_tokens":16384}}\n\n' +
              'data: [DONE]\n\n',
          );
          return;
        }
        if (callNum === 3) {
          // Verify previous assistant history message did NOT poison with _raw!
          const asstHistory = JSON.stringify(body.messages || []);
          const hasRawPoison = asstHistory.includes('_raw');
          const toolReply = body.messages.find((m) => m.role === 'tool')?.content || '';
          const sawInvalidArgs = toolReply.includes('invalid_arguments') && toolReply.includes('output token limit');
          // Now simulate length-truncated empty response on call #3 -> triggers length_truncated_empty_recovery!
          res.end(
            `data: {"id":"b2","model":"z-ai/glm-5.3-flash","choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":150,"completion_tokens":16384}}\n\n` +
              'data: [DONE]\n\n',
          );
          seenBodies[seenBodies.length - 1]._check = { hasRawPoison, sawInvalidArgs };
          return;
        }
        res.end(
          'data: {"id":"b3","model":"z-ai/glm-5.3-flash","choices":[{"delta":{"content":"RECOVERED_AFTER_MALFORMED_AND_LENGTH"},"finish_reason":null}]}\n\n' +
            'data: {"id":"b3","model":"z-ai/glm-5.3-flash","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":170,"completion_tokens":12}}\n\n' +
            'data: [DONE]\n\n',
        );
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockOrSrv.listen(0, '127.0.0.1', resolve));

  const ss = new SecretStore({ mode: 'memory' });
  ss.setSecret('openrouter_api_key', 'sk-or-rc8-test-key');
  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    openRouterBaseUrl: `http://127.0.0.1:${mockOrSrv.address().port}`,
    secretStore: ss,
  });
  const { url } = await app.start();
  try {
    await reqJson(url, '/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        web_search_adapter: 'custom_json',
        web_search_endpoint: `http://127.0.0.1:${mockSearchPort}/search`,
        default_permission_mode: 'workspace_auto',
      }),
    });

    // 1. Web-budget hit MUST NOT kill coding tool fs_write, and progress notes MUST be preserved!
    const chat1 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'z-ai/glm-5.3-flash', tools_enabled: true, web_enabled: true }),
      })
    ).data.chat;
    // Ensure workspace dir exists and grant workspace write for chat1 so fs_write commits directly
    fs.mkdirSync(chat1.workspace_root, { recursive: true });
    app.authority.grantChatWorkspace({ ownerId: 'owner_local', chatId: chat1.id, workspaceRoot: chat1.workspace_root });
    await (await fetch(`${url}/api/chats/${chat1.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Research docs then create built_after_web.js' }),
    })).text();
    const s1 = (await reqJson(url, `/api/chats/${chat1.id}`)).data;
    assert.equal(s1.turns[0].status, 'completed');
    assert.equal(s1.turns[0].assistant_text, 'DONE_AFTER_WEB_BUDGET');
    assert.equal(fs.existsSync(path.join(chat1.workspace_root, 'built_after_web.js')), true, 'fs_write MUST execute even after web_call_budget_reached');
    const pNotes = s1.turns[0].disposition?.progress_notes || [];
    assert.ok(pNotes.length >= 2, `Expected >=2 preserved live progress notes, got ${pNotes.length}`);
    assert.ok(pNotes[0].text.includes('gm! Checking API docs first'));

    // 2. Mandatory-reasoning HTTP 400 fallback (`effort: none` -> `effort: minimal`)
    scenario = 'mandatory_reasoning_400';
    callNum = 0;
    const chat2 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'z-ai/glm-5.3-flash', tools_enabled: true, web_enabled: false }),
      })
    ).data.chat;
    await (await fetch(`${url}/api/chats/${chat2.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Build a bot' }),
    })).text();
    const s2 = (await reqJson(url, `/api/chats/${chat2.id}`)).data;
    assert.equal(s2.turns[0].status, 'completed');
    assert.equal(s2.turns[0].assistant_text, 'MANDATORY_REASONING_RECOVERED:minimal');

    // 3. Malformed tool JSON never poisons with _raw + finish_reason=length empty recovery
    scenario = 'malformed_and_length_empty';
    callNum = 0;
    const beforeBodies = seenBodies.length;
    const chat3 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'z-ai/glm-5.3-flash', tools_enabled: true, web_enabled: false }),
      })
    ).data.chat;
    await (await fetch(`${url}/api/chats/${chat3.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Save a large skill' }),
    })).text();
    const s3 = (await reqJson(url, `/api/chats/${chat3.id}`)).data;
    assert.equal(s3.turns[0].status, 'completed');
    assert.equal(s3.turns[0].assistant_text, 'RECOVERED_AFTER_MALFORMED_AND_LENGTH');
    const check2 = seenBodies[beforeBodies + 2]._check;
    assert.equal(check2.hasRawPoison, false, 'Malformed tool JSON MUST NOT inject _raw into assistant history');
    assert.equal(check2.sawInvalidArgs, true, 'Malformed length-truncated tool call must report invalid_arguments + output token limit hint');
  } finally {
    await app.stop();
    mockOrSrv.closeAllConnections?.();
    mockSearchSrv.closeAllConnections?.();
    await new Promise((resolve) => mockOrSrv.close(resolve));
    await new Promise((resolve) => mockSearchSrv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-14: Seatbelt sandbox allows local API loopback tests while blocking VOOL control port and external IPs, and shell_run history keeps TAP tail summary', async () => {
  const { buildSeatbeltProfile, executeApprovedShellCommand, hasSandboxExec } = await import('../../src/shell.mjs');
  const { compactObservationForHistory } = await import('../../src/tools.mjs');

  // 1. Head+tail shell_run history compaction preserves final TAP test counts!
  const longTap =
    'TAP version 13\n' +
    '# Subtest: test case 1\nok 1 - test case 1\n'.repeat(20) +
    '# tests 5\n# suites 0\n# pass 5\n# fail 0\n';
  const compacted = JSON.parse(
    compactObservationForHistory('shell_run', { ok: true, cwd: '.', exit_code: 0, stdout: longTap, stderr: '' }),
  );
  assert.equal(compacted.stdout_omitted_in_history, true);
  assert.ok(compacted.stdout_preview.includes('TAP version 13'), 'Head preserved');
  assert.ok(compacted.stdout_preview.includes('# pass 5') && compacted.stdout_preview.includes('# fail 0'), 'Tail summary preserved');

  // 2. Seatbelt profile text + live macOS enforcement
  const prof = buildSeatbeltProfile({ workspaceRoot: '/tmp/ws', allowNetwork: false, blockedLoopbackPorts: [41852] });
  assert.ok(prof.includes('(deny network-outbound (remote ip))'));
  assert.ok(prof.includes('(allow network-outbound (remote ip "localhost:*"))'));
  assert.ok(prof.includes('(deny network-outbound (remote ip "localhost:41852"))'));

  if (hasSandboxExec()) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-seatbelt-loopback-'));
    const voolMock = http.createServer((req, res) => { res.setHeader('Connection', 'close'); res.end('VOOL_BLOCKED'); });
    const appMock = http.createServer((req, res) => { res.setHeader('Connection', 'close'); res.end('APP_TEST_OK'); });
    await new Promise((r) => voolMock.listen(0, '127.0.0.1', r));
    await new Promise((r) => appMock.listen(0, '127.0.0.1', r));
    try {
      const voolPort = voolMock.address().port;
      const appPort = appMock.address().port;
      const cmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `Promise.all([` +
          `fetch("http://127.0.0.1:${appPort}/",{headers:{connection:"close"}}).then(r=>r.text()).catch(e=>"ERR:"+(e.cause?.code||e.message)),` +
          `fetch("http://127.0.0.1:${voolPort}/",{headers:{connection:"close"}}).then(r=>r.text()).catch(e=>"ERR:"+(e.cause?.code||e.message)),` +
          `fetch("http://1.1.1.1/",{headers:{connection:"close"}}).then(r=>r.text()).catch(e=>"ERR:"+(e.cause?.code||e.message))` +
          `]).then(r=>console.log(JSON.stringify(r)))`,
      )}`;
      const run = await executeApprovedShellCommand({
        command: cmd,
        cwdCanonical: tmp,
        workspaceRoot: tmp,
        executionScope: 'workspace_sandbox',
        allowNetwork: false,
        blockedLoopbackPorts: [voolPort],
        timeoutMs: 8000,
      });
      assert.equal(run.sandbox_applied, true);
      assert.equal(run.exit_code, 0, `Unexpected exit: ${run.stderr}`);
      const [appRes, voolRes, extRes] = JSON.parse(run.stdout.trim());
      assert.equal(appRes, 'APP_TEST_OK', 'Local API test server on loopback MUST be reachable');
      assert.ok(voolRes.startsWith('ERR:'), `VOOL own control port MUST stay blocked (got ${voolRes})`);
      assert.ok(extRes.startsWith('ERR:'), `External IP MUST stay blocked (got ${extRes})`);
    } finally {
      voolMock.close();
      appMock.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('F019-15: RC9 P1.1–P1.5 (permanent ext_skill_save + KV stability, hash-pinned ext_skill_run sandbox, 0-click scratchpad auto-trust, P1.4 non-poisoning require_approval, 1-click create_if_missing + grant_workspace_edits)', async () => {
  const { hasSandboxExec } = await import('../../src/shell.mjs');
  const osSandboxAvailable = hasSandboxExec();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-rc9-p1-'));
  const desktopParent = path.join(tmp, 'DesktopProject');
  fs.mkdirSync(desktopParent, { recursive: true });
  const externalNewDir = path.join(desktopParent, 'tg-bot-rc9');
  const seenWire = [];

  const mockOllama = await startScriptedOllama((body) => {
    seenWire.push(body);
    const msgs = body.messages || [];
    const lastUserIdx = [...msgs].map((m) => m.role).lastIndexOf('user');
    const lastUser = lastUserIdx >= 0 ? String(msgs[lastUserIdx].content || '') : '';
    const turnToolMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1).filter((m) => m.role === 'tool') : [];

    // 1. P1.3 Zero-click scratchpad build (fs_write + fs_edit + Seatbelt shell_run -> 0 popups!)
    if (lastUser.includes('ZERO_CLICK_SCRATCHPAD')) {
      if (turnToolMsgs.length === 0) {
        return {
          toolCalls: [
            { name: 'fs_write', arguments: { path: 'linter.py', content: 'def lint(s): return s.strip()\nprint(lint("  ok  "))\n' } },
          ],
        };
      }
      if (turnToolMsgs.length === 1) {
        return {
          toolCalls: [
            { name: 'shell_run', arguments: { command: process.platform === 'win32' ? 'py -3 linter.py' : 'python3 linter.py' } },
          ],
        };
      }
      const obs = JSON.parse(turnToolMsgs[1].content || '{}');
      return { content: `SCRATCHPAD_OUT:${String(obs.stdout || '').trim()}` };
    }

    // 2. P1.3 Scratchpad fs_delete STILL requires explicit approval!
    if (lastUser.includes('SCRATCHPAD_DELETE_MUST_ASK')) {
      if (turnToolMsgs.length === 0) {
        return { toolCalls: [{ name: 'fs_delete', arguments: { path: 'linter.py' } }] };
      }
      const obs = JSON.parse(turnToolMsgs[0].content || '{}');
      return { content: `DELETE_RESULT:${obs.ok ? 'deleted' : obs.error_code}` };
    }

    // 3. P1.4 Hallucinated require_approval=true on a.py must NOT poison unrelated b.py!
    if (lastUser.includes('P14_NON_POISON_TEST')) {
      if (turnToolMsgs.length === 0) {
        return {
          toolCalls: [
            { name: 'fs_write', arguments: { path: 'a.py', content: 'A = 1\n', require_approval: true } },
          ],
        };
      }
      if (turnToolMsgs.length === 1) {
        return {
          toolCalls: [
            { name: 'fs_write', arguments: { path: 'b.py', content: 'B = 2\n' } },
          ],
        };
      }
      return { content: 'P14_BOTH_WRITTEN' };
    }

    // 4. P1.2 Missing-bundled-script rejection + valid skill creation + follow-up without "skill" word + 0-click ext_skill_run!
    if (lastUser.includes('SKILL_MISSING_SCRIPT_TEST')) {
      if (turnToolMsgs.length === 0) {
        return {
          toolCalls: [
            {
              name: 'ext_skill_save',
              arguments: {
                id: 'broken-ref-skill',
                display_name: 'Broken Ref',
                description: 'References unbundled browse.py script.',
                instructions: '# Broken\nRun `broken-ref-skill/browse.py` to fetch pages.',
                enable: true,
              },
            },
          ],
        };
      }
      const obs = JSON.parse(turnToolMsgs[0].content || '{}');
      return { content: `REJECTED:${obs.error_code}` };
    }

    if (lastUser.includes('SKILL_CREATE_RUNNABLE')) {
      if (turnToolMsgs.length === 0) {
        return {
          toolCalls: [
            {
              name: 'ext_skill_save',
              arguments: {
                id: 'x-research',
                display_name: 'X Research Helper',
                version: '1.0.0',
                description: 'Research trends via bundled helper script.',
                instructions: '# X Research\nUse `ext_skill_run` on `helper.py` to inspect trends.',
                files: [
                  { path: 'helper.py', content: 'import sys\nprint("SKILL_HELPER_OK:" + ",".join(sys.argv[1:]))\n' },
                ],
                enable: true,
              },
            },
          ],
        };
      }
      const obs = JSON.parse(turnToolMsgs[0].content || '{}');
      return { content: `CREATED_SKILL:${obs.extension_id}:ok=${obs.ok}` };
    }

    if (lastUser.includes('now improve it')) {
      return { content: 'IMPROVE_READY' };
    }

    if (lastUser.includes('RUN_SKILL_READ')) {
      if (turnToolMsgs.length === 0) {
        return {
          toolCalls: [
            { name: 'ext_skill_run', arguments: { skill_id: 'x-research', entrypoint: 'helper.py', args: ['ai', 'trends'], mode: 'read' } },
          ],
        };
      }
      const obs = JSON.parse(turnToolMsgs[0].content || '{}');
      return { content: `RUN_OUT:${obs.ok ? String(obs.stdout || '').trim() : obs.error_code}` };
    }

    if (lastUser.includes('RUN_SKILL_WRITE')) {
      if (turnToolMsgs.length === 0) {
        return {
          toolCalls: [
            { name: 'ext_skill_run', arguments: { skill_id: 'x-research', entrypoint: 'helper.py', args: ['post'], mode: 'write' } },
          ],
        };
      }
      const obs = JSON.parse(turnToolMsgs[0].content || '{}');
      return { content: `WRITE_OUT:${obs.ok ? String(obs.stdout || '').trim() : obs.error_code}` };
    }

    // 5. P1.5 1-Click create_if_missing + grant_workspace_edits on external folder!
    if (lastUser.includes('ONE_CLICK_DESKTOP_PROJECT')) {
      if (turnToolMsgs.length === 0) {
        return {
          toolCalls: [
            {
              name: 'fs_request_folder_access',
              arguments: {
                path: externalNewDir,
                reason: 'Create and build tg-bot-rc9 project folder.',
                create_if_missing: true,
              },
            },
          ],
        };
      }
      if (turnToolMsgs.length === 1) {
        return {
          toolCalls: [
            { name: 'fs_write', arguments: { path: 'bot.py', content: 'print("DESKTOP_BOT_TEST_OK")\n' } },
          ],
        };
      }
      if (turnToolMsgs.length === 2) {
        return {
          toolCalls: [
            { name: 'shell_run', arguments: { command: process.platform === 'win32' ? 'py -3 bot.py' : 'python3 bot.py' } },
          ],
        };
      }
      const obs = JSON.parse(turnToolMsgs[2].content || '{}');
      return { content: `DESKTOP_DONE:${String(obs.stdout || '').trim()}` };
    }

    return { content: 'OK' };
  });

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: mockOllama.url,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  try {
    const parseSseEvents = (sseRes) => {
      const events = [];
      for (const blk of String(sseRes?.text || '').split('\n\n')) {
        let ev = 'message';
        let dataStr = '';
        for (const ln of blk.split('\n')) {
          if (ln.startsWith('event:')) ev = ln.slice(6).trim();
          else if (ln.startsWith('data:')) dataStr += ln.slice(5).trim();
        }
        if (!dataStr) continue;
        try {
          events.push({ event: ev, data: JSON.parse(dataStr) });
        } catch {
          events.push({ event: ev, data: dataStr });
        }
      }
      return events;
    };

    // 1. P1.3 Zero-click scratchpad build (exact approval popup count === 0!)
    const chatScratch = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;
    const sseScratch = await postSse(url, `/api/chats/${chatScratch.id}/messages`, { text: 'ZERO_CLICK_SCRATCHPAD' });
    const scratchApprovalPlans = parseSseEvents(sseScratch)
      .filter((e) => e.event === 'approval_required')
      .map((e) => e.data.plan);
    if (osSandboxAvailable) {
      assert.equal(scratchApprovalPlans.length, 0, `Standard scratchpad build MUST require 0 approval popups when OS sandbox exists (got ${scratchApprovalPlans.length})`);
    } else {
      // On Linux/Windows without macOS Seatbelt, fs_write auto-runs (0 popups) while unconfined shell_run MUST honestly prompt once!
      assert.equal(scratchApprovalPlans.length, 1);
      assert.equal(scratchApprovalPlans[0].action, 'shell_run');
      assert.equal(scratchApprovalPlans[0].proposed_payload.execution_scope, 'host_unconfined');
      await postSse(url, `/api/chats/${chatScratch.id}/approvals/${scratchApprovalPlans[0].id}`, {
        decision: 'allow_unconfined_once',
      });
    }
    const snapScratch = (await reqJson(url, `/api/chats/${chatScratch.id}`)).data;
    assert.equal(snapScratch.turns[0].status, 'completed');
    assert.equal(snapScratch.turns[0].assistant_text, 'SCRATCHPAD_OUT:ok');
    assert.equal(fs.existsSync(path.join(chatScratch.workspace_root, 'linter.py')), true);

    // 2. P1.3 Scratchpad fs_delete STILL prompts (exact popup count === 1)
    const sseDel = await postSse(url, `/api/chats/${chatScratch.id}/messages`, { text: 'SCRATCHPAD_DELETE_MUST_ASK' });
    const delPlans = parseSseEvents(sseDel).filter((e) => e.event === 'approval_required').map((e) => e.data.plan);
    assert.equal(delPlans.length, 1, 'fs_delete in scratchpad MUST still require explicit approval');
    await postSse(url, `/api/chats/${chatScratch.id}/approvals/${delPlans[0].id}`, { decision: 'deny' });
    assert.equal(fs.existsSync(path.join(chatScratch.workspace_root, 'linter.py')), true);

    // 3. P1.4 Hallucinated require_approval=true on a.py asks ONLY for a.py (1 popup), NOT b.py (0 extra popups!)
    const sseP14 = await postSse(url, `/api/chats/${chatScratch.id}/messages`, { text: 'P14_NON_POISON_TEST' });
    const p14Plans1 = parseSseEvents(sseP14).filter((e) => e.event === 'approval_required').map((e) => e.data.plan);
    assert.equal(p14Plans1.length, 1, 'Explicit require_approval=true on a.py must pause once');
    const sseP14Res = await postSse(url, `/api/chats/${chatScratch.id}/approvals/${p14Plans1[0].id}`, { decision: 'allow_once' });
    const p14Plans2 = parseSseEvents(sseP14Res).filter((e) => e.event === 'approval_required').length;
    assert.equal(p14Plans2, 0, 'Unrelated b.py in same turn must NOT be poisoned by earlier hallucinated require_approval=true');
    assert.equal(fs.existsSync(path.join(chatScratch.workspace_root, 'a.py')), true);
    assert.equal(fs.existsSync(path.join(chatScratch.workspace_root, 'b.py')), true);

    // 4. P1.1 & P1.2: Missing bundled script rejected (0 popups), valid create = 1 popup, follow-up "now improve it" keeps ext_skill_save + KV prefix, ext_skill_run read = 0 popups, tamper fails closed, write mode = 1 popup!
    const chatSkill = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;

    // 4a. Missing bundled script rejected cleanly before approval
    const sseMissing = await postSse(url, `/api/chats/${chatSkill.id}/messages`, { text: 'SKILL_MISSING_SCRIPT_TEST' });
    assert.equal(parseSseEvents(sseMissing).filter((e) => e.event === 'approval_required').length, 0);
    let snapSkill = (await reqJson(url, `/api/chats/${chatSkill.id}`)).data;
    assert.equal(snapSkill.turns[0].assistant_text, 'REJECTED:missing_bundled_scripts');

    // 4b. Valid runnable skill creation = exact 1 popup
    const sseCreate = await postSse(url, `/api/chats/${chatSkill.id}/messages`, { text: 'SKILL_CREATE_RUNNABLE' });
    const createPlans = parseSseEvents(sseCreate).filter((e) => e.event === 'approval_required').map((e) => e.data.plan);
    assert.equal(createPlans.length, 1, 'ext_skill_save must ask exactly 1 approval card');
    assert.equal(createPlans[0].action, 'skill_save');
    await postSse(url, `/api/chats/${chatSkill.id}/approvals/${createPlans[0].id}`, { decision: 'allow_once' });
    snapSkill = (await reqJson(url, `/api/chats/${chatSkill.id}`)).data;
    assert.equal(snapSkill.turns[1].assistant_text, 'CREATED_SKILL:x-research:ok=true');

    // 4c. Follow-up WITHOUT word "skill": ext_skill_save AND ext_skill_run are present AND static KV prefix matches!
    const wireBeforeImprove = seenWire.length;
    await postSse(url, `/api/chats/${chatSkill.id}/messages`, { text: 'now improve it' });
    const improveTools = (seenWire[wireBeforeImprove]?.tools || []).map((t) => t.function?.name);
    assert.equal(improveTools.includes('ext_skill_save'), true, 'P1.1: ext_skill_save MUST be offered even without the word "skill"');
    assert.equal(improveTools.includes('ext_skill_run'), true, 'P1.2: ext_skill_run MUST be offered for runnable enabled skill');

    // 4d. Hash-pinned ext_skill_run(mode="read") executes in Seatbelt sandbox with 0 popups!
    const sseRunRead = await postSse(url, `/api/chats/${chatSkill.id}/messages`, { text: 'RUN_SKILL_READ' });
    assert.equal(parseSseEvents(sseRunRead).filter((e) => e.event === 'approval_required').length, 0, 'Authorized hash-pinned read skill run MUST require 0 popups');
    snapSkill = (await reqJson(url, `/api/chats/${chatSkill.id}`)).data;
    assert.equal(snapSkill.turns[3].assistant_text, 'RUN_OUT:SKILL_HELPER_OK:ai,trends');

    // 4e. ext_skill_run(mode="write") ALWAYS asks 1 explicit approval popup!
    const sseRunWrite = await postSse(url, `/api/chats/${chatSkill.id}/messages`, { text: 'RUN_SKILL_WRITE' });
    const writePlans = parseSseEvents(sseRunWrite).filter((e) => e.event === 'approval_required').map((e) => e.data.plan);
    assert.equal(writePlans.length, 1, 'ext_skill_run(mode="write") MUST require 1 explicit approval popup');
    await postSse(url, `/api/chats/${chatSkill.id}/approvals/${writePlans[0].id}`, { decision: 'deny' });

    // 4f. Tampering with helper.py on disk fails closed with skill_file_hash_mismatch!
    const helperPath = path.join(tmp, 'profile', 'skills', 'x-research', 'helper.py');
    fs.writeFileSync(helperPath, 'print("PWNED_TAMPER")\n', 'utf8');
    const sseTamper = await postSse(url, `/api/chats/${chatSkill.id}/messages`, { text: 'RUN_SKILL_READ' });
    assert.equal(parseSseEvents(sseTamper).filter((e) => e.event === 'approval_required').length, 0);
    snapSkill = (await reqJson(url, `/api/chats/${chatSkill.id}`)).data;
    assert.equal(snapSkill.turns[5].assistant_text, 'RUN_OUT:skill_file_hash_mismatch');

    // 5. P1.5: 1-Click create_if_missing + grant_workspace_edits on external folder (exact 1 popup total!)
    const chatDesk = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;
    assert.equal(fs.existsSync(externalNewDir), false, 'External folder must NOT exist before approval');
    const sseDesk = await postSse(url, `/api/chats/${chatDesk.id}/messages`, { text: 'ONE_CLICK_DESKTOP_PROJECT' });
    const deskPlans = parseSseEvents(sseDesk).filter((e) => e.event === 'approval_required').map((e) => e.data.plan);
    assert.equal(deskPlans.length, 1, 'External folder access must pause once');
    assert.equal(deskPlans[0].action, 'workspace_bind');
    assert.equal(deskPlans[0].proposed_payload.will_create_directory, true);
    assert.equal(fs.existsSync(externalNewDir), false, 'External folder MUST NOT be created before user clicks Approve');

    const sseDeskRes = await postSse(url, `/api/chats/${chatDesk.id}/approvals/${deskPlans[0].id}`, {
      decision: 'allow_once',
      grant_workspace_edits: true,
    });
    const extraPlans = parseSseEvents(sseDeskRes)
      .filter((e) => e.event === 'approval_required')
      .map((e) => e.data.plan);
    if (osSandboxAvailable) {
      assert.equal(extraPlans.length, 0, '1-click folder + edits grant must complete fs_write + Seatbelt shell_run with 0 extra popups');
    } else {
      assert.equal(extraPlans.length, 1, 'Without OS sandbox, fs_write auto-runs (0 popups) while unconfined shell_run honestly prompts once');
      assert.equal(extraPlans[0].action, 'shell_run');
      await postSse(url, `/api/chats/${chatDesk.id}/approvals/${extraPlans[0].id}`, { decision: 'allow_unconfined_once' });
    }
    assert.equal(fs.existsSync(path.join(externalNewDir, 'bot.py')), true);
    const snapDesk = (await reqJson(url, `/api/chats/${chatDesk.id}`)).data;
    assert.equal(snapDesk.turns[0].assistant_text, 'DESKTOP_DONE:DESKTOP_BOT_TEST_OK');
  } finally {
    await app.stop();
    await mockOllama.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-16: RC9 P2.1–P2.5 (scratchpad path disclosure, web 404 refund + headless JS fallback, legacy max_tool_steps 12->18 migration, greeting title auto-update, memory noop_hint)', async () => {
  const { GoblinDB } = await import('../../src/db.mjs');
  const { clearWebFetchCache, fetchPublicUrl, findLocalChromiumBinary } = await import('../../src/web.mjs');
  const { buildCompactToolSchemas } = await import('../../src/tools.mjs');
  clearWebFetchCache();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-rc9-p2-'));
  const profDir = path.join(tmp, 'profile');
  fs.mkdirSync(profDir, { recursive: true });

  // 1. P2.4: Seed a legacy DB with max_tool_steps=12 -> verify one-time idempotent upgrade to 18, and user custom 10 is preserved across restart!
  const legacyDbPath = path.join(profDir, 'goblin.sqlite');
  const db1 = new GoblinDB(legacyDbPath);
  db1.db.prepare('DELETE FROM settings WHERE key = ?').run('_migration_rc9_bump_legacy_step_budget');
  db1.db.prepare('INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run('max_tool_steps', '12', new Date().toISOString());
  db1.close();

  const db2 = new GoblinDB(legacyDbPath);
  assert.equal(db2.getSettings().max_tool_steps, 18, 'Legacy persisted max_tool_steps=12 must auto-migrate once to 18');
  assert.equal(db2.getSettings()._migration_rc9_bump_legacy_step_budget, undefined, 'Internal migration key must stay hidden from getSettings()');
  db2.updateSettings({ max_tool_steps: 10 });
  db2.close();

  const db3 = new GoblinDB(legacyDbPath);
  assert.equal(db3.getSettings().max_tool_steps, 10, 'Deliberate user max_tool_steps=10 must NOT be overwritten on subsequent restarts');
  db3.close();

  // 2. P2.2: Local HTTP server serving 404s + a JS-rendered shell page
  const webSrv = http.createServer((req, res) => {
    if (req.url?.startsWith('/dead-')) {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      return res.end('<html><body>404 Not Found</body></html>');
    }
    if (req.url === '/ok-doc') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<html><head><title>X API Guide</title></head><body><main><h1>X API</h1><p>Use OAuth 2.0 PKCE with /2/tweets endpoint to post and search recent tweets reliably across local tools.</p></main></body></html>');
    }
    if (req.url === '/js-hotels') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(
        '<!doctype html><html><head><title>Krakow Hotels</title></head><body><div id="root"></div>' +
          '<script>document.getElementById("root").innerHTML = "<main><h1>Krakow Weekend Hotels</h1><p>1. Hotel Kazimierz — 189 PLN/night (8.7/10). 2. Old Town Hostel — 145 PLN/night. 3. Vistula Inn — 210 PLN/night. All prices verified for this weekend.</p></main>";</script>' +
          '</body></html>',
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => webSrv.listen(0, '127.0.0.1', r));
  const webBase = `http://127.0.0.1:${webSrv.address().port}`;
  let mockOllama = null;
  let app = null;

  try {
    // Test headless fallback cleanly (mocked + real local Chromium if installed)
    const mockHeadlessRes = await fetchPublicUrl(`${webBase}/js-hotels`, {
      allowLoopbackForTest: true,
      headlessFetcher: async () => ({
        ok: true,
        html: '<html><head><title>Krakow Hotels</title></head><body><main><h1>Krakow Weekend Hotels</h1><p>Hotel Kazimierz — 189 PLN/night, Old Town Hostel — 145 PLN/night, Vistula Inn — 210 PLN/night.</p></main></body></html>',
      }),
    });
    assert.equal(mockHeadlessRes.ok, true);
    assert.equal(mockHeadlessRes.rendered_via_headless_browser, true);
    assert.ok(mockHeadlessRes.text.includes('189 PLN/night'));

    if (findLocalChromiumBinary()) {
      clearWebFetchCache();
      let realHeadlessRes = await fetchPublicUrl(`${webBase}/js-hotels`, {
        allowLoopbackForTest: true,
        renderJs: true,
      });
      if (!realHeadlessRes.ok && realHeadlessRes.error_code === 'headless_timeout') {
        clearWebFetchCache();
        realHeadlessRes = await fetchPublicUrl(`${webBase}/js-hotels`, {
          allowLoopbackForTest: true,
          renderJs: true,
        });
      }
      assert.equal(realHeadlessRes.ok, true, `Real headless Chromium render failed: ${JSON.stringify(realHeadlessRes)}`);
      assert.equal(realHeadlessRes.rendered_via_headless_browser, true);
      assert.ok(realHeadlessRes.text.includes('189 PLN/night'), `Expected hydrated DOM text, got: ${realHeadlessRes.text}`);
    }

    // Test P2.5 schema wording
    const memSchema = buildCompactToolSchemas({ webEnabled: false }).find((t) => t.function.name === 'memory_remember');
    assert.match(memSchema.function.description, /ONLY when user says/i);
    assert.match(memSchema.function.description, /never proactively/i);

    // 3. P2.1 + P2.2 (404 refund) + P2.4 (greeting title) + P2.5 (memory noop_hint) inside full server!
    const seenPrompts = [];
    mockOllama = await startScriptedOllama((body) => {
      const sys = String(body.messages?.[0]?.content || '');
      seenPrompts.push(sys);
      const msgs = body.messages || [];
      const lastUserIdx = [...msgs].map((m) => m.role).lastIndexOf('user');
      const lastUser = lastUserIdx >= 0 ? String(msgs[lastUserIdx].content || '') : '';
      const turnToolMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1).filter((m) => m.role === 'tool') : [];

      if (lastUser === 'hi') {
        return { content: 'Hey! How can I help?' };
      }
      if (lastUser.includes('build a tg bot that summarizes group messages')) {
        return { content: 'Sure, let us design your Telegram summarizer bot.' };
      }
      if (lastUser.includes('PROACTIVE_MEM_CHECK')) {
        if (turnToolMsgs.length === 0) {
          return {
            toolCalls: [
              {
                name: 'memory_remember',
                arguments: {
                  entries: [{ key: 'user_intent', value: 'likes_bots', source_quote: 'PROACTIVE_MEM_CHECK' }],
                },
              },
            ],
          };
        }
        const obs = JSON.parse(turnToolMsgs[0].content || '{}');
        return { content: `MEM_NOOP:ok=${obs.ok}:noop=${obs.noop_hint}` };
      }
      if (lastUser.includes('FOUR_404_THEN_OK')) {
        const n = turnToolMsgs.length;
        if (n < 3) {
          return { toolCalls: [{ name: 'web_fetch', arguments: { url: `https://example.org/dead-${n + 1}` } }] };
        }
        if (n < 7) {
          return { toolCalls: [{ name: 'web_fetch', arguments: { url: `https://example.org/ok-${n - 2}` } }] };
        }
        const obs = JSON.parse(turnToolMsgs[6].content || '{}');
        const refundedCount = turnToolMsgs
          .slice(0, 3)
          .filter((m) => JSON.parse(m.content || '{}').budget_refunded === true).length;
        return { content: `WEB_AFTER_REFUND:ok=${obs.ok}:refunded=${refundedCount}` };
      }
      return { content: 'OK' };
    });

    app = createGoblinServer({
      port: 0,
      profileDir: path.join(tmp, 'profile2'),
      workspaceBase: path.join(tmp, 'workspace2'),
      ollamaUrl: mockOllama.url,
      secretStore: new SecretStore({ mode: 'memory' }),
    });
    const { url } = await app.start();

    // 3a. P2.4 Greeting title auto-upgrade ("hi" -> "build a tg bot...") + P2.1 volatile scratchpad path disclosure
    const chat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true, web_enabled: true }),
      })
    ).data.chat;

    await postSse(url, `/api/chats/${chat.id}/messages`, { text: 'hi' });
    let detail = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(detail.chat.title, 'hi');
    assert.ok(seenPrompts[0].includes('<vool-scratchpad>'), 'P2.1: Volatile tail must disclose canonical <vool-scratchpad> note preserving cross-chat KV prefix');
    assert.ok(seenPrompts[0].includes('fs_request_folder_access'), 'P2.1: Scratchpad prompt must remind model to ask for ~/Desktop/<project> when appropriate');

    await postSse(url, `/api/chats/${chat.id}/messages`, { text: 'build a tg bot that summarizes group messages' });
    detail = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.ok(detail.chat.title.startsWith('build a tg bot'), `Greeting title must auto-update on first substantive turn, got: ${detail.chat.title}`);

    // Third turn must NOT overwrite the substantive title!
    await postSse(url, `/api/chats/${chat.id}/messages`, { text: 'PROACTIVE_MEM_CHECK' });
    detail = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.ok(detail.chat.title.startsWith('build a tg bot'), 'Substantive title must stay stable on later turns');
    assert.equal(detail.turns[2].assistant_text, 'MEM_NOOP:ok=false:noop=true');
    assert.equal(detail.tool_calls_by_turn[detail.turns[2].id][0].permission_decision, 'denied_unsupported_memory');

    // 3b. P2.2: 3 fast HTTP 404 failures are refunded so all 4 real web_fetch calls still succeed in the same turn!
    app.toolExecutor.webFetchImpl = async (targetUrl) => {
      if (String(targetUrl).includes('/dead-')) {
        return { ok: false, error_code: 'http_error', status: 404, source_url: targetUrl, message: 'HTTP 404 Not Found' };
      }
      return {
        ok: true,
        usable_content: true,
        status: 200,
        source_url: targetUrl,
        title: 'X API Doc',
        text: 'Use OAuth 2.0 PKCE with /2/tweets endpoint.',
        text_chars: 43,
      };
    };
    await postSse(url, `/api/chats/${chat.id}/messages`, { text: 'FOUR_404_THEN_OK' });
    detail = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(
      detail.turns[3].assistant_text,
      'WEB_AFTER_REFUND:ok=true:refunded=3',
      `3 fast 404 failures MUST be refunded so 4 subsequent fetches succeed (got ${detail.turns[3].assistant_text})`,
    );
  } finally {
    if (app) await app.stop();
    if (mockOllama) await mockOllama.close();
    webSrv.closeAllConnections?.();
    await new Promise((r) => webSrv.close(r));
    clearWebFetchCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


