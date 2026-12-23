import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { APP_VERSION, resolveRuntimeConfig } from '../../src/config.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');
const SAMPLE_SKILL_DIR = path.join(REPO_ROOT, 'tests/foundation_016/fixtures/sample-skill');
const MOCK_MCP_SERVER = path.join(REPO_ROOT, 'tests/foundation_016/fixtures/mock_mcp_server.mjs');

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : null };
}

async function postSse(baseUrl, pathname, body = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, text };
}

async function waitTurn(baseUrl, chatId, statuses = ['completed', 'waiting_approval', 'failed', 'cancelled']) {
  const start = Date.now();
  while (Date.now() - start < 8000) {
    const r = await reqJson(baseUrl, `/api/chats/${chatId}`);
    const turns = r.data?.turns || [];
    const last = turns[turns.length - 1];
    if (last && statuses.includes(last.status)) {
      return {
        turn: last,
        toolCalls: r.data.tool_calls_by_turn?.[last.id] || [],
        plans: r.data.plans_by_turn?.[last.id] || [],
        chatData: r.data,
      };
    }
    await new Promise((res) => setTimeout(res, 15));
  }
  throw new Error(`Timed out waiting for turn settlement on ${chatId}`);
}

test('F017-1: Candidate identity, zero added dependencies, and strict CSP / DOM safety across public/', () => {
  assert.match(APP_VERSION, /^(?:[1-9]\d*\.\d+\.\d+|0\.\d+\.\d+-goblin\.\d{3})$/);
  const cfg = resolveRuntimeConfig({});
  assert.ok(cfg.port >= 41839 && cfg.port <= 41899);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.name, /^(?:vool|vool-goblin-foundation-\d{3}(?:-(?:release-)?closure|-(?:desktop-)?rc\d+)?)$/);
  assert.equal(pkg.version, APP_VERSION);
  assert.equal(pkg.dependencies, undefined, 'Must add zero runtime npm dependencies');

  const secretsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/secrets.mjs'), 'utf8');
  assert.match(secretsSrc, /vool-goblin-foundation-\d{3}/);

  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.match(html, /VOOL/);
  assert.match(html, />v\d+\.\d+(?:\.\d+)?<|GOBLIN \d{3}/);

  // Strict CSP hygiene: 0 innerHTML / outerHTML / insertAdjacentHTML / inline style= / inline on*= handlers
  for (const name of fs.readdirSync(PUBLIC_DIR)) {
    if (!/\.(html|js|mjs|css)$/.test(name)) continue;
    const raw = fs.readFileSync(path.join(PUBLIC_DIR, name), 'utf8');
    if (name.endsWith('.js') || name.endsWith('.mjs')) {
      // Strip comments before checking for unsafe DOM APIs
      const noComments = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.equal(/\.\s*(innerHTML|outerHTML)\s*=/.test(noComments), false, `${name} must not assign innerHTML/outerHTML`);
      assert.equal(/insertAdjacentHTML\s*\(/.test(noComments), false, `${name} must not call insertAdjacentHTML`);
      assert.equal(/setAttribute\s*\(\s*['"]style['"]/.test(noComments), false, `${name} must not set inline style attribute`);
    }
    if (name.endsWith('.html')) {
      assert.equal(/\sstyle\s*=/i.test(raw), false, `${name} must not contain inline style="" attributes`);
      assert.equal(/\son[a-z]+\s*=/i.test(raw), false, `${name} must not contain inline on* event handlers`);
    }
  }
});

test('F017-2: Simplified Settings, Extensions trust/overhead notice, rename accessibility, and semantic approval/receipt CSS contracts', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(PUBLIC_DIR, 'styles.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');

  // Simplified Settings: secondary model params tucked in native <details class="settings-disclosure">
  assert.match(html, /<details id="settings-advanced-model" class="settings-disclosure">/);
  assert.match(html, /id="setting-temperature"/);
  assert.match(html, /id="setting-max-output"/);
  assert.match(html, /id="setting-system-prompt"/);

  // Extensions trust limitations & overhead disclosures
  assert.match(html, /id="ext-overhead-banner"/);
  assert.match(html, /id="ext-trust-notice"/);
  assert.match(html, /sandbox-exec/);
  assert.match(html, /Approve\/Deny/);
  assert.match(html, /cache markers are suppressed/);

  // Optional zero-chrome-when-disabled statusbar extension indicator & global slot queue notice
  assert.match(html, /id="status-ext-btn"[^>]*class="fb-status-ext-btn hidden"/);
  assert.match(html, /id="slot-queue-notice"[^>]*class="slot-queue-notice hidden"/);

  // Rename dialog accessibility & keyboard hint
  assert.match(html, /id="rename-input"[^>]*aria-describedby="rename-hint"/);
  assert.match(html, /id="rename-hint"/);

  // Semantic CSS for approval outcome badges, collapsed disclosures, receipts, and focus-visible
  for (const selector of [
    '.plan-status-badge.plan-committed',
    '.plan-status-badge.plan-denied',
    '.plan-status-badge.plan-cancelled',
    '.plan-status-badge.plan-failed',
    '.plan-status-badge.plan-inflight',
    'details.approval-record-disclosure[data-plan-status="denied"]',
    '.receipt-kv-grid',
    '.receipt-tool-row',
    '.receipt-status-pill.is-denied',
    '.ext-trust-box',
    '.slot-queue-notice',
    ':focus-visible',
  ]) {
    assert.ok(css.includes(selector), `styles.css must define ${selector}`);
  }

  // Client JS invariants: IME-safe Enter, Escape cancel, focus restoration, in-place settled collapse, selected-chat chat_updated refresh
  assert.match(appJs, /restoreRenameFocus/);
  assert.match(appJs, /e\.isComposing \|\| e\.keyCode === 229/);
  assert.match(appJs, /Revoked \(extension\/auth changed\) · not executed/);
  assert.match(appJs, /Denied by user · 0 modified/);
  assert.match(appJs, /card\.replaceWith\(collapsed\)/);
  assert.match(appJs, /eventName === 'chat_updated'[\s\S]{0,260}renderToolsHeader\(\)/);
});

test('F017-3: Disabled-extension token and provider-call parity holds byte-for-byte with zero extra inference', async () => {
  const ollamaReqs = [];
  const ollamaServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'local-test:latest', digest: 'sha256:f17', size: 1000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.40.14' }));
    }
    if (req.url === '/api/chat') {
      ollamaReqs.push(JSON.parse(bodyStr));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      return res.end(
        `${JSON.stringify({
          model: 'local-test:latest',
          message: { role: 'assistant', content: '42' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 512,
          prompt_eval_cached_count: 400,
          eval_count: 4,
          load_duration: 1_000_000,
          prompt_eval_duration: 10_000_000,
          eval_duration: 10_000_000,
          total_duration: 21_000_000,
        })}\n`,
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => ollamaServer.listen(0, '127.0.0.1', r));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f017-parity-'));
  const wsShared = path.join(tmp, 'ws');
  fs.mkdirSync(wsShared, { recursive: true });
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws-base'),
    ollamaUrl: `http://127.0.0.1:${ollamaServer.address().port}`,
    secretStore: new SecretStore({ profileDir: path.join(tmp, 'profile'), mode: 'memory' }),
  });
  const { url: baseUrl } = await app.start();

  try {
    // Turn A: zero registered extensions
    const cA = (
      await reqJson(baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'baseline', provider: 'ollama', selected_model: 'local-test:latest' }),
      })
    ).data.chat;
    await reqJson(baseUrl, `/api/chats/${cA.id}/workspace`, { method: 'POST', body: JSON.stringify({ path: wsShared }) });
    await postSse(baseUrl, `/api/chats/${cA.id}/messages`, { text: 'Answer 42' });
    const tA = await waitTurn(baseUrl, cA.id, ['completed']);

    // Register & discover both a skill and an MCP server, leaving both disabled
    await reqJson(baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'dis-skill', kind: 'skill', source_config: { path: SAMPLE_SKILL_DIR } }),
    });
    await reqJson(baseUrl, '/api/extensions/dis-skill/discover', { method: 'POST', body: '{}' });
    await reqJson(baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'dis-mcp',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [MOCK_MCP_SERVER] },
      }),
    });
    await reqJson(baseUrl, '/api/extensions/dis-mcp/discover', { method: 'POST', body: '{}' });

    // Turn B: identical prompt with 2 registered+discovered disabled extensions
    const cB = (
      await reqJson(baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'disabled', provider: 'ollama', selected_model: 'local-test:latest' }),
      })
    ).data.chat;
    await reqJson(baseUrl, `/api/chats/${cB.id}/workspace`, { method: 'POST', body: JSON.stringify({ path: wsShared }) });
    await postSse(baseUrl, `/api/chats/${cB.id}/messages`, { text: 'Answer 42' });
    const tB = await waitTurn(baseUrl, cB.id, ['completed']);

    assert.equal(ollamaReqs.length, 2, 'Exactly 1 provider call per turn (zero extra inference)');
    assert.equal(sha256(JSON.stringify(ollamaReqs[0].tools)), sha256(JSON.stringify(ollamaReqs[1].tools)));
    assert.equal(sha256(ollamaReqs[0].messages[0].content), sha256(ollamaReqs[1].messages[0].content));
    assert.equal(
      tA.turn.metrics.provider_call_breakdown[0].prefix_hash,
      tB.turn.metrics.provider_call_breakdown[0].prefix_hash,
    );
    assert.equal(tA.turn.budget.schema_tokens, tB.turn.budget.schema_tokens);

    const extSummary = (await reqJson(baseUrl, '/api/extensions')).data.active_summary;
    assert.equal(extSummary.offered_schema_count, 0);
    assert.equal(extSummary.total_tokens_est, 0);
  } finally {
    await app.stop();
    await new Promise((r) => ollamaServer.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
