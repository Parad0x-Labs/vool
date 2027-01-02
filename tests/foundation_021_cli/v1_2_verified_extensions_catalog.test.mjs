import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import {
  CATALOG_CATEGORIES,
  VALID_CONFINEMENT_BADGES,
  VERIFIED_EXTENSIONS_CATALOG,
} from '../../src/tools/verified_extensions_catalog.mjs';
import {
  createVerifiedCatalogController,
  filterVerifiedCatalogItems,
} from '../../public/vool_verified_catalog.js';

const EXPECTED_IDS = [
  'devscrub',
  'security-redteam-audit',
  'sqlite-analyst',
  'git-release-forensics',
  'playwright-ui-verifier',
  'filesystem-architecture-map',
  'pdf-xlsx-briefing-studio',
  'obsidian-local-notes',
  'brave-deep-research',
  'exa-semantic-research',
  'github-workflow-assistant',
  'postgres-readonly-inspector',
];

async function apiJson(baseUrl, pathname, { method = 'GET', token = null, body = undefined } = {}) {
  const headers = {
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { 'X-Goblin-Session': token } : {}),
    Origin: baseUrl,
  };
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('Verified Extensions Vault Catalog: 12 offline audited skills, 0 WAN calls, install/uninstall, traversal defense, Keychain secret status, and custom-skill isolation', async () => {
  assert.equal(VERIFIED_EXTENSIONS_CATALOG.length, 12);
  assert.deepEqual(
    VERIFIED_EXTENSIONS_CATALOG.map((e) => e.id),
    EXPECTED_IDS,
  );
  assert.equal(CATALOG_CATEGORIES.length, 4);
  for (const item of VERIFIED_EXTENSIONS_CATALOG) {
    assert.equal(item.publisher, 'Parad0x Labs Verified');
    assert.equal(VALID_CONFINEMENT_BADGES.includes(item.confinement_badge), true, `Unexpected badge on ${item.id}`);
    assert.ok(item.summary.length >= 24 && item.summary.length <= 220, `Summary length out of bounds on ${item.id}`);
    assert.match(item.skill_markdown, /^---\nname: /);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-v12-catalog-'));
  const realFetch = globalThis.fetch;
  const wanRequests = [];
  globalThis.fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input?.url || String(input);
    const parsed = new URL(raw);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      wanRequests.push(raw);
      throw new Error(`Unexpected WAN fetch during offline catalog test: ${raw}`);
    }
    return realFetch(input, init);
  };

  const secretStore = new SecretStore({ mode: 'memory' });
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws'),
    secretStore,
    requireSessionAuth: true,
  });
  const started = await app.start();
  const token = started.sessionToken;

  try {
    // 6. Loopback session auth: unauthenticated requests MUST be rejected with 401
    const unauthGet = await apiJson(started.url, '/api/extensions/catalog');
    assert.equal(unauthGet.status, 401);
    assert.equal(unauthGet.data.error_code, 'unauthorized');

    const unauthInstall = await apiJson(started.url, '/api/extensions/catalog/install', {
      method: 'POST',
      body: { id: 'devscrub' },
    });
    assert.equal(unauthInstall.status, 401);

    const unauthUninstall = await apiJson(started.url, '/api/extensions/catalog/uninstall', {
      method: 'POST',
      body: { id: 'devscrub' },
    });
    assert.equal(unauthUninstall.status, 401);

    // 1. GET /api/extensions/catalog returns all 12 items with 0 WAN requests & accurate initial flags
    const cat0 = await apiJson(started.url, '/api/extensions/catalog', { token });
    assert.equal(cat0.status, 200);
    assert.equal(cat0.data.ok, true);
    assert.equal(cat0.data.total, 12);
    assert.deepEqual(
      cat0.data.catalog.map((c) => c.id),
      EXPECTED_IDS,
    );
    for (const entry of cat0.data.catalog) {
      assert.equal(entry.installed, false);
      assert.equal(entry.enabled, false);
      assert.equal(entry.secret_configured, false);
    }

    // 2. Reject unknown / path-traversal / URL / prototype-pollution IDs with 400 / 404
    for (const badTraversal of ['../evil', '../../etc/passwd', 'devscrub/../evil', '', 'UPPERCASE']) {
      const resBad = await apiJson(started.url, '/api/extensions/catalog/install', {
        method: 'POST',
        token,
        body: { id: badTraversal },
      });
      assert.equal(resBad.status, 400, `Expected 400 for malformed ID "${badTraversal}"`);
    }
    for (const unknownId of ['not-in-allowlist', 'arbitrary-npm-pkg']) {
      const resUnk = await apiJson(started.url, '/api/extensions/catalog/install', {
        method: 'POST',
        token,
        body: { id: unknownId },
      });
      assert.equal(resUnk.status, 404, `Expected 404 for allowlist miss "${unknownId}"`);
      assert.equal(resUnk.data.error_code, 'catalog_extension_not_found');
    }

    // Install devscrub and github-workflow-assistant + verify idempotent repeat install & /api/extensions sync
    const instDev = await apiJson(started.url, '/api/extensions/catalog/install', {
      method: 'POST',
      token,
      body: { id: 'devscrub' },
    });
    assert.equal(instDev.status, 200);
    assert.equal(instDev.data.ok, true);
    assert.equal(instDev.data.mode, 'create');
    assert.equal(instDev.data.item.installed, true);
    assert.equal(instDev.data.item.enabled, true);
    assert.equal(
      fs.existsSync(path.join(tmp, 'profile', 'skills', 'devscrub', 'SKILL.md')),
      true,
    );

    const instDevRepeat = await apiJson(started.url, '/api/extensions/catalog/install', {
      method: 'POST',
      token,
      body: { id: 'devscrub' },
    });
    assert.equal(instDevRepeat.status, 200);
    assert.equal(instDevRepeat.data.mode, 'update');
    assert.equal(instDevRepeat.data.item.installed, true);
    assert.equal(instDevRepeat.data.item.enabled, true);
    assert.equal(instDevRepeat.data.item.version, '1.2.0');

    const instGh = await apiJson(started.url, '/api/extensions/catalog/install', {
      method: 'POST',
      token,
      body: { id: 'github-workflow-assistant' },
    });
    assert.equal(instGh.status, 200);
    assert.equal(instGh.data.item.installed, true);
    assert.equal(instGh.data.item.secret_configured, false);

    const extsAfterInstall = await apiJson(started.url, '/api/extensions', { token });
    assert.equal(extsAfterInstall.status, 200);
    const extIds = extsAfterInstall.data.extensions.map((e) => e.id).sort();
    assert.deepEqual(extIds, ['devscrub', 'github-workflow-assistant']);

    // 3. Saving ext:github-api:GITHUB_TOKEN via /api/secrets flips secret_configured: true without leaking value
    const canarySecret = 'ghp_CanaryBlindVaultToken_DoNotLeak_994411';
    const saveSec = await apiJson(started.url, '/api/secrets', {
      method: 'POST',
      token,
      body: { key: 'ext:github-api:GITHUB_TOKEN', value: canarySecret },
    });
    assert.equal(saveSec.status, 200);

    const catAfterSec = await apiJson(started.url, '/api/extensions/catalog', { token });
    assert.equal(catAfterSec.status, 200);
    assert.equal(JSON.stringify(catAfterSec.data).includes(canarySecret), false, 'Catalog must NEVER leak secret values');
    const ghItem = catAfterSec.data.catalog.find((c) => c.id === 'github-workflow-assistant');
    assert.equal(ghItem.installed, true);
    assert.equal(ghItem.secret_configured, true);

    // 4. Create user custom skill (ui-smoke-skill), verify catalog uninstall rejects non-catalog ID & preserves custom skill
    const customCreate = await apiJson(started.url, '/api/extensions/skills-create', {
      method: 'POST',
      token,
      body: {
        id: 'ui-smoke-skill',
        display_name: 'UI Smoke Skill',
        description: 'User-authored custom local skill.',
        instructions: '# UI Smoke Skill\nAlways run unit tests.',
        enable: true,
      },
    });
    assert.equal(customCreate.status, 201);

    const rejectCustomUninstall = await apiJson(started.url, '/api/extensions/catalog/uninstall', {
      method: 'POST',
      token,
      body: { id: 'ui-smoke-skill' },
    });
    assert.equal(rejectCustomUninstall.status, 404);
    assert.equal(rejectCustomUninstall.data.error_code, 'catalog_extension_not_found');

    const uninstDev = await apiJson(started.url, '/api/extensions/catalog/uninstall', {
      method: 'POST',
      token,
      body: { id: 'devscrub' },
    });
    assert.equal(uninstDev.status, 200);
    assert.equal(uninstDev.data.removed, true);
    assert.equal(uninstDev.data.item.installed, false);
    assert.equal(uninstDev.data.item.enabled, false);
    assert.equal(fs.existsSync(path.join(tmp, 'profile', 'skills', 'devscrub')), false);

    // Verify user custom skill ui-smoke-skill is 100% untouched
    const extsAfterUninstall = await apiJson(started.url, '/api/extensions', { token });
    const byId = new Map(extsAfterUninstall.data.extensions.map((e) => [e.id, e]));
    assert.equal(byId.has('devscrub'), false);
    assert.equal(byId.get('ui-smoke-skill')?.enabled, true);
    assert.equal(fs.existsSync(path.join(tmp, 'profile', 'skills', 'ui-smoke-skill', 'SKILL.md')), true);

    // Verify all 12 catalog entries install & discover cleanly with 0 missing_bundled_scripts or validation_errors
    for (const id of EXPECTED_IDS) {
      const r = await apiJson(started.url, '/api/extensions/catalog/install', {
        method: 'POST',
        token,
        body: { id },
      });
      assert.equal(r.status, 200, `Expected clean install for catalog entry "${id}"`);
      assert.deepEqual(r.data.extension?.capabilities?.validation_errors || [], []);
    }

    assert.deepEqual(wanRequests, [], 'Catalog browse/install/uninstall must issue 0 WAN requests');
  } finally {
    globalThis.fetch = realFetch;
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F018-10 Parity: Uninstalled catalog items contribute 0 bytes and 0 tokens to LLM system prompts and tool schemas', async () => {
  const capturedRequests = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:v12cat', size: 1024 }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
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
      capturedRequests.push(JSON.parse(raw || '{}'));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Parity OK.' }, done: false })}\n`);
      res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 64, eval_count: 8 })}\n`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaUrl = `http://127.0.0.1:${mockOllama.address().port}`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-v12-cat-parity-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: true,
  });
  const started = await app.start();
  const token = started.sessionToken;

  const runSingleTurn = async (text) => {
    const chatRes = await apiJson(started.url, '/api/chats', {
      method: 'POST',
      token,
      body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
    });
    const chatId = chatRes.data.chat.id;
    const msgRes = await fetch(`${started.url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goblin-Session': token, Origin: started.url },
      body: JSON.stringify({ text }),
    });
    await msgRes.text();
    const detail = await apiJson(started.url, `/api/chats/${chatId}`, { token });
    return detail.data.turns[0];
  };

  try {
    // Browse catalog first -> all 12 items uninstalled -> overhead must be strictly 0
    const cat = await apiJson(started.url, '/api/extensions/catalog', { token });
    assert.equal(cat.data.total, 12);
    assert.equal(cat.data.active_summary.offered_schema_count, 0);
    assert.equal(cat.data.active_summary.schema_bytes, 0);
    assert.equal(cat.data.active_summary.prompt_bytes, 0);
    assert.equal(cat.data.active_summary.total_tokens_est, 0);

    const turnBefore = await runSingleTurn('Check prompt parity.');
    const reqBefore = capturedRequests[0];
    const sysBefore = String(reqBefore.messages?.[0]?.content || '');
    const toolsJsonBefore = JSON.stringify(reqBefore.tools || []);
    for (const id of EXPECTED_IDS) {
      assert.equal(sysBefore.includes(id), false, `Uninstalled catalog ID "${id}" must not appear in system prompt`);
      assert.equal(toolsJsonBefore.includes(id), false, `Uninstalled catalog ID "${id}" must not appear in tool schemas`);
    }

    // Install and then uninstall devscrub -> wire system prompt & tool schemas must return byte-for-byte identical!
    await apiJson(started.url, '/api/extensions/catalog/install', { method: 'POST', token, body: { id: 'devscrub' } });
    await apiJson(started.url, '/api/extensions/catalog/uninstall', { method: 'POST', token, body: { id: 'devscrub' } });

    const turnAfter = await runSingleTurn('Check prompt parity.');
    const reqAfter = capturedRequests[1];
    const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
    assert.equal(
      sha256(String(reqAfter.messages?.[0]?.content || '')),
      sha256(sysBefore),
      'System prompt SHA-256 must match byte-for-byte when catalog skills are uninstalled',
    );
    assert.equal(
      sha256(JSON.stringify(reqAfter.tools || [])),
      sha256(toolsJsonBefore),
      'Tool schemas SHA-256 must match byte-for-byte when catalog skills are uninstalled',
    );
    assert.equal(turnAfter.budget.schema_tokens, turnBefore.budget.schema_tokens);
    assert.equal(turnAfter.budget.system_tokens, turnBefore.budget.system_tokens);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Frontend Verified VOOL Vault UI controller filters categories/search and drives 1-click install, uninstall, and Keychain save under strict CSP', async () => {
  assert.equal(filterVerifiedCatalogItems(VERIFIED_EXTENSIONS_CATALOG, { category: 'all' }).length, 12);
  assert.equal(filterVerifiedCatalogItems(VERIFIED_EXTENSIONS_CATALOG, { category: 'security' }).length, 2);
  assert.equal(filterVerifiedCatalogItems(VERIFIED_EXTENSIONS_CATALOG, { category: 'coding' }).length, 4);
  assert.equal(filterVerifiedCatalogItems(VERIFIED_EXTENSIONS_CATALOG, { category: 'research' }).length, 4);
  assert.equal(filterVerifiedCatalogItems(VERIFIED_EXTENSIONS_CATALOG, { category: 'integrations' }).length, 2);
  assert.deepEqual(
    filterVerifiedCatalogItems(VERIFIED_EXTENSIONS_CATALOG, { query: 'devscrub' }).map((i) => i.id),
    ['devscrub'],
  );

  // Minimal DOM stub verifying strict-CSP controller interactions
  const byId = new Map();
  const makeEl = (tag) => {
    const classes = new Set();
    const listeners = new Map();
    const attrs = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      value: '',
      type: '',
      placeholder: '',
      disabled: false,
      dataset: {},
      children: [],
      parentNode: null,
      classList: {
        add: (...ns) => ns.forEach((n) => n && classes.add(n)),
        remove: (...ns) => ns.forEach((n) => classes.delete(n)),
        toggle: (n, f) => {
          const next = f !== undefined ? Boolean(f) : !classes.has(n);
          if (next) classes.add(n);
          else classes.delete(n);
          return next;
        },
        contains: (n) => classes.has(n),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      addEventListener: (t, fn) => {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      click: async () => {
        for (const fn of listeners.get('click') || []) await fn();
      },
      appendChild: (c) => {
        if (c && typeof c === 'object') {
          c.parentNode = node;
          node.children.push(c);
          if (c.id) byId.set(c.id, c);
        }
        return c;
      },
      append: (...ns) => ns.forEach((n) => node.appendChild(n)),
      replaceChildren: (...ns) => {
        node.children = [];
        ns.forEach((n) => node.appendChild(n));
      },
    };
    return node;
  };
  const mount = makeEl('div');
  mount.id = 'ext-verified-catalog-mount';
  byId.set(mount.id, mount);

  const prevDoc = globalThis.document;
  globalThis.document = {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeEl(tag),
  };

  try {
    let installedSet = new Set();
    let savedSecrets = new Map();
    let refreshCount = 0;
    const mockApi = async (pathname, opts = {}) => {
      if (pathname === '/api/extensions/catalog') {
        return {
          ok: true,
          catalog: VERIFIED_EXTENSIONS_CATALOG.map((e) => ({
            ...e,
            installed: installedSet.has(e.id),
            enabled: installedSet.has(e.id),
            secret_configured: Boolean(e.required_secret && savedSecrets.has(e.required_secret.key)),
          })),
        };
      }
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (pathname === '/api/extensions/catalog/install') {
        installedSet.add(body.id);
        const base = VERIFIED_EXTENSIONS_CATALOG.find((e) => e.id === body.id);
        return { ok: true, item: { ...base, installed: true, enabled: true, secret_configured: false } };
      }
      if (pathname === '/api/extensions/catalog/uninstall') {
        installedSet.delete(body.id);
        const base = VERIFIED_EXTENSIONS_CATALOG.find((e) => e.id === body.id);
        return { ok: true, item: { ...base, installed: false, enabled: false, secret_configured: false } };
      }
      if (pathname === '/api/secrets') {
        savedSecrets.set(body.key, body.value);
        return { ok: true };
      }
      throw new Error(`Unexpected API call ${pathname}`);
    };

    const ctl = createVerifiedCatalogController({
      api: mockApi,
      refreshExtensions: async () => {
        refreshCount += 1;
        await ctl.refresh();
      },
    });
    await ctl.refresh();
    const grid = byId.get('ext-verified-catalog-grid');
    assert.equal(grid.children.length, 12);

    // Click 1-Click Install on devscrub card
    const devCard = grid.children.find((c) => c.dataset.catalogId === 'devscrub');
    const installBtn = devCard.children[0].children[1];
    assert.equal(installBtn.textContent, '1-Click Install');
    await installBtn.click();
    assert.equal(installedSet.has('devscrub'), true);
    assert.equal(refreshCount, 1);

    const devCardAfter = grid.children.find((c) => c.dataset.catalogId === 'devscrub');
    assert.equal(devCardAfter.children[0].children[1].textContent, 'Installed ✓ (Remove)');

    // Save Keychain secret on github-workflow-assistant card and verify password input clears immediately
    const ghCard = grid.children.find((c) => c.dataset.catalogId === 'github-workflow-assistant');
    const secRow = ghCard.children[3];
    const secInput = secRow.children[0];
    const secBtn = secRow.children[1];
    assert.equal(secBtn.textContent, 'Save Key to OS Keychain');
    secInput.value = 'ghp_ui_unit_test_secret_12345';
    await secBtn.click();
    assert.equal(secInput.value, '', 'Password input must clear immediately after saving to OS Keychain');
    assert.equal(savedSecrets.get('ext:github-api:GITHUB_TOKEN'), 'ghp_ui_unit_test_secret_12345');
  } finally {
    globalThis.document = prevDoc;
  }
});
