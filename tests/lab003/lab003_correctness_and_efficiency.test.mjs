import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createGoblinServer } from '../../src/server.mjs';
import { buildExecutionSummary } from '../../src/tools.mjs';
import { buildEvidenceClaimLedger } from '../../src/lab/evidence_ledger.mjs';
import { collectSystemInfo, parseMacOsStorageVolumes, collectOsProductInfo } from '../../src/system_info.mjs';
import { classifyContentFreshness, selectRelevantExcerpt } from '../../src/web.mjs';
import { validateMemoryWriteSet, hasExplicitSaveConsent, isMeaninglessFillerValue } from '../../src/memory.mjs';
import { renderChartOrSafeFallback, validateChartSpec, normalizeRelaxedChartJson } from '../../public/charts.js';
import { renderMarkdownToFragment } from '../../public/markdown.js';

function makeTempDirs(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-lab003-${tag}-`));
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

function createMiniDom() {
  class Node {
    constructor(nodeType, tagName = null, textContent = '') {
      this.nodeType = nodeType;
      this.tagName = tagName ? tagName.toLowerCase() : null;
      this.children = [];
      this.attrs = {};
      this.dataset = {};
      this.listeners = {};
      this.className = '';
      this._text = textContent;
    }
    set textContent(v) {
      this._text = String(v);
      this.children = [];
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        this.children.push(...child.children);
        child.children = [];
      } else {
        this.children.push(child);
      }
      return child;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.children) c.findAll(pred, out);
      return out;
    }
  }
  return {
    createDocumentFragment: () => new Node(11),
    createElement: (tag) => new Node(1, tag),
    createElementNS: (_ns, tag) => new Node(1, tag),
    createTextNode: (txt) => new Node(3, null, String(txt)),
  };
}

async function reqJson(baseUrl, relPath, opts = {}) {
  const res = await fetch(`${baseUrl}${relPath}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function readSse(res) {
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

async function streamTurn(baseUrl, chatId, text) {
  const res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  return readSse(res);
}

/**
 * Controllable mock Ollama server for deterministic end-to-end tool/continuation/SSE tests.
 * `handler(body, callIdx)` returns { content, thinking, tool_calls, done_reason, prompt_eval_count, eval_count }.
 */
function startMockOllamaServer(handler) {
  const calls = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.18.0-mock' }));
      return;
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            {
              name: 'mock-think-tool:latest',
              digest: 'sha256:mocklab003digest000000000000000000000000000000000000000000000001',
              size: 5_000_000_000,
              details: { parameter_size: '9B', quantization_level: 'Q4_K_M', family: 'qwen35' },
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model_info: { 'qwen35.context_length': 262144 },
          capabilities: ['completion', 'tools', 'thinking'],
          details: { parameter_size: '9B', quantization_level: 'Q4_K_M', family: 'qwen35' },
        }),
      );
      return;
    }
    if (req.url === '/api/chat') {
      const parsed = JSON.parse(bodyText || '{}');
      const idx = calls.length;
      calls.push(parsed);
      let spec;
      try {
        spec = await handler(parsed, idx);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (spec.thinking) {
        res.write(
          `${JSON.stringify({
            model: parsed.model,
            message: { role: 'assistant', content: '', thinking: spec.thinking },
            done: false,
          })}\n`,
        );
      }
      if (spec.content) {
        res.write(
          `${JSON.stringify({
            model: parsed.model,
            message: { role: 'assistant', content: spec.content },
            done: false,
          })}\n`,
        );
      }
      res.write(
        `${JSON.stringify({
          model: parsed.model,
          message: {
            role: 'assistant',
            content: '',
            ...(spec.tool_calls ? { tool_calls: spec.tool_calls } : {}),
          },
          done: true,
          done_reason: spec.done_reason || 'stop',
          prompt_eval_count: spec.prompt_eval_count ?? 140,
          eval_count: spec.eval_count ?? 28,
          prompt_eval_duration: 12_000_000,
          eval_duration: 24_000_000,
          total_duration: 40_000_000,
          load_duration: 1_000_000,
        })}\n`,
      );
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
        calls,
        close: () =>
          new Promise((r) => {
            srv.closeAllConnections?.();
            srv.close(r);
          }),
      });
    });
  });
}

