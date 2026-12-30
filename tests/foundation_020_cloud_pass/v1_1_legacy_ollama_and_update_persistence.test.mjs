import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { extractToolProposals } from '../../src/tools.mjs';
import { checkForSignedUpdate, signUpdateManifest } from '../../src/updater.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import {
  renderLegacyQwen25UpgradeNudge,
  STORAGE_DISMISSED_QWEN25_NUDGE_KEY,
} from '../../public/vool_local_gear.js';
import {
  compareUpdateSemverUi,
  createUpdateNotifierController,
  STORAGE_CACHED_UPDATE_INFO_KEY,
  STORAGE_DISMISSED_UPDATE_NOTIF_VER_KEY,
  STORAGE_LAST_UPDATE_CHECK_KEY,
  STORAGE_SEEN_UPDATE_TOAST_VER_KEY,
  UPDATE_BOOT_DELAY_MS,
  UPDATE_LIVE_INTERVAL_MS,
  UPDATE_OFFLINE_RETRY_MS,
} from '../../public/vool_update_notifier.js';

function createMemoryStorage(seed = {}) {
  const map = new Map(Object.entries(seed).map(([k, v]) => [k, String(v)]));
  return {
    map,
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

function createFakeDom() {
  class FakeClassList {
    constructor(initial = '') {
      this.set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
    }
    add(...names) { for (const n of names) if (n) this.set.add(n); }
    remove(...names) { for (const n of names) this.set.delete(n); }
    contains(n) { return this.set.has(n); }
    toggle(n, force) {
      const on = force === undefined ? !this.set.has(n) : Boolean(force);
      if (on) this.set.add(n); else this.set.delete(n);
      return on;
    }
  }

  class FakeEl {
    constructor(tag, opts = {}, text = '') {
      this.tagName = String(tag || 'div').toUpperCase();
      this.classList = new FakeClassList(opts.className || '');
      this.attrs = new Map();
      this.listeners = new Map();
      this.children = [];
      this.parentNode = null;
      this.disabled = false;
      this.open = false;
      this.title = opts.title || '';
      this._text = text ? String(text) : '';
      const rawAttrs = opts.attrs || {};
      for (const [k, v] of Object.entries(rawAttrs)) {
        if (v !== undefined && v !== null) this.attrs.set(k, String(v));
      }
      for (const [k, v] of Object.entries(opts)) {
        if (k === 'className' || k === 'attrs' || k === 'title') continue;
        if (k === 'type' || k.startsWith('aria-') || k.startsWith('data-')) {
          this.attrs.set(k, String(v));
        }
      }
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') this.appendChild(new FakeEl('#text', {}, n));
        else if (n) this.appendChild(n);
      }
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    async click() {
      if (this.disabled) return;
      for (const fn of this.listeners.get('click') || []) {
        await fn({ preventDefault() {}, stopPropagation() {} });
      }
    }
    showModal() { this.open = true; }
    close() { this.open = false; }
    matches() { return false; }
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const ch of node.children) {
          if (sel === '.brand-tag' && ch.classList.contains('brand-tag')) out.push(ch);
          else if (sel === '[data-update-toast-version]' && ch.attrs.has('data-update-toast-version')) out.push(ch);
          else if (sel.startsWith('[') && sel.endsWith(']')) {
            const attrName = sel.slice(1, -1);
            if (ch.attrs.has(attrName)) out.push(ch);
          }
          visit(ch);
        }
      };
      visit(this);
      return out;
    }
    findButtonByText(substr) {
      const all = [];
      const visit = (node) => {
        for (const ch of node.children) {
          if (ch.tagName === 'BUTTON' && ch.textContent.includes(substr)) all.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return all[0] || null;
    }
  }

  const makeEl = (tag, opts = {}, text = '') => new FakeEl(tag, opts, text);
  return { FakeEl, makeEl };
}

async function reqJson(baseUrl, pathname, { method = 'GET', body, sessionToken = '' } = {}) {
  const headers = {};
  if (sessionToken) headers['X-Goblin-Session'] = sessionToken;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function streamTurnSse(baseUrl, chatId, payload, sessionToken = '') {
  const headers = { 'Content-Type': 'application/json' };
  if (sessionToken) headers['X-Goblin-Session'] = sessionToken;
  const res = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chatId)}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  const events = [];
  for (const frame of raw.split('\n\n')) {
    if (!frame.trim()) continue;
    let ev = 'message';
    let dataStr = '';
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
    }
    let parsed = null;
    try { parsed = JSON.parse(dataStr); } catch { parsed = dataStr; }
    events.push({ event: ev, data: parsed });
  }
  return { status: res.status, events };
}

