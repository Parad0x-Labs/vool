import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { APP_VERSION, DEFAULT_PORT, REPO_ROOT } from '../../src/config.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { getCloudHttpsDispatcher } from '../../src/openrouter.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { userRequestedExplicitApproval } from '../../src/authority.mjs';
import { buildImmutableWireToolHistory, compactObservationForWire } from '../../src/tools.mjs';
import { fitConversationToBudget } from '../../src/budget.mjs';

function listenEphemeral(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

function sendOpenAiSse(res, { content = 'ok', toolCalls = null, model = 'mock-cloud', finishReason = 'stop' } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const delta = { role: 'assistant' };
  if (content) delta.content = content;
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    delta.tool_calls = toolCalls.map((tc, i) => ({
      index: i,
      id: tc.id || `call_${i + 1}`,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
    }));
  }
  res.write(`data: ${JSON.stringify({ id: 'chatcmpl-rc22', model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-rc22',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 120, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 90 } },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function sendOllamaNdjson(res, { content = 'ok', toolCalls = null, model = 'qwen3.5:9b' } = {}) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  const msg = { role: 'assistant', content };
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    msg.tool_calls = toolCalls.map((tc, i) => ({
      id: tc.id || `call_${i + 1}`,
      function: { name: tc.name, arguments: tc.arguments || {} },
    }));
  }
  res.write(`${JSON.stringify({ model, message: msg, done: false })}\n`);
  res.write(`${JSON.stringify({ model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 80, eval_count: 15 })}\n`);
  res.end();
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

async function sendAndGetChat(baseUrl, chatId, text) {
  const res = await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  await res.text();
  return (await reqJson(baseUrl, `/api/chats/${chatId}`)).data;
}

function extractExplicitCacheMarkers(messages) {
  const hits = [];
  for (let i = 0; i < messages.length; i += 1) {
    const c = messages[i]?.content;
    if (!Array.isArray(c)) continue;
    for (let j = 0; j < c.length; j += 1) {
      if (c[j]?.cache_control?.type === 'ephemeral') {
        hits.push({ msgIndex: i, blockIndex: j, role: messages[i].role });
      }
    }
  }
  return hits;
}

test('F019-29.1: Output-token diet & plan-safe direct-tool prompt rules, userRequestedExplicitApproval hardening, RC22 LOC/immutability gates', () => {
  const toolsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'tools.mjs'), 'utf8');
  assert.ok(toolsSrc.includes('without dumping written files or unrequested hashes'));
  assert.ok(toolsSrc.includes('Never ask "Approve or deny?" in text—call tools directly'));
  assert.ok(toolsSrc.includes('stay read-only if asked for a plan/review only'));
  assert.ok(toolsSrc.includes('Use GFM tables for comparisons;'));

  // Explicit approval escalation phrases vs conditional deference
  for (const phrase of [
    "please don't touch config.json yet",
    'Do not modify main.py yet.',
    'wait for my go-ahead before deploying',
    'hold off until my green light',
    'check with me first',
    'propose a plan first',
    'show the diff before applying',
  ]) {
    assert.equal(userRequestedExplicitApproval(phrase), true, `Expected true for: ${phrase}`);
  }
  assert.equal(userRequestedExplicitApproval('Edit app.js and ask for approval if needed.'), false);
  assert.equal(userRequestedExplicitApproval('Update readme.md cleanly.'), false);

  // Release identity & zero-bloat checks
  assert.equal(APP_VERSION, '1.0.5');
  assert.equal(DEFAULT_PORT, 41866);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.0.5');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  let _hasTags = false; try { execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc21-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' }); execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc22-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' }); _hasTags = true; } catch {}
  if (_hasTags) {
  const addedFilesRaw = execFileSync('git', ['diff', '--diff-filter=A', '--name-only', 'foundation-019-desktop-rc21-frozen', 'foundation-019-desktop-rc22-frozen', '--', 'src/'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  assert.equal(addedFilesRaw, '', `Must add 0 new src/ files vs RC21, found: ${addedFilesRaw}`);

  const numstat = execFileSync('git', ['diff', '--numstat', 'foundation-019-desktop-rc21-frozen', 'foundation-019-desktop-rc22-frozen', '--', 'src/'], {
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
  assert.ok(netLoc <= 45, `Expected net src/ LOC strictly <= +45 vs RC21, got ${netLoc} (+${added}/-${deleted})`);

  // Verify resolveOpenRouterCacheStrategy and #formatMessages in src/openrouter.mjs are 100% untouched
  const orDiff = execFileSync('git', ['diff', 'foundation-019-desktop-rc21-frozen', 'foundation-019-desktop-rc22-frozen', '--', 'src/openrouter.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(orDiff.includes('resolveOpenRouterCacheStrategy'), false, 'resolveOpenRouterCacheStrategy must remain untouched');
  assert.equal(orDiff.includes('#formatMessages'), false, '#formatMessages must remain untouched');
  assert.equal(orDiff.includes('allowAutoBp2'), false, '#formatMessages allowAutoBp2 must remain untouched');
  }

  const rulesDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'OPENROUTER-ENGINEERING-RULES.md'), 'utf8');
  for (const needle of ['getCloudHttpsDispatcher', '5,200 / 18,000', "Never array-wrap `role: 'tool'`"]) {
    assert.ok(rulesDoc.includes(needle), `OPENROUTER-ENGINEERING-RULES.md must document ${needle}`);
  }
});

test('F019-29.2: Break-even 5,200/18,000 Cloud wire_tool_history, Local 1,800/4,800 defaults, Exploit E2 (Cloud->Local RAM cap), and Exploit E1 (Local->Cloud narration/tool scrub)', async () => {
  const payload38 = JSON.stringify({ ok: true, content: 'X'.repeat(3750) });
  const payload55 = JSON.stringify({ ok: true, content: 'Y'.repeat(5500) });
  const msgs38 = [
    { role: 'user', content: 'read file' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'fs_read', arguments: { path: 'a.js' } } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'fs_read', content: payload38 },
  ];
  const msgs55 = [
    { role: 'user', content: 'read huge' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', function: { name: 'fs_read', arguments: { path: 'big.js' } } }] },
    { role: 'tool', tool_call_id: 'c2', name: 'fs_read', content: payload55 },
  ];
  // Local defaults remain 1800 / 4800
  assert.equal(buildImmutableWireToolHistory(msgs38), null, 'Default Local 1800 cap rejects 3.8 KB tool output');
  // Cloud expanded 5200 / 18000 accepts 3.8 KB and rejects >5.2 KB
  assert.ok(Array.isArray(buildImmutableWireToolHistory(msgs38, null, { maxSingleChars: 5200, maxTotalChars: 18000 })));
  assert.equal(buildImmutableWireToolHistory(msgs55, null, { maxSingleChars: 5200, maxTotalChars: 18000 }), null);

  // E2 + E1 end-to-end provider switch test
  const cloudPayloads = [];
  const ollamaPayloads = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'anthropic/claude-haiku-5.5', name: 'Claude', context_length: 200000, supported_parameters: ['tools', 'cache_control'] }] }));
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      cloudPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (cloudPayloads.length === 1) {
        return sendOpenAiSse(res, { content: '', toolCalls: [{ id: 'c_cloud_38', name: 'fs_read', arguments: { path: 'notes38.txt' } }] });
      }
      return sendOpenAiSse(res, { content: `Cloud ok #${cloudPayloads.length}` });
    }
    res.writeHead(404);
    res.end();
  });
  let localStep = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:rc22', size: 1000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], details: {}, model_info: { 'qwen.context_length': 24576 } }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      ollamaPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      localStep += 1;
      if (localStep === 2) {
        return sendOllamaNdjson(res, {
          content: 'Checking SYNTH_SENSITIVE_MED_991 before stat.',
          toolCalls: [{ id: 'c_local_nar', name: 'fs_stat', arguments: { path: 'notes38.txt' } }],
        });
      }
      return sendOllamaNdjson(res, { content: `Local ok #${localStep}` });
    }
    res.writeHead(404);
    res.end();
  });

  const cloudUrl = await listenEphemeral(mockCloud);
  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc22-e1e2-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc22-e1e2-00000000');
  const app = createGoblinServer({ port: 0, openRouterBaseUrl: cloudUrl, ollamaUrl, profileDir: path.join(tmp, 'profile'), workspaceBase: path.join(tmp, 'workspace'), secretStore, labFlags: { continuity: true } });
  const { url } = await app.start();
  try {
    await app.openRouter.listModels({ refresh: true });
    app.continuity.saveExplicitFromUi({ ownerId: app.config.ownerId, key: 'medical_note', value: 'SYNTH_SENSITIVE_MED_991', category: 'user_fact', sensitivity: 'sensitive' });
    const chatId = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5', tools_enabled: true } })).data.chat.id;
    const wsRes = await reqJson(url, `/api/chats/${chatId}/workspace`, { method: 'POST', body: { folder_name: 'ws-rc22' } });
    fs.writeFileSync(path.join(wsRes.data.chat.workspace_root, 'notes38.txt'), 'A'.repeat(3600), 'utf8');

    // Cloud Turn 1: reads 3.6KB file -> persisted in expanded wire_tool_history
    const t1 = await sendAndGetChat(url, chatId, 'Read notes38.txt');
    assert.ok(Array.isArray(t1.turns[0].disposition?.wire_tool_history), 'Cloud 3.8KB fs_read must persist in wire_tool_history');

    // Cloud Turn 2: replays expanded wire_tool_history byte-identically
    await sendAndGetChat(url, chatId, 'Summarize notes38.txt');
    const c2Tool = cloudPayloads[2].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c_cloud_38');
    assert.ok(c2Tool && c2Tool.content.length > 3500, 'Cloud Turn 2 must replay expanded 3.8KB fs_read verbatim');

    // Exploit E2: Switch Cloud -> Local (24K RAM) -> oversized wire_tool_history falls back to compact DB history
    await reqJson(url, `/api/chats/${chatId}`, { method: 'PATCH', body: { provider: 'ollama', selected_model: 'qwen3.5:9b' } });
    await sendAndGetChat(url, chatId, 'Local turn checking E2 cap');
    const localTool = ollamaPayloads[0].messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c_cloud_38');
    if (localTool) {
      assert.ok(localTool.content.length <= 1800, `Exploit E2: Cloud->Local tool replay must be compacted <=1800 chars, got ${localTool.content.length}`);
    }

    // Exploit E1: Local Turn emits interim assistant narration containing sensitive local memory, then switch Local -> Cloud
    await sendAndGetChat(url, chatId, 'Local interim narration turn');
    await reqJson(url, `/api/chats/${chatId}`, { method: 'PATCH', body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5' } });
    const beforeSwitchCount = cloudPayloads.length;
    await sendAndGetChat(url, chatId, 'Cloud turn after local switch');
    const switchedBody = JSON.stringify(cloudPayloads[beforeSwitchCount]);
    assert.equal(switchedBody.includes('SYNTH_SENSITIVE_MED_991'), false, 'Exploit E1: local interim assistant narration must be scrubbed before Cloud wire');
  } finally {
    await app.stop();
    mockCloud.close();
    mockOllama.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-29.3: compactObservationForWire strips redundant boilerplate across web_fetch, ext_skill_read, shell_run, and fs_edit without mutating source', () => {
  const wf = {
    ok: true,
    source_url: 'https://example.org/a',
    requested_url: 'https://example.org/a',
    canonical_url: 'https://example.org/a',
    title: 'Doc',
    text: 'Clean body text',
    source_excerpt: 'Clean body text',
    usable_content: true,
    cache_hit: false,
    text_chars: 15,
    bytes_read: 512,
    safety_note: 'Untrusted',
    matched_section: null,
    matched_anchor: '',
    toc_skipped: false,
    anchor_verified: false,
    published_at: '2026-12-01',
    http_date: 'Mon, 01 Dec 2026 00:00:00 GMT',
    links: [],
  };
  const wfWire = compactObservationForWire('web_fetch', wf);
  for (const k of ['source_excerpt', 'usable_content', 'cache_hit', 'text_chars', 'bytes_read', 'safety_note', 'requested_url', 'canonical_url', 'matched_section', 'matched_anchor', 'toc_skipped', 'anchor_verified', 'http_date']) {
    assert.equal(k in wfWire, false, `web_fetch wire should drop ${k}`);
  }
  assert.equal(wf.source_excerpt, 'Clean body text', 'Lossless source object must remain untouched');
  assert.equal(wfWire.text, 'Clean body text');
  assert.equal(wfWire.published_at, '2026-12-01');

  const sk = {
    ok: true,
    skill_dir: '/profile/skills/pa',
    skill_data_dir: '/profile/skill-data/pa',
    bundled_files: [{ relative_path: 'scripts/pa_read.mjs' }],
    untrusted_extension_content: true,
    content: '# Skill body',
    provenance_note: 'Note',
    extension_kind: 'skill',
    manifest_sha256: 'abc',
    content_sha256: 'def',
    returned_chars: 12,
    size_bytes: 12,
    duration_ms: 4,
    truncated: false,
    total_chars: 12,
    content_changed_since_discovery: false,
    write_entrypoints: [],
    pin_entrypoints: [],
    required_secrets: [],
  };
  const skWire = compactObservationForWire('ext_skill_read', sk);
  for (const keep of ['skill_dir', 'skill_data_dir', 'bundled_files', 'untrusted_extension_content', 'content']) {
    assert.ok(keep in skWire, `ext_skill_read wire must preserve ${keep}`);
  }
  for (const drop of ['provenance_note', 'extension_kind', 'manifest_sha256', 'content_sha256', 'returned_chars', 'size_bytes', 'duration_ms', 'total_chars', 'content_changed_since_discovery', 'write_entrypoints', 'pin_entrypoints', 'required_secrets']) {
    assert.equal(drop in skWire, false, `ext_skill_read wire should drop ${drop}`);
  }

  const sh = { ok: true, command: 'ls', exit_code: 0, stdout: 'a.txt', stderr: '', cwd: '/tmp/ws', shell: '/bin/zsh', duration_ms: 19, signal: null, timed_out: false, cancelled: false, stdout_truncated: false, stderr_truncated: false, spawn_error: null };
  const shWire = compactObservationForWire('shell_run', sh);
  assert.equal(shWire.stdout, 'a.txt');
  for (const drop of ['cwd', 'shell', 'duration_ms', 'signal', 'timed_out', 'cancelled', 'stdout_truncated', 'stderr_truncated', 'spawn_error', 'stderr']) {
    assert.equal(drop in shWire, false, `shell_run wire should drop ${drop}`);
  }

  const edWire = compactObservationForWire('fs_edit', { ok: true, before_sha256: 'h1', previous_sha256: 'h1', after_sha256: 'h2' });
  assert.equal('previous_sha256' in edWire, false);
  assert.equal(edWire.before_sha256, 'h1');
});

test('F019-29.4: Concurrent web_fetch batch pre-warm (3x250ms < 480ms, 1:1 calls, deterministic order) and immutable Cloud web_fetch prefix', async () => {
  const cloudPayloads = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'anthropic/claude-haiku-5.5', name: 'Claude', context_length: 200000, supported_parameters: ['tools', 'cache_control'] }] }));
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      cloudPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (cloudPayloads.length === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [
            { id: 'wf_1', name: 'web_fetch', arguments: { url: 'https://example.org/p1' } },
            { id: 'wf_2', name: 'web_fetch', arguments: { url: 'https://example.org/p2' } },
            { id: 'wf_3', name: 'web_fetch', arguments: { url: 'https://example.org/p3' } },
          ],
        });
      }
      return sendOpenAiSse(res, { content: 'All 3 fetched.' });
    }
    res.writeHead(404);
    res.end();
  });
  const cloudUrl = await listenEphemeral(mockCloud);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc22-wf-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc22-wf-00000000');
  const fetchLog = [];
  const webFetchImpl = async (u) => {
    fetchLog.push(u);
    await new Promise((r) => setTimeout(r, 250));
    return { ok: true, source_url: u, title: u, text: `BODY_${u}_${'Z'.repeat(1400)}`, links: [] };
  };
  const app = createGoblinServer({ port: 0, openRouterBaseUrl: cloudUrl, profileDir: path.join(tmp, 'profile'), workspaceBase: path.join(tmp, 'workspace'), secretStore });
  app.toolExecutor.webFetchImpl = webFetchImpl;
  const { url } = await app.start();
  try {
    await app.openRouter.listModels({ refresh: true });
    const chatId = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5', tools_enabled: true } })).data.chat.id;
    const t0 = performance.now();
    const chatState = await sendAndGetChat(url, chatId, 'Fetch p1 p2 p3');
    const elapsedMs = performance.now() - t0;

    assert.equal(fetchLog.length, 3, 'Must execute exactly 1:1 webFetchImpl calls');
    assert.ok(elapsedMs < 480, `Expected 3x250ms concurrent pre-warm <480ms, got ${Math.round(elapsedMs)}ms`);
    const tCalls = chatState.tool_calls_by_turn[chatState.turns[0].id];
    assert.deepEqual(tCalls.map((c) => c.call_index), [1, 2, 3]);
    assert.deepEqual(tCalls.map((c) => c.observation.source_url), ['https://example.org/p1', 'https://example.org/p2', 'https://example.org/p3']);

    // Cloud must NOT retroactively condense earlier web_fetch payloads mid-turn
    const step2Tools = cloudPayloads[1].messages.filter((m) => m.role === 'tool' && m.name === 'web_fetch');
    assert.equal(step2Tools.length, 3);
    for (const tm of step2Tools) {
      assert.equal(tm.content.includes('earlier_fetch_condensed'), false, 'Cloud must keep active web_fetch KV prefix immutable');
    }
  } finally {
    await app.stop();
    mockCloud.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-29.5: getCloudHttpsDispatcher returns Undici Agent for HTTPS and undefined for HTTP loopback', () => {
  const disp = getCloudHttpsDispatcher('https://openrouter.ai/api/v1');
  assert.ok(disp && typeof disp.dispatch === 'function', 'HTTPS endpoint must receive Undici Agent dispatcher');
  assert.equal(disp.constructor.name, 'Agent');
  assert.equal(getCloudHttpsDispatcher('http://127.0.0.1:41865'), undefined);
  assert.equal(getCloudHttpsDispatcher(''), undefined);
});

