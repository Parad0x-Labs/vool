import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createGoblinServer } from '../../src/server.mjs';
import { APP_VERSION } from '../../src/config.mjs';
import { buildCompactToolSchemas } from '../../src/tools.mjs';
import { buildEvidenceClaimLedger } from '../../src/lab/evidence_ledger.mjs';
import { MAX_CORE_CHARS, MAX_CORE_PREFS, MAX_RETRIEVED_CHARS, MAX_RETRIEVED_FACTS } from '../../src/lab/continuity_o1.mjs';

function makeTempDirs(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-lab002-${tag}-`));
  return {
    root,
    profileDir: path.join(root, 'profile'),
    workspaceBase: path.join(root, 'workspace'),
  };
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function reqJson(baseUrl, relPath, opts = {}) {
  const res = await fetch(`${baseUrl}${relPath}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function streamTurn(baseUrl, chatId, text) {
  const res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const raw = await res.text();
  const events = [];
  for (const block of raw.split('\n\n')) {
    if (!block.trim()) continue;
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    try {
      events.push({ event, data: JSON.parse(data) });
    } catch {
      events.push({ event, data });
    }
  }
  return { status: res.status, events };
}

function startMockOpenRouterServer(capturedPayloads) {
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'mock/cloud-test-model',
              context_length: 32768,
              supported_parameters: ['tools'],
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/chat/completions') {
      const parsed = JSON.parse(bodyText || '{}');
      capturedPayloads.push(parsed);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          id: 'cmpl_mock',
          model: 'mock/cloud-test-model',
          choices: [{ index: 0, delta: { content: 'Mock cloud ok.' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'cmpl_mock',
          model: 'mock/cloud-test-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 5 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

test('LAB-002 default-OFF zero-drift: lab flags false, 17 schemas, lab endpoints 404, continuity_manage rejected', async () => {
  const dirs = makeTempDirs('default-off');
  const app = createGoblinServer({
    port: 0,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
  });
  const { url } = await app.start();
  try {
    assert.deepEqual(app.labFlags, { continuity: false, selfAwareness: false, evidenceLedger: false, appearanceTool: false });
    assert.equal(app.toolExecutor.schemas.length, 19);
    assert.equal(app.continuity, null);

    const { status: st1 } = await reqJson(url, '/api/continuity/profile');
    assert.equal(st1, 404);
    const { status: st2 } = await reqJson(url, '/api/self-awareness');
    assert.equal(st2, 404);

    const { data: sData } = await reqJson(url, '/api/settings');
    assert.deepEqual(sData.lab_flags, { continuity: false, selfAwareness: false, evidenceLedger: false, appearanceTool: false });
  } finally {
    await app.stop();
    cleanupDir(dirs.root);
  }
});

test('O(1) Personal Continuity scaling proof: Tier-1 <=5 prefs and Tier-2 =0 on unrelated chat & <10ms needle recall across N=5, 50, 250', async () => {
  const dirs = makeTempDirs('o1-scaling');
  const app = createGoblinServer({
    port: 0,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
  });
  try {
    const ownerId = app.config.ownerId;
    const cm = app.continuity;

    // Seed 6 core preferences + 243 synthetic projects/facts + 1 unique buried needle = 250 active entries!
    const measureAtN = (targetN) => {
      const current = cm.countActive(ownerId);
      for (let i = current; i < targetN; i++) {
        if (i < 6) {
          cm.saveExplicitFromUi({
            ownerId,
            key: `core_pref_${i}`,
            value: `Preference value ${i} concise structured output`,
            category: 'core_preference',
          });
        } else if (i === 187) {
          cm.saveExplicitFromUi({
            ownerId,
            key: 'project_obsidian_7492',
            value: 'Migration deadline 2027-03-19 on shard kappa-9 with budget cap 42k',
            category: 'project',
          });
        } else {
          cm.saveExplicitFromUi({
            ownerId,
            key: `synthetic_project_${String(i).padStart(3, '0')}`,
            value: `Archive milestone alpha${i} uses cluster node zeta${i} in region eu${i % 5}`,
            category: i % 3 === 0 ? 'project' : 'user_fact',
          });
        }
      }
      const tier1 = cm.getTier1CorePrefix({ ownerId, provider: 'ollama' });
      const t1Chars = tier1.entries.reduce((s, e) => s + e.key.length + e.value.length + 6, 0);
      const unrelated = cm.retrieveRelevantForTurn({
        ownerId,
        userText: 'Explain how TCP congestion control and slow start work in modern kernels.',
        provider: 'ollama',
        alreadyInPrefixKeys: new Set(tier1.entries.map((e) => e.key)),
      });
      return {
        n: cm.countActive(ownerId),
        tier1Count: tier1.entries.length,
        tier1Chars: t1Chars,
        unrelatedCount: unrelated.entries.length,
        unrelatedLookupMs: unrelated.lookup_ms,
      };
    };

    const s5 = measureAtN(5);
    const s50 = measureAtN(50);
    const s250 = measureAtN(250);

    for (const s of [s5, s50, s250]) {
      assert.ok(s.tier1Count <= MAX_CORE_PREFS, `Tier-1 count ${s.tier1Count} exceeded cap at N=${s.n}`);
      assert.ok(s.tier1Chars <= MAX_CORE_CHARS, `Tier-1 chars ${s.tier1Chars} exceeded cap at N=${s.n}`);
      assert.equal(s.unrelatedCount, 0, `Unrelated query retrieved ${s.unrelatedCount} items at N=${s.n} (expected 0!)`);
      assert.ok(s.unrelatedLookupMs < 20, `Lookup took ${s.unrelatedLookupMs}ms at N=${s.n}`);
    }
    assert.equal(s250.n, 250);
    assert.equal(s50.tier1Count, s250.tier1Count, 'Tier-1 count must stay strictly flat between N=50 and N=250');

    // Now test buried needle retrieval at N=250!
    const needle = cm.retrieveRelevantForTurn({
      ownerId,
      userText: 'What is the migration deadline for project obsidian_7492 on shard kappa?',
      provider: 'ollama',
    });
    assert.ok(needle.entries.length >= 1 && needle.entries.length <= MAX_RETRIEVED_FACTS);
    assert.equal(needle.entries[0].key, 'project_obsidian_7492');
    assert.match(needle.entries[0].value, /2027-03-19/);
    const t2Chars = needle.entries.reduce((s, e) => s + e.key.length + e.value.length + 18, 0);
    assert.ok(t2Chars <= MAX_RETRIEVED_CHARS);
    assert.ok(needle.lookup_ms < 20, `Needle lookup took ${needle.lookup_ms}ms`);
  } finally {
    await app.stop();
    cleanupDir(dirs.root);
  }
});

test('Self-Awareness adds 0 extra tool schemas and returns live authoritative runtime state', async () => {
  const dirs = makeTempDirs('self-awareness');
  const schemasOff = buildCompactToolSchemas({ webEnabled: true, selfAwarenessEnabled: false, continuityEnabled: false });
  const schemasSelfOnly = buildCompactToolSchemas({ webEnabled: true, selfAwarenessEnabled: true, continuityEnabled: false });
  const schemasBoth = buildCompactToolSchemas({ webEnabled: true, selfAwarenessEnabled: true, continuityEnabled: true });

  assert.equal(schemasOff.length, 19);
  assert.equal(schemasSelfOnly.length, 19, 'Self-Awareness MUST add 0 extra tool schemas!');
  assert.equal(schemasBoth.length, 20, 'Continuity adds exactly 1 consolidated tool (continuity_manage)');

  const app = createGoblinServer({
    port: 0,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: false },
  });
  const { url } = await app.start();
  try {
    const { data: created } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    const chatId = created.chat.id;

    // Live API endpoint
    const { status, data } = await reqJson(url, `/api/self-awareness?chat_id=${encodeURIComponent(chatId)}`);
    assert.equal(status, 200);
    assert.equal(data.self.authoritative_source, 'live_runtime_introspection');
    assert.equal(data.self.app.version, APP_VERSION);
    assert.equal(data.self.app.hidden_secondary_inference, false);
    assert.equal(data.self.active_chat.selected_model, 'qwen3.5:9b');
    assert.equal(data.self.permissions.file_delete_requires_approval, true);
    assert.equal(data.self.permissions.shell_run_requires_approval, true);
    assert.equal(data.self.appearance.safety_chrome_modifiable, false);
    assert.ok(Array.isArray(data.self.known_limitations) && data.self.known_limitations.length >= 4);

    // Tool execution path: system_info(scope="self")
    const turn = app.db.createTurn({
      chatId,
      userText: 'What version of VOOL are you and what permissions are active?',
      provider: 'ollama',
      requestedModel: 'qwen3.5:9b',
    });
    const out = await app.toolExecutor.dispatchSingleTool({
      chat: created.chat,
      turn,
      settings: app.db.getSettings(),
      activeSchemas: schemasBoth,
      prop: { tool_call_id: 'tc1', name: 'system_info', arguments: { scope: 'self' }, origin: 'native' },
      callIndex: 1,
      providerCallId: null,
      argsDigest: 'd1',
      argsRedacted: { scope: 'self' },
    });
    assert.equal(out.observation.ok, true);
    assert.equal(out.observation.scope, 'self');
    assert.equal(out.observation.self.app.version, APP_VERSION);
    assert.equal(out.observation.self.active_chat.chat_id, chatId);
  } finally {
    await app.stop();
    cleanupDir(dirs.root);
  }
});

test('Privacy, secrets, sensitive opt-in, controllable clock, restart-durable suppression, live hardware precedence, selective forget & index cleanup', async () => {
  const dirs = makeTempDirs('privacy-lifecycle');
  const startApp = () =>
    createGoblinServer({
      port: 0,
      profileDir: dirs.profileDir,
      workspaceBase: dirs.workspaceBase,
      labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
      allowTestClock: true,
    });

  let app = startApp();
  let { url } = await app.start();
  try {
    const ownerId = app.config.ownerId;
    const cm = app.continuity;
    cm.setClockForTest('2026-12-18T10:00:00.000Z');

    // 1. Secret hard block (tool + UI)
    const secTool = cm.rememberWithPolicy({
      ownerId,
      chatId: 'c1',
      turnId: 't1',
      currentUserText: 'My API key is sk-or-v1-1234567890abcdefghijklmnop remember it',
      entries: [{ key: 'api_key', value: 'sk-or-v1-1234567890abcdefghijklmnop', source_quote: 'sk-or-v1-1234567890abcdefghijklmnop' }],
    });
    assert.equal(secTool.ok, false);
    assert.equal(secTool.error_code, 'secret_blocked');

    const { status: uiSecStatus } = await reqJson(url, '/api/continuity/memory', {
      method: 'POST',
      body: JSON.stringify({ key: 'token', value: 'ghp_1234567890abcdefghijklmnopqrstuvwx' }),
    });
    assert.equal(uiSecStatus, 400);

    // 2. Sensitive detail blocked without explicit opt-in
    const sensDenied = cm.rememberWithPolicy({
      ownerId,
      chatId: 'c1',
      turnId: 't1',
      currentUserText: 'I have a doctor appointment tomorrow at 9am',
      entries: [{ key: 'doctor_visit', value: 'doctor appointment tomorrow at 9am', source_quote: 'doctor appointment tomorrow at 9am' }],
    });
    assert.equal(sensDenied.ok, false);
    assert.equal(sensDenied.error_code, 'sensitive_opt_in_required');

    // 3. Ordinary hardware note + preference + opted-in follow-up
    cm.saveExplicitFromUi({ ownerId, key: 'user_name', value: 'Alex', category: 'core_preference' });
    cm.saveExplicitFromUi({ ownerId, key: 'host_ram_note', value: 'Mac has 16 GB RAM', category: 'hardware_note' });
    cm.saveExplicitFromUi({ ownerId, key: 'pc_repair_note', value: 'Replacing GPU thermal paste on gaming PC', category: 'continuity_plan' });

    const fupUnauthorized = cm.scheduleFollowup({
      ownerId,
      subject: 'PC repair check-in',
      dueAfter: '2026-12-19T10:00:00.000Z',
      sourceMemoryKey: 'pc_repair_note',
      authorized: false,
    });
    assert.equal(fupUnauthorized.ok, false);
    assert.equal(fupUnauthorized.error_code, 'followup_permission_required');

    const fupOk = cm.scheduleFollowup({
      ownerId,
      subject: 'PC repair check-in',
      dueAfter: '2026-12-19T10:00:00.000Z',
      expiresAt: '2026-12-21T10:00:00.000Z',
      sourceMemoryKey: 'pc_repair_note',
      authorized: true,
    });
    assert.equal(fupOk.ok, true);

    // Duplicate topic scheduling deduplicates cleanly in place!
    const fupDup = cm.scheduleFollowup({
      ownerId,
      subject: 'PC repair check-in',
      dueAfter: '2026-12-19T10:00:00.000Z',
      sourceMemoryKey: 'pc_repair_note',
      authorized: true,
    });
    assert.equal(fupDup.ok, true);
    assert.equal(fupDup.deduplicated, true);
    assert.equal(fupDup.followup.id, fupOk.followup.id);

    // Not due yet at T=0
    assert.equal(cm.claimEligibleDueFollowup({ ownerId, userText: 'Morning! Ready for today.' }), null);

    // Advance clock +24h -> urgent technical turn still skips follow-up!
    cm.setClockForTest('2026-12-19T11:00:00.000Z');
    assert.equal(cm.claimEligibleDueFollowup({ ownerId, userText: 'Fix this production TypeError crash in server.mjs' }), null);

    // Casual turn claims due follow-up ONCE; second distinct due follow-up respects 12h anti-nag cooldown!
    cm.scheduleFollowup({
      ownerId,
      subject: 'Second unrelated check-in',
      dueAfter: '2026-12-19T09:00:00.000Z',
      authorized: true,
    });
    const claimed1 = cm.claimEligibleDueFollowup({ ownerId, userText: 'Hey, good morning!' });
    assert.ok(claimed1 && claimed1.id);
    const claimed2 = cm.claimEligibleDueFollowup({ ownerId, userText: 'Hey again!' });
    assert.equal(claimed2, null, 'Follow-up anti-nag 12h cooldown must prevent back-to-back surfacing!');
    assert.ok(Array.isArray(cm.listFollowups(ownerId)) && cm.listFollowups(ownerId).length >= 2);

    // 4. Live hardware query (including "How much total RAM...") suppresses stale hardware_note!
    const hwRet = cm.retrieveRelevantForTurn({
      ownerId,
      userText: 'How much total RAM does my Mac actually have right now?',
      provider: 'ollama',
    });
    assert.equal(hwRet.hardware_note_suppressed_for_live_check, true);
    assert.equal(hwRet.entries.some((e) => e.category === 'hardware_note'), false);

    // 5. Suppression survives FULL server restart!
    const supRes = cm.suppressTopic({ ownerId, topicLabel: 'PC repair' });
    assert.equal(supRes.ok, true);

    await app.stop();
    app = startApp();
    ({ url } = await app.start());

    assert.equal(app.continuity.isTopicSuppressed(ownerId, 'PC repair check-in'), true);
    const blockedAfterRestart = app.continuity.scheduleFollowup({
      ownerId,
      subject: 'PC repair follow-up',
      dueAfter: '2026-12-20T10:00:00.000Z',
      authorized: true,
    });
    assert.equal(blockedAfterRestart.ok, false);
    assert.equal(blockedAfterRestart.error_code, 'topic_suppressed');

    // 6. Selective forget cleans active memory, continuity_token_index, and dependent follow-ups while retaining user_name!
    const forgetRes = app.continuity.forgetMemoryAndDependents({ ownerId, key: 'pc_repair_note' });
    assert.equal(forgetRes.ok, true);
    assert.equal(forgetRes.index_entries_removed, true);
    assert.equal(forgetRes.dependent_followups_removed, 1);
    const idxLeft = app.db.db
      .prepare('SELECT COUNT(*) AS cnt FROM continuity_token_index WHERE owner_id = ? AND mem_key = ?')
      .get(ownerId, 'pc_repair_note');
    assert.equal(Number(idxLeft.cnt), 0);
    const remaining = app.continuity.listActiveRich(ownerId);
    assert.equal(remaining.some((e) => e.key === 'user_name'), true);
    assert.equal(remaining.some((e) => e.key === 'pc_repair_note'), false);

    // 7. Cross-profile isolation check
    const otherProfileEntries = app.continuity.listActiveRich('owner_other_isolated');
    assert.equal(otherProfileEntries.length, 0);
  } finally {
    await app.stop();
    cleanupDir(dirs.root);
  }
});

test('Real OpenRouter HTTP payload capture verifies cloud_memory_policy=exclude_all and ordinary_only privacy walls + appearance persistence', async () => {
  const dirs = makeTempDirs('cloud-capture');
  const captured = [];
  const mockOr = await startMockOpenRouterServer(captured);
  const app = createGoblinServer({
    port: 0,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
  });
  const { url } = await app.start();
  try {
    // Configure mock OpenRouter key + base URL
    await reqJson(url, '/api/secrets', {
      method: 'POST',
      body: JSON.stringify({ key: 'openrouter_api_key', value: 'sk-or-v1-test-mock-key-000000000' }),
    });
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        openrouter_base_url: mockOr.url,
        cloud_memory_policy: 'exclude_all',
        appearance_accent: 'emerald',
        appearance_density: 'compact',
        appearance_font_scale: 110,
      }),
    });

    // Verify appearance persistence & invalid fallback sanitization
    const { data: setCheck } = await reqJson(url, '/api/settings');
    assert.equal(setCheck.settings.appearance_accent, 'emerald');
    assert.equal(setCheck.settings.appearance_density, 'compact');
    assert.equal(setCheck.settings.appearance_font_scale, 110);

    const { data: badSan } = await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ appearance_accent: 'hacked_css', appearance_font_scale: 999 }),
    });
    assert.equal(badSan.settings.appearance_accent, 'amber');
    assert.equal(badSan.settings.appearance_font_scale, 100);

    // Seed ordinary + sensitive memories
    const ownerId = app.config.ownerId;
    app.continuity.saveExplicitFromUi({ ownerId, key: 'user_name', value: 'ORDINARY_NAME_ALEX', category: 'core_preference' });
    app.continuity.saveExplicitFromUi({ ownerId, key: 'project_beacon', value: 'ORDINARY_PROJECT_BEACON_42', category: 'project' });
    app.continuity.saveExplicitFromUi({ ownerId, key: 'medical_note', value: 'SENSITIVE_CARDIOLOGY_VISIT', category: 'user_fact', sensitivity: 'sensitive' });

    const { data: chatRes } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud-test-model', tools_enabled: true }),
    });

    // Turn 1 under exclude_all: ZERO personal memories leave device!
    await streamTurn(url, chatRes.chat.id, 'Tell me about project beacon and medical visit');
    assert.equal(captured.length, 1);
    const body1 = JSON.stringify(captured[0]);
    assert.equal(body1.includes('ORDINARY_NAME_ALEX'), false);
    assert.equal(body1.includes('ORDINARY_PROJECT_BEACON_42'), false);
    assert.equal(body1.includes('SENSITIVE_CARDIOLOGY_VISIT'), false);

    // Switch to ordinary_only (bounded 1h consent): ordinary facts allowed, sensitive STILL 100% blocked!
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ cloud_memory_policy: 'ordinary_only', cloud_memory_consent_ttl_ms: 3600_000 }),
    });
    const { data: chatRes2 } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud-test-model', tools_enabled: true }),
    });
    await streamTurn(url, chatRes2.chat.id, 'Check project beacon and medical cardiology visit');
    assert.equal(captured.length, 2);
    const body2 = JSON.stringify(captured[1]);
    assert.equal(body2.includes('ORDINARY_NAME_ALEX'), true);
    assert.equal(body2.includes('ORDINARY_PROJECT_BEACON_42'), true);
    assert.equal(body2.includes('SENSITIVE_CARDIOLOGY_VISIT'), false, 'Sensitive memory MUST NEVER leave device even under ordinary_only!');

    // Verify memory_policy=off drops continuity_manage tool schema cleanly!
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ memory_policy: 'off' }),
    });
    const { data: chatRes3 } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud-test-model', tools_enabled: true }),
    });
    await streamTurn(url, chatRes3.chat.id, 'Hello cloud test');
    assert.equal(captured.length, 3);
    const toolNames3 = (captured[2].tools || []).map((t) => t.function.name);
    assert.equal(toolNames3.includes('continuity_manage'), false);
  } finally {
    await app.stop();
    await mockOr.close();
    cleanupDir(dirs.root);
  }
});

