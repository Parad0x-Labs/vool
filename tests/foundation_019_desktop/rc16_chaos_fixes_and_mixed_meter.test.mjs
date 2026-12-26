import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { validateMemoryWriteSet } from '../../src/memory.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : null };
}

function sendOllamaNdjson(res, { content = 'local ok', toolCalls = null, model = 'qwen3.5:9b' } = {}) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  const msg = { role: 'assistant', content };
  if (toolCalls) {
    msg.tool_calls = toolCalls.map((tc, idx) => ({
      id: tc.id || `loc_tc_${idx + 1}`,
      function: { name: tc.name, arguments: tc.arguments || {} },
    }));
  }
  res.end(
    `${JSON.stringify({
      model,
      message: msg,
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 640,
      eval_count: 48,
    })}\n`,
  );
}

function sendOpenAiSse(res, { content = 'cloud ok', toolCalls = null, model = 'anthropic/claude-haiku-5.5' } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const delta = {};
  if (content) delta.content = content;
  if (toolCalls) {
    delta.tool_calls = toolCalls.map((tc, idx) => ({
      index: idx,
      id: tc.id || `cld_tc_${idx + 1}`,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
    }));
  }
  res.write(`data: ${JSON.stringify({ id: 'cmpl', model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      id: 'cmpl',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 1800, completion_tokens: 95, prompt_tokens_details: { cached_tokens: 900 }, cost: 0.0012 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

test('F019-23.1: Tauri macOS Info.plist (NSAppleEventsUsageDescription + Calendar/Reminders/Contacts) and Entitlements.plist (automation.apple-events + Node V8 JIT) wired in tauri.conf.json', () => {
  const tauriDir = path.join(REPO_ROOT, 'desktop', 'src-tauri');
  const tauriConf = JSON.parse(fs.readFileSync(path.join(tauriDir, 'tauri.conf.json'), 'utf8'));
  assert.equal(tauriConf.version, '1.0.7');
  assert.equal(tauriConf.bundle?.macOS?.signingIdentity, '-');
  assert.equal(tauriConf.bundle?.macOS?.infoPlist, 'Info.plist');
  assert.equal(tauriConf.bundle?.macOS?.entitlements, 'Entitlements.plist');

  const infoPlistPath = path.join(tauriDir, 'Info.plist');
  const entitlementsPath = path.join(tauriDir, 'Entitlements.plist');
  assert.ok(fs.existsSync(infoPlistPath), 'desktop/src-tauri/Info.plist must exist');
  assert.ok(fs.existsSync(entitlementsPath), 'desktop/src-tauri/Entitlements.plist must exist');

  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/plutil')) {
    execFileSync('/usr/bin/plutil', ['-lint', infoPlistPath], { stdio: 'pipe' });
    execFileSync('/usr/bin/plutil', ['-lint', entitlementsPath], { stdio: 'pipe' });
  }

  const infoTxt = fs.readFileSync(infoPlistPath, 'utf8');
  for (const key of [
    'NSAppleEventsUsageDescription',
    'NSCalendarsFullAccessUsageDescription',
    'NSRemindersFullAccessUsageDescription',
    'NSContactsUsageDescription',
  ]) {
    assert.ok(infoTxt.includes(`<key>${key}</key>`), `Info.plist missing ${key}`);
  }

  const entTxt = fs.readFileSync(entitlementsPath, 'utf8');
  for (const key of [
    'com.apple.security.automation.apple-events',
    'com.apple.security.cs.allow-jit',
    'com.apple.security.cs.allow-unsigned-executable-memory',
    'com.apple.security.cs.disable-library-validation',
  ]) {
    assert.ok(entTxt.includes(`<key>${key}</key>\n  <true/>`) || entTxt.includes(`<key>${key}</key>`), `Entitlements.plist missing ${key}`);
  }
});

test('F019-23.2: Cloud exclude_all same_chat_active_keys (0 cross-chat leak), replaces_key atomic overwrite, natural negation mind-changes, and mid-chat Local->Cloud wire sentinel note', async () => {
  // 1. Direct unit check on natural contradiction / mind-change negation phrasing
  const mindChangePrompt = 'scratch the oat milk, update my memory so my drink is ONLY double black americano';
  const checkA = validateMemoryWriteSet(
    [
      {
        key: 'drink_preference',
        replaces_key: 'coffee_preference',
        value: 'Double black americano — not oat flat whites',
        source_quote: 'so my drink is ONLY double black americano',
      },
    ],
    mindChangePrompt,
  );
  assert.equal(checkA.ok, true, JSON.stringify(checkA.errors));
  assert.equal(checkA.validated[0].replaces_key, 'coffee_preference');

  const checkB = validateMemoryWriteSet(
    [
      {
        key: 'coffee_preference',
        value: 'Only double black americano (zero milk)',
        source_quote: 'so my drink is ONLY double black americano',
      },
    ],
    mindChangePrompt,
  );
  assert.equal(checkB.ok, true, JSON.stringify(checkB.errors));

  // 2. End-to-end Cloud exclude_all same-chat key visibility + zero cross-chat leak + replaces_key + Local->Cloud hot-swap wire note
  const cloudBodies = [];
  let ollamaHandler = null;
  let cloudHandler = null;

  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:rc16loc', size: 2048 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    if (ollamaHandler) return ollamaHandler(req, res, bodyStr);
    return sendOllamaNdjson(res);
  });

  const mockCloud = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [{ id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5', context_length: 200000, supported_parameters: ['tools'] }],
        }),
      );
    }
    cloudBodies.push(bodyStr);
    if (cloudHandler) return cloudHandler(req, res, bodyStr, cloudBodies.length);
    return sendOpenAiSse(res);
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const cloudUrl = await listenEphemeral(mockCloud);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc16-mem-'));
  const secrets = new SecretStore({ mode: 'memory' });
  secrets.setSecret('openrouter_api_key', 'sk-or-rc16-mock-key-000000000000');

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    openRouterBaseUrl: cloudUrl,
    secretStore: secrets,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
  });
  const { url } = await app.start();
  try {
    // Seed a cross-chat local memory in Chat Other so we prove 0 cross-chat key/value leak!
    const otherChat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;
    app.continuity.rememberWithPolicy({
      ownerId: app.config.ownerId,
      chatId: otherChat.id,
      turnId: 'turn_other_seed',
      currentUserText: 'Remember my codename is BalticOtter99',
      entries: [{ key: 'secret_other_chat_codename', value: 'BalticOtter99', source_quote: 'my codename is BalticOtter99' }],
      settings: app.db.getSettings(),
    });

    // Cloud Chat 1 (exclude_all default): Turn 1 saves coffee_preference = "oat flat whites"
    const cloudChat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5', tools_enabled: true }),
      })
    ).data.chat;

    let step = 0;
    cloudHandler = (req, res) => {
      step += 1;
      if (step === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [
            {
              id: 'c_rem_1',
              name: 'memory_remember',
              arguments: {
                entries: [{ key: 'coffee_preference', value: 'oat flat whites', source_quote: 'I drink oat flat whites' }],
              },
            },
          ],
        });
      }
      return sendOpenAiSse(res, { content: 'Saved coffee preference.' });
    };
    await (await fetch(`${url}/api/chats/${cloudChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Remember I drink oat flat whites' }),
    })).text();

    // Turn 2 in SAME Cloud Chat: calls memory_recall under exclude_all -> sees same_chat_active_keys: ['coffee_preference']
    // (ZERO cross-chat key 'secret_other_chat_codename'!) and atomically replaces coffee_preference -> drink_preference!
    let recallToolPayloadOnWire = null;
    step = 0;
    cloudHandler = (req, res, bodyStr) => {
      step += 1;
      const parsed = JSON.parse(bodyStr);
      if (step === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [{ id: 'c_rec_2', name: 'memory_recall', arguments: { list_all: true } }],
        });
      }
      if (step === 2) {
        const toolMsg = parsed.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c_rec_2');
        recallToolPayloadOnWire = JSON.parse(toolMsg.content);
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [
            {
              id: 'c_rem_2',
              name: 'memory_remember',
              arguments: {
                entries: [
                  {
                    key: 'drink_preference',
                    replaces_key: 'coffee_preference',
                    value: 'Double black americano — not oat flat whites',
                    source_quote: 'so my drink is ONLY double black americano',
                  },
                ],
              },
            },
          ],
        });
      }
      return sendOpenAiSse(res, { content: 'Updated drink preference cleanly.' });
    };

    await (await fetch(`${url}/api/chats/${cloudChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: mindChangePrompt }),
    })).text();

    assert.ok(recallToolPayloadOnWire, 'Cloud model must receive memory_recall tool result on wire');
    assert.deepEqual(recallToolPayloadOnWire.entries, []);
    assert.deepEqual(recallToolPayloadOnWire.same_chat_active_keys, ['coffee_preference']);
    assert.equal(JSON.stringify(recallToolPayloadOnWire).includes('secret_other_chat_codename'), false, 'Zero cross-chat key leak');
    assert.equal(JSON.stringify(recallToolPayloadOnWire).includes('oat flat whites'), false, 'Zero value leak on exclude_all recall');
    assert.match(recallToolPayloadOnWire.note, /same_chat_active_keys/);

    const activeNow = app.memory.listActive(app.config.ownerId);
    assert.equal(activeNow.some((m) => m.key === 'coffee_preference'), false, 'replaces_key must atomically forget superseded coffee_preference');
    const newDrink = activeNow.find((m) => m.key === 'drink_preference');
    assert.ok(newDrink, 'drink_preference must be active');
    assert.match(newDrink.value, /Double black americano/);

    // 3. Mid-chat Local -> Cloud hot-swap: Turn 1 on Local recalls BalticOtter99 -> Turn 2 hot-swaps to Cloud ->
    //    scrubbed historical memory_recall observation MUST carry the non-fabricated sentinel note!
    let locStep = 0;
    ollamaHandler = (req, res) => {
      locStep += 1;
      if (locStep === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: 'loc_recall_1', name: 'memory_recall', arguments: { query: 'codename' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Your codename is BalticOtter99.' });
    };
    await (await fetch(`${url}/api/chats/${otherChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'What is my codename?' }),
    })).text();

    await reqJson(url, `/api/chats/${otherChat.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5' }),
    });

    let hotSwapWire = null;
    cloudHandler = (req, res, bodyStr) => {
      hotSwapWire = JSON.parse(bodyStr);
      return sendOpenAiSse(res, { content: 'Continuing cleanly without apologizing for Turn 1.' });
    };
    await (await fetch(`${url}/api/chats/${otherChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Thanks, now help me draft an outline.' }),
    })).text();

    assert.ok(hotSwapWire);
    const scrubbedRecallMsg = hotSwapWire.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'loc_recall_1');
    assert.ok(scrubbedRecallMsg, 'Historical local memory_recall tool message must stay paired');
    const scrubbedContent = JSON.parse(scrubbedRecallMsg.content);
    assert.deepEqual(scrubbedContent.entries, []);
    assert.match(scrubbedContent.note, /That earlier local turn DID observe real local entries/);
    assert.match(scrubbedContent.note, /do NOT treat earlier local-turn answers as fabricated/);
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    await closeServer(mockCloud);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-23.3: Mixed-model usage/cost accounting (pure-local, pure-cloud, mixed), zero undefined renderMessages/showToast calls, and persistent cloud_memory_prompt_dismissed', async () => {
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.equal(/\brenderMessages\s*\(/.test(appJs), false, 'public/app.js must contain 0 undefined renderMessages() calls');
  assert.equal(/\bshowToast\s*\(/.test(appJs), false, 'public/app.js must contain 0 undefined showToast() calls');

  // Extract computeTurnUsageStats, computeTurnCloudStats, isMixedModelChatTurns, and renderCloudChatMeter from public/app.js
  const startIdx = appJs.indexOf('function computeTurnUsageStats(turn)');
  const nextFnIdx = appJs.indexOf('\nfunction ', appJs.indexOf('function renderCloudChatMeter()', startIdx) + 10);
  assert.ok(startIdx > 0 && nextFnIdx > startIdx, 'Could not locate computeTurnUsageStats..renderCloudChatMeter slice in public/app.js');
  const meterCode = appJs.slice(startIdx, nextFnIdx);

  const i18nJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'i18n.js'), 'utf8');
  const fmtStart = i18nJs.indexOf('function formatUsdMeter(');
  const fmtEnd = i18nJs.indexOf('\n}', fmtStart) + 2;
  const formatUsdMeterCode = i18nJs.slice(fmtStart, fmtEnd);

  const makeFakeEl = (tag, attrs = {}, text = '') => {
    const el = {
      tag,
      className: attrs.className || '',
      title: '',
      children: [],
      _text: text || '',
      classList: {
        _set: new Set((attrs.className || '').split(/\s+/).filter(Boolean)),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      get textContent() {
        return this._text + this.children.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        this._text = String(v || '');
        this.children = [];
      },
    };
    return el;
  };

  const cloudChatMeterEl = makeFakeEl('div');
  const ctx = {
    state: {
      activeProvider: 'ollama',
      turns: [],
      providerModels: {
        openrouter: [
          { name: 'anthropic/claude-haiku-5.5', is_free: false, pricing_prompt_per_1m: 0.1, pricing_completion_per_1m: 0.5 },
          { name: 'openai/gpt-5-mini', is_free: false, pricing_prompt_per_1m: 0.25, pricing_completion_per_1m: 2.0 },
        ],
      },
    },
    els: { cloudChatMeter: cloudChatMeterEl },
    activeProvider: () => ctx.state.activeProvider,
    makeEl: makeFakeEl,
    formatTokCompact: (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n)),
  };
  vm.createContext(ctx);
  vm.runInContext(`${formatUsdMeterCode}\n${meterCode}`, ctx);

  // Case A: Pure Local chat (2 local turns)
  ctx.state.activeProvider = 'ollama';
  ctx.state.turns = [
    { id: 't1', status: 'completed', provider: 'ollama', reported_model: 'qwen3.5:9b', metrics: { prompt_eval_count: 20000, prompt_eval_cached_count: 16000, eval_count: 800 } },
    { id: 't2', status: 'completed', provider: 'ollama', reported_model: 'qwen3.5:9b', metrics: { prompt_eval_count: 30000, prompt_eval_cached_count: 27000, eval_count: 1200 } },
  ];
  assert.equal(ctx.isMixedModelChatTurns(), false);
  ctx.renderCloudChatMeter();
  assert.equal(cloudChatMeterEl.classList.contains('hidden'), false);
  assert.match(cloudChatMeterEl.textContent, /Chat \(2\): 50\.0K in \(86% cached\) · 2\.0K out· Local \(\$0\.00\)/);

  // Case B: Mixed Local + Multiple Cloud models (2 local qwen3.5:9b + 1 claude-haiku-5.5 + 1 gpt-5-mini)
  ctx.state.turns.push(
    { id: 't3', status: 'completed', provider: 'openrouter', reported_model: 'anthropic/claude-haiku-5.5', metrics: { prompt_eval_count: 20000, prompt_eval_cached_count: 4000, eval_count: 1000, provider_cost_usd: 0.0021 } },
    { id: 't4', status: 'completed', provider: 'openrouter', reported_model: 'openai/gpt-5-mini', metrics: { prompt_eval_count: 18400, prompt_eval_cached_count: 9200, eval_count: 500, provider_cost_usd: 0.003 } },
  );
  assert.equal(ctx.isMixedModelChatTurns(), true);
  assert.equal(ctx.computeTurnUsageStats(ctx.state.turns[0]).shortModel, 'qwen3.5:9b');
  assert.equal(ctx.computeTurnUsageStats(ctx.state.turns[2]).shortModel, 'claude-haiku-5.5');
  assert.equal(ctx.computeTurnUsageStats(ctx.state.turns[3]).shortModel, 'gpt-5-mini');
  ctx.renderCloudChatMeter();
  assert.match(cloudChatMeterEl.textContent, /Chat \(4 · 2 cloud, 2 local\): 88\.4K in \(64% cached\) · 3\.5K out· Chat total: \$0\.0051/);
  assert.match(cloudChatMeterEl.title, /Per-model breakdown:/);
  assert.match(cloudChatMeterEl.title, /claude-haiku-5\.5 \(1\)/);
  assert.match(cloudChatMeterEl.title, /gpt-5-mini \(1\)/);
  assert.match(cloudChatMeterEl.title, /qwen3\.5:9b \(2\).*Local \(\$0\.00\)/);

  // Case C: Persistent cloud_memory_prompt_dismissed setting + automatic reset when cloud_memory_policy changes
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc16-set-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore: new SecretStore({ mode: 'memory' }),
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
  });
  const { url } = await app.start();
  try {
    const s0 = (await reqJson(url, '/api/settings')).data.settings;
    assert.equal(s0.cloud_memory_prompt_dismissed, false);

    const s1 = (
      await reqJson(url, '/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({ cloud_memory_prompt_dismissed: true }),
      })
    ).data.settings;
    assert.equal(s1.cloud_memory_prompt_dismissed, true);

    // Changing cloud_memory_policy resets cloud_memory_prompt_dismissed back to false
    const s2 = (
      await reqJson(url, '/api/continuity/cloud-consent', {
        method: 'POST',
        body: JSON.stringify({ action: 'grant', ttl_ms: 3600_000 }),
      })
    ).data.settings;
    assert.equal(s2.cloud_memory_policy, 'ordinary_only');
    assert.equal(s2.cloud_memory_prompt_dismissed, false);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-23.4: REST ergonomics — POST /api/chats/:id/stop alias, DELETE /api/security/action-pin, and 400 use_workspace_bind_endpoint on raw workspace_root', async () => {
  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:rc16rest', size: 1024 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    return sendOllamaNdjson(res, {
      content: '',
      toolCalls: [{ id: 'tc_wait_stop', name: 'shell_run', arguments: { command: 'touch pause.txt', scope: 'host_unconfined' } }],
    });
  });
  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc16-rest-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    // 1. Passing raw workspace_root or workspace_dir to POST /api/chats or PATCH /api/chats/:id -> 400 use_workspace_bind_endpoint
    const badCreateRoot = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'Bad WS', workspace_root: '/tmp' }),
    });
    assert.equal(badCreateRoot.status, 400);
    assert.equal(badCreateRoot.data.error_code, 'use_workspace_bind_endpoint');

    const badCreateDir = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'Bad WS Dir', workspace_dir: '/tmp' }),
    });
    assert.equal(badCreateDir.status, 400);
    assert.equal(badCreateDir.data.error_code, 'use_workspace_bind_endpoint');

    const chat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'Good Chat', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;

    const badPatchRoot = await reqJson(url, `/api/chats/${chat.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ workspace_root: '/tmp' }),
    });
    assert.equal(badPatchRoot.status, 400);
    assert.equal(badPatchRoot.data.error_code, 'use_workspace_bind_endpoint');

    // 2. POST /api/chats/:id/stop cancels waiting_approval / active turn identically to /cancel
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Run shell command and pause' }),
    })).text();
    const snapPaused = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(snapPaused.turns[0].status, 'waiting_approval');

    const stopRes = await reqJson(url, `/api/chats/${chat.id}/stop`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'stopped_via_alias' }),
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.data.cancelled, true);
    const snapStopped = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(snapStopped.turns[0].status, 'cancelled');

    // 3. DELETE /api/security/action-pin verifies current_pin or X-Action-Pin
    const setPin = await reqJson(url, '/api/security/action-pin', {
      method: 'POST',
      body: JSON.stringify({ pin: '482910' }),
    });
    assert.equal(setPin.status, 200);
    assert.equal(setPin.data.action_pin_configured, true);

    const wrongDel = await reqJson(url, '/api/security/action-pin', {
      method: 'DELETE',
      body: JSON.stringify({ current_pin: '111111' }),
    });
    assert.equal(wrongDel.status, 403);
    assert.equal(wrongDel.data.error_code, 'invalid_action_pin');

    const headerDel = await reqJson(url, '/api/security/action-pin', {
      method: 'DELETE',
      headers: { 'X-Action-Pin': '482910' },
      body: '{}',
    });
    assert.equal(headerDel.status, 200);
    assert.equal(headerDel.data.ok, true);
    assert.equal(headerDel.data.action_pin_configured, false);
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
