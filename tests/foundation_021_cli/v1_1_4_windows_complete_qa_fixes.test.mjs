import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { OllamaClient } from '../../src/ollama.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { GoblinDB } from '../../src/db.mjs';
import {
  collectSystemInfo,
  formatLocalIsoWithOffset,
  parseWindowsTimeZoneRegistryOutput,
} from '../../src/system_info.mjs';
import { ensureLocalOllamaRunning } from '../../src/hardware_advisor.mjs';
import { sanitizeFilename } from '../../src/attachments.mjs';
import { resolveApprovedHostDirectory, WorkspaceError } from '../../src/workspace.mjs';
import { inspectShellCommand } from '../../src/shell.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function createMinimalBrowserVmHarness({ baseUrl, sessionToken }) {
  const elements = new Map();
  const sseInstances = [];
  const storageBacking = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
      setItem: (k, v) => map.set(String(k), String(v)),
      removeItem: (k) => map.delete(String(k)),
      clear: () => map.clear(),
    };
  };

  const makeDomNode = (tagOrId = 'div', id = '') => {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const children = [];
    const node = {
      tagName: String(tagOrId || 'div').toUpperCase(),
      id,
      value: '',
      textContent: '',
      checked: false,
      disabled: false,
      hidden: false,
      open: false,
      href: '',
      src: '',
      title: '',
      type: '',
      placeholder: '',
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 600,
      dataset: {},
      style: new Proxy(
        { setProperty: () => {}, removeProperty: () => {}, getPropertyValue: () => '' },
        { set: () => true, get: (target, prop) => (prop in target ? target[prop] : '') },
      ),
      children,
      parentElement: null,
      parentNode: null,
      firstChild: null,
      lastElementChild: null,
      classList: {
        add: (...names) => names.forEach((n) => n && classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => {
          const next = force !== undefined ? Boolean(force) : !classes.has(n);
          if (next) classes.add(n);
          else classes.delete(n);
          return next;
        },
        contains: (n) => classes.has(n),
      },
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener: (type, fn) => {
        if (!listeners.has(type)) return;
        listeners.set(
          type,
          listeners.get(type).filter((f) => f !== fn),
        );
      },
      dispatchEvent: async (ev) => {
        const eventObj = {
          target: node,
          currentTarget: node,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
          ...ev,
        };
        for (const fn of listeners.get(ev.type) || []) {
          await fn(eventObj);
        }
        return eventObj;
      },
      appendChild: (child) => {
        if (child && typeof child === 'object') {
          child.parentElement = node;
          child.parentNode = node;
          children.push(child);
          node.firstChild = children[0] || null;
          node.lastElementChild = children[children.length - 1] || null;
        }
        return child;
      },
      append: (...nodes) => nodes.forEach((n) => node.appendChild(n)),
      prepend: (child) => node.appendChild(child),
      removeChild: (child) => {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        return child;
      },
      remove: () => {},
      replaceChildren: (...nodes) => {
        children.length = 0;
        nodes.forEach((n) => node.appendChild(n));
      },
      insertBefore: (child) => node.appendChild(child),
      setAttribute: (k, v) => {
        attrs.set(String(k), String(v));
        if (k === 'id') elements.set(String(v), node);
      },
      getAttribute: (k) => (attrs.has(String(k)) ? attrs.get(String(k)) : null),
      removeAttribute: (k) => attrs.delete(String(k)),
      hasAttribute: (k) => attrs.has(String(k)),
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
      matches: () => false,
      focus: () => {},
      blur: () => {},
      click: () => node.dispatchEvent({ type: 'click' }),
      select: () => {},
      scrollIntoView: () => {},
      scrollTo: () => {},
      showModal: () => {
        node.open = true;
      },
      show: () => {
        node.open = true;
      },
      close: () => {
        node.open = false;
      },
      showPopover: () => {},
      hidePopover: () => {},
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 200, bottom: 40, width: 200, height: 40 }),
      getContext: () => ({
        fillRect: () => {},
        clearRect: () => {},
        fillText: () => {},
        strokeRect: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        arc: () => {},
        arcTo: () => {},
        closePath: () => {},
        fill: () => {},
        stroke: () => {},
        save: () => {},
        restore: () => {},
        scale: () => {},
        measureText: () => ({ width: 42 }),
        createLinearGradient: () => ({ addColorStop: () => {} }),
      }),
    };
    return node;
  };

  const getEl = (id) => {
    const key = String(id);
    if (!elements.has(key)) elements.set(key, makeDomNode('div', key));
    return elements.get(key);
  };

  // Seed default values needed by settingsForm & secret controls
  getEl('secret-provider-select').value = 'openrouter_api_key';
  getEl('setting-search-adapter').value = 'exa';
  getEl('setting-default-provider').value = 'ollama';
  getEl('setting-temperature').value = '0.3';
  getEl('setting-max-tool-steps').value = '18';
  getEl('setting-theme').value = 'system';
  getEl('setting-think-mode').value = 'auto';

  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      sseInstances.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, payload) {
      const ev = { data: JSON.stringify(payload) };
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    close() {
      this.closed = true;
    }
  }

  const authedFetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input?.url || '';
    const fullUrl = rawUrl.startsWith('http://') || rawUrl.startsWith('https://') ? rawUrl : `${baseUrl}${rawUrl}`;
    const headers = { ...(init.headers || {}), ...(sessionToken ? { 'X-Goblin-Session': sessionToken } : {}) };
    return fetch(fullUrl, { ...init, headers });
  };

  const docEl = makeDomNode('html', 'doc-root');
  const bodyEl = makeDomNode('body', 'doc-body');
  const documentObj = {
    documentElement: docEl,
    body: bodyEl,
    head: makeDomNode('head', 'doc-head'),
    hidden: false,
    title: 'VOOL',
    hasFocus: () => true,
    getElementById: (id) => getEl(id),
    createElement: (tag) => makeDomNode(tag),
    createElementNS: (_ns, tag) => makeDomNode(tag),
    createTextNode: (txt) => ({ nodeType: 3, textContent: String(txt ?? '') }),
    createDocumentFragment: () => makeDomNode('fragment'),
    querySelector: (sel) => (sel?.startsWith('#') && !/[\s.[\]:>]/.test(sel.slice(1)) ? getEl(sel.slice(1)) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const locUrl = new URL(baseUrl);
  const windowObj = {
    location: {
      href: `${baseUrl}/`,
      origin: baseUrl,
      host: locUrl.host,
      hostname: locUrl.hostname,
      port: locUrl.port,
      pathname: '/',
      search: '',
      hash: '',
      reload: () => {},
      replace: () => {},
    },
    history: { replaceState: () => {}, pushState: () => {} },
    navigator: { language: 'en-US', languages: ['en-US'], clipboard: { writeText: async () => {} }, userAgent: 'Mozilla/5.0 Windows NT 10.0' },
    localStorage: storageBacking(),
    sessionStorage: storageBacking(),
    document: documentObj,
    fetch: authedFetch,
    EventSource: MockEventSource,
    AbortController,
    AbortSignal,
    TextDecoder,
    TextEncoder,
    URL,
    URLSearchParams,
    Blob,
    FormData,
    Headers,
    Request,
    Response,
    crypto: globalThis.crypto,
    performance: globalThis.performance,
    CSS: { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&') },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    focus: () => {},
    open: () => null,
    confirm: () => true,
    alert: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    console,
    __TAURI__: { core: { invoke: async () => null } },
  };
  windowObj.window = windowObj;
  windowObj.globalThis = windowObj;
  windowObj.self = windowObj;

  return { context: vm.createContext(windowObj), getEl, sseInstances, windowObj };
}

async function loadLiveFrontendAppInVm({ baseUrl, sessionToken }) {
  const helperModules = [
    '/markdown.js',
    '/charts.js',
    '/icons.js',
    '/vool_mind_pills.js',
    '/vool_recovery_card.js',
    '/vool_gift_ui.js',
    '/vool_local_gear.js',
    '/vool_update_notifier.js',
    '/vool_qr_and_resizers.js',
    '/vool_bug_report_ui.js',
    '/vool_anchor_ui.js',
    '/vool_custom_palette.js',
    '/vool_verified_catalog.js',
    '/vool_transcript_reconciler.js',
    '/vool_direct_providers.js',
    '/vool_migrate_ui.js',
    '/i18n.js',
  ];
  const { context, getEl, sseInstances, windowObj } = createMinimalBrowserVmHarness({ baseUrl, sessionToken });
  windowObj.__httpModules = {};

  for (const modPath of helperModules) {
    const modRes = await fetch(`${baseUrl}${modPath}`);
    assert.equal(modRes.status, 200, `Expected 200 serving ${modPath}`);
    const rawMod = await modRes.text();
    const exportedNames = [];
    const transformedMod = rawMod.replace(/^\s*export\s+(const|let|var|async\s+function|function)\s+([A-Za-z0-9_$]+)/gm, (_m, kw, name) => {
      exportedNames.push(name);
      return `${kw} ${name}`;
    });
    const wrapped = `(function(){\n${transformedMod}\nreturn { ${exportedNames.join(', ')} };\n})()`;
    windowObj.__httpModules[modPath] = vm.runInContext(wrapped, context, { filename: `public${modPath}` });
  }

  const appJsRes = await fetch(`${baseUrl}/app.js`);
  assert.equal(appJsRes.status, 200);
  const cspHeader = String(appJsRes.headers.get('content-security-policy') || '');
  assert.match(cspHeader, /script-src 'self'/);
  const rawAppJs = await appJsRes.text();
  const transformedAppJs = rawAppJs.replace(
    /^\s*import\s*\{([^}]+)\}\s*from\s*['"](\/[A-Za-z0-9_.-]+\.js)['"];?\s*$/gm,
    (_m, specList, modPath) => {
      const destructured = specList
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => s.replace(/\s+as\s+/g, ': '))
        .join(', ');
      return `const { ${destructured} } = globalThis.__httpModules['${modPath}'];`;
    },
  );

  vm.runInContext(
    `${transformedAppJs}\nthis.__qaTestHooks = { makeWorkspaceImageResolver, refreshModels, getState: () => state };`,
    context,
    { filename: 'public/app.js' },
  );

  return { context, getEl, sseInstances };
}

test('BUG-DESK-08 + OPT-MEM-01: OllamaClient.listModels wakes offline managed engine, and POST /api/ollama/unload enforces auth (401), active-turn guard (409), and keep_alive:0 unload (200)', async () => {
  const unloadCalls = [];
  let tagsOnline = false;
  let holdChatStreamResolve = null;
  let chatStreamEnteredResolve = null;
  const chatStreamEntered = new Promise((r) => {
    chatStreamEnteredResolve = r;
  });

  const mockSrv = http.createServer(async (req, res) => {
    if (!tagsOnline) {
      req.socket.destroy();
      return;
    }
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.19.0-test' }));
      return;
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            {
              name: 'qwen3.5:9b',
              model: 'qwen3.5:9b',
              size: 6_100_000_000,
              digest: 'sha256:abcdef0123456789',
              details: { family: 'qwen35', parameter_size: '9B', quantization_level: 'Q4_K_M' },
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools', 'thinking'],
          model_info: { 'qwen35.context_length': 32768 },
        }),
      );
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models:
            unloadCalls.length === 0
              ? [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 6_100_000_000, size_vram: 5_800_000_000 }]
              : [],
        }),
      );
      return;
    }
    if (req.url === '/api/chat' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Streaming...' }, done: false })}\n`);
      chatStreamEnteredResolve?.();
      await new Promise((r) => {
        holdChatStreamResolve = r;
      });
      res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: ' done.' }, done: true, done_reason: 'stop' })}\n`);
      return;
    }
    if (req.url === '/api/generate' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      unloadCalls.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, done: true, done_reason: 'unload' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const mockUrl = `http://127.0.0.1:${mockSrv.address().port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-win-qa-08-'));

  try {
    let wakeCount = 0;
    const client = new OllamaClient(mockUrl, { goblinManagedOllama: true });
    client.autoStartEngineFn = async () => {
      wakeCount += 1;
      tagsOnline = true;
      return mockUrl;
    };

    const models = await client.listModels();
    assert.equal(wakeCount, 1, 'listModels() must invoke autoStartEngineFn when offline');
    assert.equal(models.length, 1);
    assert.equal(models[0].name, 'qwen3.5:9b');
    assert.equal(models[0].context_length, 32768, 'Real context_length must load instead of 4096 fallback');

    const app = createGoblinServer({
      port: 0,
      requireSessionAuth: true,
      profileDir: path.join(tmp, 'profile'),
      workspaceBase: path.join(tmp, 'ws'),
      ollamaUrl: mockUrl,
      secretStore: new SecretStore({ mode: 'memory' }),
    });
    const started = await app.start();
    const authedHeaders = {
      'Content-Type': 'application/json',
      'X-Goblin-Session': started.sessionToken,
    };

    try {
      // Refusal 1: Unauthenticated request refused with 401
      const unauthUnload = await fetch(`${started.url}/api/ollama/unload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(unauthUnload.status, 401);

      // Refusal 2: Active local streaming turn blocks unload with 409 local_turn_active
      const chat = (
        await (
          await fetch(`${started.url}/api/chats`, {
            method: 'POST',
            headers: authedHeaders,
            body: JSON.stringify({ title: 'Active Local Turn Guard', provider: 'ollama', selected_model: 'qwen3.5:9b' }),
          })
        ).json()
      ).chat;
      const inFlightMsg = fetch(`${started.url}/api/chats/${chat.id}/messages`, {
        method: 'POST',
        headers: { ...authedHeaders, Accept: 'text/event-stream' },
        body: JSON.stringify({ text: 'Hold local stream open' }),
      });
      await chatStreamEntered;

      const busyUnload = await fetch(`${started.url}/api/ollama/unload`, {
        method: 'POST',
        headers: authedHeaders,
        body: '{}',
      });
      assert.equal(busyUnload.status, 409);
      const busyJson = await busyUnload.json();
      assert.equal(busyJson.error_code, 'local_turn_active');
      assert.equal(unloadCalls.length, 0, 'Must not unload model while local turn is active');

      holdChatStreamResolve?.();
      await (await inFlightMsg).text();

      // Happy path: Once local turn is idle, unload succeeds with keep_alive: 0
      const unloadRes = await fetch(`${started.url}/api/ollama/unload`, {
        method: 'POST',
        headers: authedHeaders,
        body: '{}',
      });
      assert.equal(unloadRes.status, 200);
      const unloadJson = await unloadRes.json();
      assert.equal(unloadJson.ok, true);
      assert.deepEqual(unloadJson.unloaded, ['qwen3.5:9b']);
      assert.equal(unloadCalls.length, 1);
      assert.equal(unloadCalls[0].model, 'qwen3.5:9b');
      assert.equal(unloadCalls[0].keep_alive, 0);
    } finally {
      holdChatStreamResolve?.();
      await app.stop();
    }
  } finally {
    await new Promise((resolve) => mockSrv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-DESK-10 + REV-26a: Windows TimeZoneInformation registry parser handles permanent UTC-07:00, positive offsets, malformed input, and GPU + OS build fields', async () => {
  const bcRegSample = [
    '',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\TimeZoneInformation',
    '    Bias    REG_DWORD    0x1a4',
    '    DaylightBias    REG_DWORD    0x0',
    '    StandardName    REG_SZ    @tzres.dll,-2132',
    '    TimeZoneKeyName    REG_SZ    British Columbia Standard Time',
    '    DynamicDaylightTimeDisabled    REG_DWORD    0x0',
    '    ActiveTimeBias    REG_DWORD    0x1a4',
    '',
  ].join('\r\n');

  const parsedBc = parseWindowsTimeZoneRegistryOutput(bcRegSample);
  assert.ok(parsedBc);
  assert.equal(parsedBc.windows_timezone_id, 'British Columbia Standard Time');
  assert.equal(parsedBc.timezone, 'America/Vancouver');
  assert.equal(parsedBc.offset_minutes, -420);
  assert.equal(parsedBc.timezone_short, 'UTC-7');

  const fixedUtc = new Date('2026-12-30T17:05:09.000Z');
  assert.equal(
    formatLocalIsoWithOffset(fixedUtc, { offsetMinutesOverride: parsedBc.offset_minutes }),
    '2026-12-30T10:05:09-07:00',
  );

  // Two's complement negative ActiveTimeBias (0xfffffed4 = -300 -> UTC+5)
  const plusFiveReg = [
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\TimeZoneInformation',
    '    TimeZoneKeyName    REG_SZ    Pakistan Standard Time',
    '    ActiveTimeBias    REG_DWORD    0xfffffed4',
  ].join('\r\n');
  const parsedPlusFive = parseWindowsTimeZoneRegistryOutput(plusFiveReg);
  assert.ok(parsedPlusFive);
  assert.equal(parsedPlusFive.offset_minutes, 300);
  assert.equal(parsedPlusFive.timezone_short, 'UTC+5');

  // Negative / malformed inputs return null safely
  assert.equal(parseWindowsTimeZoneRegistryOutput(''), null);
  assert.equal(parseWindowsTimeZoneRegistryOutput('ERROR: Access is denied.'), null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-win-qa-10-'));
  try {
    const info = await collectSystemInfo({
      scope: 'basic',
      config: { repoRoot: REPO_ROOT, profileDir: tmp, workspaceBase: tmp },
      ollama: null,
    });
    assert.equal(info.ok, true);
    assert.notEqual(info.time.timezone, 'unavailable');
    assert.ok(info.hardware.gpu && typeof info.hardware.gpu === 'object');
    assert.equal(typeof info.hardware.gpu.detected, 'boolean');
    assert.ok('model' in info.hardware.gpu && 'vram_gib' in info.hardware.gpu && 'backend' in info.hardware.gpu);
    assert.ok('os_version' in info.hardware && 'os_build' in info.hardware);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-DESK-11 + REV-32 + OBS-LOCAL-01: Live HTTP /app.js runtime executes Enter/submit key saves into SecretStore, SSE local_engine_ready refresh, and Windows backslash image resolution', async () => {
  let ollamaRefreshQueries = 0;
  const mockProvider = http.createServer((req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.19.0' }));
    }
    if (req.url === '/api/tags') {
      ollamaRefreshQueries += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 2048 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size_vram: 4096 }] }));
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'openai/gpt-5-mini', name: 'GPT-5 Mini', context_length: 128000 }] }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockProvider.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mockProvider.address().port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-win-qa-ui-'));

  const secretStore = new SecretStore({ mode: 'memory' });
  const app = createGoblinServer({
    port: 0,
    requireSessionAuth: true,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws'),
    ollamaUrl: mockBase,
    openRouterBaseUrl: `${mockBase}/v1`,
    secretStore,
  });
  const started = await app.start();

  try {
    // Boot the live HTTP-served frontend ES module graph in a minimal DOM VM connected to the real loopback server
    const { context, getEl, sseInstances } = await loadLiveFrontendAppInVm({
      baseUrl: started.url,
      sessionToken: started.sessionToken,
    });

    // Allow initial async boot requests (/api/settings, /api/chats, /api/models) to settle
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      if (context.__qaTestHooks.getState().activeChatId) break;
    }
    assert.ok(context.__qaTestHooks.getState().activeChatId, 'Real app.js boot must initialize activeChatId against server');

    // 1. BUG-DESK-11 Happy Path A: Pressing Enter inside #openrouter-key-input prevents form submit and saves key in SecretStore
    getEl('secret-provider-select').value = 'openrouter_api_key';
    getEl('openrouter-key-input').value = 'or-key-saved-via-enter-keydown';
    const enterEvent = await getEl('openrouter-key-input').dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(enterEvent.defaultPrevented, true, 'Enter inside #openrouter-key-input must call preventDefault()');
    for (
      let i = 0;
      i < 80 && (!secretStore.hasSecret('openrouter_api_key') || getEl('openrouter-key-input').value !== '');
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(secretStore.getSecret('openrouter_api_key'), 'or-key-saved-via-enter-keydown');
    assert.equal(getEl('openrouter-key-input').value, '', 'Saved API key input must clear after save');

    // 2. BUG-DESK-11 Edge/Refusal Case: Submitting #settings-form with empty/whitespace #openrouter-key-input must NOT erase existing saved key, while non-empty #search-key-input IS saved
    getEl('openrouter-key-input').value = '   ';
    getEl('setting-search-adapter').value = 'exa';
    getEl('search-key-input').value = 'exa-key-saved-on-settings-submit';
    const submitEvent = await getEl('settings-form').dispatchEvent({ type: 'submit' });
    assert.equal(submitEvent.defaultPrevented, true);
    for (
      let i = 0;
      i < 80 && (!secretStore.hasSecret('exa_api_key') || getEl('search-key-input').value !== '');
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(secretStore.getSecret('openrouter_api_key'), 'or-key-saved-via-enter-keydown', 'Whitespace input must not clobber existing key');
    assert.equal(secretStore.getSecret('exa_api_key'), 'exa-key-saved-on-settings-submit');
    assert.equal(app.db.getSettings().web_search_adapter, 'exa');

    // 3. OBS-LOCAL-01 & OPT-MEM-01 Live SSE Handling: local_engine_ready triggers /api/models refresh; local_models_unloaded clears runningModels
    assert.ok(sseInstances.length >= 1, 'app.js must open EventSource("/api/events")');
    const liveSse = sseInstances.at(-1);
    const beforeRefreshCount = ollamaRefreshQueries;
    liveSse.emit('local_engine_ready', { provider: 'ollama', url: mockBase });
    for (let i = 0; i < 30 && ollamaRefreshQueries === beforeRefreshCount; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(ollamaRefreshQueries > beforeRefreshCount, 'local_engine_ready SSE event must trigger refreshModels(true, "ollama")');
    assert.equal(context.__qaTestHooks.getState().runningModels.length, 1);

    liveSse.emit('local_models_unloaded', { unloaded: ['qwen3.5:9b'] });
    assert.deepEqual(Array.from(context.__qaTestHooks.getState().runningModels), []);

    // 4. REV-32: Live makeWorkspaceImageResolver handles Windows backslash & file:/// drive-letter paths and rejects outside drives
    const stateRef = context.__qaTestHooks.getState();
    stateRef.chats.push({ id: 'chat_win_img', workspace_root: 'C:\\Users\\alice\\Project Alpha\\' });
    const resolveImg = context.__qaTestHooks.makeWorkspaceImageResolver('chat_win_img', 't1');

    const rBackslash = resolveImg('C:\\Users\\alice\\Project Alpha\\charts\\revenue.png');
    assert.ok(rBackslash);
    assert.equal(rBackslash.relPath, 'charts/revenue.png');
    assert.equal(rBackslash.srcUrl, '/api/chats/chat_win_img/workspace-image?path=charts%2Frevenue.png&v=t1');

    const rFileUri = resolveImg('file:///c:/users/alice/project alpha/out.webp');
    assert.ok(rFileUri);
    assert.equal(rFileUri.relPath, 'out.webp');

    assert.equal(resolveImg('D:\\outside\\leak.png'), null, 'External Windows drive path must be rejected');
    assert.equal(resolveImg('C:\\Users\\alice\\Project Alpha\\..\\leak.png'), null, 'Parent traversal must be rejected');
  } finally {
    await app.stop();
    await new Promise((r) => mockProvider.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-DESK-06: Boot recovery populates disposition.lifecycle_history_note for interrupted waiting_approval & post-commit streaming turns (leaving 0-plan turns clean) and emits SSE : keepalive', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-win-qa-06-'));
  const dbPath = path.join(tmp, 'profile', 'goblin.sqlite');
  let db1 = null;
  let db2 = null;
  try {
    db1 = new GoblinDB(dbPath);
    const chat = db1.createChat({ title: 'Crash Recovery Note Test' });

    // Case A: waiting_approval turn after 1 committed plan -> interrupted_on_restart with receipt note
    const turnWait = db1.createTurn({
      chatId: chat.id,
      userText: 'Build part1.txt',
      provider: 'ollama',
      requestedModel: 'qwen3.5:9b',
    });
    db1.updateTurn(turnWait.id, { status: 'waiting_approval' });

    // Case B: streaming turn interrupted during post-approval synthesis after 1 committed plan -> server_restarted with receipt note
    const turnStreamCommitted = db1.createTurn({
      chatId: chat.id,
      userText: 'Build part2.txt',
      provider: 'ollama',
      requestedModel: 'qwen3.5:9b',
    });

    // Case C (Negative control): ordinary streaming turn with 0 plans -> server_restarted WITHOUT bogus committed-plan note
    const turnStreamClean = db1.createTurn({
      chatId: chat.id,
      userText: 'Plain chat question',
      provider: 'ollama',
      requestedModel: 'qwen3.5:9b',
    });

    const nowTs = new Date().toISOString();
    const futureTs = new Date(Date.now() + 300_000).toISOString();
    const insertPlanStmt = db1.db.prepare(
      `INSERT INTO operation_plans (
        id, owner_id, chat_id, turn_id, call_id, workspace_root, action,
        operands_json, expected_preimage_json, proposed_content_sha256,
        proposed_payload_json, preview_summary, requires_explicit_approval,
        supported_choices_json, plan_digest, lifecycle_generation,
        status, decision_at, committed_at, result_json, effect_id, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertPlanStmt.run(
      'plan_recover_1', 'local_owner', chat.id, turnWait.id, 'call_recover_1', path.join(tmp, 'ws'),
      'fs_write', JSON.stringify([{ relative_path: 'part1.txt' }]), '{}', null, JSON.stringify({ path: 'part1.txt' }),
      'Write part1.txt', 1, JSON.stringify(['allow_once', 'deny']), 'digest_1', 1,
      'committed', nowTs, nowTs, JSON.stringify({ ok: true }), 'eff_123', futureTs, nowTs,
    );
    insertPlanStmt.run(
      'plan_recover_2', 'local_owner', chat.id, turnStreamCommitted.id, 'call_recover_2', path.join(tmp, 'ws'),
      'fs_write', JSON.stringify([{ relative_path: 'part2.txt' }]), '{}', null, JSON.stringify({ path: 'part2.txt' }),
      'Write part2.txt', 1, JSON.stringify(['allow_once', 'deny']), 'digest_2', 1,
      'committed', nowTs, nowTs, JSON.stringify({ ok: true }), 'eff_456', futureTs, nowTs,
    );
    db1.close();
    db1 = null;

    db2 = new GoblinDB(dbPath);
    const recWait = db2.getTurn(turnWait.id);
    const recStreamCommitted = db2.getTurn(turnStreamCommitted.id);
    const recStreamClean = db2.getTurn(turnStreamClean.id);
    db2.close();
    db2 = null;

    assert.equal(recWait.status, 'failed');
    assert.equal(recWait.error_code, 'interrupted_on_restart');
    assert.match(
      String(recWait.disposition?.lifecycle_history_note || ''),
      /interrupted_on_restart.*Plan plan_recover_1 \(fs_write target="part1\.txt"\) status=committed effect_id=eff_123/i,
    );

    assert.equal(recStreamCommitted.status, 'failed');
    assert.equal(recStreamCommitted.error_code, 'server_restarted');
    assert.match(
      String(recStreamCommitted.disposition?.lifecycle_history_note || ''),
      /server_restarted.*Plan plan_recover_2 \(fs_write target="part2\.txt"\) status=committed effect_id=eff_456/i,
    );

    assert.equal(recStreamClean.status, 'failed');
    assert.equal(recStreamClean.error_code, 'server_restarted');
    assert.equal(recStreamClean.disposition, null, 'Plain 0-plan streaming turn must not receive a synthetic plan receipt');

    // Verify approval SSE endpoint flushes immediate `: keepalive` comment frame
    let chatCallIdx = 0;
    const mockOllama = http.createServer((req, res) => {
      if (req.url === '/api/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ version: '0.19.0' }));
      }
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 1000, details: { context_length: 32768 } }],
          }),
        );
      }
      if (req.url === '/api/show') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
      }
      if (req.url === '/api/chat') {
        chatCallIdx += 1;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (chatCallIdx === 1) {
          res.write(
            `${JSON.stringify({
              model: 'qwen3.5:9b',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'tc_1',
                    function: {
                      name: 'fs_write',
                      arguments: { path: 'keepalive.txt', content: 'hi', require_approval: true },
                    },
                  },
                ],
              },
              done: false,
            })}\n`,
          );
          res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' })}\n`);
          return;
        }
        res.end(
          `${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Denied cleanly.' }, done: true, done_reason: 'stop' })}\n`,
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
    const app = createGoblinServer({
      port: 0,
      requireSessionAuth: true,
      profileDir: path.join(tmp, 'srv-profile'),
      workspaceBase: path.join(tmp, 'srv-ws'),
      ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
      secretStore: new SecretStore({ mode: 'memory' }),
    });
    const started = await app.start();
    try {
      const headers = {
        'Content-Type': 'application/json',
        'X-Goblin-Session': started.sessionToken,
      };
      const c2 = (
        await (
          await fetch(`${started.url}/api/chats`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ title: 'SSE Keepalive', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
          })
        ).json()
      ).chat;
      const msgRes = await fetch(`${started.url}/api/chats/${c2.id}/messages`, {
        method: 'POST',
        headers: { ...headers, Accept: 'text/event-stream' },
        body: JSON.stringify({ text: 'Write keepalive.txt with explicit approval.' }),
      });
      await msgRes.text();
      const chatDetail = await (await fetch(`${started.url}/api/chats/${c2.id}`, { headers })).json();
      const pendingPlan = (chatDetail.pending_plans || [])[0];
      assert.ok(pendingPlan?.id, 'Expected pending approval plan');

      const decideRes = await fetch(`${started.url}/api/chats/${c2.id}/approvals/${pendingPlan.id}`, {
        method: 'POST',
        headers: { ...headers, Accept: 'text/event-stream' },
        body: JSON.stringify({ decision: 'deny' }),
      });
      assert.equal(decideRes.status, 200);
      const sseText = await decideRes.text();
      assert.match(sseText, /:\s*keepalive\n\n/, 'SSE approval response must emit : keepalive heartbeat');
    } finally {
      await app.stop();
      await new Promise((r) => mockOllama.close(r));
    }
  } finally {
    try { db1?.close(); } catch {}
    try { db2?.close(); } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('REV-01 + REV-14c: Installed Windows Ollama timeout never re-downloads 1.69 GiB archive; OOM retry steps down and honors AbortSignal', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-win-qa-rev01-'));
  try {
    const engineDir = path.join(tmp, 'engines', 'ollama');
    fs.mkdirSync(engineDir, { recursive: true });
    const fakeBin = path.join(engineDir, 'ollama.exe');
    fs.writeFileSync(fakeBin, 'stub', 'utf8');

    let archiveDownloadAttempted = false;
    const deadOllama = new OllamaClient('http://127.0.0.1:1');
    await assert.rejects(
      () =>
        ensureLocalOllamaRunning({
          ollama: deadOllama,
          config: { profileDir: tmp, ollamaUrl: 'http://127.0.0.1:1' },
          platform: 'win32',
          fsRootsOverride: { winPaths: [fakeBin] },
          installedStartupTimeoutMs: 120,
          fetchImpl: async () => {
            archiveDownloadAttempted = true;
            throw new Error('Unexpected WAN archive download');
          },
        }),
      /already installed, but :11434 did not respond/i,
    );
    assert.equal(archiveDownloadAttempted, false, 'Installed engine timeout must NOT fall through into archive re-download');

    // REV-14c (AbortSignal during OOM retry alongside V1.0-18 [8192, 4096] step-down)
    const attemptedCtx = [];
    let abortOnRetry = false;
    const ctl = new AbortController();
    const oomSrv = http.createServer(async (req, res) => {
      if (req.url === '/api/chat') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const numCtx = body?.options?.num_ctx;
        attemptedCtx.push(numCtx);
        if (numCtx > 8192) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'llama runner process has terminated: out of memory' }));
          return;
        }
        if (abortOnRetry) {
          ctl.abort();
          setTimeout(() => {
            try {
              res.destroy();
            } catch {}
          }, 10);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.end(
          `${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Recovered at 8k!' }, done: true, done_reason: 'stop' })}\n`,
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise((r) => oomSrv.listen(0, '127.0.0.1', r));
    try {
      const oomClient = new OllamaClient(`http://127.0.0.1:${oomSrv.address().port}`);
      const okRes = await oomClient.streamChat({
        model: 'qwen3.5:9b',
        messages: [{ role: 'user', content: 'hi' }],
        options: { num_ctx: 24576 },
      });
      assert.equal(Boolean(okRes.aborted), false);
      assert.equal(okRes.contentText, 'Recovered at 8k!');
      assert.deepEqual(attemptedCtx, [24576, 8192], 'OOM fallback must step down [24576, 8192] per V1.0-18');

      attemptedCtx.length = 0;
      abortOnRetry = true;
      const oomClient2 = new OllamaClient(`http://127.0.0.1:${oomSrv.address().port}`);
      const abortedRes = await oomClient2.streamChat({
        model: 'qwen3.5:9b',
        messages: [{ role: 'user', content: 'hi' }],
        options: { num_ctx: 24576 },
        signal: ctl.signal,
      });
      assert.equal(abortedRes.aborted, true, 'User cancellation during OOM step-down must return { aborted: true }');
    } finally {
      await new Promise((r) => oomSrv.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('REV-08b + REV-12b + REV-15 + REV-16: NTFS ADS attachment sanitization, OneDrive Known Folder fallback + sensitive-path refusals, Windows ~\\ shell detection, and root goblin.cmd launcher', () => {
  // REV-08b
  assert.equal(sanitizeFilename('invoice.pdf:Zone.Identifier').includes(':'), false);
  assert.equal(sanitizeFilename('CON.txt'), '_CON.txt');
  assert.equal(sanitizeFilename('lpt1'), '_lpt1');
  assert.equal(sanitizeFilename('report.txt. . '), 'report.txt');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-win-qa-paths-'));
  try {
    // REV-15 Happy path: OneDrive Known Folder Redirection fallback when %USERPROFILE%\Desktop is absent
    const fakeHome = path.join(tmp, 'Users', 'alice');
    const oneDriveDir = path.join(fakeHome, 'OneDrive');
    const oneDriveDesktop = path.join(oneDriveDir, 'Desktop');
    const fakeProfile = path.join(tmp, 'vool-profile');
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(oneDriveDesktop, { recursive: true });
    fs.mkdirSync(fakeProfile, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    const resolvedOd = resolveApprovedHostDirectory('~/Desktop', {
      platform: 'win32',
      env: { USERPROFILE: fakeHome, OneDrive: oneDriveDir },
    });
    assert.equal(
      fs.realpathSync.native(resolvedOd.canonical_path),
      fs.realpathSync.native(oneDriveDesktop),
    );

    // REV-15 Refusal cases: UNC shares and VOOL profile directories remain strictly blocked
    assert.throws(
      () => resolveApprovedHostDirectory('\\\\fileserver\\share\\docs', { platform: 'win32' }),
      (err) => err instanceof WorkspaceError && err.code === 'blocked_sensitive_path',
    );
    assert.throws(
      () => resolveApprovedHostDirectory(fakeProfile, { profileDir: fakeProfile, platform: 'win32' }),
      (err) => err instanceof WorkspaceError && err.code === 'blocked_sensitive_path',
    );

    // REV-16: Windows backslash `~\` and `$HOME\` outside-workspace detection (vs inside-workspace negative control)
    const planTildeBackslash = inspectShellCommand({
      command: 'Get-Content ~\\notes.txt',
      workspaceRoot: wsDir,
      requestedScope: 'host_unconfined',
    });
    assert.equal(planTildeBackslash.warnings.includes('References path outside workspace root'), true);

    const planHomeBackslash = inspectShellCommand({
      command: 'Get-Content $HOME\\notes.txt',
      workspaceRoot: wsDir,
      requestedScope: 'host_unconfined',
    });
    assert.equal(planHomeBackslash.warnings.includes('References path outside workspace root'), true);

    const planInsideWs = inspectShellCommand({
      command: 'Get-Content .\\local.txt',
      workspaceRoot: wsDir,
      requestedScope: 'host_unconfined',
    });
    assert.equal(planInsideWs.warnings.includes('References path outside workspace root'), false);

    // REV-12b: Root goblin.cmd + packaging/windows/goblin.ps1 execute real CLI subprocess with windowsHide: true
    const rootCmd = path.join(REPO_ROOT, 'goblin.cmd');
    assert.equal(fs.existsSync(rootCmd), true);
    if (process.platform === 'win32') {
      const nodeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-node-shim-'));
      try {
        const nodeExePath = path.join(nodeBinDir, 'node.exe');
        if (path.basename(process.execPath).toLowerCase() !== 'node.exe') {
          fs.copyFileSync(process.execPath, nodeExePath);
        }
        const envWithNode = {
          ...process.env,
          PATH: `${path.dirname(process.execPath)};${nodeBinDir};${process.env.PATH || ''}`,
        };
        const cmdRun = spawnSync(
          'cmd.exe',
          ['/d', '/c', 'goblin.cmd', 'paths', '--portable'],
          { cwd: REPO_ROOT, env: envWithNode, encoding: 'utf8', timeout: 15_000, windowsHide: true },
        );
        assert.equal(cmdRun.status, 0, cmdRun.stderr || cmdRun.stdout);
        const parsedPaths = JSON.parse(cmdRun.stdout);
        assert.equal(
          fs.realpathSync.native(parsedPaths.repo_root).toLowerCase(),
          fs.realpathSync.native(REPO_ROOT).toLowerCase(),
        );
      } finally {
        fs.rmSync(nodeBinDir, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Opening the bare URL without a session explains how to sign in instead of blaming the model server; a lost session does too', async () => {
  const mockProvider = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '0.19.0-test', models: [] }));
  });
  await new Promise((r) => mockProvider.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-signed-out-ui-'));
  const app = createGoblinServer({
    port: 0,
    requireSessionAuth: true,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws'),
    ollamaUrl: `http://127.0.0.1:${mockProvider.address().port}`,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const started = await app.start();
  const textOf = (node) => [node.textContent, ...(node.children || []).map(textOf)].join(' ');
  const waitFor = async (check) => {
    for (let i = 0; i < 80 && !check(); i += 1) await new Promise((r) => setTimeout(r, 25));
  };

  try {
    const signedOut = await loadLiveFrontendAppInVm({ baseUrl: started.url, sessionToken: null });
    const banner = () => textOf(signedOut.getEl('status-banner'));
    await waitFor(() => banner().trim());
    assert.match(banner(), /not signed in to VOOL.*\?boot=/);
    assert.doesNotMatch(banner(), /Failed to query local server/);
    assert.equal(signedOut.getEl('status-banner').classList.contains('is-tone-warn'), true);

    // The gate itself stays closed.
    assert.equal((await fetch(`${started.url}/api/models`)).status, 401);

    // A page that was signed in and then loses its session gets the same message.
    const live = await loadLiveFrontendAppInVm({ baseUrl: started.url, sessionToken: started.sessionToken });
    await waitFor(() => live.context.__qaTestHooks.getState().activeChatId);
    assert.doesNotMatch(textOf(live.getEl('status-banner')), /not signed in/);
    live.context.fetch = (url, init) => fetch(`${started.url}${url}`, init);
    await live.context.__qaTestHooks.refreshModels(true, 'ollama');
    const liveBanner = live.getEl('status-banner');
    assert.match(textOf(liveBanner), /not signed in to VOOL/);
  } finally {
    await app.stop();
    await new Promise((r) => mockProvider.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
