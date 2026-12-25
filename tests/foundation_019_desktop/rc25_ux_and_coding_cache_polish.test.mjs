import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { APP_VERSION, DEFAULT_PORT, REPO_ROOT } from '../../src/config.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { buildImmutableWireToolHistory } from '../../src/tools.mjs';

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

function sendOpenAiSse(res, { content = 'OK', model = 'anthropic/claude-haiku-5.5', toolCalls = null } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    const deltaCalls = toolCalls.map((tc, idx) => ({
      index: idx,
      id: tc.id || `call_${idx + 1}`,
      type: 'function',
      function: {
        name: tc.name,
        arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {}),
      },
    }));
    res.write(`data: ${JSON.stringify({ id: 'cmpl_rc25', model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: deltaCalls }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'cmpl_rc25', model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4500, completion_tokens: 30, total_tokens: 4530, prompt_tokens_details: { cached_tokens: 4100 } } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  res.write(`data: ${JSON.stringify({ id: 'cmpl_rc25', model, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'cmpl_rc25', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4500, completion_tokens: 24, total_tokens: 4524, prompt_tokens_details: { cached_tokens: 4100 } } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function createScriptedOllama(scriptRef) {
  return http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:rc25', size: 1000 }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model_info: { 'qwen35.context_length': 24576 } }));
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
      const step = scriptRef.queue.shift() || { content: 'Local done.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const msg = { role: 'assistant', content: step.content || '' };
      if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
        msg.tool_calls = step.tool_calls.map((tc, idx) => ({
          id: tc.id || `call_${idx + 1}`,
          function: { name: tc.name, arguments: tc.arguments || {} },
        }));
      }
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: msg, done: false })}\n`);
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 80, eval_count: 14 })}\n`);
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
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for chat ${chatId} turn status in [${statuses.join(', ')}]`);
}

test('F019-32.1 (SCREENSHOT-UX): Bottom statusbar CSS keeps .fb-status-ext-btn and #status-git-badge non-shrinking while .fb-status-runtime-text absorbs flex ellipsis', () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');
  const extractRule = (selector) => {
    const idx = css.indexOf(selector);
    assert.notEqual(idx, -1, `Expected selector "${selector}" in public/styles.css`);
    const open = css.indexOf('{', idx);
    const close = css.indexOf('}', open);
    return css.slice(open + 1, close);
  };

  const leftRule = extractRule('.fb-status-left');
  assert.match(leftRule, /flex:\s*0\s+0\s+auto/);
  assert.equal(/overflow:\s*hidden/.test(leftRule), false, '.fb-status-left must not clip .fb-status-ext-btn');

  const wsBtnRule = extractRule('.fb-status-ws-btn {');
  assert.match(wsBtnRule, /max-width:\s*210px/);
  assert.match(wsBtnRule, /flex-shrink:\s*1/);

  const nonShrinkIdx = css.indexOf('.fb-status-perm-btn,');
  assert.notEqual(nonShrinkIdx, -1);
  const nonShrinkBlock = css.slice(nonShrinkIdx, css.indexOf('}', nonShrinkIdx) + 1);
  assert.ok(nonShrinkBlock.includes('.fb-status-ext-btn'), '.fb-status-ext-btn must be in non-shrinking rule');
  assert.ok(nonShrinkBlock.includes('#status-git-badge'), '#status-git-badge must be in non-shrinking rule');
  assert.match(nonShrinkBlock, /flex-shrink:\s*0/);

  const rtRule = extractRule('.fb-status-runtime-text {');
  assert.match(rtRule, /flex:\s*1\s+1\s+140px/);
  assert.match(rtRule, /min-width:\s*90px/);
  assert.match(rtRule, /overflow:\s*hidden/);
  assert.match(rtRule, /text-overflow:\s*ellipsis/);
});

test('F019-32.2 (CACHE-04): >= 200K-context Cloud persists 9.5 KB fs_read & 28 KB multi-tool turns in wire_tool_history, replays byte-identically on Cloud, and compacts <= 1,800 chars on Local switch (Exploit E2)', async () => {
  // Confirm unit defaults (1800/4800 and 5200/18000) remain intact (F019-29.2)
  const msg95 = [
    { role: 'user', content: 'read' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'u1', function: { name: 'fs_read', arguments: { path: 'm.js' } } }] },
    { role: 'tool', tool_call_id: 'u1', name: 'fs_read', content: JSON.stringify({ ok: true, content: 'M'.repeat(9500) }) },
  ];
  assert.equal(buildImmutableWireToolHistory(msg95), null);
  assert.equal(buildImmutableWireToolHistory(msg95, null, { maxSingleChars: 5200, maxTotalChars: 18000 }), null);
  assert.ok(Array.isArray(buildImmutableWireToolHistory(msg95, null, { maxSingleChars: 12000, maxTotalChars: 36000 })));

  const ollamaScript = { queue: [], requests: [] };
  const mockOllama = createScriptedOllama(ollamaScript);
  const ollamaUrl = await listenEphemeral(mockOllama);

  const cloudPayloads = [];
  const cloudQueue = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'anthropic/claude-haiku-5.5',
              name: 'Claude Haiku 5.5',
              context_length: 200000,
              supported_parameters: ['tools', 'cache_control'],
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/chat/completions') {
      let raw = '';
      for await (const ch of req) raw += ch;
      cloudPayloads.push(JSON.parse(raw));
      const next = cloudQueue.shift() || { content: 'Cloud done.' };
      sendOpenAiSse(res, next);
      return;
    }
    res.writeHead(404).end();
  });
  const cloudUrl = await listenEphemeral(mockCloud);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc25-cache04-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc25-cache04-00000000');

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    openRouterBaseUrl: cloudUrl,
    secretStore,
  });
  const { url } = await app.start();
  try {
    await app.openRouter.listModels({ refresh: true });
    const created = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5', tools_enabled: true },
      })
    ).data.chat;
    const chatId = created.id;
    fs.mkdirSync(created.workspace_root, { recursive: true });
    // 9.5 KB single file (> 5.2 KB, <= 12 KB) + three ~9.1 KB files (~27.8 KB total > 18 KB, <= 36 KB)
    fs.writeFileSync(path.join(created.workspace_root, 'engine95.mjs'), `// engine\n${'A'.repeat(9480)}\n`, 'utf8');
    fs.writeFileSync(path.join(created.workspace_root, 'part1.mjs'), `// p1\n${'B'.repeat(9100)}\n`, 'utf8');
    fs.writeFileSync(path.join(created.workspace_root, 'part2.mjs'), `// p2\n${'C'.repeat(9100)}\n`, 'utf8');
    fs.writeFileSync(path.join(created.workspace_root, 'part3.mjs'), `// p3\n${'D'.repeat(9100)}\n`, 'utf8');

    // Turn 1: single 9.5 KB fs_read -> must persist in disposition.wire_tool_history on 200K Cloud model
    cloudQueue.push(
      { toolCalls: [{ id: 'tc_95', name: 'fs_read', arguments: { path: 'engine95.mjs' } }] },
      { content: 'Analyzed engine95.mjs.' },
    );
    await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Read engine95.mjs' }),
    }).then((r) => r.text());
    const t1Done = await waitTurnStatus(url, chatId, ['completed']);
    const wh1 = t1Done.turn.disposition?.wire_tool_history;
    assert.ok(Array.isArray(wh1) && wh1.length === 2, '200K Cloud Turn 1 with 9.5 KB fs_read MUST persist wire_tool_history');
    const persistedTool1 = wh1.find((m) => m.role === 'tool' && m.tool_call_id === 'tc_95');
    assert.ok(persistedTool1 && persistedTool1.content.length > 9400 && persistedTool1.content.length <= 12000);

    // Turn 2: verifies Turn 1's 9.5 KB fs_read replays byte-identically on Cloud AND executes ~28 KB 3-file coding batch
    const turn2StartIdx = cloudPayloads.length;
    cloudQueue.push(
      {
        toolCalls: [
          { id: 'tc_p1', name: 'fs_read', arguments: { path: 'part1.mjs' } },
          { id: 'tc_p2', name: 'fs_read', arguments: { path: 'part2.mjs' } },
          { id: 'tc_p3', name: 'fs_read', arguments: { path: 'part3.mjs' } },
        ],
      },
      { content: 'Analyzed all 3 parts (~28 KB).' },
    );
    await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Now read part1.mjs, part2.mjs, and part3.mjs.' }),
    }).then((r) => r.text());
    const t2Done = await waitTurnStatus(url, chatId, ['completed']);

    const turn2Call1 = cloudPayloads[turn2StartIdx];
    const replayedOnCloud = turn2Call1.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'tc_95');
    assert.ok(replayedOnCloud, 'Turn 2 Cloud wire payload must replay tc_95');
    assert.equal(replayedOnCloud.content, persistedTool1.content, 'Turn 2 Cloud replay of 9.5 KB fs_read MUST be byte-identical');

    const wh2 = t2Done.turn.disposition?.wire_tool_history;
    assert.ok(Array.isArray(wh2), '200K Cloud Turn 2 with ~28 KB multi-tool output MUST persist wire_tool_history');
    const wh2TotalLen = JSON.stringify(wh2).length;
    assert.ok(wh2TotalLen > 27000 && wh2TotalLen <= 36000, `Expected 27K..36K persisted wire_tool_history, got ${wh2TotalLen}`);

    // Exploit E2: Switch Cloud -> Local Ollama (24K RAM) -> all replayed tool results compact <= 1,800 chars!
    await reqJson(url, `/api/chats/${chatId}`, {
      method: 'PATCH',
      body: { provider: 'ollama', selected_model: 'qwen3.5:9b' },
    });
    ollamaScript.queue.push({ content: 'Local summary after Cloud switch.' });
    await fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Summarize locally.' }),
    }).then((r) => r.text());
    await waitTurnStatus(url, chatId, ['completed']);

    assert.equal(ollamaScript.requests.length, 1);
    const localToolMsgs = ollamaScript.requests[0].messages.filter((m) => m.role === 'tool');
    assert.ok(localToolMsgs.length >= 1);
    for (const tm of localToolMsgs) {
      assert.ok(
        tm.content.length <= 1800,
        `Exploit E2: Cloud -> Local tool replay MUST compact <= 1,800 chars, got ${tm.content.length}`,
      );
    }
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    await closeServer(mockCloud);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-32.3 (UX-1): tools_enabled=false honors Tier-1 KYU & feedback style on Local, withholds on exclude_all Cloud, and adds 0 bytes when 0 memories exist', async () => {
  const ollamaScript = { queue: [], requests: [] };
  const mockOllama = createScriptedOllama(ollamaScript);
  const ollamaUrl = await listenEphemeral(mockOllama);

  const cloudPayloads = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5', context_length: 200000, supported_parameters: ['tools', 'cache_control'] }],
        }),
      );
      return;
    }
    if (req.url === '/chat/completions') {
      let raw = '';
      for await (const ch of req) raw += ch;
      cloudPayloads.push({ raw, json: JSON.parse(raw) });
      sendOpenAiSse(res, { content: 'Cloud tools-off reply.' });
      return;
    }
    res.writeHead(404).end();
  });
  const cloudUrl = await listenEphemeral(mockCloud);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc25-ux1-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc25-ux1-00000000');

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    openRouterBaseUrl: cloudUrl,
    secretStore,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true },
  });
  const { url } = await app.start();
  try {
    await app.openRouter.listModels({ refresh: true });

    // 1. Zero memories stored -> 0 extra prompt bytes on tools_enabled=false (F018RC2-3 parity)
    const cleanChatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: false },
      })
    ).data.chat.id;
    ollamaScript.queue.push({ content: 'Clean zero-memory reply.' });
    await fetch(`${url}/api/chats/${cleanChatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello plain chat.' }),
    }).then((r) => r.text());
    await waitTurnStatus(url, cleanChatId, ['completed']);
    assert.equal(
      JSON.stringify(ollamaScript.requests[0].messages).includes('Active owner-stated personal preferences'),
      false,
      '0 memories must add 0 Tier-1 preference bytes when tools_enabled=false',
    );

    // 2. Save Tier-1 KYU core preference + thumbs-down response_feedback_style preference
    app.continuity.saveExplicitFromUi({
      ownerId: app.config.ownerId,
      key: 'founder_brief_rule',
      value: 'Lead every brief with a 2-bullet executive summary',
      category: 'core_preference',
      sensitivity: 'ordinary',
    });
    app.continuity.saveExplicitFromUi({
      ownerId: app.config.ownerId,
      key: 'response_feedback_style',
      value: 'Keep responses concise and skip introductory filler',
      category: 'preference',
      sensitivity: 'ordinary',
    });

    ollamaScript.requests.length = 0;
    ollamaScript.queue.push({ content: 'Concise 2-bullet local reply.' });
    await fetch(`${url}/api/chats/${cleanChatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Draft my afternoon update.' }),
    }).then((r) => r.text());
    await waitTurnStatus(url, cleanChatId, ['completed']);

    const localSys = ollamaScript.requests[0].messages.find((m) => m.role === 'system');
    assert.ok(localSys, 'Local tools_enabled=false turn with Tier-1 KYU preferences must include system prompt');
    assert.match(localSys.content, /Active owner-stated personal preferences:/);
    assert.match(localSys.content, /founder_brief_rule: Lead every brief with a 2-bullet executive summary/);
    assert.match(localSys.content, /response_feedback_style: Keep responses concise and skip introductory filler/);

    // 3. Cloud tools_enabled=false under default exclude_all -> 0 memory leaked!
    const cloudOffChatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5', tools_enabled: false },
      })
    ).data.chat.id;
    await fetch(`${url}/api/chats/${cloudOffChatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Draft cloud afternoon update.' }),
    }).then((r) => r.text());
    const cloudOffDone = await waitTurnStatus(url, cloudOffChatId, ['completed']);

    assert.equal(cloudPayloads.length, 1);
    assert.equal(cloudPayloads[0].raw.includes('founder_brief_rule'), false);
    assert.equal(cloudPayloads[0].raw.includes('response_feedback_style'), false);
    assert.equal(cloudPayloads[0].raw.includes('2-bullet executive summary'), false);
    assert.equal(
      cloudOffDone.turn.metrics.cache_strategy,
      'below_explicit_floor_no_tools',
      'tools_enabled=false explicit-family Cloud turn must report below_explicit_floor_no_tools instead of explicit_markers_suppressed_unsafe_prefix',
    );
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    await closeServer(mockCloud);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-32.4 (UX-3, README Benchmark & <= +35 Net src/ LOC Zero-Bloat Gate): Honest cache_strategy on tools_enabled=false vs MCP P0-2, README 8-family table, and RC25 zero-bloat lock', async () => {
  const MOCK_MCP_SERVER = path.join(REPO_ROOT, 'tests', 'foundation_016', 'fixtures', 'mock_mcp_server.mjs');
  const intercepted = [];
  const origFetch = globalThis.fetch;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc25-ux3-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc25-ux3-00000000');

  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u.startsWith('https://openrouter.ai/api/v1')) {
      if (u.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5', context_length: 200000, supported_parameters: ['tools', 'cache_control'] },
              { id: 'google/gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', context_length: 1000000, supported_parameters: ['tools', 'cache_control'] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.endsWith('/chat/completions')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        intercepted.push(parsed);
        const sse = [
          `data: ${JSON.stringify({ id: 'c1', model: parsed.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'Verified.' }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: 'c1', model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 6, total_tokens: 126 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
    }
    return origFetch(input, init);
  };

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    openRouterBaseUrl: 'https://openrouter.ai/api/v1',
    secretStore,
  });
  const { url } = await app.start();
  try {
    await app.openRouter.listModels({ refresh: true });

    // 1. tools_enabled=false on Claude & Gemini -> 0 cache_control markers + honest below_explicit_floor_no_tools
    for (const model of ['anthropic/claude-haiku-5.5', 'google/gemini-3.5-flash-lite']) {
      const cId = (
        await reqJson(url, '/api/chats', {
          method: 'POST',
          body: { provider: 'openrouter', selected_model: model, tools_enabled: false },
        })
      ).data.chat.id;
      await origFetch(`${url}/api/chats/${cId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Quick no-tools check' }),
      }).then((r) => r.text());
      const done = await waitTurnStatus(url, cId, ['completed']);
      assert.equal(done.turn.metrics.cache_strategy, 'below_explicit_floor_no_tools');
      assert.notEqual(done.turn.metrics.cache_strategy, 'explicit_markers_suppressed_unsafe_prefix');
      assert.equal(JSON.stringify(intercepted[intercepted.length - 1]).includes('cache_control'), false);
    }

    // 2. Authorized untrusted MCP tool with tools_enabled=true -> STILL reports explicit_markers_suppressed_unsafe_prefix (F016c P0-2)!
    await reqJson(url, '/api/extensions', {
      method: 'POST',
      body: { id: 'rc25-mcp', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [MOCK_MCP_SERVER] } },
    });
    await reqJson(url, '/api/extensions/rc25-mcp/discover', { method: 'POST', body: {} });
    await reqJson(url, '/api/extensions/rc25-mcp', {
      method: 'PATCH',
      body: { enabled: true, tool_authorizations: { mcp__rc25_mcp__get_note: { authorized: true, approval_mode: 'allow_readonly' } } },
    });
    const mcpChatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5', tools_enabled: true },
      })
    ).data.chat.id;
    await origFetch(`${url}/api/chats/${mcpChatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'MCP tools-on check' }),
    }).then((r) => r.text());
    const mcpDone = await waitTurnStatus(url, mcpChatId, ['completed']);
    assert.equal(mcpDone.turn.metrics.cache_strategy, 'explicit_markers_suppressed_unsafe_prefix');
  } finally {
    globalThis.fetch = origFetch;
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. README 8-Family Benchmark & RC25 Zero-Bloat Gate vs foundation-019-desktop-rc24-frozen
  assert.equal(APP_VERSION, '1.0.4');
  assert.equal(DEFAULT_PORT, 41866);
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  for (const needle of ['8-Family Iterative Coding', '6,876,162', '83.4%', '$0.3487', 'tencent/hy4-flash']) {
    assert.ok(readme.includes(needle), `README.md must showcase benchmark fact "${needle}"`);
  }
  const rulesDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'OPENROUTER-ENGINEERING-RULES.md'), 'utf8');
  assert.ok(rulesDoc.includes('12000') && rulesDoc.includes('36000') && rulesDoc.includes('5,200 / 18,000'));

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  let _hasTags = false;
  try {
    execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc24-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' });
    execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc25-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' });
    _hasTags = true;
  } catch { _hasTags = false; }
  if (_hasTags) {
  const addedSrcFiles = execFileSync(
    'git',
    ['diff', '--diff-filter=A', '--name-only', 'foundation-019-desktop-rc24-frozen', 'foundation-019-desktop-rc25-frozen', '--', 'src/'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).trim();
  assert.equal(addedSrcFiles, '', `Expected 0 new src/ files vs RC24, found: ${addedSrcFiles}`);

  const numstat = execFileSync(
    'git',
    ['diff', '--numstat', 'foundation-019-desktop-rc24-frozen', 'foundation-019-desktop-rc25-frozen', '--', 'src/'],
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
  assert.ok(netLoc <= 35, `Expected net src/ LOC strictly <= +35 vs RC24, got ${netLoc} (+${added}/-${deleted})`);
  }
});