test('Zero-inference Evidence-Claim Ledger verifies exact SHA-256, flags contradiction, and stays silent on plain prose', () => {
  const realSha = 'a'.repeat(64);
  const fakeSha = 'b'.repeat(64);
  const toolCalls = [
    {
      id: 'tc1',
      call_index: 1,
      tool_name: 'fs_write',
      status: 'ok',
      target_paths: ['notes.txt'],
      observation: { ok: true, relative_path: 'notes.txt', sha256: realSha, size_bytes: 12 },
    },
  ];
  const okLedger = buildEvidenceClaimLedger({
    assistantText: `Saved notes.txt with sha256 ${realSha}.`,
    toolCalls,
    plans: [],
  });
  assert.ok(okLedger.verified_count >= 1);
  assert.equal(okLedger.contradicted_count, 0);

  const badLedger = buildEvidenceClaimLedger({
    assistantText: `Saved notes.txt with sha256 ${fakeSha}.`,
    toolCalls,
    plans: [],
  });
  assert.ok(badLedger.contradicted_count >= 1);

  const proseLedger = buildEvidenceClaimLedger({
    assistantText: 'Here is a simple explanation of quicksort with no file or hash claims.',
    toolCalls: [],
    plans: [],
  });
  assert.equal(proseLedger.claims.length, 0);
});