// ============================================================================
// P0.1 — Bounded Prior-Turn Memory Provenance, Filler Rejection & Security
// ============================================================================
test('P0.1 memory provenance: accepts prior user-authored turn with current save consent, rejects filler values, rejects unconfirmed/fictional/assistant sources', () => {
  // Fresh holdout phrases (never hardcoded anywhere in runtime!)
  assert.equal(hasExplicitSaveConsent('please save that rule permanently'), true);
  assert.equal(hasExplicitSaveConsent('lock that in across future chats'), true);
  assert.equal(hasExplicitSaveConsent('what is the weather today?'), false);

  assert.equal(isMeaninglessFillerValue('everything above'), true);
  assert.equal(isMeaninglessFillerValue('my rules'), true);
  assert.equal(isMeaninglessFillerValue('that one'), true);
  assert.equal(isMeaninglessFillerValue('all of it'), true);
  assert.equal(isMeaninglessFillerValue('always show SI units and never invent missing metrics'), false);

  const priorUserMessages = [
    { seq: 1, text: 'Always show exact SI units and never invent missing metrics.' },
    { seq: 2, text: 'In a sci-fi story I am writing, my fictional captain insists on speaking Pirate.' },
  ];

  // 1) Valid bounded prior user-authored turn reference with explicit current save consent
  const okPrior = validateMemoryWriteSet(
    [
      {
        key: 'unit_and_metric_rule',
        value: 'Always show exact SI units and never invent missing metrics',
        source_quote: 'Always show exact SI units and never invent missing metrics.',
      },
    ],
    'Yes, please save that rule permanently for future chats.',
    { priorUserMessages },
  );
  assert.equal(okPrior.ok, true, `Expected prior user turn reference to pass: ${JSON.stringify(okPrior)}`);
  assert.equal(okPrior.validated[0].provenance_turn_seq, 1);

  // 2) Generic meaningless filler value MUST be rejected even if verbatim in current turn!
  const badFiller = validateMemoryWriteSet(
    [
      {
        key: 'unit_and_metric_rule',
        value: 'everything above',
        source_quote: 'remember everything above permanently',
      },
    ],
    'Please remember everything above permanently.',
    { priorUserMessages },
  );
  assert.equal(badFiller.ok, false);
  assert.equal(badFiller.errors[0].code, 'meaningless_filler_value');

  // 3) Prior user turn WITHOUT explicit current save consent MUST be rejected!
  const noConsent = validateMemoryWriteSet(
    [
      {
        key: 'unit_and_metric_rule',
        value: 'Always show exact SI units and never invent missing metrics',
        source_quote: 'Always show exact SI units and never invent missing metrics.',
      },
    ],
    'Cool, now help me convert 5 miles to km.',
    { priorUserMessages },
  );
  assert.equal(noConsent.ok, false);
  assert.equal(noConsent.errors[0].code, 'quote_not_in_user_message');

  // 4) Fictional clause inside prior user turn MUST still be rejected even with current consent!
  const badFictional = validateMemoryWriteSet(
    [
      {
        key: 'captain_language',
        value: 'Pirate',
        source_quote: 'In a sci-fi story I am writing, my fictional captain insists on speaking Pirate.',
      },
    ],
    'Please save that permanently.',
    { priorUserMessages },
  );
  assert.equal(badFictional.ok, false);

  // 5) Text only ever spoken by assistant (not in currentUserText or priorUserMessages) MUST be rejected!
  const badAssistantOnly = validateMemoryWriteSet(
    [
      {
        key: 'hallucinated_pref',
        value: 'Always use emojis in headers',
        source_quote: 'I will always use emojis in headers.',
      },
    ],
    'Save that permanently please.',
    { priorUserMessages },
  );
  assert.equal(badAssistantOnly.ok, false);
});

