import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { APP_VERSION, DEFAULT_PORT, REPO_ROOT } from '../../src/config.mjs';
import { resolveLabFlags } from '../../src/lab/flags.mjs';
import { OpenRouterClient, resolveOpenRouterCacheStrategy } from '../../src/openrouter.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { compactObservationForHistory, sanitizeMemoryMessagesForCloud } from '../../src/tools.mjs';

function sendOpenAiSse(res, { content = '', toolCalls = null, model = 'google/gemini-2.5-pro' } = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    const formatted = toolCalls.map((tc, idx) => ({
      index: idx,
      id: tc.id || `call_${idx + 1}`,
      type: 'function',
      function: {
        name: tc.name,
        arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {}),
      },
    }));
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc19',
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: content || '', tool_calls: formatted }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc19',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 1800, completion_tokens: 60, total_tokens: 1860, prompt_tokens_details: { cached_tokens: 1500 } },
      })}\n\n`,
    );
  } else {
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc19',
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc19',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2000, completion_tokens: 55, total_tokens: 2055, prompt_tokens_details: { cached_tokens: 1920 } },
      })}\n\n`,
    );
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

async function reqJson(baseUrl, routePath, { method = 'GET', body = null, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: {
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== null ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
    server.on('error', reject);
  });
}

async function sendMessageAndFetchTurn(baseUrl, chatId, text, { headers = {} } = {}) {
  const res = await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ text }),
  });
  await res.text();
  const chatRes = await reqJson(baseUrl, `/api/chats/${chatId}`, { headers });
  const turns = chatRes.data?.turns || [];
  return { turn: turns[turns.length - 1], chatData: chatRes.data };
}

function extractExplicitCacheMarkers(messages) {
  const out = [];
  for (let i = 0; i < (messages || []).length; i++) {
    const m = messages[i];
    if (Array.isArray(m?.content)) {
      for (let j = 0; j < m.content.length; j++) {
        if (m.content[j]?.cache_control) {
          out.push({ msgIndex: i, role: m.role, blockIndex: j, text: m.content[j].text || '' });
        }
      }
    }
  }
  return out;
}