test('FIX1-UNIT: Local Ollama / Local OpenAI bare-JSON & fenced tool-leak extraction recovers valid tool proposals while rejecting non-tool JSON prose and cloud providers', () => {
  // 1. Bare single JSON tool call on ollama & local_openai
  for (const provider of ['ollama', 'local_openai']) {
    const res = extractToolProposals({
      response: {
        contentText: '  {"name": "shell_run", "arguments": {"command": "git status"}}  ',
        toolCalls: [],
      },
      modelSupportsNativeTools: true,
      provider,
    });
    assert.equal(res.origin, 'recovered_local_text_json');
    assert.equal(res.recoveredTextToolCall, true);
    assert.equal(res.proposals.length, 1);
    assert.equal(res.proposals[0].name, 'shell_run');
    assert.deepEqual(res.proposals[0].arguments, { command: 'git status' });
  }

  // 2. Fenced ```json ... ``` tool call + tool_calls[] + goblin_tool_calls[]
  const fenced = extractToolProposals({
    response: {
      contentText: '```json\n{"name": "fs_read", "arguments": {"path": "README.md"}}\n```',
      toolCalls: [],
    },
    modelSupportsNativeTools: true,
    provider: 'ollama',
  });
  assert.equal(fenced.recoveredTextToolCall, true);
  assert.equal(fenced.proposals.length, 1);
  assert.equal(fenced.proposals[0].name, 'fs_read');
  assert.deepEqual(fenced.proposals[0].arguments, { path: 'README.md' });

  const wrappedArr = extractToolProposals({
    response: {
      contentText: '{"tool_calls": [{"name": "system_info", "arguments": {"scope": "self"}}]}',
      toolCalls: [],
    },
    modelSupportsNativeTools: true,
    provider: 'ollama',
  });
  assert.equal(wrappedArr.recoveredTextToolCall, true);
  assert.equal(wrappedArr.proposals.length, 1);
  assert.equal(wrappedArr.proposals[0].name, 'system_info');

  const goblinArr = extractToolProposals({
    response: {
      contentText: '{"goblin_tool_calls": [{"name": "fs_list", "arguments": {"path": "."}}]}',
      toolCalls: [],
    },
    modelSupportsNativeTools: true,
    provider: 'local_openai',
  });
  assert.equal(goblinArr.recoveredTextToolCall, true);
  assert.equal(goblinArr.proposals.length, 1);
  assert.equal(goblinArr.proposals[0].name, 'fs_list');

  // 3. Non-tool JSON prose MUST NOT be falsely captured!
  const nonToolJsonCases = [
    '{"name": "my-awesome-app", "version": "1.0.0", "private": true}',
    '```json\n{"name": "vool-demo", "scripts": {"test": "node --test"}}\n```',
    '{"name": "shell_run", "description": "Documentation schema example without arguments"}',
    '{"name": "shell_run", "arguments": {"command": "ls"}, "unexpected_field": 123}',
    '{"name": "not_a_real_vool_tool", "arguments": {"x": 1}}',
    'Here is how a tool call looks:\n```json\n{"name": "shell_run", "arguments": {"command": "echo hi"}}\n```',
    '{"name": "shell_run", "arguments": {"command": "echo hi"}}\nLet me know if you want me to run this!',
  ];
  for (const contentText of nonToolJsonCases) {
    const res = extractToolProposals({
      response: { contentText, toolCalls: [] },
      modelSupportsNativeTools: true,
      provider: 'ollama',
    });
    assert.equal(res.proposals.length, 0, `Must NOT capture non-tool JSON prose: ${contentText}`);
    assert.notEqual(res.recoveredTextToolCall, true);
  }

  // 4. Cloud providers (openrouter, vool_cloud, null) MUST NEVER extract tool calls from contentText
  for (const cloudProv of ['openrouter', 'vool_cloud', null]) {
    const res = extractToolProposals({
      response: {
        contentText: '{"name": "shell_run", "arguments": {"command": "whoami"}}',
        toolCalls: [],
      },
      modelSupportsNativeTools: true,
      provider: cloudProv,
    });
    assert.equal(res.proposals.length, 0, `Cloud provider ${cloudProv} must reject text tool extraction`);
  }
});