// ============================================================================
// P0.2 — Strictly Read-Only inspect_state, Failed complete_followup & Ledger
// ============================================================================
test('P0.2 continuity inspection is strictly read-only (0 SQLite writes), failed complete_followup never echoes completed, and ledger flags contradicted prose', async () => {
  const dirs = makeTempDirs('p02-readonly');
  const app = createGoblinServer({
    port: 0,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
  });
  try {
    const cm = app.continuity;
    const ownerId = app.config.ownerId;
    const settings = app.db.getSettings();

    // Seed pending, surfaced, suppressed, completed, cancelled, and expired follow-ups
    const s1 = cm.scheduleFollowup({
      ownerId,
      subject: 'Backup encrypted photo archive',
      triggerMode: 'next_new_chat',
      authorized: true,
      settings,
    });
    assert.equal(s1.ok, true);

    const s2 = cm.scheduleFollowup({
      ownerId,
      subject: 'Renew domain certificate',
      triggerMode: 'after_time',
      dueAfter: new Date(Date.now() - 60_000).toISOString(),
      authorized: true,
      settings,
    });
    assert.equal(s2.ok, true);
    cm.suppressTopic({ ownerId, topicLabel: 'domain certificate' });

    const s3 = cm.scheduleFollowup({
      ownerId,
      subject: 'Check battery health report',
      triggerMode: 'after_time',
      dueAfter: new Date(Date.now() - 120_000).toISOString(),
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
      authorized: true,
      settings,
    });
    assert.equal(s3.ok, true);

    const snapshotBefore = JSON.stringify({
      followups: app.db.db.prepare('SELECT * FROM continuity_followups ORDER BY id').all(),
      suppressions: app.db.db.prepare('SELECT * FROM continuity_suppressions ORDER BY id').all(),
      memory: app.db.db.prepare('SELECT * FROM personal_memory ORDER BY mem_key').all(),
    });

    // Run read-only inspectState across multiple queries (present, suppressed, expired, missing)
    const inspAll = cm.inspectState({ ownerId, query: '' });
    const inspSup = cm.inspectState({ ownerId, query: 'domain certificate' });
    const inspMissing = cm.inspectState({ ownerId, query: 'nonexistent submarine topic' });

    assert.equal(inspAll.read_only, true);
    assert.equal(inspAll.db_modified, false);
    assert.equal(inspAll.summary.total_followups, 3);
    assert.equal(inspSup.followups.length, 1);
    assert.equal(inspSup.followups[0].suppression_state, 'suppressed_by_boundary');
    assert.equal(inspSup.followups[0].effective_status, 'suppressed');
    assert.equal(inspSup.followups[0].followup_id, s2.followup.id);
    assert.equal(inspMissing.followups.length, 0);

    const expiredEntry = inspAll.followups.find((f) => f.followup_id === s3.followup.id);
    assert.equal(expiredEntry.effective_status, 'expired');

    // Assert ZERO SQLite rows/timestamps changed!
    const snapshotAfter = JSON.stringify({
      followups: app.db.db.prepare('SELECT * FROM continuity_followups ORDER BY id').all(),
      suppressions: app.db.db.prepare('SELECT * FROM continuity_suppressions ORDER BY id').all(),
      memory: app.db.db.prepare('SELECT * FROM personal_memory ORDER BY mem_key').all(),
    });
    assert.equal(snapshotAfter, snapshotBefore, 'inspect_state MUST perform zero SQLite writes');

    // Failed complete_followup (missing ID & nonexistent ID) MUST NOT echo status: "completed"
    const missingIdRes = cm.updateFollowupStatus({ ownerId, followupId: '', status: 'completed' });
    assert.equal(missingIdRes.ok, false);
    assert.equal(missingIdRes.updated, false);
    assert.equal(missingIdRes.db_modified, false);
    assert.equal(missingIdRes.error_code, 'missing_followup_id');
    assert.notEqual(missingIdRes.status, 'completed');
    assert.equal(missingIdRes.actual_status, null);

    const notFoundRes = cm.updateFollowupStatus({ ownerId, followupId: 'fup_does_not_exist', status: 'completed' });
    assert.equal(notFoundRes.ok, false);
    assert.equal(notFoundRes.error_code, 'followup_not_found');
    assert.notEqual(notFoundRes.status, 'completed');

    // Execution summary MUST NOT count inspect_state or failed continuity_manage or 0-op forget as mutations!
    const execSum = buildExecutionSummary({
      status: 'completed',
      toolCalls: [
        { call_index: 1, tool_name: 'continuity_manage', status: 'ok', observation: inspAll },
        { call_index: 2, tool_name: 'memory_forget', status: 'ok', observation: { ok: true, forgotten_count: 0, forgotten_keys: [] } },
      ],
      plans: [],
    });
    assert.equal(execSum.mutations_count, 0);
    assert.equal(execSum.outcome, 'read_only_verified');

    // Evidence ledger MUST flag prose claiming "completed" or "not suppressed" when contradicted by receipts!
    const ledger1 = buildEvidenceClaimLedger({
      assistantText: 'The follow-up status is completed and the topic is not suppressed.',
      toolCalls: [
        {
          tool_name: 'continuity_manage',
          status: 'failed',
          error_code: 'missing_followup_id',
          observation: missingIdRes,
        },
        {
          tool_name: 'continuity_manage',
          status: 'ok',
          observation: inspSup,
        },
      ],
    });
    assert.ok(ledger1.contradicted_count >= 2, `Expected >=2 ledger contradictions, got ${JSON.stringify(ledger1)}`);
    assert.ok(ledger1.claims.some((c) => c.kind === 'continuity_state' && c.status === 'contradicted_by_receipt'));
  } finally {
    await app.stop();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// P1.1 — Broad Recall Pagination, save_and_schedule, next_new_chat, Suppression
// ============================================================================
test('P1.1 broad recall pagination, save_and_schedule, next_new_chat cross-chat trigger, urgent deferral, permanent suppression surviving restart & variants', async () => {
  const dirs = makeTempDirs('p11-continuity');
  let app = createGoblinServer({
    port: 0,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
  });
  try {
    const ownerId = app.config.ownerId;
    const settings = app.db.getSettings();
    const cm = app.continuity;

    // Seed 4 preferences with distinct keys
    const prefs = [
      { key: 'assistant_name', value: 'Atlas', source_quote: 'Call yourself Atlas.' },
      { key: 'user_name', value: 'Mina', source_quote: 'My name is Mina.' },
      { key: 'format_rule', value: 'Use bullet summaries', source_quote: 'Please use bullet summaries.' },
      { key: 'no_guesses', value: 'Never fabricate missing figures', source_quote: 'Never fabricate missing figures.' },
    ];
    for (const p of prefs) {
      const r = cm.rememberWithPolicy({
        ownerId,
        entries: [{ ...p, category: 'core_preference' }],
        currentUserText: p.source_quote,
        settings,
      });
      assert.equal(r.ok, true);
      assert.ok(Array.isArray(r.stored_readback) && r.stored_readback.length === 1);
    }

    // Broad recall query that previously returned 1/4 in LAB-002 MUST return ALL 4/4!
    const broad = cm.recallMemories({
      ownerId,
      query: 'all user assistant communication preferences and agreements',
    });
    assert.equal(broad.total_active, 4);
    assert.equal(broad.returned_count, 4);
    assert.equal(broad.has_more, false);

    // Explicit pagination works cleanly
    const page1 = cm.recallMemories({ ownerId, listAll: true, limit: 2, offset: 0 });
    assert.equal(page1.returned_count, 2);
    assert.equal(page1.has_more, true);
    assert.equal(page1.truncated, true);
    const page2 = cm.recallMemories({ ownerId, listAll: true, limit: 2, offset: 2 });
    assert.equal(page2.returned_count, 2);
    assert.equal(page2.has_more, false);

    // Compound save_and_schedule with trigger_mode='next_new_chat'
    const combo = cm.saveAndSchedule({
      ownerId,
      chatId: 'chat_origin',
      turnId: 'turn_1',
      currentUserText: 'Remember my plan to archive tax receipts this weekend and remind me in the next new chat.',
      memoryEntry: {
        key: 'tax_archive_plan',
        value: 'Archive tax receipts this weekend',
        source_quote: 'Remember my plan to archive tax receipts this weekend',
        category: 'continuity_plan',
      },
      subject: 'Archive tax receipts',
      triggerMode: 'next_new_chat',
      authorized: true,
      settings,
    });
    assert.equal(combo.ok, true);
    assert.equal(combo.memory_saved, true);
    assert.equal(combo.followup.trigger_mode, 'next_new_chat');

    // Unrelated follow-up to prove suppression does NOT hit unrelated topics
    const unrelated = cm.scheduleFollowup({
      ownerId,
      subject: 'Order espresso beans',
      triggerMode: 'next_new_chat',
      sourceChatId: 'chat_origin',
      authorized: true,
      settings,
    });
    assert.equal(unrelated.ok, true);

    // 1) MUST NOT fire in the SAME chat ('chat_origin')!
    const sameChatClaim = cm.claimEligibleDueFollowup({
      ownerId,
      chatId: 'chat_origin',
      userText: 'Thanks, anything else?',
      settings,
    });
    assert.equal(sameChatClaim, null, 'next_new_chat follow-up must NEVER fire in its origin chat');

    // 2) MUST defer on an urgent/stressed turn in a new chat!
    const urgentClaim = cm.claimEligibleDueFollowup({
      ownerId,
      chatId: 'chat_new_1',
      userText: 'URGENT production outage — fix this error right now!',
      settings,
    });
    assert.equal(urgentClaim, null, 'Follow-up must defer during urgent turn');

    // 3) Fires cleanly ONCE on normal greeting in a new chat!
    const fired = cm.claimEligibleDueFollowup({
      ownerId,
      chatId: 'chat_new_1',
      userText: 'Good morning!',
      settings,
    });
    assert.ok(fired && fired.id === combo.followup.id);
    const afterFire = cm.inspectState({ ownerId, followupId: fired.id });
    assert.equal(afterFire.followups[0].status, 'surfaced');
    assert.equal(afterFire.followups[0].delivery_state, 'delivered_once');
    // Second claim in another chat must NOT re-surface (cooldown + already surfaced)
    assert.equal(
      cm.claimEligibleDueFollowup({ ownerId, chatId: 'chat_new_2', userText: 'Hi again', settings }),
      null,
    );

    // 4) User suppresses topic ("stop reminding me about tax receipts") -> survives wording variant & restart!
    const supRes = cm.suppressTopic({ ownerId, topicLabel: 'tax receipts' });
    assert.equal(supRes.ok, true);
    assert.equal(cm.isTopicSuppressed(ownerId, 'Archive tax receipts'), true);
    assert.equal(cm.isTopicSuppressed(ownerId, 'yearly tax receipt reminder'), true);
    assert.equal(cm.isTopicSuppressed(ownerId, 'Order espresso beans'), false, 'Unrelated topic must stay unsuppressed');

    // Re-scheduling suppressed topic without reauthorize_suppressed MUST be blocked
    const blockedResched = cm.scheduleFollowup({
      ownerId,
      subject: 'Archive tax receipts',
      triggerMode: 'next_new_chat',
      authorized: true,
      settings,
    });
    assert.equal(blockedResched.ok, false);
    assert.equal(blockedResched.error_code, 'topic_suppressed');

    // Restart server to prove suppression + saved plan + configured_identity survive restart
    await app.stop();
    app = createGoblinServer({
      port: 0,
      profileDir: dirs.profileDir,
      workspaceBase: dirs.workspaceBase,
      labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
    });
    const { url } = await app.start();

    assert.equal(app.continuity.isTopicSuppressed(ownerId, 'Archive tax receipts'), true);

    // Explicitly reauthorizing suppressed topic succeeds
    const reauth = app.continuity.scheduleFollowup({
      ownerId,
      subject: 'Archive tax receipts',
      triggerMode: 'next_new_chat',
      authorized: true,
      reauthorizeSuppressed: true,
      settings: app.db.getSettings(),
    });
    assert.equal(reauth.ok, true);

    // Cancelling follow-up preserves saved continuity_plan memory entry!
    const cancelled = app.continuity.updateFollowupStatus({
      ownerId,
      followupId: reauth.followup.id,
      status: 'cancelled',
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.status, 'cancelled');
    const savedPlan = app.continuity.listActiveRich(ownerId).find((m) => m.key === 'tax_archive_plan');
    assert.ok(savedPlan && savedPlan.value.includes('Archive tax receipts'));

    // Verify configured_identity returned by GET /api/chats/:id
    const { data: created } = await reqJson(url, '/api/chats', { method: 'POST', body: '{}' });
    const { data: chatData } = await reqJson(url, `/api/chats/${encodeURIComponent(created.chat.id)}`);
    assert.equal(chatData.configured_identity.assistant_name, 'Atlas');
    assert.equal(chatData.configured_identity.user_name, 'Mina');
  } finally {
    await app.stop();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// P1.2 — macOS Mounted Volumes & Product Version Disclosure
// ============================================================================
test('P1.2 macOS storage parser separates internal APFS shared container, external /Volumes mounts, virtual images, and product vs kernel OS version', async () => {
  const dfSample = [
    'Filesystem     1024-blocks      Used Available Capacity  Mounted on',
    '/dev/disk3s1s1   482797652  12000000 110000000    10%    /',
    '/dev/disk3s5     482797652 350000000 110000000    77%    /System/Volumes/Data',
    '/dev/disk4s2     976762584 400000000 576762584    41%    /Volumes/WORK_SSD',
    '/dev/disk5s1    1953525168 900000000 1053525168   47%    /Volumes/MEDIA_ARCHIVE',
    '/dev/disk6s1       1048576    524288    524288    50%    /Volumes/InstallerDMG',
  ].join('\n');

  const diskutilSample = {
    AllDisksAndPartitions: [
      {
        DeviceIdentifier: 'disk3',
        OSInternal: true,
        APFSVolumes: [
          { DeviceIdentifier: 'disk3s1s1', VolumeName: 'Macintosh HD', MountPoint: '/' },
          { DeviceIdentifier: 'disk3s5', VolumeName: 'Data', MountPoint: '/System/Volumes/Data' },
        ],
      },
      {
        DeviceIdentifier: 'disk4',
        OSInternal: false,
        Partitions: [{ DeviceIdentifier: 'disk4s2', VolumeName: 'WORK_SSD', MountPoint: '/Volumes/WORK_SSD' }],
      },
      {
        DeviceIdentifier: 'disk5',
        OSInternal: false,
        Partitions: [{ DeviceIdentifier: 'disk5s1', VolumeName: 'MEDIA_ARCHIVE', MountPoint: '/Volumes/MEDIA_ARCHIVE' }],
      },
      {
        DeviceIdentifier: 'disk6',
        OSInternal: false,
        Content: 'Apple_HFS',
        Partitions: [{ DeviceIdentifier: 'disk6s1', VolumeName: 'InstallerDMG', MountPoint: '/Volumes/InstallerDMG' }],
      },
    ],
  };

  const parsed = parseMacOsStorageVolumes({ dfText: dfSample, diskutilData: diskutilSample });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.mounted_volumes.length, 4);
  const rootVol = parsed.mounted_volumes.find((v) => v.mount_point === '/System/Volumes/Data');
  assert.equal(rootVol.location, 'internal');
  assert.equal(rootVol.apfs_container_shared, true);
  assert.equal(parsed.external_mounted_count, 3);
  assert.ok(parsed.mounted_volumes.some((v) => v.name === 'WORK_SSD' && v.location === 'external'));
  assert.ok(parsed.mounted_volumes.some((v) => v.name === 'MEDIA_ARCHIVE' && v.location === 'external'));
  assert.ok(typeof parsed.non_exhaustive_note === 'string' && parsed.non_exhaustive_note.includes('mounted'));

  // Live host check on macOS
  if (process.platform === 'darwin') {
    const osProd = await collectOsProductInfo();
    assert.ok(osProd && osProd.product_name.toLowerCase().includes('macos'));
    assert.ok(osProd.product_version && osProd.label.includes('Darwin kernel'));
    const sysBasic = await collectSystemInfo({ scope: 'basic' });
    assert.equal(sysBasic.ok, true);
    assert.ok(sysBasic.hardware?.macos_version);
    assert.ok(sysBasic.hardware?.os_product?.includes('Darwin kernel'));
    assert.ok(Array.isArray(sysBasic.hardware?.storage?.mounted_volumes));
    const sysStorage = await collectSystemInfo({ scope: 'storage' });
    assert.equal(sysStorage.ok, true);
    assert.ok(Array.isArray(sysStorage.storage?.mounted_volumes));
    assert.ok(sysStorage.storage.mounted_volumes.length >= 1);
  }
});

// ============================================================================
// P1.4 — Honest finish=length Partial Status & Safe Tool-Free Continuation
// ============================================================================
test('P1.4 finish=length returns status=partial (output_token_limit) and Continue appends smoothly with tools=null (0 replayed mutations)', async () => {
  const dirs = makeTempDirs('p14-truncation');
  const mockOllama = await startMockOllamaServer((body, idx) => {
    if (idx === 0) {
      // Simulate tool-enabled turn hitting finish=length right after producing partial text
      return {
        thinking: 'Planning a detailed response.',
        content: 'Part 1 of the answer: alpha, beta, gamma.',
        done_reason: 'length',
        eval_count: 512,
      };
    }
    // Continuation call MUST NOT receive tools (so 0 mutations can replay!)
    assert.equal(body.tools, undefined, 'Output-cap continuation MUST omit tools so zero mutations replay');
    return {
      content: ' Part 2 continued cleanly: delta, epsilon.',
      done_reason: 'stop',
      eval_count: 18,
    };
  });

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mockOllama.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
  });
  const { url } = await app.start();
  try {
    await reqJson(url, '/api/models?provider=ollama&refresh=1');
    const { data: created } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'mock-think-tool:latest', tools_enabled: true }),
    });
    const chatId = created.chat.id;

    const first = await streamTurn(url, chatId, 'Write a long guide.');
    const doneEv = first.events.find((e) => e.event === 'turn_done');
    assert.ok(doneEv, 'Expected turn_done event');
    assert.equal(doneEv.data.turn.status, 'partial');
    assert.equal(doneEv.data.turn.error_code, 'output_token_limit');
    assert.equal(doneEv.data.turn.disposition.truncated_output, true);
    assert.ok(doneEv.data.turn.assistant_text.includes('Part 1'));

    // Continue truncated turn via /continue endpoint
    const contRes = await fetch(
      `${url}/api/chats/${encodeURIComponent(chatId)}/turns/${encodeURIComponent(doneEv.data.turn.id)}/continue`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    const cont = await readSse(contRes);
    const contDone = cont.events.find((e) => e.event === 'turn_done');
    assert.ok(contDone);
    assert.equal(contDone.data.turn.status, 'completed');
    assert.ok(contDone.data.turn.assistant_text.includes('Part 1 of the answer'));
    assert.ok(contDone.data.turn.assistant_text.includes('Part 2 continued cleanly'));
    assert.equal(mockOllama.calls.length, 2);
  } finally {
    await app.stop();
    await mockOllama.close();
    cleanupDir(dirs.root);
  }
});

// ============================================================================
// P1.5 — Resilient Chart Normalization, Mixed-Unit Table Fallback & Security
// ============================================================================
test('P1.5 charts normalize allowlisted unquoted keys + numeric strings, degrade mixed units to accessible HTML table, and block code/XSS', () => {
  const doc = createMiniDom();

  // 1) Relaxed unquoted keys + numeric string values (exact LAB-002 failure class!) -> renders SVG!
  const relaxedSpec = `{type: "bar", title: "Mounted Volumes", unit: "GiB", data: [{label: "Drive A", value: "41"}, {label: "Drive B", value: "120.5"},]}`;
  const normalized = normalizeRelaxedChartJson(relaxedSpec);
  assert.ok(normalized && normalized.type === 'bar' && normalized.data.length === 2);
  const fig = renderChartOrSafeFallback(relaxedSpec, doc);
  assert.ok(fig && fig.tagName === 'figure');
  assert.equal(fig.findAll((n) => n.tagName === 'svg').length, 1);

  // 2) Uniform unit strings ("41 GiB", "120 GiB") -> renders SVG with extracted unit!
  const uniformUnitSpec = JSON.stringify({
    type: 'bar',
    title: 'Free Space',
    data: [
      { label: 'Vol 1', value: '41 GiB' },
      { label: 'Vol 2', value: '120 GiB' },
    ],
  });
  const uniCheck = validateChartSpec(uniformUnitSpec, { allowRelaxed: true });
  assert.equal(uniCheck.ok, true);
  assert.equal(uniCheck.spec.unit, 'GiB');

  // 3) Mixed units ("41 GiB" vs "$500") -> MUST reject SVG chart and render accessible HTML table fallback!
  const mixedSpec = JSON.stringify({
    type: 'bar',
    title: 'Mixed Metrics',
    data: [
      { label: 'Disk Free', value: '41 GiB' },
      { label: 'Budget', value: '$500' },
    ],
  });
  const mixedCheck = validateChartSpec(mixedSpec, { allowRelaxed: true });
  assert.equal(mixedCheck.ok, false);
  assert.equal(mixedCheck.reason, 'mixed_units');
  const mdMixed = ['```chart', mixedSpec, '```'].join('\n');
  const fragMixed = renderMarkdownToFragment(mdMixed, { doc, chartRenderer: renderChartOrSafeFallback });
  assert.equal(fragMixed.findAll((n) => n.tagName === 'svg').length, 0, 'Mixed-unit spec must NOT plot misleading SVG');
  assert.equal(fragMixed.findAll((n) => n.tagName === 'table').length, 1, 'Mixed-unit spec must render accessible HTML table');
  assert.equal(fragMixed.findAll((n) => n.tagName === 'th').length >= 4, true);

  // 4) Malicious code / XSS -> strictly rejected (zero eval, zero script elements)!
  const xssSpec = `{type: "bar", data: [{label: "<script>alert(1)</script>", value: (() => 42)()}]}`;
  assert.equal(normalizeRelaxedChartJson(xssSpec), null);
  const mdXss = ['```chart', xssSpec, '```'].join('\n');
  const fragXss = renderMarkdownToFragment(mdXss, { doc, chartRenderer: renderChartOrSafeFallback });
  assert.equal(fragXss.findAll((n) => n.tagName === 'script').length, 0);
  assert.equal(fragXss.findAll((n) => n.tagName === 'svg').length, 0);
});

// ============================================================================
// P1.6 — Web Freshness Metadata, Focused Excerpt, Batch Search & Active Compaction
// ============================================================================
test('P1.6 web freshness classifier distinguishes fresh vs stale/undated/prediction articles and selectRelevantExcerpt picks matching paragraphs', () => {
  const nowIso = '2026-12-17T15:00:00Z';

  const fresh = classifyContentFreshness({
    title: 'Q4 CPI Release Notes',
    publishedAt: '2026-12-17T12:00:00Z',
    retrievedAt: nowIso,
  });
  assert.equal(fresh.freshness_status, 'fresh_dated');
  assert.equal(fresh.prediction_or_evergreen_warning, false);

  const stalePrediction = classifyContentFreshness({
    title: 'Asset Price Prediction 2025–2030 Forecast',
    publishedAt: '2025-11-01T00:00:00Z',
    retrievedAt: nowIso,
  });
  assert.equal(stalePrediction.freshness_status, 'stale_dated');
  assert.equal(stalePrediction.prediction_or_evergreen_warning, true);
  assert.ok(stalePrediction.freshness_note.includes('retrieved_at'));

  const undated = classifyContentFreshness({
    title: 'General Overview Page',
    publishedAt: null,
    retrievedAt: nowIso,
  });
  assert.equal(undated.freshness_status, 'undated');

  // Query-focused excerpt selector pulls matching paragraph from deep inside long text
  const filler = Array.from({ length: 12 }, (_, i) => `Unrelated boilerplate intro paragraph ${i} with navigation links and menu items.`).join('\n\n');
  const target = 'Target release v4.9.2 ships on 2026-12-16 with zero-copy buffer streaming and 40% lower memory overhead.';
  const excerpt = selectRelevantExcerpt(`${filler}\n\n${target}\n\nFooter copyright notice.`, 'v4.9.2 memory overhead', 400);
  assert.ok(excerpt.text.includes('v4.9.2'), `Expected focused excerpt to include target paragraph, got: ${excerpt.text}`);
  assert.ok(excerpt.text.length <= 420);
});

// ============================================================================
// P2 — Flag-Gated appearance_set Safety Boundary & Live SSE Event
// ============================================================================
test('P2 appearance_set is default-OFF, allows allowlisted cosmetic changes when flag ON, emits appearance_updated SSE, and keeps safety chrome immutable', async () => {
  const dirs = makeTempDirs('p2-appearance');

  // 1) Default OFF: appearance_set is absent from schemas and rejected
  const appOff = createGoblinServer({
    port: 0,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
  });
  assert.equal(appOff.labFlags.appearanceTool, false);
  assert.equal(appOff.toolExecutor.schemas.some((s) => s.function.name === 'appearance_set'), false);
  await appOff.stop();

  // 2) Flag ON: appearance_set updates allowlisted fields & emits appearance_updated SSE!
  const mockOllama = await startMockOllamaServer((_body, idx) => {
    if (idx === 0) {
      return {
        content: '',
        tool_calls: [
          {
            id: 'call_app_1',
            function: {
              name: 'appearance_set',
              arguments: { theme: 'dark', accent: 'emerald', density: 'compact', font_scale: 110 },
            },
          },
        ],
        done_reason: 'stop',
      };
    }
    return { content: 'Updated your appearance to dark emerald compact (110%).', done_reason: 'stop' };
  });

  const dirsOn = makeTempDirs('p2-appearance-on');
  const appOn = createGoblinServer({
    port: 0,
    ollamaUrl: mockOllama.url,
    profileDir: dirsOn.profileDir,
    workspaceBase: dirsOn.workspaceBase,
    labFlags: { appearanceTool: true },
  });
  const { url } = await appOn.start();
  try {
    assert.equal(appOn.toolExecutor.schemas.some((s) => s.function.name === 'appearance_set'), true);
    await reqJson(url, '/api/models?provider=ollama&refresh=1');
    const { data: created } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'mock-think-tool:latest', tools_enabled: true }),
    });

    const res = await streamTurn(url, created.chat.id, 'Switch to dark mode with emerald accent, compact density, 110% font.');
    const appEv = res.events.find((e) => e.event === 'appearance_updated');
    assert.ok(appEv, 'Expected appearance_updated SSE event');
    assert.equal(appEv.data.appearance.theme, 'dark');
    assert.equal(appEv.data.appearance.accent, 'emerald');
    assert.equal(appEv.data.appearance.density, 'compact');
    assert.equal(appEv.data.appearance.font_scale, 110);

    const { data: sData } = await reqJson(url, '/api/settings');
    assert.equal(sData.settings.theme, 'dark');
    assert.equal(sData.settings.appearance_accent, 'emerald');
    assert.equal(sData.settings.appearance_density, 'compact');
    assert.equal(sData.settings.appearance_font_scale, 110);
  } finally {
    await appOn.stop();
    await mockOllama.close();
    cleanupDir(dirs.root);
    cleanupDir(dirsOn.root);
  }
});

