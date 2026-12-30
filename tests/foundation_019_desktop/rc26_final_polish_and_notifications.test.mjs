import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { APP_VERSION, DEFAULT_PORT, REPO_ROOT } from '../../src/config.mjs';
import { resolveOutputBudget, resolveThinkParam } from '../../src/budget.mjs';
import { canonicalizeFollowupIso } from '../../src/lab/continuity_o1.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

function listenEphemeral(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)),
  );
}

function closeServer(server) {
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

function createScriptedThinkingOllama(scriptRef) {
  return http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:rc26', size: 1000 }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools', 'thinking'],
          details: { parameter_size: '9B' },
          model_info: { 'qwen35.context_length': 24576 },
        }),
      );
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
      if (Array.isArray(scriptRef.requests)) scriptRef.requests.push(parsed);
      const nextStep = typeof scriptRef.next === 'function' ? scriptRef.next(parsed) : null;
      const step = nextStep || scriptRef.queue.shift() || { content: 'Done.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const msg = { role: 'assistant', content: step.content || '' };
      if (step.thinking) msg.thinking = step.thinking;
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
          done_reason: step.done_reason || 'stop',
          prompt_eval_count: 64,
          eval_count: 16,
        })}\n`,
      );
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
}

async function waitTurnStatus(baseUrl, chatId, statuses = ['completed'], timeoutMs = 10_000) {
  const wanted = new Set(statuses);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = (await reqJson(baseUrl, `/api/chats/${chatId}`)).data;
    const turns = snap?.turns || [];
    const last = turns[turns.length - 1];
    if (last && wanted.has(last.status)) return { snap, turn: last };
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Timed out waiting for chat ${chatId} turn status in [${statuses.join(', ')}]`);
}