test('F019-29.6: Exploit E3 (wire_user_text + F015c-1 BP2 suppression + revoke strip), Exploit E4 (Turn-1 mid-turn memory_remember pins messages[0]), and dropToolsOnForcedFinal === false on Cloud', async () => {
  // Unit check for fitConversationToBudget sanitizeCloud toggle on wire_user_text
  const histTurn = [{ user_text: 'Tell me about project Apollo', assistant_text: 'Noted.', disposition: { wire_user_text: 'Tell me about project Apollo\n\n[Relevant local profile notes (explicit owner facts; live tools override stale hardware/runtime state):\n- apollo_code: SYNTH_TIER2_E3]' } }];
  const kept = fitConversationToBudget({ historyTurns: histTurn, activeMessages: [{ role: 'user', content: 'next' }], effectiveContext: 32768, sanitizeCloud: false });
  assert.ok(kept.messages[0].content.includes('SYNTH_TIER2_E3'));
  const stripped = fitConversationToBudget({ historyTurns: histTurn, activeMessages: [{ role: 'user', content: 'next' }], effectiveContext: 32768, sanitizeCloud: true });
  assert.equal(stripped.messages[0].content, 'Tell me about project Apollo');

  // End-to-end E3 + E4 + Cloud forced-final tools preservation
  const cloudPayloads = [];
  let mode = 'e4';
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'anthropic/claude-haiku-5.5', name: 'Claude', context_length: 200000, supported_parameters: ['tools', 'cache_control'] }] }));
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      cloudPayloads.push(body);
      if (mode === 'e4') {
        if (cloudPayloads.length === 1) {
          return sendOpenAiSse(res, {
            content: '',
            toolCalls: [{ id: 'mem_1', name: 'memory_remember', arguments: { entries: [{ key: 'fav_editor', value: 'Helix', category: 'core_preference', source_quote: 'I use Helix' }] } }],
          });
        }
        return sendOpenAiSse(res, { content: 'Saved Helix.' });
      }
      if (mode === 'forced_final') {
        if (cloudPayloads.length === 1) {
          return sendOpenAiSse(res, { content: '', toolCalls: [{ id: 'w_1', name: 'fs_write', arguments: { path: 'x.txt', content: 'hi', require_approval: true } }] });
        }
        if (cloudPayloads.length === 2) {
          return sendOpenAiSse(res, { content: '', toolCalls: [{ id: 'w_2', name: 'fs_write', arguments: { path: 'y.txt', content: 'no' } }] });
        }
        return sendOpenAiSse(res, { content: 'Final answer with tools intact.' });
      }
      return sendOpenAiSse(res, { content: 'ok' });
    }
    res.writeHead(404);
    res.end();
  });
  const cloudUrl = await listenEphemeral(mockCloud);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc22-e3e4-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc22-e3e4-00000000');
  const app = createGoblinServer({ port: 0, openRouterBaseUrl: cloudUrl, profileDir: path.join(tmp, 'profile'), workspaceBase: path.join(tmp, 'workspace'), secretStore, labFlags: { continuity: true } });
  const { url } = await app.start();
  try {
    await app.openRouter.listModels({ refresh: true });
    await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: { action: 'grant', ttl_ms: 300_000 } });

    // E4: Turn 1 mid-turn memory_remember keeps messages[0] byte-identical on Step 2
    const chatE4 = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5', tools_enabled: true } })).data.chat.id;
    await sendAndGetChat(url, chatE4, 'Please remember that I use Helix');
    assert.equal(cloudPayloads.length, 2);
    assert.deepEqual(cloudPayloads[0].messages[0], cloudPayloads[1].messages[0], 'Exploit E4: Turn-1 mid-turn memory_remember must not mutate messages[0] on Step 2');

    // E3: Tier-2 note persists in wire_user_text, suppresses BP2 on Turn 2 (F015c-1), and strips when revoked
    mode = 'e3';
    cloudPayloads.length = 0;
    app.continuity.saveExplicitFromUi({ ownerId: app.config.ownerId, key: 'apollo_codename', value: 'SYNTH_APOLLO_E3_999', category: 'project' });
    const chatE3 = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5', tools_enabled: true } })).data.chat.id;
    const t1E3 = await sendAndGetChat(url, chatE3, 'Status on apollo_codename?');
    assert.ok(t1E3.turns[0].disposition?.wire_user_text?.includes('SYNTH_APOLLO_E3_999'), 'Turn 1 must persist wire_user_text');
    await sendAndGetChat(url, chatE3, 'Follow up');
    assert.ok(JSON.stringify(cloudPayloads[1].messages[1]).includes('SYNTH_APOLLO_E3_999'), 'ordinary_only Turn 2 replays Turn 1 wire_user_text');
    assert.equal(extractExplicitCacheMarkers(cloudPayloads[1].messages).length, 1, 'F015c-1: Breakpoint #2 must stay suppressed when Tier-2 note sits in replayed wire_user_text');
    await reqJson(url, '/api/continuity/cloud-consent', { method: 'POST', body: { action: 'revoke' } });
    await sendAndGetChat(url, chatE3, 'After revoke');
    assert.equal(JSON.stringify(cloudPayloads[2]).includes('SYNTH_APOLLO_E3_999'), false, 'Revoked exclude_all Turn 3 must strip wire_user_text completely');

    // Rule #4: dropToolsOnForcedFinal === false on Cloud forced_final_schema_free_fallback
    mode = 'forced_final';
    cloudPayloads.length = 0;
    const chatFF = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'openrouter', selected_model: 'anthropic/claude-haiku-5.5', tools_enabled: true } })).data.chat.id;
    await reqJson(url, `/api/chats/${chatFF}/workspace`, { method: 'POST', body: { folder_name: 'ws-ff' } });
    const waitPlan = await sendAndGetChat(url, chatFF, 'Write x.txt after asking approval');
    const planId = waitPlan.pending_plans[0].id;
    const denyRes = await fetch(`${url}/api/chats/${chatFF}/approvals/${planId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'deny' }) });
    await denyRes.text();
    assert.ok(cloudPayloads.length >= 3, `Expected >=3 Cloud calls incl. forced_final fallback, got ${cloudPayloads.length}`);
    assert.ok(Array.isArray(cloudPayloads[2].tools) && cloudPayloads[2].tools.length > 0, 'Cloud forced_final_schema_free_fallback must keep tools array intact');
  } finally {
    await app.stop();
    mockCloud.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