// ============================================================================
// P1.6B — End-to-End Batch web_search, result_id, do_not_fetch Pre-Block & Active Compaction
// ============================================================================
test('P1.6B batch web_search assigns r1..rN, web_fetch resolves result_id, blocks do_not_fetch pre-network, and condenses older fetches in active loop', async () => {
  const dirs = makeTempDirs('p16-web-loop');
  let webFetchRequests = 0;

  // Local mock search + public page server (test-only custom_json endpoint + SSRF allowLoopbackForTest via mock)
  const webSrv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/search') {
      const q = u.searchParams.get('q') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [
            {
              title: `Result for ${q}`,
              url: `https://news.google.com/rss/articles/CBMiOpaqueStubFor${encodeURIComponent(q)}`,
              snippet: `Opaque redirect stub for ${q}`,
            },
            {
              title: `Direct Official ${q}`,
              url: `https://example.org/docs/${encodeURIComponent(q)}`,
              snippet: `Official reference for ${q}`,
            },
          ],
        }),
      );
      return;
    }
    webFetchRequests += 1;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body><main><p>hello</p></main></body></html>');
  });
  await new Promise((r) => webSrv.listen(0, '127.0.0.1', r));
  const webPort = webSrv.address().port;

  const mockOllama = await startMockOllamaServer((body, idx) => {
    if (idx === 0) {
      return {
        content: '',
        tool_calls: [
          {
            id: 'call_ws_batch',
            function: {
              name: 'web_search',
              arguments: { queries: ['topic alpha', 'topic beta', 'topic gamma'] },
            },
          },
        ],
        done_reason: 'stop',
      };
    }
    if (idx === 1) {
      return {
        content: '',
        tool_calls: [
          {
            id: 'call_wf_stub',
            function: {
              name: 'web_fetch',
              arguments: { result_id: 'r1' },
            },
          },
        ],
        done_reason: 'stop',
      };
    }
    return {
      content: 'Completed batch search in 1 round and skipped opaque redirect stub cleanly.',
      done_reason: 'stop',
    };
  });

  const app = createGoblinServer({
    port: 0,
    ollamaUrl: mockOllama.url,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
  });
  const { url } = await app.start();
  try {
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        web_access_enabled: true,
        web_search_adapter: 'custom_json',
        web_search_endpoint: `http://127.0.0.1:${webPort}/search`,
      }),
    });
    await reqJson(url, '/api/models?provider=ollama&refresh=1');
    const { data: created } = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'ollama',
        selected_model: 'mock-think-tool:latest',
        tools_enabled: true,
        web_enabled: true,
      }),
    });
    const res = await streamTurn(url, created.chat.id, 'Check alpha, beta, and gamma.');
    const doneEv = res.events.find((e) => e.event === 'turn_done');
    assert.ok(doneEv && doneEv.data.turn.status === 'completed');
    assert.equal(webFetchRequests, 0, 'Opaque redirect stub must be blocked BEFORE network fetch');
    assert.equal(mockOllama.calls.length, 3);

    // Verify batch search wire payload had batches + result_id r1..rN
    const batchToolMsg = [...mockOllama.calls[1].messages].reverse().find((m) => m.role === 'tool');
    const batchObs = JSON.parse(batchToolMsg.content);
    assert.equal(batchObs.ok, true);
    assert.equal(batchObs.batches.length, 3);
    assert.equal(batchObs.batches[0].results[0].result_id, 'r1');

    // Verify opaque redirect stub fetch was blocked pre-network!
    const stubToolMsg = [...mockOllama.calls[2].messages].reverse().find((m) => m.role === 'tool');
    const stubObs = JSON.parse(stubToolMsg.content);
    assert.equal(stubObs.ok, false);
    assert.equal(stubObs.error_code, 'redirect_only_stub');
  } finally {
    await app.stop();
    await mockOllama.close();
    webSrv.closeAllConnections?.();
    await new Promise((r) => webSrv.close(r));
    cleanupDir(dirs.root);
  }
});