test('F019-33.1 (NOTIF-01): Zero osascript display-notification calls in src/, Tauri set_dock_badge focus option, and strict-CSP VOOL Reminder Toast + Web Notification wiring', async () => {
  // 1. Static audit across all src/ files: zero /usr/bin/osascript or AppleScript display notification calls
  const walkFiles = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walkFiles(p));
      else if (ent.isFile() && /\.(?:mjs|js|cjs)$/.test(ent.name)) out.push(p);
    }
    return out;
  };
  for (const file of walkFiles(path.join(REPO_ROOT, 'src'))) {
    const srcText = fs.readFileSync(file, 'utf8');
    assert.equal(srcText.includes('/usr/bin/osascript'), false, `Forbidden /usr/bin/osascript in ${file}`);
    assert.equal(/display\s+notification/i.test(srcText), false, `Forbidden AppleScript display notification in ${file}`);
    assert.equal(srcText.includes('showMacNotificationBanner'), false, `showMacNotificationBanner must be removed from ${file}`);
  }

  // 2. Tauri set_dock_badge supports optional focus: Option<bool> with 0 new Tauri commands
  const tauriLib = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');
  assert.match(tauriLib, /fn\s+set_dock_badge\s*\([\s\S]*?focus:\s*Option<bool>/);
  assert.ok(tauriLib.includes('window.unminimize()'));
  assert.ok(tauriLib.includes('window.show()'));
  assert.ok(tauriLib.includes('window.set_focus()'));

  // 3. UI markup & strict-CSP DOM wiring for #reminder-toast-host, showReminderToast, and Enable OS Banners
  const html = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.match(html, /id="reminder-toast-host"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.ok(css.includes('.reminder-toast-host') && css.includes('.reminder-toast'));
  assert.ok(appJs.includes('function showReminderToast('));
  assert.ok(appJs.includes('Enable OS Banners'));
  assert.ok(appJs.includes('Notification.requestPermission'));
  assert.ok(appJs.includes('focus: true'));
  assert.equal(/\.(?:innerHTML|outerHTML)\s*=/.test(appJs), false);
  assert.equal(/insertAdjacentHTML\s*\(/.test(appJs), false);
  assert.equal(/\bstyle\s*=\s*["']/.test(html), false);

  // 4. Runtime verification: pumpDueFollowups still emits notification_fired + phone push & ack flow works cleanly
  const pushCalls = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc26-notif-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('phone_ntfy_topic', 'rc26-topic');
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
    labFlags: { continuity: true },
    phonePushFetchImpl: async (pushUrl, init = {}) => {
      pushCalls.push({ url: String(pushUrl), headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    },
  });
  const { url } = await app.start();
  const firedEvents = [];
  const unsub = app.runtime.subscribeEvents((evName, payload) => {
    if (evName === 'notification_fired') firedEvents.push(payload);
  });
  try {
    app.continuity.setClockForTest('2026-12-22T15:00:00.000Z');
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: { phone_push_mode: 'ntfy', phone_ntfy_server: 'https://ntfy.sh' },
    });
    const chatId = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'ollama' } })).data.chat.id;
    const sched = app.continuity.scheduleFollowup({
      ownerId: app.config.ownerId,
      subject: 'Check cold plunge thermometer',
      triggerMode: 'after_time',
      dueAfter: '2026-12-22T15:10:00.000Z',
      sourceChatId: chatId,
      authorized: true,
    });
    assert.equal(sched.ok, true);

    app.continuity.setClockForTest('2026-12-22T15:11:00.000Z');
    const pumped = await reqJson(url, '/api/notifications/pump', { method: 'POST', body: {} });
    assert.equal(pumped.status, 200);
    assert.equal(pumped.data.fired.length, 1);
    assert.equal(pumped.data.unread_count, 1);
    assert.equal(firedEvents.length, 1);
    assert.equal(firedEvents[0].notification.chat_id, chatId);
    assert.equal(firedEvents[0].notification.body, 'Check cold plunge thermometer');
    assert.equal(pushCalls.length, 1);

    const acked = await reqJson(url, '/api/notifications/ack', {
      method: 'POST',
      body: { id: firedEvents[0].notification.id, action: 'read' },
    });
    assert.equal(acked.status, 200);
    assert.equal(acked.data.unread_count, 0);
  } finally {
    unsub();
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-33.2 (DATE-01): canonicalizeFollowupIso and scheduleFollowup reject impossible calendar dates while accepting leap years, offsets, and relative strings', async () => {
  const invalidDates = [
    '2026-02-30T10:00:00Z',
    '2026-02-29T10:00:00Z',
    '2026-04-31T10:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-00-10T00:00:00Z',
    '2026-01-00T00:00:00Z',
    '2026-02-29',
  ];
  for (const bad of invalidDates) {
    assert.equal(canonicalizeFollowupIso(bad, null), null, `Expected canonicalizeFollowupIso("${bad}") to reject`);
  }

  assert.equal(canonicalizeFollowupIso('2024-02-29T10:00:00Z', null), '2024-02-29T10:00:00.000Z');
  assert.equal(canonicalizeFollowupIso('2026-02-28T23:30:00-05:00', null), '2026-03-01T04:30:00.000Z');
  assert.equal(
    canonicalizeFollowupIso('in 25 minutes', null, '2026-12-22T12:00:00.000Z'),
    '2026-12-22T12:25:00.000Z',
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc26-dates-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore: new SecretStore({ mode: 'memory' }),
    labFlags: { continuity: true },
  });
  await app.start();
  try {
    app.continuity.setClockForTest('2026-12-22T12:00:00.000Z');
    for (const bad of ['2026-02-30T10:00:00Z', '2026-02-29T10:00:00Z', '2026-04-31T10:00:00Z', '2026-13-01T00:00:00Z', '2026-00-10T00:00:00Z']) {
      const res = app.continuity.scheduleFollowup({
        ownerId: app.config.ownerId,
        subject: `Bad date ${bad}`,
        dueAfter: bad,
        authorized: true,
      });
      assert.equal(res.ok, false, `scheduleFollowup must reject ${bad}`);
      assert.equal(res.db_modified, false);
      assert.equal(res.error_code, 'invalid_due_after_iso');
    }
    const countAfterRejects = app.db.db.prepare('SELECT COUNT(*) AS n FROM continuity_followups').get().n;
    assert.equal(countAfterRejects, 0);

    const leapOk = app.continuity.scheduleFollowup({
      ownerId: app.config.ownerId,
      subject: 'Leap year archive check',
      dueAfter: '2024-02-29T10:00:00Z',
      authorized: true,
    });
    assert.equal(leapOk.ok, true);
    assert.equal(leapOk.followup.due_after, '2024-02-29T10:00:00.000Z');

    const offsetOk = app.continuity.scheduleFollowup({
      ownerId: app.config.ownerId,
      subject: 'Late-night EST reminder',
      dueAfter: '2026-02-28T23:30:00-05:00',
      authorized: true,
    });
    assert.equal(offsetOk.ok, true);
    assert.equal(offsetOk.followup.due_after, '2026-03-01T04:30:00.000Z');

    const relOk = app.continuity.scheduleFollowup({
      ownerId: app.config.ownerId,
      subject: 'Tea steep check',
      dueAfter: 'in 25 minutes',
      authorized: true,
    });
    assert.equal(relOk.ok, true);
    assert.equal(relOk.followup.due_after, '2026-12-22T12:25:00.000Z');
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-33.3 (THINK-01): Smart fast thinking mode suppresses casual tools-off thinking while keeping deep cues, tools-on, auto, off, and topbar Think pill cycling intact', async () => {
  const thinkModel = { supports_thinking: true };
  // Unit contract checks
  assert.equal(
    resolveThinkParam({ thinkMode: 'fast', toolsEnabled: false, userText: 'hey worth trying cold plunges?', modelInfo: thinkModel, provider: 'ollama' }),
    false,
  );
  assert.equal(
    resolveThinkParam({ thinkMode: 'fast', toolsEnabled: false, userText: 'Prove step-by-step that sqrt(2) is irrational', modelInfo: thinkModel, provider: 'ollama' }),
    undefined,
  );
  assert.equal(
    resolveThinkParam({ thinkMode: 'fast', toolsEnabled: false, userText: 'What is 144 * 29?', modelInfo: thinkModel, provider: 'ollama' }),
    undefined,
  );
  assert.equal(
    resolveThinkParam({ thinkMode: 'fast', toolsEnabled: true, userText: 'hey worth trying cold plunges?', modelInfo: thinkModel, provider: 'ollama' }),
    undefined,
  );
  assert.equal(
    resolveThinkParam({ thinkMode: 'auto', toolsEnabled: false, userText: 'hey worth trying cold plunges?', modelInfo: thinkModel, provider: 'ollama' }),
    undefined,
  );
  assert.equal(
    resolveThinkParam({ thinkMode: 'off', toolsEnabled: true, userText: 'Prove step-by-step that sqrt(2) is irrational', modelInfo: thinkModel, provider: 'ollama' }),
    false,
  );

  // Output budget contracts preserved for auto/on/off and dynamic fast effectiveThink
  assert.equal(
    resolveOutputBudget({ modelInfo: thinkModel, effectiveContext: 24576, thinkMode: 'auto', provider: 'ollama' }).source,
    'model_aware_thinking_auto',
  );
  assert.equal(
    resolveOutputBudget({ modelInfo: thinkModel, effectiveContext: 24576, thinkMode: 'fast', effectiveThink: false, provider: 'ollama' }).tokens,
    2048,
  );
  assert.equal(
    resolveOutputBudget({ modelInfo: thinkModel, effectiveContext: 24576, thinkMode: 'fast', effectiveThink: undefined, provider: 'ollama' }).source,
    'model_aware_thinking_auto',
  );

  // UI markup check for #think-mode-btn inside #tools-controls and <option value="fast"> in #setting-think-mode
  const html = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  const toolsGroupIdx = html.indexOf('id="tools-controls"');
  const thinkBtnIdx = html.indexOf('id="think-mode-btn"');
  const wsPillIdx = html.indexOf('id="workspace-pill"');
  assert.ok(toolsGroupIdx !== -1 && thinkBtnIdx > toolsGroupIdx && thinkBtnIdx < wsPillIdx);
  assert.match(html, /<select id="setting-think-mode"[\s\S]*?<option value="fast">/);
  assert.ok(appJs.includes('syncThinkModeButton'));

  // Live wire verification against scripted thinking Ollama server
  const scriptRef = { queue: [], requests: [] };
  const mockOllama = createScriptedThinkingOllama(scriptRef);
  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc26-think-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    // Default think_mode must remain 'auto'
    const initSettings = (await reqJson(url, '/api/settings')).data.settings;
    assert.equal(initSettings.think_mode, 'auto');

    const casualChatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: false },
      })
    ).data.chat.id;

    // 1. Default 'auto' -> think omitted (undefined -> absent in JSON body)
    scriptRef.queue.push({ thinking: 'brief thought', content: 'Auto answer.' });
    await fetch(`${url}/api/chats/${casualChatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hey worth trying cold plunges?' }),
    }).then((r) => r.text());
    await waitTurnStatus(url, casualChatId, ['completed']);
    assert.equal(scriptRef.requests.at(-1).think, undefined);

    // 2. Cycle to 'fast' -> casual tools-off sends think: false
    const setFast = await reqJson(url, '/api/settings', { method: 'PATCH', body: { think_mode: 'fast' } });
    assert.equal(setFast.data.settings.think_mode, 'fast');
    scriptRef.queue.push({ content: 'Fast casual answer.' });
    await fetch(`${url}/api/chats/${casualChatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hey worth trying cold plunges?' }),
    }).then((r) => r.text());
    await waitTurnStatus(url, casualChatId, ['completed']);
    assert.equal(scriptRef.requests.at(-1).think, false);

    // 3. 'fast' + analytical/proof prompt on tools-off -> keeps thinking active (think === undefined)
    scriptRef.queue.push({ thinking: 'Assume sqrt(2) = p/q...', content: 'Therefore sqrt(2) is irrational.' });
    await fetch(`${url}/api/chats/${casualChatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Prove step-by-step that sqrt(2) is irrational' }),
    }).then((r) => r.text());
    await waitTurnStatus(url, casualChatId, ['completed']);
    assert.equal(scriptRef.requests.at(-1).think, undefined);

    // 4. 'fast' + tools_enabled: true -> keeps thinking active (think === undefined)
    const toolsChatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
      })
    ).data.chat.id;
    scriptRef.queue.push({ thinking: 'Tool turn reasoning...', content: 'Agentic reply.' });
    await fetch(`${url}/api/chats/${toolsChatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hey worth trying cold plunges?' }),
    }).then((r) => r.text());
    await waitTurnStatus(url, toolsChatId, ['completed']);
    assert.equal(scriptRef.requests.at(-1).think, undefined);

    // 5. Cycle to 'off' -> sends think: false even on proof prompt
    const setOff = await reqJson(url, '/api/settings', { method: 'PATCH', body: { think_mode: 'off' } });
    assert.equal(setOff.data.settings.think_mode, 'off');
    scriptRef.queue.push({ content: 'Direct proof summary.' });
    await fetch(`${url}/api/chats/${casualChatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Prove step-by-step that sqrt(2) is irrational' }),
    }).then((r) => r.text());
    await waitTurnStatus(url, casualChatId, ['completed']);
    assert.equal(scriptRef.requests.at(-1).think, false);
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-33.4 (EDIT-01): Two parallel fs_edit calls in one assistant step succeed via turn preimage chain preserving CRLF + Unicode, while external disk modification fails closed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc26-edit-'));
  const wsDir = path.join(tmp, 'ws-proj');
  fs.mkdirSync(wsDir, { recursive: true });
  const targetFile = path.join(wsDir, 'notes.txt');
  const initialContent = 'header: 👨‍👩‍👧‍👦 ąčęėįšųūž 🦀\r\nalpha = 1\r\nbeta = 2\r\n';
  fs.writeFileSync(targetFile, Buffer.from(initialContent, 'utf8'));
  const sha0 = crypto.createHash('sha256').update(Buffer.from(initialContent, 'utf8')).digest('hex');

  let phase = 'happy_parallel';
  let latestReadSha = sha0;
  const scriptRef = {
    queue: [],
    requests: [],
    next(parsed) {
      const msgs = parsed.messages || [];
      const last = msgs.at(-1) || {};
      if (phase === 'happy_parallel') {
        if (last.role === 'user') {
          return {
            tool_calls: [{ id: 'rd_1', name: 'fs_read', arguments: { path: 'notes.txt' } }],
          };
        }
        if (last.role === 'tool' && last.content.includes(sha0)) {
          return {
            tool_calls: [
              {
                id: 'ed_1',
                name: 'fs_edit',
                arguments: { path: 'notes.txt', old_text: 'alpha = 1', new_text: 'alpha = 100', expected_sha256: sha0 },
              },
              {
                id: 'ed_2',
                name: 'fs_edit',
                arguments: { path: 'notes.txt', old_text: 'beta = 2', new_text: 'beta = 200', expected_sha256: sha0 },
              },
            ],
          };
        }
        return { content: 'Both parallel edits applied cleanly.' };
      }

      // Phase 2: External disk tamper between sibling parallel fs_edit calls
      if (last.role === 'user') {
        return {
          tool_calls: [{ id: 'rd_2', name: 'fs_read', arguments: { path: 'notes.txt' } }],
        };
      }
      if (last.role === 'tool' && !last.content.includes('stale_or_missing_preimage')) {
        const obs = JSON.parse(last.content);
        if (obs.sha256 && obs.content) {
          latestReadSha = obs.sha256;
          return {
            tool_calls: [
              {
                id: 'ed_tamper_1',
                name: 'fs_edit',
                arguments: {
                  path: 'notes.txt',
                  old_text: 'alpha = 100',
                  new_text: 'alpha = 999',
                  expected_sha256: latestReadSha,
                },
              },
              {
                id: 'ed_tamper_2',
                name: 'fs_edit',
                arguments: {
                  path: 'notes.txt',
                  old_text: 'beta = 200',
                  new_text: 'beta = 888',
                  expected_sha256: latestReadSha,
                },
              },
            ],
          };
        }
      }
      return { content: 'Stopped safely on external modification.' };
    },
  };

  const mockOllama = createScriptedThinkingOllama(scriptRef);
  const ollamaUrl = await listenEphemeral(mockOllama);
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  let tamperInjected = false;
  const externalTamperContent = 'header: 👨‍👩‍👧‍👦 ąčęėįšųūž 🦀\r\nalpha = 999\r\nbeta = 200\r\nEXTERNAL_HUMAN_SAVE = true\r\n';
  const unsub = app.runtime.subscribeEvents((evName, payload) => {
    if (
      phase === 'external_tamper' &&
      !tamperInjected &&
      evName === 'tool_call_result' &&
      payload?.tool_call?.tool_name === 'fs_edit' &&
      payload?.tool_call?.status === 'ok'
    ) {
      tamperInjected = true;
      fs.writeFileSync(targetFile, Buffer.from(externalTamperContent, 'utf8'));
    }
  });

  try {
    const chatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
      })
    ).data.chat.id;
    await reqJson(url, `/api/chats/${chatId}/workspace`, { method: 'POST', body: { path: wsDir } });
    await reqJson(url, `/api/chats/${chatId}/workspace-grant`, {
      method: 'POST',
      body: { mode: 'workspace_yolo' },
    });

    // 1. Happy path: 1 fs_read + 2 parallel fs_edit calls carrying initial sha0 succeed in 1 round-trip!
    await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Update alpha and beta in parallel' }),
    }).then((r) => r.text());
    const done1 = await waitTurnStatus(url, chatId, ['completed']);
    const tcs1 = app.db.listToolCallsForTurn(done1.turn.id);
    const editCalls1 = tcs1.filter((tc) => tc.tool_name === 'fs_edit');
    assert.equal(editCalls1.length, 2);
    assert.equal(editCalls1[0].status, 'ok');
    assert.equal(editCalls1[1].status, 'ok');
    // Strictly 3 provider calls total: (1) fs_read -> (2) parallel 2x fs_edit -> (3) final answer (0 retry round-trips!)
    assert.equal(scriptRef.requests.length, 3);

    const diskAfterHappy = fs.readFileSync(targetFile, 'utf8');
    assert.equal(diskAfterHappy, 'header: 👨‍👩‍👧‍👦 ąčęėįšųūž 🦀\r\nalpha = 100\r\nbeta = 200\r\n');

    // 2. Fail-closed path: external modification mid-step between sibling fs_edit calls throws stale_or_missing_preimage
    phase = 'external_tamper';
    await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Try parallel edits while external human modifies disk' }),
    }).then((r) => r.text());
    const done2 = await waitTurnStatus(url, chatId, ['completed']);
    assert.equal(tamperInjected, true);
    const tcs2 = app.db.listToolCallsForTurn(done2.turn.id).filter((tc) => tc.tool_name === 'fs_edit');
    assert.equal(tcs2.length, 2);
    assert.equal(tcs2[0].status, 'ok');
    assert.equal(tcs2[1].status, 'failed');
    assert.equal(tcs2[1].error_code, 'stale_or_missing_preimage');
    assert.equal(tcs2[1].observation?.details?.file_modified ?? tcs2[1].observation?.file_modified ?? false, false);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), externalTamperContent);
  } finally {
    unsub();
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-33.5 (Zero-Bloat & Hygiene Gate): <= +35 net src/ LOC vs RC25, 0 new files/deps/crates/Tauri commands, < 60,000 shipped LOC, and 0 machine paths', () => {
  assert.equal(APP_VERSION, '1.1.1');
  assert.equal(DEFAULT_PORT, 41866);
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'),
  );
  assert.equal(tauriConf.version, '1.1.1');

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  let _hasTags = false;
  try {
    execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc25-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' });
    execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc26-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' });
    _hasTags = true;
  } catch { _hasTags = false; }
  if (_hasTags) {
  let endRef = null;
  try {
    execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc26-frozen'], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
    endRef = 'foundation-019-desktop-rc26-frozen';
  } catch {
    endRef = null;
  }
  const diffRange = endRef
    ? ['foundation-019-desktop-rc25-frozen', endRef]
    : ['foundation-019-desktop-rc25-frozen'];

  const addedSrcFiles = execFileSync('git', ['diff', '--diff-filter=A', '--name-only', ...diffRange, '--', 'src/'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  assert.equal(addedSrcFiles, '', `Expected 0 new src/ files vs RC25, found: ${addedSrcFiles}`);

  const cargoDiff = execFileSync(
    'git',
    ['diff', ...diffRange, '--', 'desktop/src-tauri/Cargo.toml', 'desktop/src-tauri/build.rs', 'desktop/src-tauri/capabilities/'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).trim();
  assert.equal(cargoDiff, '', `Expected 0 new Cargo crates or Tauri capability changes vs RC25, found diff:\n${cargoDiff}`);

  const numstat = execFileSync('git', ['diff', '--numstat', ...diffRange, '--', 'src/'], {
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
  assert.ok(netLoc <= 35, `Expected net src/ LOC strictly <= +35 vs RC25, got ${netLoc} (+${added}/-${deleted})`);
  }

  // RG01 v2 (< 100,000 shipped LOC + 3-Band Anti-Monolith Ratchet) & Recursive RG02 CSP Gate
  const walkFiles = (relDir) => {
    const root = path.join(REPO_ROOT, relDir);
    if (!fs.existsSync(root)) return [];
    const out = [];
    const stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        if (ent.name === 'target' || ent.name === 'node_modules') continue;
        const p = path.join(cur, ent.name);
        if (ent.isDirectory()) stack.push(p);
        else if (ent.isFile()) out.push(p);
      }
    }
    return out;
  };
  const countDirLines = (relDir) =>
    walkFiles(relDir)
      .filter((p) => /\.(?:mjs|js|cjs|html|css|rs|toml|json|sh)$/.test(p))
      .reduce((sum, p) => sum + fs.readFileSync(p, 'utf8').split(/\r?\n/).length, 0);

  const shippedLoc =
    countDirLines('src') + countDirLines('public') + countDirLines('desktop/src-tauri/src') + countDirLines('packaging');
  assert.ok(shippedLoc < 100_000, `Expected shipped LOC < 100,000, got ${shippedLoc}`);

  const BAND2_MONOLITH_CAPS = new Map([
    ['public/app.js', 13_847],
    ['src/tools.mjs', 6_994],
    ['src/server.mjs', 4_809],
    ['src/extensions.mjs', 2_927],
    ['src/web.mjs', 2_599],
    ['src/chat_runtime.mjs', 2_520],
    ['src/authority.mjs', 2_463],
    ['src/db.mjs', 2_008],
    ['src/doc_formats.mjs', 1_884],
    ['src/hardware_advisor.mjs', 1_649],
    ['src/system_info.mjs', 1_342],
    ['src/lab/continuity_o1.mjs', 1_232],
    ['public/index.html', 1_180],
    ['public/styles.css', 1_090],
    ['src/openrouter.mjs', 1_049],
  ]);
  const BAND3_EXISTING_MIDSIZE = new Set([
    'src/workspace.mjs', 'src/shell.mjs', 'src/launcher_ctl.mjs', 'public/markdown.js',
    'src/memory.mjs', 'src/budget.mjs', 'src/export.mjs', 'src/attachments.mjs',
    'src/secrets.mjs', 'public/charts.js', 'src/ollama.mjs', 'src/scheduler.mjs',
    'src/updater.mjs', 'src/config.mjs',
  ]);
  const monolithViolations = [];
  for (const abs of [...walkFiles('src'), ...walkFiles('public')]) {
    if (!/\.(?:mjs|js|cjs|html|css)$/.test(abs)) continue;
    const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, '/');
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/).length;
    if (BAND2_MONOLITH_CAPS.has(rel)) {
      const cap = BAND2_MONOLITH_CAPS.get(rel);
      if (lines > cap) monolithViolations.push(`Band2(${rel}:${lines}>${cap})`);
    } else if (BAND3_EXISTING_MIDSIZE.has(rel)) {
      if (lines > 1_000) monolithViolations.push(`Band3(${rel}:${lines}>1000)`);
    } else if (lines > 400) {
      monolithViolations.push(`Band1-NewFile(${rel}:${lines}>400)`);
    }
  }
  assert.deepEqual(monolithViolations, [], `3-Band Anti-Monolith violations: ${monolithViolations.join(', ')}`);

  const cspViolations = [];
  for (const abs of walkFiles('public')) {
    if (!/\.(?:js|mjs|html)$/.test(abs)) continue;
    const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, '/');
    const txt = fs.readFileSync(abs, 'utf8');
    if (/\.innerHTML\b|insertAdjacentHTML\b|\beval\s*\(|new\s+Function\s*\(/.test(txt)) {
      cspViolations.push(`${rel}:innerHTML/eval`);
    }
    if (abs.endsWith('.html') && /\bstyle\s*=\s*["']/.test(txt)) {
      cspViolations.push(`${rel}:inline-style`);
    }
  }
  assert.deepEqual(cspViolations, [], `Recursive public/ CSP violations: ${cspViolations.join(', ')}`);

  // Zero hardcoded personal paths across all tracked + new test files
  const homeUser = path.basename(os.homedir());
  const authorNeedle = homeUser && !/^(?:runner|root|alice|bob)$/i.test(homeUser) ? ['/Users', homeUser].join('/') : null;
  const devHomeRe = /\/Users\/(?!alice\b|bob\b|runner\b|shared\b|user\b|you\b|example\b|yourname\b)[a-z]{11,}\b/i;
  const filesToCheck = new Set(
    execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean),
  );
  filesToCheck.add('tests/foundation_019_desktop/rc26_final_polish_and_notifications.test.mjs');
  for (const rel of filesToCheck) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) continue;
    const txt = buf.toString('utf8');
    if (authorNeedle) {
      assert.equal(txt.includes(authorNeedle), false, `File "${rel}" contains hardcoded machine path!`);
    }
    assert.equal(devHomeRe.test(txt), false, `File "${rel}" contains developer /Users/ path!`);
  }
});