test('F019-26.1: Desktop GOBLIN_LAB_*=1 defaults + live appearance_set (ui_language, sound_alerts_enabled, reset) emits global SSE settings_updated without reload', async () => {
  // Node test default remains false when env vars are unset (preserving F018-10 parity)
  const defaultNodeFlags = resolveLabFlags({});
  assert.deepEqual(defaultNodeFlags, {
    continuity: false,
    selfAwareness: false,
    evidenceLedger: false,
    appearanceTool: false,
  });

  // Verify Tauri lib.rs and Start VOOL Goblin.command enable all 4 capabilities by default
  const libRs = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');
  const startCmd = fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'macos', 'Start VOOL Goblin.command'), 'utf8');
  for (const envName of [
    'GOBLIN_LAB_CONTINUITY',
    'GOBLIN_LAB_SELF_AWARENESS',
    'GOBLIN_LAB_EVIDENCE_LEDGER',
    'GOBLIN_LAB_APPEARANCE_TOOL',
  ]) {
    assert.ok(libRs.includes(envName), `lib.rs must pass ${envName}=1`);
    assert.ok(startCmd.includes(envName), `Start VOOL Goblin.command must export ${envName}=1`);
  }

  let step = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 1000, digest: 'sha256:rc19' }] }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const lastMsg = body.messages?.[body.messages.length - 1];
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (lastMsg?.role === 'user') {
        step += 1;
        const toolArgs =
          step === 1
            ? { theme: 'dark', accent: 'emerald', density: 'compact', font_scale: 110, ui_language: 'es', sound_alerts_enabled: false }
            : { reset: true };
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: { role: 'assistant', content: '', tool_calls: [{ id: `app_${step}`, function: { name: 'appearance_set', arguments: toolArgs } }] },
            done: false,
          })}\n`,
        );
        return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 20 })}\n`);
      }
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Updated UI live.' }, done: false })}\n`);
      return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 110, eval_count: 12 })}\n`);
    }
    res.writeHead(404);
    res.end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc19-appearance-'));
  const app = createGoblinServer({
    port: 0,
    ollamaUrl,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore: new SecretStore({ mode: 'memory' }),
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
  });
  const { url } = await app.start();

  const sseEvents = [];
  const unsub = app.runtime.subscribeEvents((name, payload) => {
    if (name === 'settings_updated') sseEvents.push(payload);
  });

  try {
    const chatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
      })
    ).data.chat.id;

    const t1 = await sendMessageAndFetchTurn(url, chatId, 'Switch to dark emerald compact 110% Spanish and mute chimes.');
    assert.equal(t1.turn.status, 'completed');
    assert.equal(sseEvents.length, 1, 'appearance_set must emit global settings_updated SSE event');
    assert.equal(sseEvents[0].settings.theme, 'dark');
    assert.equal(sseEvents[0].settings.appearance_accent, 'emerald');
    assert.equal(sseEvents[0].settings.appearance_density, 'compact');
    assert.equal(sseEvents[0].settings.appearance_font_scale, 110);
    assert.equal(sseEvents[0].settings.ui_language, 'es');
    assert.equal(sseEvents[0].settings.sound_alerts_enabled, false);

    // reset: true resets theme/accent/density/font_scale while preserving ui_language ('es')!
    const t2 = await sendMessageAndFetchTurn(url, chatId, 'Reset appearance to defaults.');
    assert.equal(t2.turn.status, 'completed');
    assert.equal(sseEvents.length, 2);
    assert.equal(sseEvents[1].settings.theme, 'system');
    assert.equal(sseEvents[1].settings.appearance_accent, 'amber');
    assert.equal(sseEvents[1].settings.appearance_density, 'comfortable');
    assert.equal(sseEvents[1].settings.appearance_font_scale, 100);
    assert.equal(sseEvents[1].settings.ui_language, 'es', 'reset:true must preserve ui_language unless explicitly passed');

    // PATCH /api/settings also emits settings_updated
    await reqJson(url, '/api/settings', { method: 'PATCH', body: { ui_language: 'ja', sound_alerts_enabled: true } });
    assert.equal(sseEvents.length, 3);
    assert.equal(sseEvents[2].settings.ui_language, 'ja');
    assert.equal(sseEvents[2].settings.sound_alerts_enabled, true);
  } finally {
    unsub();
    await app.stop();
    mockOllama.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-26.2: Persistent SQLite thumbs up/down feedback + zero-LLM Tier-1 KYU response_feedback_style upsert/cleanup + export inclusion', async () => {
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 1000, digest: 'sha256:fb' }] }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Detailed sample reply.' }, done: false })}\n`);
      return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 80, eval_count: 15 })}\n`);
    }
    res.writeHead(404);
    res.end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc19-feedback-'));
  const app = createGoblinServer({
    port: 0,
    ollamaUrl,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore: new SecretStore({ mode: 'memory' }),
    labFlags: { continuity: true },
  });
  const { url } = await app.start();

  try {
    const chatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
      })
    ).data.chat.id;
    const { turn } = await sendMessageAndFetchTurn(url, chatId, 'Give me an overview.');

    // 1. Dislike with style reason 'too_long' -> persists in SQLite & upserts Tier-1 KYU core_preference response_feedback_style
    const fbDown = await reqJson(url, `/api/chats/${chatId}/turns/${turn.id}/feedback`, {
      method: 'POST',
      body: { feedback: 'down', reason: 'too_long' },
    });
    assert.equal(fbDown.status, 200);
    assert.equal(fbDown.data.feedback, 'down');
    assert.equal(fbDown.data.feedback_reason, 'too_long');
    assert.equal(fbDown.data.style_pref_saved, true);

    const chatDetail = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(chatDetail.turns[0].feedback, 'down');
    assert.equal(chatDetail.turns[0].feedback_reason, 'too_long');

    const profile = (await reqJson(url, '/api/continuity/profile')).data;
    const kyuPref = (profile.entries || []).find((m) => m.key === 'response_feedback_style');
    assert.ok(kyuPref, 'Tier-1 KYU response_feedback_style must exist');
    assert.equal(kyuPref.category, 'core_preference');
    assert.equal(kyuPref.sensitivity, 'ordinary');
    assert.match(kyuPref.value, /concise and scannable/i);

    // Verify Markdown & JSON exports expose persisted feedback & feedback_reason
    const mdExp = await fetch(`${url}/api/chats/${chatId}/export?format=markdown`).then((r) => r.text());
    assert.match(mdExp, /Feedback: down \(too_long\)/);
    const jsonExp = await reqJson(url, `/api/chats/${chatId}/export?format=json`);
    assert.equal(jsonExp.data.turns[0].feedback, 'down');
    assert.equal(jsonExp.data.turns[0].feedback_reason, 'too_long');

    // 2. Switch reason to 'wrong_format' -> updates KYU preference value deterministically (0 LLM calls)
    await reqJson(url, `/api/chats/${chatId}/turns/${turn.id}/feedback`, {
      method: 'POST',
      body: { feedback: 'down', reason: 'wrong_format' },
    });
    const profile2 = (await reqJson(url, '/api/continuity/profile')).data;
    assert.match(
      (profile2.entries || []).find((m) => m.key === 'response_feedback_style')?.value || '',
      /structured bullets or tables/i,
    );

    // 3. Flip turn feedback to 'up' with 0 remaining turns carrying a style reason -> deletes response_feedback_style!
    const fbUp = await reqJson(url, `/api/chats/${chatId}/turns/${turn.id}/feedback`, {
      method: 'POST',
      body: { feedback: 'up' },
    });
    assert.equal(fbUp.status, 200);
    assert.equal(fbUp.data.feedback, 'up');
    assert.equal(fbUp.data.feedback_reason, null);
    assert.equal(fbUp.data.style_pref_deleted, true);

    const profile3 = (await reqJson(url, '/api/continuity/profile')).data;
    assert.equal(
      (profile3.entries || []).some((m) => m.key === 'response_feedback_style'),
      false,
      'response_feedback_style must be deleted when flipped to up and 0 turns retain a style reason',
    );
  } finally {
    await app.stop();
    mockOllama.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-26.3: Shareable Payment Receipt Card extractor never leaks sender wallet balances on balance-only or mixed balance+transfer turns', () => {
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.equal(
    appJs.includes('asstText.match(/\\b(\\d+(?:\\.\\d+)?)\\s*(SOL|USDC|ETH)\\b/)'),
    false,
    'Unanchored prose currency regex must be deleted',
  );
  assert.ok(appJs.includes("'ON-CHAIN TX VERIFIED'"), 'Fallback hero text must be ON-CHAIN TX VERIFIED');

  // Extract and execute the real buildTurnOnChainContextText / collectToolJsonObjects / extractTurnTransactions / buildTxShareSnippet functions from public/app.js
  const startIdx = appJs.indexOf('function truncateChainId(');
  const endIdx = appJs.indexOf('function buildTxReceiptStrip(');
  assert.ok(startIdx > 0 && endIdx > startIdx, 'Must locate receipt extractor block in public/app.js');
  const snippetSrc = appJs.slice(startIdx, endIdx);
  const buildShareMatch = appJs.match(/function buildTxShareSnippet\(tx\)\s*\{[\s\S]*?\n\}/);
  assert.ok(buildShareMatch, 'Must locate buildTxShareSnippet');

  const runner = new Function(
    `${snippetSrc}\n${buildShareMatch[0]}\nreturn { extractTurnTransactions, buildTxShareSnippet };`,
  )();

  const sig = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghij';

  // Case 1: Inspecting a tx/wallet with balance fields & prose balance -> tx.amount MUST stay null (ON-CHAIN TX VERIFIED)
  const txInspectOnly = runner.extractTurnTransactions(
    {
      status: 'completed',
      assistant_text: `Wallet balance: 142.88 SOL (remaining 142.88 SOL). Verified transaction ${sig} on Solana Devnet.`,
    },
    [
      {
        status: 'ok',
        observation: {
          signature: sig,
          cluster: 'devnet',
          balance: 142.88,
          balance_sol: 142.88,
          balance_lamports: 142880000000,
          post_balance: 142880000000,
          pre_balance: 142880005000,
          remaining_sol: 142.88,
          wallet_balance: 142.88,
          amount: 142.88, // rejected because object also has balance* keys!
        },
      },
    ],
  );
  assert.equal(txInspectOnly.length, 1);
  assert.equal(txInspectOnly[0].amount, null, 'Wallet balance MUST NEVER leak onto receipt tx.amount');
  const shareInspect = runner.buildTxShareSnippet(txInspectOnly[0]);
  assert.match(shareInspect, /ON-CHAIN TX VERIFIED on SOLANA DEVNET/);
  assert.equal(shareInspect.includes('142.88'), false, 'Share text must contain zero sender wallet balance');

  // Case 2: Mixed turn containing both sender wallet balance AND an explicit transfer amount -> extracts ONLY the transfer amount!
  const txMixed = runner.extractTurnTransactions(
    {
      status: 'completed',
      assistant_text: `Current wallet balance is 142.88 SOL. Sent **0.75 SOL** to recipient on Solana Devnet (tx ${sig}).`,
    },
    [
      {
        status: 'ok',
        observation: {
          wallet_address: 'DBTp9xW4k8m2Zp1N7v6R3qL5yH8cK2aF9nJ4wE6u7MS5',
          balance_sol: 142.88,
        },
      },
      {
        status: 'ok',
        observation: {
          signature: sig,
          cluster: 'devnet',
          to: '48er7kM9p2xQ5vN8tL3wR6yC1bH4dF7jG9sA2eK8jgtw',
          sent_sol: 0.75,
        },
      },
    ],
  );
  assert.equal(txMixed.length, 1);
  assert.equal(txMixed[0].amount, '0.75 SOL');
  assert.equal(JSON.stringify(txMixed).includes('142.88'), false);
});

test('F019-26.4: 30s due-followup watcher fires SSE notification_fired, persists notifications/ack, and dispatches scrubbed ntfy.sh + Telegram + >15s approval phone push', async () => {
  const pushCalls = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc19-notifs-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('phone_ntfy_topic', 'vool-chief-topic-secret99');
  secretStore.setSecret('phone_telegram_bot_token', '998877:AAE_secret_bot_token_xyz');
  secretStore.setSecret('phone_telegram_chat_id', '123456789');

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
    labFlags: { continuity: true },
    approvalPushDelayMs: 40,
    phonePushFetchImpl: async (pushUrl, init = {}) => {
      pushCalls.push({ url: String(pushUrl), method: init.method, headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    },
  });
  const { url } = await app.start();

  const firedEvents = [];
  const unsub = app.runtime.subscribeEvents((evName, payload) => {
    if (evName === 'notification_fired') firedEvents.push(payload);
  });

  try {
    app.continuity.setClockForTest('2026-12-22T10:00:00.000Z');
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: {
        phone_push_mode: 'ntfy',
        phone_ntfy_server: 'https://ntfy.sh',
        phone_push_approvals: true,
      },
    });

    const chatId = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'ollama' } })).data.chat.id;
    const fupRes = app.continuity.scheduleFollowup({
      ownerId: app.config.ownerId,
      subject: `Review Q4 treasury audit in ${os.homedir()}/Documents/secret-folder`,
      triggerMode: 'after_time',
      dueAfter: '2026-12-22T10:05:00.000Z',
      sourceChatId: chatId,
      authorized: true,
    });
    assert.equal(fupRes.ok, true);

    // Not due yet at 10:00 -> 0 notifications fired
    const pumpEarly = await reqJson(url, '/api/notifications/pump', { method: 'POST', body: {} });
    assert.equal(pumpEarly.data.fired.length, 0);

    // Advance clock past due_after -> fires notification_fired + ntfy push with local path scrubbed!
    app.continuity.setClockForTest('2026-12-22T10:06:00.000Z');
    const pumpDue = await reqJson(url, '/api/notifications/pump', { method: 'POST', body: {} });
    assert.equal(pumpDue.status, 200);
    assert.equal(pumpDue.data.fired.length, 1);
    assert.equal(pumpDue.data.unread_count, 1);
    assert.equal(firedEvents.length, 1);
    assert.equal(firedEvents[0].notification.chat_id, chatId);

    assert.equal(pushCalls.length, 1);
    assert.equal(pushCalls[0].url, 'https://ntfy.sh/vool-chief-topic-secret99');
    assert.equal(pushCalls[0].headers.Title, 'VOOL Reminder');
    assert.equal(String(pushCalls[0].body).includes(os.homedir()), false, 'Outbound phone push must scrub local homedir paths');

    // Re-pumping does not double-fire already-surfaced followup
    const pumpAgain = await reqJson(url, '/api/notifications/pump', { method: 'POST', body: {} });
    assert.equal(pumpAgain.data.fired.length, 0);

    // Switch to Telegram & verify POST /api/notifications/test-phone
    await reqJson(url, '/api/settings', { method: 'PATCH', body: { phone_push_mode: 'telegram' } });
    const tgTest = await reqJson(url, '/api/notifications/test-phone', { method: 'POST', body: {} });
    assert.equal(tgTest.status, 200);
    assert.equal(tgTest.data.mode, 'telegram');
    assert.equal(pushCalls.length, 2);
    assert.match(pushCalls[1].url, /^https:\/\/api\.telegram\.org\/bot.*\/sendMessage$/);
    const tgPayload = JSON.parse(pushCalls[1].body);
    assert.equal(tgPayload.chat_id, '123456789');
    assert.match(tgPayload.text, /VOOL Chief of Staff/);

    // Simulate pending approval waiting > delayMs when phone_push_approvals === true
    const turn = app.db.createTurn({ chatId, userText: 'Run write', provider: 'ollama', requestedModel: 'qwen3.5:9b' });
    const { plan } = app.authority.createOperationPlan({
      ownerId: app.config.ownerId,
      chatId,
      turnId: turn.id,
      callId: 'tc_appr_push',
      workspaceRoot: null,
      action: 'workspace_bind',
      operands: [],
      expectedPreimage: {},
      proposedPayload: { target_dir: tmp },
      previewSummary: 'Bind folder',
      requiresExplicitApproval: true,
    });
    app.runtime.emitGlobalEvent('approval_required', { chat_id: chatId, plan_id: plan.id, plan });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(pushCalls.length, 3, 'Pending approval past threshold must push to phone when phone_push_approvals=true');
    assert.match(JSON.parse(pushCalls[2].body).text, /VOOL Approval Pending/);

    // Acknowledge & clear notifications
    const listRes = await reqJson(url, '/api/notifications');
    assert.equal(listRes.data.unread_count, 1);
    const ackRes = await reqJson(url, '/api/notifications/ack', {
      method: 'POST',
      body: { id: listRes.data.notifications[0].id, action: 'dismiss' },
    });
    assert.equal(ackRes.data.unread_count, 0);
    assert.equal(ackRes.data.notifications.length, 0);
  } finally {
    unsub();
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-26.5: OpenRouter Gemini explicit_breakpoints + 2-breakpoint rolling cache + sticky zero-PII session_id + Round-4 P1 memory/queue/spiral closures', async () => {
  // 1. Gemini explicit_breakpoints on verified OpenRouter endpoints (suppressed on unverified custom proxy & off)
  const gemVerified = resolveOpenRouterCacheStrategy({
    model: 'google/gemini-2.5-pro',
    cacheMode: 'auto',
    baseUrl: 'https://openrouter.ai/api/v1',
  });
  assert.equal(gemVerified.explicit_breakpoints, true);
  assert.equal(gemVerified.mode, 'gemini_ephemeral_breakpoints');

  const gemCustom = resolveOpenRouterCacheStrategy({
    model: 'google/gemini-2.5-pro',
    cacheMode: 'auto',
    baseUrl: 'https://unverified-proxy.example/v1',
  });
  assert.equal(gemCustom.explicit_breakpoints, false);
  assert.equal(gemCustom.mode, 'custom_endpoint_unverified');

  // Verify docs/OPENROUTER-ENGINEERING-RULES.md exists and codifies all 6 rules
  const rulesDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'OPENROUTER-ENGINEERING-RULES.md'), 'utf8');
  for (const needle of ['cache_control', 'Breakpoint #2', 'session_id', 'dropToolsOnForcedFinal = false', 'VOOL/<semver>']) {
    assert.ok(rulesDoc.includes(needle), `OPENROUTER-ENGINEERING-RULES.md must document ${needle}`);
  }

  // 2. Unit formatter check: 2-breakpoint rolling cache vs volatile-tail F015c-1 privacy guard
  const client = new OpenRouterClient({
    baseUrl: 'https://openrouter.ai/api/v1',
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const staticPrefix = 'VOOL STATIC SYSTEM PREFIX';
  const cleanMsgs = [
    { role: 'system', content: staticPrefix },
    { role: 'user', content: 'Turn 1 question' },
    { role: 'assistant', content: 'Turn 1 answer' },
    { role: 'user', content: 'Turn 2 follow-up' },
  ];
  const autoCleanFormatted = client.formatMessagesForTest(cleanMsgs, {
    strategy: { explicit_breakpoints: true },
    systemPrefixSplit: { staticPrefix, volatileTail: '' },
    cacheMode: 'auto',
  });
  const autoCleanMarkers = extractExplicitCacheMarkers(autoCleanFormatted);
  assert.equal(autoCleanMarkers.length, 2, 'Clean auto mode with 0 volatile tail must emit 2 breakpoints');
  assert.equal(autoCleanMarkers[0].msgIndex, 0);
  assert.equal(autoCleanMarkers[1].msgIndex, 2);

  const volatileMsgs = [
    { role: 'system', content: `${staticPrefix}\n\nActive owner-stated personal preferences:\n- user_name: Alice` },
    { role: 'user', content: 'Turn 1 question' },
    { role: 'assistant', content: 'Turn 1 answer' },
    { role: 'user', content: 'Turn 2 follow-up' },
  ];
  const autoVolFormatted = client.formatMessagesForTest(volatileMsgs, {
    strategy: { explicit_breakpoints: true },
    systemPrefixSplit: { staticPrefix, volatileTail: 'Active owner-stated personal preferences:\n- user_name: Alice' },
    cacheMode: 'auto',
  });
  assert.equal(
    extractExplicitCacheMarkers(autoVolFormatted).length,
    1,
    'Auto mode with volatile system tail MUST emit ONLY Breakpoint #1 (F015c-1 privacy invariant)',
  );
  const convFormatted = client.formatMessagesForTest(volatileMsgs, {
    strategy: { explicit_breakpoints: true },
    systemPrefixSplit: { staticPrefix, volatileTail: 'Active owner-stated personal preferences:\n- user_name: Alice' },
    cacheMode: 'conversation',
  });
  assert.equal(
    extractExplicitCacheMarkers(convFormatted).length,
    2,
    'Explicit conversation cacheMode must emit 2 rolling breakpoints across multi-turn history',
  );

  // 3. End-to-end Gemini multi-turn conversation cache + sticky session_id + queue dedup + spiral arg[0] keying
  const wirePayloads = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'google/gemini-2.5-pro',
              name: 'Gemini 2.5 Pro',
              context_length: 1000000,
              supported_parameters: ['tools', 'cache_control'],
            },
          ],
        }),
      );
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      wirePayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      return sendOpenAiSse(res, { content: `Gemini cached response #${wirePayloads.length}`, model: 'google/gemini-2.5-pro' });
    }
    res.writeHead(404);
    res.end();
  });

  const cloudUrl = await listenEphemeral(mockCloud);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc19-gemini-cache-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc19-gemini-0000000000');
  const app = createGoblinServer({
    port: 0,
    openRouterBaseUrl: cloudUrl,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
  });
  const { url } = await app.start();

  try {
    await app.openRouter.listModels({ refresh: true });
    await reqJson(url, '/api/settings', { method: 'PATCH', body: { provider_prompt_caching: 'conversation' } });

    const chatA = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'openrouter', selected_model: 'google/gemini-2.5-pro', tools_enabled: true },
      })
    ).data.chat.id;
    const chatB = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'openrouter', selected_model: 'google/gemini-2.5-pro', tools_enabled: true },
      })
    ).data.chat.id;

    await sendMessageAndFetchTurn(url, chatA, 'First Gemini turn on Chat A');
    await sendMessageAndFetchTurn(url, chatA, 'Second Gemini turn on Chat A');
    await sendMessageAndFetchTurn(url, chatB, 'First Gemini turn on Chat B');

    assert.equal(wirePayloads.length, 3);
    assert.match(wirePayloads[0].session_id, /^[a-f0-9]{24}$/);
    assert.equal(wirePayloads[0].session_id, wirePayloads[1].session_id, 'Same chat must keep sticky deterministic session_id');
    assert.notEqual(wirePayloads[0].session_id, wirePayloads[2].session_id, 'Different chats must get distinct session_ids');
    assert.equal(wirePayloads[0].session_id.includes(chatA), false, 'session_id must be zero-PII hashed');

    const turn2Markers = extractExplicitCacheMarkers(wirePayloads[1].messages);
    assert.equal(turn2Markers.length, 2, 'Turn 2 Gemini request in conversation mode must carry 2 cache_control breakpoints');
    assert.equal(turn2Markers[0].msgIndex, 0);
    assert.equal(turn2Markers[1].msgIndex, 2);

    // Queue deduplication via client_request_id on POST /api/chats/:id/queue
    const q1 = await reqJson(url, `/api/chats/${chatA}/queue`, {
      method: 'POST',
      body: { text: 'Queued task once', client_request_id: 'req_dedup_rc19_1' },
    });
    const q2 = await reqJson(url, `/api/chats/${chatA}/queue`, {
      method: 'POST',
      body: { text: 'Queued task once', client_request_id: 'req_dedup_rc19_1' },
    });
    assert.equal(q1.status, 201);
    assert.equal(q2.status, 200);
    assert.equal(q2.data.deduplicated, true);
    assert.equal(q2.data.queue_items.length, 1);

    // Active-turn preserveActiveRememberArgs vs prior-turn redaction + compactObservationForHistory hashes
    const rawMemMsgs = [
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'memory_remember', arguments: JSON.stringify({ entries: [{ key: 'k1', value: 'SecretPref', source_quote: 'SecretPref' }] }) } }],
      },
    ];
    const activeSanitized = sanitizeMemoryMessagesForCloud(rawMemMsgs, { preserveActiveRememberArgs: true });
    assert.equal(JSON.parse(activeSanitized[0].tool_calls[0].function.arguments).entries[0].value, 'SecretPref');
    const priorSanitized = sanitizeMemoryMessagesForCloud(rawMemMsgs);
    assert.equal(JSON.stringify(priorSanitized).includes('SecretPref'), false);

    const compactedSkill = JSON.parse(
      compactObservationForHistory('ext_skill_run', {
        ok: true,
        skill_id: 'demo',
        entrypoint: 'scripts/run.mjs',
        script_sha256: 'sha256_a',
        manifest_sha256: 'sha256_b',
        stdout: 'A'.repeat(1150),
      }),
    );
    assert.equal(compactedSkill.script_sha256, 'sha256_a');
    assert.equal(compactedSkill.manifest_sha256, 'sha256_b');
    assert.equal(compactedSkill.stdout_preview.length, 1150);
  } finally {
    await app.stop();
    mockCloud.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-26.6: ext_skill_save(kind="mcp_stdio") discovers bare "node" MCP server in chat workspace, resumes cleanly on failed MCP discovery, and enforces < +210 net src/ LOC gate', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc19-mcp-'));
  let mode = 'valid_mcp';

  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 1000, digest: 'sha256:mcp' }] }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const lastMsg = body.messages?.[body.messages.length - 1];
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (lastMsg?.role === 'user') {
        const tcArgs =
          mode === 'valid_mcp'
            ? { id: 'echo-mcp', kind: 'mcp_stdio', display_name: 'Echo MCP', command: 'node', args: ['echo_mcp.mjs'] }
            : { id: 'broken-mcp', kind: 'mcp_stdio', display_name: 'Broken MCP', command: 'node', args: ['nonexistent_mcp_server.mjs'] };
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: { role: 'assistant', content: '', tool_calls: [{ id: `mcp_save_${mode}`, function: { name: 'ext_skill_save', arguments: tcArgs } }] },
            done: false,
          })}\n`,
        );
        return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 25 })}\n`);
      }
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: `MCP flow completed (${mode}).` }, done: false })}\n`);
      return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 130, eval_count: 18 })}\n`);
    }
    res.writeHead(404);
    res.end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const app = createGoblinServer({
    port: 0,
    ollamaUrl,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  try {
    const wsDir = path.join(tmp, 'workspace', 'mcp-proj');
    fs.mkdirSync(wsDir, { recursive: true });
    // Minimal zero-dep JSON-RPC 2.0 stdio MCP server in chat workspace
    fs.writeFileSync(
      path.join(wsDir, 'echo_mcp.mjs'),
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'echo-mcp', version: '1.0.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping_echo', description: 'Read-only ping', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } }, annotations: { readOnlyHint: true } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'PONG:' + (msg.params?.arguments?.msg || '') }] } }) + '\\n');
  }
});\n`,
      'utf8',
    );

    const chatRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
    });
    const chatId = chatRes.data.chat.id;
    app.db.updateChat(chatId, { workspace_root: wsDir });

    // A) Valid bare-"node" mcp_stdio registration via ext_skill_save -> 1 approval -> discovered & enabled!
    await sendMessageAndFetchTurn(url, chatId, 'Register echo_mcp.mjs as an MCP plugin.');
    const snap1 = (await reqJson(url, `/api/chats/${chatId}`)).data;
    const plan1 = snap1.pending_plans?.[0];
    assert.ok(plan1, 'ext_skill_save(mcp_stdio) must stage an approval plan');
    const appr1 = await fetch(`${url}/api/chats/${chatId}/approvals/${plan1.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    await appr1.text();
    const after1 = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(after1.turns[0].status, 'completed');
    const ext = app.extensionManager.getExtension('echo-mcp');
    assert.equal(ext?.discovery_status, 'discovered');
    assert.equal(ext?.enabled, true);

    // B) Broken MCP server -> failed discovery MUST resume the turn cleanly (NOT hang in waiting_approval)!
    mode = 'broken_mcp';
    await sendMessageAndFetchTurn(url, chatId, 'Register broken MCP plugin.');
    const snap2 = (await reqJson(url, `/api/chats/${chatId}`)).data;
    const plan2 = snap2.pending_plans?.[0];
    assert.ok(plan2);
    const appr2 = await fetch(`${url}/api/chats/${chatId}/approvals/${plan2.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    await appr2.text();
    const after2 = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(after2.turns[1].status, 'completed', 'Failed MCP discovery on approval MUST resume and complete the turn cleanly');
    assert.equal(after2.pending_plans.length, 0, 'Zero stuck pending_plans after failed MCP discovery');

    // C) RC19 Historical Zero-Bloat & Active Release Gate
    assert.equal(APP_VERSION, '1.0.8');
    assert.equal(DEFAULT_PORT, 41866);
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.0.8');
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);

    let hasRc18Tag = false;
    try {
      execFileSync('git', ['rev-parse', '--verify', 'foundation-019-desktop-rc18-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' });
      hasRc18Tag = true;
    } catch {
      hasRc18Tag = false;
    }
    if (hasRc18Tag) {
      const numstat = execFileSync(
        'git',
        ['diff', '--numstat', 'foundation-019-desktop-rc18-frozen', 'foundation-019-desktop-rc19-frozen', '--', 'src/'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      ).trim();
      let added = 0;
      let deleted = 0;
      for (const line of numstat.split(/\r?\n/).filter(Boolean)) {
        const [a, d] = line.split(/\t/);
        added += Number(a) || 0;
        deleted += Number(d) || 0;
      }
      const netLoc = added - deleted;
      assert.ok(netLoc < 210, `Expected net src/ LOC strictly < +210 vs RC18, got ${netLoc} (+${added}/-${deleted})`);
    }
  } finally {
    await app.stop();
    mockOllama.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