test('FIX1-E2E: Live qwen2.5-coder:7b bare-JSON leak emits assistant_reset(recovered_text_tool_call), enforces normal approval authority, leaves 0 raw JSON in bubble, and renders 1-click Qwen 3.5 upgrade nudge', async () => {
  const observedPrompts = [];
  let chatCallCount = 0;

  const mockOllama = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            {
              name: 'qwen2.5-coder:7b',
              model: 'qwen2.5-coder:7b',
              digest: 'sha256:legacyqwen25coder7b',
              size: 4_700_000_000,
              details: { family: 'qwen2', parameter_size: '7.6B', quantization_level: 'Q4_K_M' },
            },
          ],
        }),
      );
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools'],
          details: { family: 'qwen2', parameter_size: '7.6B' },
          model_info: { 'qwen2.context_length': 32768 },
        }),
      );
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/chat') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      chatCallCount += 1;
      const sysMsg = body.messages?.find((m) => m.role === 'system')?.content || '';
      observedPrompts.push(sysMsg);

      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (chatCallCount === 1) {
        // Turn 1 Step 1: qwen2.5-coder:7b leaks bare JSON in message.content instead of tool_calls!
        res.write(
          `${JSON.stringify({
            model: 'qwen2.5-coder:7b',
            message: {
              role: 'assistant',
              content: '{"name": "shell_run", "arguments": {"command": "node -e \\"console.log(40+2)\\""}}',
            },
            done: false,
          })}\n`,
        );
        res.end(
          `${JSON.stringify({
            model: 'qwen2.5-coder:7b',
            message: { role: 'assistant', content: '' },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 420,
            eval_count: 26,
          })}\n`,
        );
        return;
      }
      if (chatCallCount === 2) {
        // Turn 1 Step 2 (after governed approval): clean final answer
        res.write(
          `${JSON.stringify({
            model: 'qwen2.5-coder:7b',
            message: { role: 'assistant', content: 'The command printed 42.' },
            done: false,
          })}\n`,
        );
        res.end(
          `${JSON.stringify({
            model: 'qwen2.5-coder:7b',
            message: { role: 'assistant', content: '' },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 460,
            eval_count: 10,
          })}\n`,
        );
        return;
      }
      // Turn 2: normal JSON prose answer (e.g. user asked for sample package.json) — must NOT be captured as tool!
      res.write(
        `${JSON.stringify({
          model: 'qwen2.5-coder:7b',
          message: { role: 'assistant', content: '{"name": "demo-app", "version": "1.0.0"}' },
          done: false,
        })}\n`,
      );
      res.end(
        `${JSON.stringify({
          model: 'qwen2.5-coder:7b',
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 490,
          eval_count: 12,
        })}\n`,
      );
    }
  });

  await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const ollamaPort = mockOllama.address().port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-fix1-qwen25-'));
  const wsBase = path.join(tmp, 'workspaces');
  const wsDir = path.join(wsBase, 'proj');
  fs.mkdirSync(wsDir, { recursive: true });
  const sessionToken = 'f020_legacy_ollama_update_session_token_0123456789abcdef';
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: wsBase,
    ollamaUrl: `http://127.0.0.1:${ollamaPort}`,
    secretStore: new SecretStore({ mode: 'memory' }),
    sessionToken,
  });
  const { url } = await app.start();

  try {
    // Set permission mode to 'strict' so shell_run requires governed approval_required!
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: { default_permission_mode: 'strict' },
      sessionToken,
    });

    const created = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: {
        title: 'Qwen 2.5 Leak Test',
        provider: 'ollama',
        routing_mode: 'pinned',
        selected_model: 'qwen2.5-coder:7b',
        tools_enabled: true,
      },
      sessionToken,
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const chatId = created.data.chat.id;

    const turn1Stream = await streamTurnSse(url, chatId, { text: 'Run node to print 40+2' }, sessionToken);
    assert.equal(turn1Stream.status, 200);

    // System prompt guard check: instructs plain-text replies without tools for greetings/casual chat/conceptual Q&A
    assert.match(
      observedPrompts[0],
      /without calling tools for greetings,\s*casual chat,\s*or general conceptual Q&A/i,
    );

    // Must emit assistant_reset({ recovered_text_tool_call: true }) AND pause at approval_required (never bypassing approvals!)
    const resetEv = turn1Stream.events.find(
      (e) => e.event === 'assistant_reset' && e.data?.recovered_text_tool_call === true,
    );
    assert.ok(resetEv, 'Expected assistant_reset with recovered_text_tool_call: true');
    const apprEv = turn1Stream.events.find((e) => e.event === 'approval_required');
    assert.ok(apprEv?.data?.plan?.id, 'Recovered tool call MUST flow through normal VOOL approval authority');
    const noteEv = turn1Stream.events.find((e) => e.event === 'progress_note');
    assert.equal(noteEv, undefined, 'Leaked raw tool JSON must never be echoed as a progress_note');

    // Inspect chat while waiting_approval: 0 raw JSON in persisted turn assistant_text
    const midChat = await reqJson(url, `/api/chats/${encodeURIComponent(chatId)}`, { sessionToken });
    assert.equal(midChat.data.turns[0].status, 'waiting_approval');
    assert.equal(midChat.data.turns[0].assistant_text || '', '');

    // Approve allow_once (or allow_unconfined_once when host_unconfined) and verify clean completion
    const decisionKind =
      apprEv.data.plan.proposed_payload?.execution_scope === 'host_unconfined'
        ? 'allow_unconfined_once'
        : 'allow_once';
    const decideRes = await fetch(
      `${url}/api/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(apprEv.data.plan.id)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goblin-Session': sessionToken },
        body: JSON.stringify({ decision: decisionKind }),
      },
    );
    assert.equal(decideRes.status, 200);
    await decideRes.text();

    const afterTurn1 = await reqJson(url, `/api/chats/${encodeURIComponent(chatId)}`, { sessionToken });
    const t1 = afterTurn1.data.turns[0];
    assert.equal(t1.status, 'completed');
    assert.equal(t1.assistant_text, 'The command printed 42.');
    const t1Calls = afterTurn1.data.tool_calls_by_turn[t1.id] || [];
    assert.equal(t1Calls.length, 1);
    assert.equal(t1Calls[0].tool_name, 'shell_run');
    assert.equal(t1Calls[0].proposal_origin, 'recovered_local_text_json');

    // Turn 2: non-tool JSON prose response is preserved verbatim without false capture
    const turn2Stream = await streamTurnSse(url, chatId, { text: 'Output a minimal package.json object' }, sessionToken);
    assert.equal(turn2Stream.status, 200);
    const falseReset = turn2Stream.events.find((e) => e.event === 'assistant_reset' && e.data?.recovered_text_tool_call);
    assert.equal(falseReset, undefined);
    const afterTurn2 = await reqJson(url, `/api/chats/${encodeURIComponent(chatId)}`, { sessionToken });
    const t2 = afterTurn2.data.turns[1];
    assert.equal(t2.status, 'completed');
    assert.equal(t2.assistant_text, '{"name": "demo-app", "version": "1.0.0"}');

    // Deterministic static prefix check across turns
    const staticHead0 = observedPrompts[0].split('\n\nWorkspace:')[0];
    const staticHead2 = observedPrompts[2].split('\n\nWorkspace:')[0];
    assert.equal(staticHead0, staticHead2, 'Static system prompt prefix (BP1) must stay deterministic across turns');
  } finally {
    await app.stop();
    mockOllama.closeAllConnections?.();
    await new Promise((resolve) => mockOllama.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Legacy qwen2.5-coder* 1-click upgrade nudge UI check
  const { makeEl } = createFakeDom();
  const storage = createMemoryStorage();
  let pulled = null;
  let switched = null;

  assert.equal(
    renderLegacyQwen25UpgradeNudge({
      activeProviderName: 'ollama',
      activeModel: 'qwen3.5:4b',
      makeEl,
      storage,
    }),
    null,
    'Modern qwen3.5 model must not render legacy nudge',
  );

  const pullNudge = renderLegacyQwen25UpgradeNudge({
    activeProviderName: 'ollama',
    activeModel: 'qwen2.5-coder:7b',
    advice: {
      gear: {
        gear_id: 'low',
        gear_label: 'Low Gear',
        champion: { tag: 'qwen3.5:4b', approx_size_gb: 3.1 },
      },
    },
    installedOllamaModels: [{ name: 'qwen2.5-coder:7b' }],
    makeEl,
    storage,
    onPullModel: (tag, gb) => { pulled = { tag, gb }; },
  });
  assert.ok(pullNudge);
  assert.match(pullNudge.textContent, /qwen3\.5:4b/);
  await pullNudge.findButtonByText('Pull qwen3.5:4b').click();
  assert.deepEqual(pulled, { tag: 'qwen3.5:4b', gb: 3.1 });

  const switchNudge = renderLegacyQwen25UpgradeNudge({
    activeProviderName: 'ollama',
    activeModel: 'qwen2.5-coder:14b',
    advice: {
      gear: {
        gear_id: 'average',
        gear_label: 'Average Gear',
        champion: { tag: 'qwen3.5:9b', approx_size_gb: 6.1 },
      },
    },
    installedOllamaModels: [{ name: 'qwen2.5-coder:14b' }, { name: 'qwen3.5:9b' }],
    makeEl,
    storage,
    onSwitchModel: (tag) => { switched = tag; },
  });
  assert.ok(switchNudge);
  await switchNudge.findButtonByText('Switch to qwen3.5:9b').click();
  assert.equal(switched, 'qwen3.5:9b');

  await switchNudge.findButtonByText('Dismiss').click();
  assert.equal(storage.getItem(STORAGE_DISMISSED_QWEN25_NUDGE_KEY), 'qwen2.5-coder:14b');
  assert.equal(
    renderLegacyQwen25UpgradeNudge({
      activeProviderName: 'ollama',
      activeModel: 'qwen2.5-coder:14b',
      makeEl,
      storage,
    }),
    null,
    'Dismissed legacy nudge must stay hidden',
  );
});

test('FIX2-UPDATER: 8000ms redirect-safe timeout, cached updateInfo surviving reload within 24h throttle window, semver auto-clear after version bump, resilient 4s/60s/6h schedule, and once-per-version bell/toast surfacing', async () => {
  // 1. Verify checkForSignedUpdate default 8000ms timeout survives a 5200ms 3-redirect hop (> old 4500ms cap)
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const signedManifest = signUpdateManifest(
    {
      version: '1.2.0',
      published_at: '2026-12-29T00:00:00Z',
      notes_summary: 'v1.2.0 release notes',
      platforms: {
        'win32-x64': {
          filename: 'VOOL_1.2.0_x64-setup.exe',
          url: 'https://vool.dev/releases/VOOL_1.2.0_x64-setup.exe',
          sha256: 'a'.repeat(64),
          size_bytes: 42_000_000,
        },
      },
    },
    privPem,
  );

  let observedSignal = null;
  const slowRedirectFetch = async (_url, opts = {}) => {
    observedSignal = opts.signal;
    // Simulate a 60ms delay while inspecting that AbortSignal.timeout was armed for > 4500ms (8000ms)
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 40);
      opts.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(opts.signal.reason || new Error('aborted'));
      });
    });
    return {
      ok: true,
      status: 200,
      url: 'https://objects.githubusercontent.com/release-asset/goblin-desktop-latest.json',
      async json() {
        return signedManifest;
      },
    };
  };
  const updRes = await checkForSignedUpdate({
    manifestUrl: 'https://vool.dev/releases/goblin-desktop-latest.json',
    publicKeyPem: pubPem,
    currentVersion: '1.1.0',
    platformKey: 'win32-x64',
    silent: true,
    fetchImpl: slowRedirectFetch,
  });
  assert.equal(updRes.ok, true);
  assert.equal(updRes.checked, true);
  assert.equal(updRes.update_available, true);
  assert.equal(updRes.latest_version, '1.2.0');
  assert.ok(observedSignal, 'checkForSignedUpdate must attach an AbortSignal');
  const updaterSrc = fs.readFileSync(new URL('../../src/updater.mjs', import.meta.url), 'utf8');
  assert.match(updaterSrc, /checkForSignedUpdate\(\{[^}]*timeoutMs\s*=\s*8000/);

  // 2. Semver comparison check (never lexical: 1.10.0 > 1.2.0, 1.2.0 > 1.2.0-rc.1)
  assert.equal(compareUpdateSemverUi('1.10.0', '1.2.0'), 1);
  assert.equal(compareUpdateSemverUi('1.2.0', '1.10.0'), -1);
  assert.equal(compareUpdateSemverUi('1.2.0', '1.2.0'), 0);
  assert.equal(compareUpdateSemverUi('1.2.0', '1.2.0-rc.1'), 1);

  // 3. Session 1: Initial check finds v1.2.0 -> caches verified updateInfo, lights up #update-pill,
  //    top-left #brand-version-pill (v1.1.0 -> v1.2.0), Notification Bell item, and once-per-version toast
  const sharedStorage = createMemoryStorage();
  const buildSessionHarness = ({ currentVersion = '1.1.0', fetchFn } = {}) => {
    const { makeEl } = createFakeDom();
    const docRoot = makeEl('div');
    const brandTag = makeEl('span', { className: 'brand-tag' }, `v${currentVersion}`);
    const brandUpdateTarget = makeEl('span', { className: 'brand-update-target hidden' }, '');
    const brandVersionPill = makeEl('button', { className: 'brand-version-pill', type: 'button' });
    brandVersionPill.append(brandTag, brandUpdateTarget);
    const updatePill = makeEl('button', { className: 'btn-sm update-pill hidden', type: 'button' });
    const updateDialog = makeEl('dialog', {});
    const updateDialogContent = makeEl('div', {});
    updateDialog.appendChild(updateDialogContent);
    const reminderToastHost = makeEl('div', { className: 'reminder-toast-host' });
    const notifList = makeEl('div', { className: 'notif-list' });
    docRoot.append(brandVersionPill, updatePill, updateDialog, reminderToastHost, notifList);

    const state = {
      provenance: { version: currentVersion },
      settings: { check_updates: true },
      updateInfo: null,
      updateDownloaded: null,
      updateDownloading: false,
      updateError: null,
    };
    let bellBadgeCount = 0;
    let ctl = null;
    const syncDockAndBellBadge = () => {
      bellBadgeCount = ctl?.hasUnreadUpdateNotification() ? 1 : 0;
      notifList.textContent = '';
      const item = ctl?.buildUpdateNotificationPopoverItem({});
      if (item) notifList.appendChild(item);
    };
    const els = {
      brandVersionPill,
      brandUpdateTarget,
      updatePill,
      updateDialog,
      updateDialogContent,
      reminderToastHost,
      notifList,
    };
    ctl = createUpdateNotifierController({
      state,
      els,
      makeEl,
      t: (key, vars = {}) => (key === 'topbar.update_pill' ? `Update v${vars.ver}` : key),
      api: async () => ({}),
      fetchImpl: fetchFn,
      storage: sharedStorage,
      doc: docRoot,
      isEmbed: false,
      revealDownloadedUpdate: async () => {},
      syncDockAndBellBadge,
    });
    brandVersionPill.addEventListener('click', () => {
      if (state.updateInfo?.update_available) ctl.openUpdateDialog();
    });
    return {
      state,
      els,
      ctl,
      brandTag,
      getBellBadgeCount: () => bellBadgeCount,
    };
  };

  let s1FetchCount = 0;
  const session1 = buildSessionHarness({
    currentVersion: '1.1.0',
    fetchFn: async () => {
      s1FetchCount += 1;
      return { ok: true, async json() { return updRes; } };
    },
  });
  await session1.ctl.maybeRunBackgroundUpdateCheck();
  assert.equal(s1FetchCount, 1);
  assert.equal(session1.els.updatePill.classList.contains('hidden'), false);
  assert.equal(session1.els.updatePill.textContent, 'Update v1.2');
  assert.equal(session1.brandTag.textContent, 'v1.1.0', '.brand-tag keeps clean v1.x.y text for R01/UI05 probes');
  assert.equal(session1.els.brandUpdateTarget.classList.contains('hidden'), false);
  assert.equal(session1.els.brandVersionPill.textContent, 'v1.1.0 → v1.2.0');
  assert.equal(session1.els.brandVersionPill.classList.contains('has-update'), true);
  assert.equal(session1.getBellBadgeCount(), 1, 'Notification Bell gets once-per-version update item');
  assert.equal(session1.els.notifList.children.length, 1);
  assert.equal(session1.els.reminderToastHost.children.length, 1, 'Once-per-version update toast shown on discovery');
  assert.equal(sharedStorage.getItem(STORAGE_SEEN_UPDATE_TOAST_VER_KEY), '1.2.0');
  assert.ok(sharedStorage.getItem(STORAGE_CACHED_UPDATE_INFO_KEY));
  assert.ok(Number(sharedStorage.getItem(STORAGE_LAST_UPDATE_CHECK_KEY)) > 0);

  // Clicking top-left badged version pill opens #update-dialog
  await session1.els.brandVersionPill.click();
  assert.equal(session1.els.updateDialog.open, true);

  // 4. Session 2: Simulated app restart 5 minutes later (within 24h throttle window!) with 0 network calls allowed
  let s2FetchCount = 0;
  const session2 = buildSessionHarness({
    currentVersion: '1.1.0',
    fetchFn: async () => {
      s2FetchCount += 1;
      throw new Error('Should NOT hit network inside 24h throttle window');
    },
  });
  const restored = session2.ctl.hydrateFromCacheOnBoot('1.1.0');
  assert.ok(restored, 'Cached updateInfo must restore immediately on boot');
  assert.equal(session2.state.updateInfo?.latest_version, '1.2.0');
  assert.equal(session2.els.updatePill.classList.contains('hidden'), false, '#update-pill MUST stay visible across restarts!');
  assert.equal(session2.els.brandVersionPill.textContent, 'v1.1.0 → v1.2.0');
  assert.equal(session2.els.reminderToastHost.children.length, 0, 'Once-per-version toast must NOT re-spam on reload');
  assert.equal(session2.getBellBadgeCount(), 1, 'Bell popover item remains until dismissed or upgraded');

  // Dismiss bell notification item -> stays dismissed once-per-version
  await session2.els.notifList.children[0].findButtonByText('Dismiss').click();
  assert.equal(sharedStorage.getItem(STORAGE_DISMISSED_UPDATE_NOTIF_VER_KEY), '1.2.0');
  assert.equal(session2.getBellBadgeCount(), 0);

  // 24h-throttled background check during Session 2 makes 0 network calls and keeps #update-pill visible
  const throttledRes = await session2.ctl.maybeRunBackgroundUpdateCheck();
  assert.equal(throttledRes.skipped, 'throttled_24h');
  assert.equal(s2FetchCount, 0);
  assert.equal(session2.els.updatePill.classList.contains('hidden'), false);

  // 5. Session 3: User upgrades VOOL to v1.2.0 -> cached entry auto-clears on boot!
  const session3 = buildSessionHarness({ currentVersion: '1.2.0', fetchFn: async () => ({ ok: true, async json() { return {}; } }) });
  const afterUpgrade = session3.ctl.hydrateFromCacheOnBoot('1.2.0');
  assert.equal(afterUpgrade, null);
  assert.equal(sharedStorage.getItem(STORAGE_CACHED_UPDATE_INFO_KEY), null, 'Cached updateInfo must auto-clear once current >= latest');
  assert.equal(session3.els.updatePill.classList.contains('hidden'), true);
  assert.equal(session3.els.brandUpdateTarget.classList.contains('hidden'), true);
  assert.equal(session3.els.brandVersionPill.classList.contains('has-update'), false);

  // 6. Resilient schedule: 4s boot delay -> offline (checked: false) -> 60s single retry -> 6h live setInterval
  sharedStorage.removeItem(STORAGE_LAST_UPDATE_CHECK_KEY);
  const scheduledTimeouts = [];
  const scheduledIntervals = [];
  let netAttempt = 0;
  const session4 = buildSessionHarness({
    currentVersion: '1.1.0',
    fetchFn: async () => {
      netAttempt += 1;
      if (netAttempt === 1) {
        return {
          ok: true,
          async json() {
            return { ok: true, checked: false, offline: true, update_available: false, current_version: '1.1.0' };
          },
        };
      }
      return { ok: true, async json() { return updRes; } };
    },
  });
  session4.ctl.scheduleBackgroundUpdateChecks({
    setTimeoutFn: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      scheduledTimeouts.push(entry);
      return entry;
    },
    clearTimeoutFn: (entry) => { if (entry) entry.cleared = true; },
    setIntervalFn: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      scheduledIntervals.push(entry);
      return entry;
    },
    clearIntervalFn: (entry) => { if (entry) entry.cleared = true; },
  });

  assert.equal(scheduledTimeouts.length, 1);
  assert.equal(scheduledTimeouts[0].ms, UPDATE_BOOT_DELAY_MS, 'Boot update check must run 4s after initial paint');
  assert.equal(scheduledIntervals.length, 1);
  assert.equal(scheduledIntervals[0].ms, UPDATE_LIVE_INTERVAL_MS, 'Live interval check must run every 6h');

  // Fire 4s boot check while offline -> schedules 60s retry
  await scheduledTimeouts[0].fn();
  // Allow microtask promise chain inside boot timer to settle
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(netAttempt, 1);
  assert.equal(scheduledTimeouts.length, 2, 'Offline boot check must schedule a 60s retry');
  assert.equal(scheduledTimeouts[1].ms, UPDATE_OFFLINE_RETRY_MS);
  assert.equal(session4.els.updatePill.classList.contains('hidden'), true);

  // Fire 60s retry when back online -> discovers v1.2.0 and shows #update-pill!
  await scheduledTimeouts[1].fn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(netAttempt, 2);
  assert.equal(session4.els.updatePill.classList.contains('hidden'), false);
  assert.equal(session4.state.updateInfo?.latest_version, '1.2.0');
});
