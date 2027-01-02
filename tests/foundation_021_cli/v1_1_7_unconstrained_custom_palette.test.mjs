import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { buildCompactToolSchemas } from '../../src/tools.mjs';
import {
  computeContrastRatio,
  deriveCustomThemeCssTokens as deriveBackendTokens,
  normalizeCustomColorValue,
  pickAccessibleInk,
} from '../../src/tools/appearance_palette.mjs';
import {
  CUSTOM_THEME_CSS_VARS,
  applyCustomPaletteToDocument,
  clearCustomThemeTokens,
  deriveCustomThemeCssTokens as deriveFrontendTokens,
  resolveEffectiveThemeMode,
} from '../../public/vool_custom_palette.js';

function makeTempDirs(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vool-${prefix}-`));
  return { root, profileDir: path.join(root, 'profile'), workspaceBase: path.join(root, 'workspace') };
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const r = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  return { status: r.status, data: await r.json() };
}

async function postChatMessageSse(baseUrl, chatId, text) {
  const r = await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const raw = await r.text();
  const events = [];
  for (const block of raw.split('\n\n')) {
    let ev = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (data) {
      try { events.push({ event: ev, data: JSON.parse(data) }); } catch {}
    }
  }
  return { status: r.status, events };
}

function createFakeDocRoot() {
  const map = new Map();
  return {
    dataset: {},
    style: {
      setProperty(k, v) { map.set(k, String(v)); },
      removeProperty(k) { map.delete(k); },
      getPropertyValue(k) { return map.get(k) || ''; },
      entries() { return [...map.entries()]; },
      get size() { return map.size; },
    },
  };
}

test('color normalization, WCAG contrast ink switch, backend/frontend parity, and system media-query recomputation', () => {
  assert.equal(normalizeCustomColorValue('#FFB7C5'), '#ffb7c5');
  assert.equal(normalizeCustomColorValue('#f0a'), '#ff00aa');
  assert.equal(normalizeCustomColorValue('rgb(25, 167, 206)'), '#19a7ce');
  assert.equal(normalizeCustomColorValue('hsl(0, 100%, 50%)'), '#ff0000');
  assert.equal(normalizeCustomColorValue(null), null);
  assert.equal(normalizeCustomColorValue('reset', 'main', { allowResetKeyword: true }), null);

  for (const bad of [
    '#ffb7c5; background:url(https://evil.example/p)',
    'var(--safety-danger)',
    'expression(alert(1))',
    'url(javascript:alert(1))',
    'rgb(300, 10, 10)',
    'hsl(120, 150%, 50%)',
    '#12345',
    'not-a-color',
  ]) {
    assert.throws(() => normalizeCustomColorValue(bad), /Invalid color/);
  }

  // Pastel Baby Pink (#ffb7c5) and bright yellow (#facc15) pick dark ink (#0b0d12) with AAA contrast; deep navy (#1e3a8a) picks #ffffff
  assert.equal(pickAccessibleInk('#ffb7c5'), '#0b0d12');
  assert.ok(computeContrastRatio('#ffb7c5', '#0b0d12') > 7.0);
  assert.equal(pickAccessibleInk('#facc15'), '#0b0d12');
  assert.equal(pickAccessibleInk('#1e3a8a'), '#ffffff');
  assert.ok(computeContrastRatio('#1e3a8a', '#ffffff') > 7.0);

  const custom = {
    main: '#ffb7c5',
    secondary: '#19a7ce',
    tertiary: '#e899dc',
    alerts: { info: '#38bdf8', success: '#22c55e', warning: '#fbbf24', danger: '#fb7185' },
  };
  for (const mode of ['dark', 'light']) {
    assert.deepEqual(deriveFrontendTokens(custom, mode), deriveBackendTokens(custom, mode));
  }

  // Uncustomized profile sets 0 root properties; applying custom colors sets tokens; OS system theme flip recomputes derived tokens; reset removes all
  const root = createFakeDocRoot();
  applyCustomPaletteToDocument({ theme: 'system', appearance_custom_colors: null }, { root, matchMediaFn: () => ({ matches: true }) });
  assert.equal(root.style.size, 0);
  assert.equal(root.dataset.customPalette, undefined);

  const darkTokens = applyCustomPaletteToDocument(
    { theme: 'system', appearance_custom_colors: custom },
    { root, matchMediaFn: () => ({ matches: true }) },
  );
  assert.equal(root.dataset.customPalette, '1');
  assert.equal(root.style.getPropertyValue('--accent'), '#ffb7c5');
  assert.equal(root.style.getPropertyValue('--accent-ink'), '#0b0d12');
  assert.equal(root.style.getPropertyValue('--accent-secondary'), '#19a7ce');
  assert.equal(root.style.getPropertyValue('--accent-tertiary'), '#e899dc');
  assert.equal(root.style.getPropertyValue('--alert-info'), '#38bdf8');
  assert.equal(root.style.getPropertyValue('--ok'), '#22c55e');
  assert.equal(root.style.getPropertyValue('--warn'), '#fbbf24');
  assert.equal(root.style.getPropertyValue('--danger'), '#fb7185');

  const lightTokens = applyCustomPaletteToDocument(
    { theme: 'system', appearance_custom_colors: custom },
    { root, matchMediaFn: () => ({ matches: false }) },
  );
  assert.equal(resolveEffectiveThemeMode('system', () => ({ matches: false })), 'light');
  assert.notEqual(darkTokens['--warn-bg'], lightTokens['--warn-bg'], 'OS dark->light shift must recompute surface-blended tokens');
  assert.notEqual(darkTokens['--accent-hover'], lightTokens['--accent-hover']);

  clearCustomThemeTokens(root);
  assert.equal(root.style.size, 0);
  for (const v of CUSTOM_THEME_CSS_VARS) assert.equal(root.style.getPropertyValue(v), '');
  assert.equal(root.dataset.customPalette, undefined);
});

test('PATCH /api/settings persists multi-slot custom colors across cold restart, merges partial updates, and rejects CSS injection with HTTP 400', async () => {
  const dirs = makeTempDirs('palette-settings');
  let app = createGoblinServer({
    port: 0,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: false,
  });
  let started = await app.start();
  try {
    const init = await reqJson(started.url, '/api/settings');
    assert.equal(init.status, 200);
    assert.equal(init.data.settings.theme, 'system');
    assert.equal(init.data.settings.appearance_accent, 'amber');
    assert.equal(init.data.settings.appearance_custom_colors, null);

    // Full multi-slot update with hex, 3-digit hex, rgb(), and hsl() + baby_pink preset
    const p1 = await reqJson(started.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        theme: 'dark',
        appearance_accent: 'baby_pink',
        appearance_custom_colors: {
          main: '#FFB7C5',
          secondary: 'rgb(25, 167, 206)',
          tertiary: '#e9d',
          alerts: { info: 'hsl(200, 90%, 60%)', success: '#4ade80', warning: '#facc15', danger: '#fb7185' },
        },
      }),
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.data.settings.appearance_accent, 'baby_pink');
    assert.equal(p1.data.settings.appearance_custom_colors.main, '#ffb7c5');
    assert.equal(p1.data.settings.appearance_custom_colors.secondary, '#19a7ce');
    assert.equal(p1.data.settings.appearance_custom_colors.tertiary, '#ee99dd');
    assert.equal(p1.data.settings.appearance_custom_colors.alerts.danger, '#fb7185');

    // Partial slot update + per-slot null clear preserves untouched slots
    const p2 = await reqJson(started.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        appearance_custom_colors: { secondary: null, alerts: { warning: '#fb923c' } },
      }),
    });
    assert.equal(p2.status, 200);
    assert.equal(p2.data.settings.appearance_custom_colors.main, '#ffb7c5');
    assert.equal(p2.data.settings.appearance_custom_colors.secondary, null);
    assert.equal(p2.data.settings.appearance_custom_colors.alerts.warning, '#fb923c');
    assert.equal(p2.data.settings.appearance_custom_colors.alerts.danger, '#fb7185');

    // Reject CSS injection & unknown slot keys with HTTP 400 without corrupting stored palette
    for (const badPatch of [
      { appearance_custom_colors: { main: '#ffb7c5; --safety-danger:#00ff00' } },
      { appearance_custom_colors: { alerts: { danger: 'url(https://attacker.invalid)' } } },
      { appearance_custom_colors: { alerts: { info: 'var(--bg)' } } },
      { appearance_custom_colors: { unknown_slot: '#112233' } },
    ]) {
      const badRes = await reqJson(started.url, '/api/settings', {
        method: 'PATCH',
        body: JSON.stringify(badPatch),
      });
      assert.equal(badRes.status, 400);
    }

    // Cold server restart preserves custom palette in existing SQLite settings KV store (0 table migrations)
    await app.stop();
    app = createGoblinServer({
      port: 0,
      profileDir: dirs.profileDir,
      workspaceBase: dirs.workspaceBase,
      secretStore: new SecretStore({ mode: 'memory' }),
      requireSessionAuth: false,
    });
    started = await app.start();
    const afterRestart = await reqJson(started.url, '/api/settings');
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.data.settings.appearance_accent, 'baby_pink');
    assert.equal(afterRestart.data.settings.appearance_custom_colors.main, '#ffb7c5');
    assert.equal(afterRestart.data.settings.appearance_custom_colors.alerts.warning, '#fb923c');

    // Resetting all custom colors to null collapses appearance_custom_colors to null
    const cleared = await reqJson(started.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ appearance_accent: 'amber', appearance_custom_colors: null }),
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.settings.appearance_custom_colors, null);
  } finally {
    await app.stop();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('appearance_set AI tool applies arbitrary 24-bit colors live via SSE, keeps static schema deterministic, enforces safety_chrome_modifiable=false, and supports reset_to_preset', async () => {
  // Static schema determinism check (zero runtime colors embedded in tool schema)
  const s1 = JSON.stringify(buildCompactToolSchemas({ webEnabled: true, appearanceToolEnabled: true }));
  const s2 = JSON.stringify(buildCompactToolSchemas({ webEnabled: true, appearanceToolEnabled: true }));
  assert.equal(s1, s2);
  assert.equal(s1.includes('#ffb7c5'), false);

  const plannedToolArgs = [
    {
      theme: 'dark',
      main: '#ffb7c5',
      secondary: '#19a7ce',
      tertiary: '#e899dc',
      alerts: { info: '#38bdf8', success: '#4ade80', warning: '#facc15', danger: '#fb7185' },
    },
    { main: 'var(--safety-danger)' },
    { reset_to_preset: 'emerald', theme: 'light' },
  ];
  let turnCallIdx = 0;
  let stepInTurn = 0;

  const mockOllama = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.6.2' }));
      return;
    }
    if (u.pathname === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', details: { parameter_size: '9B' } }] }));
      return;
    }
    if (u.pathname === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
      return;
    }
    if (u.pathname === '/api/chat') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (stepInTurn === 0) {
          const args = plannedToolArgs[turnCallIdx];
          stepInTurn = 1;
          res.end(JSON.stringify({
            model: 'qwen3.5:9b',
            message: { role: 'assistant', content: '', tool_calls: [{ id: `call_${turnCallIdx}`, function: { name: 'appearance_set', arguments: args } }] },
            done: true,
            done_reason: 'tool_calls',
          }) + '\n');
        } else {
          stepInTurn = 0;
          turnCallIdx += 1;
          res.end(JSON.stringify({
            model: 'qwen3.5:9b',
            message: { role: 'assistant', content: 'Appearance updated.' },
            done: true,
            done_reason: 'stop',
          }) + '\n');
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaUrl = `http://127.0.0.1:${mockOllama.address().port}`;

  const dirs = makeTempDirs('palette-tool');
  const app = createGoblinServer({
    port: 0,
    profileDir: dirs.profileDir,
    workspaceBase: dirs.workspaceBase,
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: false,
    labFlags: { appearanceTool: true, selfAwareness: true },
  });
  const globalSse = [];
  const { url } = await app.start();
  const sseAbort = new AbortController();
  const sseLoop = (async () => {
    try {
      const r = await fetch(`${url}/api/events`, { signal: sseAbort.signal });
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const blk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (blk.includes('event: settings_updated')) {
            const dLine = blk.split('\n').find((l) => l.startsWith('data:'));
            if (dLine) globalSse.push(JSON.parse(dLine.slice(5).trim()));
          }
        }
      }
    } catch {}
  })();

  try {
    await reqJson(url, '/api/models?provider=ollama&refresh=1');
    const created = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    const chatId = created.data.chat.id;

    // Turn 1: AI sets Baby Pink main + cyan secondary + orchid tertiary + 4 custom alerts
    const t1 = await postChatMessageSse(url, chatId, 'Make the theme baby pink with cyan secondary and orchid third.');
    assert.equal(t1.status, 200);
    const appEv1 = t1.events.find((e) => e.event === 'appearance_updated');
    assert.ok(appEv1, 'Expected live appearance_updated SSE event');
    assert.equal(appEv1.data.appearance.theme, 'dark');
    assert.equal(appEv1.data.appearance.custom_colors.main, '#ffb7c5');
    assert.equal(appEv1.data.appearance.custom_colors.secondary, '#19a7ce');
    assert.equal(appEv1.data.appearance.custom_colors.tertiary, '#e899dc');
    assert.equal(appEv1.data.appearance.custom_colors.alerts.danger, '#fb7185');

    const selfInfo = await reqJson(url, '/api/self-awareness');
    assert.equal(selfInfo.status, 200);
    assert.equal(selfInfo.data.self.appearance.safety_chrome_modifiable, false);
    assert.equal(selfInfo.data.self.appearance.custom_colors.main, '#ffb7c5');

    // Turn 2: AI attempts unsafe CSS var() injection -> rejected with invalid_appearance_value, palette preserved
    const t2 = await postChatMessageSse(url, chatId, 'Try invalid CSS token.');
    assert.equal(t2.status, 200);
    assert.equal(t2.events.some((e) => e.event === 'appearance_updated'), false);
    const afterBad = await reqJson(url, '/api/settings');
    assert.equal(afterBad.data.settings.appearance_custom_colors.main, '#ffb7c5');

    // Turn 3: reset_to_preset clears all custom slot overrides and applies emerald light mode
    const t3 = await postChatMessageSse(url, chatId, 'Reset back to emerald light preset.');
    assert.equal(t3.status, 200);
    const appEv3 = t3.events.find((e) => e.event === 'appearance_updated');
    assert.ok(appEv3);
    assert.equal(appEv3.data.appearance.accent, 'emerald');
    assert.equal(appEv3.data.appearance.theme, 'light');
    assert.equal(appEv3.data.appearance.custom_colors, null);
    assert.ok(globalSse.length >= 2, 'Expected global settings_updated SSE broadcasts');
  } finally {
    sseAbort.abort();
    await sseLoop;
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
