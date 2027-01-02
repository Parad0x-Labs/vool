import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { GoblinDB } from '../../src/db.mjs';
import { fitConversationToBudget } from '../../src/budget.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { connectOrSpawnGoblinDaemon } from '../../src/cli/cli_daemon_bridge.mjs';
import {
  cancelWindowsDriveMediaProbe,
  refreshWindowsDriveMediaTypesAsync,
  setWindowsDriveMediaTestHooks,
} from '../../src/hardware_advisor.mjs';
import {
  adoptServerTurnIdInState,
  computeTurnRenderDigest,
  createOptimisticTurnRecord,
  mergeInFlightOptimisticTurns,
  reconcileTranscriptContainer,
  removeOptimisticTurnFromState,
} from '../../public/vool_transcript_reconciler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('Issue #58: /api/support/submit-bug-report emits prefilled public_github_issue_url matching refreshed bug_report.yml field IDs while keeping private_github_advisory_url', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-issue58-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws'),
    secretStore: new SecretStore({ mode: 'memory' }),
    bugReportIngestUrl: 'https://vool.dev/api/v1/bug-reports',
    bugReportFetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ error: 'not_found' }) }),
    env: { GOBLIN_DESKTOP_SHELL: 'tauri-v2' },
  });
  const started = await app.start();
  const authHeaders = { 'Content-Type': 'application/json', 'X-Goblin-Session': started.sessionToken };
  try {
    const prep = await fetch(`${started.url}/api/support/prepare-bug-report`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        scope: 'metadata_only',
        title: 'Blank advisory fallback',
        description: '1. Click Report Bug\n2. Click Submit Private Bug Report\n3. Observe fallback link',
      }),
    }).then((r) => r.json());
    assert.equal(prep.ok, true);

    const sub = await fetch(`${started.url}/api/support/submit-bug-report`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Blank advisory fallback',
        report_markdown: prep.report_markdown,
      }),
    }).then((r) => r.json());

    assert.equal(sub.ok, true);
    assert.equal(sub.delivered_remote, false);
    assert.match(sub.private_github_advisory_url, /\/security\/advisories\/new\?/);
    assert.equal(sub.private_github_advisory_url.includes('/issues/new'), false);

    assert.equal(typeof sub.public_github_issue_url, 'string');
    const pubUrl = new URL(sub.public_github_issue_url);
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
    assert.equal(pubUrl.origin + pubUrl.pathname, 'https://github.com/Parad0x-Labs/vool/issues/new');
    assert.equal(pubUrl.searchParams.get('template'), 'bug_report.yml');
    assert.match(String(pubUrl.searchParams.get('title')), /^\[Bug\]: Blank advisory fallback/);
    assert.equal(String(pubUrl.searchParams.get('version')).startsWith(`v${pkgVersion} Goblin`), true);
    assert.match(String(pubUrl.searchParams.get('steps')), /Click Report Bug/);
    assert.match(String(pubUrl.searchParams.get('expected')), /Runtime & Sanitized Context/);

    // Verify platform parameter matches an actual option in .github/ISSUE_TEMPLATE/bug_report.yml
    const ymlText = fs.readFileSync(path.join(REPO_ROOT, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml'), 'utf8');
    const platformParam = pubUrl.searchParams.get('platform');
    assert.ok(platformParam && ymlText.includes(`- ${platformParam}`), `Expected bug_report.yml to list option "${platformParam}"`);
    assert.equal(ymlText.includes('Windows (Source / Desktop preview)'), false);
    assert.equal(ymlText.includes('1.0.0-goblin'), false);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Issue #63: Startup crash recovery reconciles executing-plan waiting_approval turns to execution_uncertain_on_restart with lifecycle_history_note (never contradictory plan_expired)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-issue63-'));
  const dbPath = path.join(tmp, 'goblin.sqlite');
  try {
    // 1. Seed 4 waiting_approval turns representing the distinct restart states
    const db1 = new GoblinDB(dbPath);
    const chat = db1.createChat({ title: 'Restart Recovery Matrix', provider: 'ollama', selectedModel: 'qwen3.5:9b' });
    const nowTs = new Date().toISOString();
    const futureTs = new Date(Date.now() + 300_000).toISOString();
    const pastTs = '2020-01-01T00:00:00.000Z';
    const wsRoot = path.join(tmp, 'ws');
    const insertPlanStmt = db1.db.prepare(
      `INSERT INTO operation_plans (
        id, owner_id, chat_id, turn_id, call_id, workspace_root, action,
        operands_json, expected_preimage_json, proposed_content_sha256,
        proposed_payload_json, preview_summary, requires_explicit_approval,
        supported_choices_json, plan_digest, lifecycle_generation,
        status, decision_at, committed_at, result_json, effect_id, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Case A: Mid-flight executing command -> must become uncertain plan + execution_uncertain_on_restart turn
    const turnUncertain = db1.createTurn({ chatId: chat.id, userText: 'run multi-second shell command', provider: 'ollama', requestedModel: 'qwen3.5:9b' });
    db1.updateTurn(turnUncertain.id, { status: 'waiting_approval' });
    const planA = { id: 'plan_unc_a' };
    insertPlanStmt.run(
      planA.id, 'local_owner', chat.id, turnUncertain.id, 'call_unc_a', wsRoot,
      'shell_run', '[]', '{}', null, JSON.stringify({ command: 'echo STARTED && ping -n 12 127.0.0.1' }),
      'Run multi-second command', 1, JSON.stringify(['allow_once', 'deny']), 'dig_a', 1,
      'executing', nowTs, null, null, null, futureTs, nowTs,
    );

    // Case B: Mixed expired + executing plan on same turn -> execution_uncertain_on_restart must still win over plan_expired
    const turnMixed = db1.createTurn({ chatId: chat.id, userText: 'mixed plans', provider: 'ollama', requestedModel: 'qwen3.5:9b' });
    db1.updateTurn(turnMixed.id, { status: 'waiting_approval' });
    insertPlanStmt.run(
      'plan_mix_b1', 'local_owner', chat.id, turnMixed.id, 'call_mix_b1', wsRoot,
      'shell_run', '[]', '{}', null, JSON.stringify({ command: 'echo first' }),
      'Expired plan', 1, JSON.stringify(['allow_once', 'deny']), 'dig_b1', 1,
      'pending', null, null, null, null, pastTs, nowTs,
    );
    insertPlanStmt.run(
      'plan_mix_b2', 'local_owner', chat.id, turnMixed.id, 'call_mix_b2', wsRoot,
      'shell_run', '[]', '{}', null, JSON.stringify({ command: 'echo second' }),
      'Executing plan', 1, JSON.stringify(['allow_once', 'deny']), 'dig_b2', 1,
      'executing', nowTs, null, null, null, futureTs, nowTs,
    );

    // Case C: Already-committed plan -> must remain interrupted_on_restart
    const turnCommitted = db1.createTurn({ chatId: chat.id, userText: 'committed plan', provider: 'ollama', requestedModel: 'qwen3.5:9b' });
    db1.updateTurn(turnCommitted.id, { status: 'waiting_approval' });
    insertPlanStmt.run(
      'plan_com_c', 'local_owner', chat.id, turnCommitted.id, 'call_com_c', wsRoot,
      'fs_write', JSON.stringify([{ relative_path: 'a.txt' }]), '{}', null, JSON.stringify({ path: 'a.txt' }),
      'Write a.txt', 1, JSON.stringify(['allow_once', 'deny']), 'dig_c', 1,
      'committed', nowTs, nowTs, JSON.stringify({ ok: true }), 'eff_123', futureTs, nowTs,
    );

    // Case D: Genuinely expired pending plan -> must remain plan_expired
    const turnExpired = db1.createTurn({ chatId: chat.id, userText: 'expired pending plan', provider: 'ollama', requestedModel: 'qwen3.5:9b' });
    db1.updateTurn(turnExpired.id, { status: 'waiting_approval' });
    insertPlanStmt.run(
      'plan_exp_d', 'local_owner', chat.id, turnExpired.id, 'call_exp_d', wsRoot,
      'shell_run', '[]', '{}', null, JSON.stringify({ command: 'echo never approved' }),
      'Pending expired', 1, JSON.stringify(['allow_once', 'deny']), 'dig_d', 1,
      'pending', null, null, null, null, pastTs, nowTs,
    );
    db1.close();

    // 2. Reopen GoblinDB to trigger boot crash recovery
    const db2 = new GoblinDB(dbPath);
    try {
      const recA = db2.getTurn(turnUncertain.id);
      const recPlanA = db2.db.prepare('SELECT status, result_json FROM operation_plans WHERE id = ?').get(planA.id);
      assert.equal(recPlanA.status, 'uncertain');
      assert.equal(recA.status, 'failed');
      assert.equal(recA.error_code, 'execution_uncertain_on_restart');
      assert.match(recA.error_message, /Application restarted while an approved operation was executing/);
      assert.doesNotMatch(recA.error_message, /Pending approval plan expired/);
      assert.match(recA.disposition?.lifecycle_history_note || '', /execution_uncertain_on_restart/);
      assert.match(recA.disposition?.lifecycle_history_note || '', /status=uncertain/);

      const recB = db2.getTurn(turnMixed.id);
      assert.equal(recB.error_code, 'execution_uncertain_on_restart');
      assert.match(recB.disposition?.lifecycle_history_note || '', /status=uncertain/);

      const recC = db2.getTurn(turnCommitted.id);
      assert.equal(recC.error_code, 'interrupted_on_restart');
      assert.match(recC.disposition?.lifecycle_history_note || '', /status=committed/);

      const recD = db2.getTurn(turnExpired.id);
      assert.equal(recD.error_code, 'plan_expired');

      // 3. Confirm follow-up context budget injects the uncertain lifecycle receipt into model history
      const budget = fitConversationToBudget({
        systemPrompt: 'System',
        historyTurns: [recA],
        activeMessages: [{ role: 'user', content: 'Did that command finish?' }],
        effectiveContext: 16384,
        outputReserve: 1024,
      });
      const serializedMsgs = JSON.stringify(budget.messages);
      assert.match(serializedMsgs, /execution_uncertain_on_restart/);
      assert.match(serializedMsgs, /status=uncertain/);
    } finally {
      db2.close();
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('Issue #64: GET /healthz fast-loopback budget (120 ms) + 10 s cache allows CLI daemon attach when :11434 is blackholed, while ?deep=1 forces full probe and fast Ollama returns reachable:true on first call', async () => {
  // 1. Blackhole TCP server that accepts connections and never responds (> 1,600 ms stall)
  const blackholeSockets = new Set();
  const blackholeServer = net.createServer((sock) => {
    blackholeSockets.add(sock);
    sock.on('close', () => blackholeSockets.delete(sock));
  });
  await new Promise((r) => blackholeServer.listen(0, '127.0.0.1', r));
  const blackholePort = blackholeServer.address().port;

  // 2. Fast loopback Ollama mock (< 15 ms)
  const fastOllama = http.createServer((req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.20.4-fast' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [] }));
  });
  await new Promise((r) => fastOllama.listen(0, '127.0.0.1', r));
  const fastPort = fastOllama.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-issue64-'));
  const profileBlackhole = path.join(tmp, 'profile-bh');
  const appBlackhole = createGoblinServer({
    port: 0,
    requireSessionAuth: true,
    profileDir: profileBlackhole,
    workspaceBase: path.join(tmp, 'ws-bh'),
    ollamaUrl: `http://127.0.0.1:${blackholePort}`,
    secretStore: new SecretStore({ mode: 'memory' }),
    env: { GOBLIN_DESKTOP_SHELL: 'tauri-v2' },
  });
  const appFast = createGoblinServer({
    port: 0,
    requireSessionAuth: true,
    profileDir: path.join(tmp, 'profile-fast'),
    workspaceBase: path.join(tmp, 'ws-fast'),
    ollamaUrl: `http://127.0.0.1:${fastPort}`,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  const startedBh = await appBlackhole.start();
  const startedFast = await appFast.start();
  try {
    const t0 = performance.now();
    const hRes = await fetch(`${startedBh.url}/healthz`).then((r) => r.json());
    const elapsedColdMs = performance.now() - t0;
    assert.equal(hRes.ok, true);
    assert.equal(hRes.ollama.reachable, false);
    assert.ok(elapsedColdMs < 400, `Expected blackholed /healthz < 400 ms (Tauri/CLI safe), got ${elapsedColdMs.toFixed(1)} ms`);

    // CLI daemon bridge MUST attach cleanly (mode === 'attached') well under its 650 ms / 1,200 ms timeout
    const tAttach = performance.now();
    const bridge = await connectOrSpawnGoblinDaemon({
      env: { ...process.env, GOBLIN_PROFILE_DIR: profileBlackhole },
    });
    const attachMs = performance.now() - tAttach;
    assert.equal(bridge.mode, 'attached');
    assert.ok(attachMs < 400, `Expected CLI attach < 400 ms under blackholed Ollama, got ${attachMs.toFixed(1)} ms`);
    if (typeof bridge.close === 'function') await bridge.close();

    // ?deep=1 forces full synchronous ~1,500 ms diagnostic probe
    const tDeep = performance.now();
    const deepRes = await fetch(`${startedBh.url}/healthz?deep=1`, {
      headers: { 'X-Goblin-Session': startedBh.sessionToken },
    }).then((r) => r.json());
    const deepMs = performance.now() - tDeep;
    assert.equal(deepRes.ollama.reachable, false);
    assert.ok(deepMs >= 1100, `Expected ?deep=1 full probe >= 1100 ms, got ${deepMs.toFixed(1)} ms`);

    // Fast loopback Ollama returns reachable: true + version on the VERY FIRST cold /healthz call
    const fastRes = await fetch(`${startedFast.url}/healthz`, {
      headers: { 'X-Goblin-Session': startedFast.sessionToken },
    }).then((r) => r.json());
    assert.equal(fastRes.ollama.reachable, true);
    assert.equal(fastRes.ollama.version, '0.20.4-fast');
  } finally {
    await appBlackhole.stop();
    await appFast.stop();
    for (const s of blackholeSockets) s.destroy();
    await new Promise((r) => blackholeServer.close(r));
    await new Promise((r) => fastOllama.close(r));
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('Issue #65 (Backend): GET /api/settings never blocks the Node event loop on slow Windows PowerShell drive-media probes and updates cache asynchronously', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-issue65-be-'));
  let asyncProbeCalls = 0;
  let syncProbeCalls = 0;
  setWindowsDriveMediaTestHooks({
    platform: 'win32',
    execFileSyncImpl: () => {
      syncProbeCalls += 1;
      throw new Error('execFileSync must NOT be called by GET /api/settings');
    },
    execFileImpl: (_bin, _args, _opts, cb) => {
      asyncProbeCalls += 1;
      const timer = setTimeout(() => {
        cb(null, 'C:=NVMe\r\nE:=HDD\r\n', '');
      }, 320);
      timer.unref?.();
      return { unref() {}, stdout: { unref() {} }, stderr: { unref() {} } };
    },
  });

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws'),
    hardwareAdviceOverride: { platform: 'win32', arch: 'x64' },
    setupFsRootsOverride: {
      storageDrivesOpts: {
        listDrives: null,
        readFreeBytes: () => 250 * 1024 ** 3,
      },
    },
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const started = await app.start();
  const authHdr = { 'X-Goblin-Session': started.sessionToken };
  try {
    let timerTicksDuringSettings = 0;
    const tickInterval = setInterval(() => {
      timerTicksDuringSettings += 1;
    }, 10);

    const t0 = performance.now();
    const s1 = await fetch(`${started.url}/api/settings`, { headers: authHdr }).then((r) => r.json());
    const coldSettingsMs = performance.now() - t0;
    await new Promise((r) => setTimeout(r, 40));
    clearInterval(tickInterval);

    assert.equal(syncProbeCalls, 0, 'GET /api/settings must never invoke synchronous execFileSync');
    assert.equal(asyncProbeCalls, 1, 'Cold GET /api/settings should trigger 1 background async refresh');
    assert.ok(coldSettingsMs < 150, `Expected non-blocking GET /api/settings < 150 ms while probe takes 320 ms, got ${coldSettingsMs.toFixed(1)} ms`);
    assert.ok(timerTicksDuringSettings >= 2, 'Node event loop remained responsive during background drive probe');
    assert.ok(Array.isArray(s1.model_storage?.storage_drives));

    // Once background async refresh settles, subsequent GET /api/settings serves cached NVMe/HDD media types in < 50 ms
    await refreshWindowsDriveMediaTypesAsync();
    const s2 = await fetch(`${started.url}/api/settings`, { headers: authHdr }).then((r) => r.json());
    const cDrive = (s2.model_storage?.storage_drives || []).find((d) => d.drive === 'C:');
    if (cDrive) {
      assert.equal(cDrive.media_type, 'NVMe');
      assert.equal(cDrive.is_slow_hdd, false);
    }
    assert.equal(asyncProbeCalls, 1, '300 s cache TTL prevents redundant PowerShell spawns');
  } finally {
    setWindowsDriveMediaTestHooks(null);
    cancelWindowsDriveMediaProbe();
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Issue #65 (Frontend): Incremental 120-turn <article data-turn-id> reconciliation preserves historical DOM node identity (0 full rebuilds) and reconciles optimistic [data-client-msg-id] bubbles with 0 duplicates + clean rollback', () => {
  const makeRealLikeContainer = () => {
    const children = [];
    const container = {
      children,
      childNodes: children,
      get firstChild() { return children[0] || null; },
      appendChild(node) {
        const existingIdx = children.indexOf(node);
        if (existingIdx !== -1) children.splice(existingIdx, 1);
        node.parentNode = container;
        children.push(node);
        return node;
      },
      removeChild(node) {
        const idx = children.indexOf(node);
        if (idx !== -1) {
          children.splice(idx, 1);
          node.parentNode = null;
        }
        return node;
      },
      replaceChild(newChild, oldChild) {
        const idx = children.indexOf(oldChild);
        if (idx === -1) throw new Error('oldChild not found');
        const existingNew = children.indexOf(newChild);
        if (existingNew !== -1) children.splice(existingNew, 1);
        oldChild.parentNode = null;
        newChild.parentNode = container;
        children[idx] = newChild;
        return oldChild;
      },
      insertBefore(newChild, refChild) {
        if (!refChild) return container.appendChild(newChild);
        const existingIdx = children.indexOf(newChild);
        if (existingIdx !== -1) children.splice(existingIdx, 1);
        const refIdx = children.indexOf(refChild);
        if (refIdx === -1) return container.appendChild(newChild);
        newChild.parentNode = container;
        children.splice(refIdx, 0, newChild);
        return newChild;
      },
    };
    return container;
  };

  let buildCalls = 0;
  const buildTurnNode = (turn) => {
    buildCalls += 1;
    return {
      tagName: 'ARTICLE',
      className: 'turn-group',
      dataset: {
        turnId: String(turn.id),
        ...(turn.client_request_id ? { clientMsgId: String(turn.client_request_id) } : {}),
      },
      userTextRendered: turn.user_text,
      assistantTextRendered: turn.assistant_text || '',
      statusRendered: turn.status,
      parentNode: null,
    };
  };

  const container = makeRealLikeContainer();
  const turns = Array.from({ length: 120 }, (_, i) => ({
    id: `turn_${i + 1}`,
    seq: i + 1,
    user_text: `Prompt #${i + 1}`,
    assistant_text: `Answer #${i + 1}`,
    status: 'completed',
    provider: 'vool_cloud',
    requested_model: 'vool/mind',
  }));

  // Initial render of 120 turns builds 120 articles
  reconcileTranscriptContainer({
    container,
    turns,
    buildTurnNode,
    computeDigest: (t) => computeTurnRenderDigest(t, { design: 'everyday', disclosure: 'everyday' }),
  });
  assert.equal(container.children.length, 120);
  assert.equal(buildCalls, 120);
  const historicalRefs = container.children.slice();

  // Synchronous optimistic user-bubble send (< 5 ms) on 120-turn thread (Map-backed, prototype-pollution-safe)
  const optimisticMap = new Map([['chat_1', new Map()]]);
  const clientReqId = 'req_opt_121';
  const tOptStart = performance.now();
  const optTurn = createOptimisticTurnRecord({
    clientRequestId: clientReqId,
    chatId: 'chat_1',
    seq: 121,
    userText: 'Turn 121 instant optimistic prompt',
    provider: 'vool_cloud',
    requestedModel: 'vool/mind',
  });
  optimisticMap.get('chat_1').set(clientReqId, { turn: optTurn, adoptedTurnId: null });
  turns.push(optTurn);
  buildCalls = 0;
  reconcileTranscriptContainer({
    container,
    turns,
    buildTurnNode,
    computeDigest: (t) => computeTurnRenderDigest(t, { design: 'everyday', disclosure: 'everyday' }),
  });
  const optInsertMs = performance.now() - tOptStart;

  assert.ok(optInsertMs < 15, `Expected synchronous optimistic insert < 15 ms, got ${optInsertMs.toFixed(2)} ms`);
  assert.equal(buildCalls, 1, 'Only the 1 new optimistic turn should be built; 0 historical rebuilds');
  assert.equal(container.children.length, 121);
  assert.equal(container.children[120].dataset.clientMsgId, clientReqId);
  for (let i = 0; i < 120; i += 1) {
    assert.equal(container.children[i], historicalRefs[i], `Historical article #${i} object identity must be preserved`);
  }

  // Server SSE turn_started + syncActiveChat correlation -> adopts turn_121 in place with ZERO duplicate bubbles
  adoptServerTurnIdInState({
    turns,
    optimisticMap,
    chatId: 'chat_1',
    clientRequestId: clientReqId,
    serverTurnId: 'turn_121',
    attachmentsByTurn: {},
    expandedThinkingKeys: new Set(),
    container,
  });
  const serverTurnsFromApi = [
    ...turns.slice(0, 120),
    {
      id: 'turn_121',
      seq: 121,
      user_text: 'Turn 121 instant optimistic prompt',
      assistant_text: 'Settled server response 121',
      status: 'completed',
      provider: 'vool_cloud',
      requested_model: 'vool/mind',
    },
  ];
  const merged = mergeInFlightOptimisticTurns({
    serverTurns: serverTurnsFromApi,
    optimisticMap,
    chatId: 'chat_1',
  });
  assert.equal(merged.length, 121, 'Must settle to 1 bubble with 0 duplicates');
  buildCalls = 0;
  reconcileTranscriptContainer({
    container,
    turns: merged,
    buildTurnNode,
    computeDigest: (t) => computeTurnRenderDigest(t, { design: 'everyday', disclosure: 'everyday' }),
  });
  assert.equal(buildCalls, 1, 'Only turn_121 (whose assistant_text/status changed) re-renders');
  assert.equal(container.children.length, 121);
  assert.equal(container.children[120].dataset.turnId, 'turn_121');
  assert.equal(container.children[120].assistantTextRendered, 'Settled server response 121');
  for (let i = 0; i < 120; i += 1) {
    assert.equal(container.children[i], historicalRefs[i], `Historical article #${i} preserved across server sync`);
  }

  // Failed POST rollback removes optimistic bubble cleanly while preserving all 120 historical nodes
  const failReqId = 'req_opt_fail_122';
  const failOpt = createOptimisticTurnRecord({
    clientRequestId: failReqId,
    chatId: 'chat_1',
    seq: 122,
    userText: 'Rejected message',
    provider: 'vool_cloud',
    requestedModel: 'vool/mind',
  });
  if (!optimisticMap.has('chat_1')) optimisticMap.set('chat_1', new Map());
  optimisticMap.get('chat_1').set(failReqId, { turn: failOpt, adoptedTurnId: null });
  merged.push(failOpt);
  reconcileTranscriptContainer({
    container,
    turns: merged,
    buildTurnNode,
    computeDigest: (t) => computeTurnRenderDigest(t, { design: 'everyday', disclosure: 'everyday' }),
  });
  assert.equal(container.children.length, 122);

  removeOptimisticTurnFromState({
    turns: merged,
    optimisticMap,
    chatId: 'chat_1',
    clientRequestId: failReqId,
    attachmentsByTurn: {},
  });
  buildCalls = 0;
  reconcileTranscriptContainer({
    container,
    turns: merged,
    buildTurnNode,
    computeDigest: (t) => computeTurnRenderDigest(t, { design: 'everyday', disclosure: 'everyday' }),
  });
  assert.equal(buildCalls, 0, 'Rollback removes optimistic article with 0 rebuilds');
  assert.equal(container.children.length, 121);
  assert.equal(container.children[0], historicalRefs[0]);

  // Focused <button> inside an existing <article.turn-group> (e.g. clicking .everyday-act-btn for .everyday-more-menu)
  // MUST NOT block re-rendering when the turn's UI digest changes (e.g. everydayMenuOpen flips false -> true),
  // whereas a focused <input> inside the article DOES defer background replacement.
  let menuOpenState = false;
  let simulatedActiveTag = 'BUTTON';
  buildCalls = 0;
  menuOpenState = true;
  reconcileTranscriptContainer({
    container,
    turns: merged,
    buildTurnNode,
    isInteractingWithNode: (_node) => /^(?:INPUT|SELECT|TEXTAREA)$/i.test(simulatedActiveTag),
    computeDigest: (t) =>
      computeTurnRenderDigest(t, {
        design: 'everyday',
        disclosure: 'everyday',
        everydayMenuOpen: menuOpenState && t.id === 'turn_121',
      }),
  });
  assert.equal(buildCalls, 1, 'Button focus inside turn must NOT block .everyday-more-menu re-render');

  simulatedActiveTag = 'INPUT';
  menuOpenState = false;
  buildCalls = 0;
  reconcileTranscriptContainer({
    container,
    turns: merged,
    buildTurnNode,
    isInteractingWithNode: (_node) => /^(?:INPUT|SELECT|TEXTAREA)$/i.test(simulatedActiveTag),
    computeDigest: (t) =>
      computeTurnRenderDigest(t, {
        design: 'everyday',
        disclosure: 'everyday',
        everydayMenuOpen: menuOpenState && t.id === 'turn_121',
      }),
  });
  assert.equal(buildCalls, 0, 'Focused text <input> inside turn defers background node replacement');

  // Prototype-pollution defense (CodeQL alert #33): malicious chatId='__proto__' or clientRequestId='__proto__' never mutates Object.prototype
  const protoMap = new Map([['__proto__', new Map([['__proto__', { turn: failOpt, adoptedTurnId: null }]])]]);
  adoptServerTurnIdInState({
    turns: [],
    optimisticMap: protoMap,
    chatId: '__proto__',
    clientRequestId: '__proto__',
    serverTurnId: '__proto__',
    attachmentsByTurn: {},
    expandedThinkingKeys: new Set(),
    container,
  });
  mergeInFlightOptimisticTurns({ serverTurns: [], optimisticMap: protoMap, chatId: '__proto__' });
  removeOptimisticTurnFromState({
    turns: [],
    optimisticMap: protoMap,
    chatId: '__proto__',
    clientRequestId: '__proto__',
    attachmentsByTurn: {},
  });
  assert.equal(Object.prototype.adoptedTurnId, undefined, 'Object.prototype must never be polluted');
  assert.equal(({}).turn, undefined, 'Plain objects must never inherit turn properties');
});

test('Issue #66: Server start & UI boot do NOT wake local Ollama when default_provider is vool_cloud / openrouter / local_openai without active vool_hybrid chats, and wake lazily on provider/chat switch', async () => {
  let ollamaHitCount = 0;
  const mockOllama = http.createServer((req, res) => {
    ollamaHitCount += 1;
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.20.4' }));
      return;
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size: 5_000_000_000 }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [] }));
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaPort = mockOllama.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-issue66-'));
  try {
  const profileCloud = path.join(tmp, 'profile-cloud');
  fs.mkdirSync(profileCloud, { recursive: true });

  // Pre-seed profile with default_provider = 'vool_cloud' AND an old idle ollama chat (realistic upgrade scenario!)
  const seedDb = new GoblinDB(path.join(profileCloud, 'goblin.sqlite'));
  seedDb.updateSettings({ default_provider: 'vool_cloud', default_model: 'vool/mind' });
  const oldLocalChat = seedDb.createChat({ title: 'Old Local Chat', provider: 'ollama', selectedModel: 'qwen3.5:9b' });
  const activeCloudChat = seedDb.createChat({ title: 'Active Cloud Chat', provider: 'vool_cloud', selectedModel: 'vool/mind' });
  // Also create an archived hybrid chat to prove archived hybrid chats do NOT wake Ollama on boot
  const archivedHybrid = seedDb.createChat({ title: 'Archived Hybrid', provider: 'ollama', selectedModel: 'qwen3.5:9b', routingMode: 'vool_hybrid' });
  seedDb.updateChat(archivedHybrid.id, { archived: true });
  seedDb.close();

  const appCloud = createGoblinServer({
    port: 0,
    profileDir: profileCloud,
    workspaceBase: path.join(tmp, 'ws-cloud'),
    ollamaUrl: `http://127.0.0.1:${ollamaPort}`,
    allowBootAutoStart: true,
    allowScanAutoStart: true,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  const startedCloud = await appCloud.start();
  try {
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(ollamaHitCount, 0, 'Backend server.start() must NOT auto-wake Ollama when default_provider is vool_cloud and no active vool_hybrid chat exists');

    // Also verify frontend boot() via minimal VM harness issues 0 /api/models?provider=ollama requests on cloud boot
    const apiUrlsCalled = [];
    const helperModules = [
      '/markdown.js', '/charts.js', '/icons.js', '/vool_mind_pills.js', '/vool_recovery_card.js',
      '/vool_gift_ui.js', '/vool_local_gear.js', '/vool_update_notifier.js', '/vool_qr_and_resizers.js',
      '/vool_bug_report_ui.js', '/vool_anchor_ui.js', '/vool_custom_palette.js', '/vool_transcript_reconciler.js', '/vool_direct_providers.js', '/vool_migrate_ui.js', '/vool_verified_catalog.js', '/i18n.js',
    ];
    const elements = new Map();
    const makeNode = (tag = 'div', id = '') => {
      const children = [];
      const classes = new Set();
      const attrs = new Map();
      const listeners = new Map();
      const node = {
        tagName: String(tag).toUpperCase(), id, value: '', textContent: '', checked: false, disabled: false, open: false,
        dataset: {}, style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' }, children, childNodes: children, parentNode: null, parentElement: null, firstChild: null, lastElementChild: null,
        classList: {
          add: (...ns) => ns.forEach((n) => n && classes.add(n)),
          remove: (...ns) => ns.forEach((n) => classes.delete(n)),
          toggle: (n, f) => { const nx = f !== undefined ? Boolean(f) : !classes.has(n); if (nx) classes.add(n); else classes.delete(n); return nx; },
          contains: (n) => classes.has(n),
        },
        addEventListener: (t, fn) => { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(fn); },
        removeEventListener: () => {},
        dispatchEvent: async (ev) => { for (const fn of listeners.get(ev.type) || []) await fn({ target: node, currentTarget: node, preventDefault() {}, stopPropagation() {}, ...ev }); },
        appendChild: (c) => { if (c && typeof c === 'object') { c.parentNode = node; children.push(c); node.firstChild = children[0] || null; } return c; },
        append: (...ns) => ns.forEach((n) => node.appendChild(n)),
        prepend: (c) => node.appendChild(c),
        removeChild: (c) => { const ix = children.indexOf(c); if (ix >= 0) children.splice(ix, 1); node.firstChild = children[0] || null; return c; },
        remove: () => {},
        replaceChildren: (...ns) => { children.length = 0; ns.forEach((n) => node.appendChild(n)); },
        insertBefore: (c) => node.appendChild(c),
        setAttribute: (k, v) => { attrs.set(String(k), String(v)); if (k === 'id') elements.set(String(v), node); },
        getAttribute: (k) => (attrs.has(String(k)) ? attrs.get(String(k)) : null),
        removeAttribute: (k) => attrs.delete(String(k)),
        hasAttribute: (k) => attrs.has(String(k)),
        querySelector: () => null, querySelectorAll: () => [], closest: () => null, matches: () => false,
        focus: () => {}, blur: () => {}, click: () => node.dispatchEvent({ type: 'click' }), select: () => {},
        scrollIntoView: () => {}, scrollTo: () => {}, showModal: () => { node.open = true; }, close: () => { node.open = false; },
        showPopover: () => {}, hidePopover: () => {},
        getBoundingClientRect: () => ({ top: 0, left: 0, right: 200, bottom: 40, width: 200, height: 40 }),
        getContext: () => ({ fillRect() {}, clearRect() {}, fillText() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, arcTo() {}, closePath() {}, fill() {}, stroke() {}, save() {}, restore() {}, scale() {}, measureText: () => ({ width: 42 }), createLinearGradient: () => ({ addColorStop() {} }) }),
      };
      return node;
    };
    const getEl = (id) => { if (!elements.has(id)) elements.set(id, makeNode('div', id)); return elements.get(id); };
    getEl('secret-provider-select').value = 'openrouter_api_key';
    getEl('setting-search-adapter').value = 'exa';
    getEl('setting-default-provider').value = 'vool_cloud';
    getEl('setting-temperature').value = '0.3';
    getEl('setting-max-tool-steps').value = '18';
    getEl('setting-theme').value = 'system';
    getEl('setting-think-mode').value = 'auto';
    const mkStore = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
    // Even if localStorage previously selected activeCloudChat (or even oldLocalChat!), boot() must NOT hit Ollama!
    const localStore = mkStore({ vool_goblin_selected_chat_v1: oldLocalChat.id });
    const locUrl = new URL(startedCloud.url);
    const sseOpened = [];
    const win = {
      location: { href: `${startedCloud.url}/`, origin: startedCloud.url, host: locUrl.host, hostname: locUrl.hostname, port: locUrl.port, pathname: '/', search: '', hash: '', reload() {}, replace() {} },
      history: { replaceState() {}, pushState() {} },
      navigator: { language: 'en-US', languages: ['en-US'], clipboard: { writeText: async () => {} }, userAgent: 'Mozilla/5.0 Windows NT 10.0' },
      localStorage: localStore, sessionStorage: mkStore(),
      document: { documentElement: makeNode('html'), body: makeNode('body'), head: makeNode('head'), activeElement: null, hidden: false, title: 'VOOL', hasFocus: () => true, getElementById: getEl, createElement: (t) => makeNode(t), createElementNS: (_n, t) => makeNode(t), createTextNode: (tx) => ({ nodeType: 3, textContent: String(tx ?? '') }), createDocumentFragment: () => makeNode('fragment'), querySelector: (s) => (s?.startsWith('#') ? getEl(s.slice(1)) : null), querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} },
      fetch: async (input, init = {}) => {
        const u = typeof input === 'string' ? input : input?.url || '';
        apiUrlsCalled.push(u);
        const headers = { ...(init.headers || {}), 'X-Goblin-Session': startedCloud.sessionToken };
        return fetch(u.startsWith('http') ? u : `${startedCloud.url}${u}`, { ...init, headers });
      },
      EventSource: class { constructor(url) { sseOpened.push(url); } addEventListener() {} close() {} },
      AbortController, AbortSignal, TextDecoder, TextEncoder, URL, URLSearchParams, Blob, FormData, Headers, Request, Response,
      crypto: globalThis.crypto, performance: globalThis.performance,
      CSS: { escape: (s) => String(s) }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      requestAnimationFrame: (cb) => setTimeout(cb, 0), cancelAnimationFrame: clearTimeout,
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      IntersectionObserver: class { observe() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      focus() {}, open: () => null, confirm: () => true, alert() {}, addEventListener() {}, removeEventListener() {},
      setTimeout: (fn, ms, ...args) => { const tm = setTimeout(fn, ms, ...args); tm.unref?.(); return tm; },
      clearTimeout, setInterval: () => ({ unref() {} }), clearInterval() {}, console,
      __TAURI__: { core: { invoke: async () => null } },
    };
    win.window = win; win.globalThis = win; win.self = win;
    const ctx = vm.createContext(win);
    win.__httpModules = {};
    for (const modPath of helperModules) {
      const rawMod = await fetch(`${startedCloud.url}${modPath}`).then((r) => r.text());
      const exported = [];
      const tr = rawMod.replace(/^\s*export\s+(const|let|var|async\s+function|function)\s+([A-Za-z0-9_$]+)/gm, (_m, kw, nm) => { exported.push(nm); return `${kw} ${nm}`; });
      win.__httpModules[modPath] = vm.runInContext(`(function(){\n${tr}\nreturn { ${exported.join(', ')} };\n})()`, ctx);
    }
    const rawApp = await fetch(`${startedCloud.url}/app.js`).then((r) => r.text());
    const trApp = rawApp.replace(/^\s*import\s*\{([^}]+)\}\s*from\s*['"](\/[A-Za-z0-9_.-]+\.js)['"];?\s*$/gm, (_m, sp, mp) => {
      const ds = sp.split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/\s+as\s+/g, ': ')).join(', ');
      return `const { ${ds} } = globalThis.__httpModules['${mp}'];`;
    });
    vm.runInContext(`${trApp}\nthis.__issue66Hooks = { selectChat, isEditingOrSelectingInsideTurnNode, getState: () => state };`, ctx);

    for (let i = 0; i < 80 && !ctx.__issue66Hooks.getState().activeChatId; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(ctx.__issue66Hooks.getState().activeChatId, 'activeChatId initialized');
    assert.equal(sseOpened.includes('/api/events'), true, 'EventSource("/api/events") must already be open as soon as activeChatId becomes truthy');

    // Verify real app.js isEditingOrSelectingInsideTurnNode never blocks <button> focus inside <article.turn-group>
    const mockArticle = makeNode('article');
    const mockBtn = makeNode('button');
    const mockInput = makeNode('input');
    mockArticle.appendChild(mockBtn);
    mockArticle.appendChild(mockInput);
    mockArticle.contains = (el) => el === mockArticle || el === mockBtn || el === mockInput;
    win.document.activeElement = mockBtn;
    assert.equal(ctx.__issue66Hooks.isEditingOrSelectingInsideTurnNode(mockArticle, { id: 't1' }), false, 'Focused <button> inside turn must not block turn re-render');
    win.document.activeElement = mockInput;
    assert.equal(ctx.__issue66Hooks.isEditingOrSelectingInsideTurnNode(mockArticle, { id: 't1' }), true, 'Focused <input> inside turn must defer background replacement');
    win.document.activeElement = null;

    for (let i = 0; i < 80 && !ctx.__issue66Hooks.getState().bootCompleted; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(ctx.__issue66Hooks.getState().bootCompleted, true);
    assert.equal(
      apiUrlsCalled.some((u) => u.includes('/api/models?provider=ollama')),
      false,
      `Cloud boot must NOT call /api/models?provider=ollama (called: ${apiUrlsCalled.join(', ')})`,
    );
    assert.equal(ollamaHitCount, 0, 'Zero Ollama daemon hits across full backend + frontend cloud boot');

    // Now switch active chat to activeCloudChat and then explicitly open oldLocalChat -> MUST lazily wake Ollama (0 -> >0)
    await ctx.__issue66Hooks.selectChat(activeCloudChat.id);
    assert.equal(ollamaHitCount, 0);
    await ctx.__issue66Hooks.selectChat(oldLocalChat.id);
    assert.equal(
      apiUrlsCalled.some((u) => u.includes('/api/models?provider=ollama')),
      true,
      'Opening an ollama chat after boot lazily fetches /api/models?provider=ollama',
    );
    assert.ok(ollamaHitCount > 0, 'Lazy open of local Ollama chat hits/wakes Ollama');
  } finally {
    await appCloud.stop();
  }

  // Positive control: unarchived vool_hybrid chat on a cloud-default profile DOES wake Ollama on boot
  ollamaHitCount = 0;
  const profileHybrid = path.join(tmp, 'profile-hybrid');
  fs.mkdirSync(profileHybrid, { recursive: true });
  const dbHyb = new GoblinDB(path.join(profileHybrid, 'goblin.sqlite'));
  dbHyb.updateSettings({ default_provider: 'vool_cloud', default_model: 'vool/mind' });
  dbHyb.createChat({ title: 'Active Hybrid', provider: 'ollama', selectedModel: 'qwen3.5:9b', routingMode: 'vool_hybrid' });
  dbHyb.close();

  const appHybrid = createGoblinServer({
    port: 0,
    profileDir: profileHybrid,
    workspaceBase: path.join(tmp, 'ws-hybrid'),
    ollamaUrl: `http://127.0.0.1:${ollamaPort}`,
    allowBootAutoStart: true,
    allowScanAutoStart: true,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const startedHyb = await appHybrid.start();
  try {
    for (let i = 0; i < 40 && ollamaHitCount === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(ollamaHitCount > 0, 'Active unarchived vool_hybrid chat wakes Ollama on boot');
  } finally {
    await appHybrid.stop();
  }
  } finally {
    await new Promise((r) => mockOllama.close(r));
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});
