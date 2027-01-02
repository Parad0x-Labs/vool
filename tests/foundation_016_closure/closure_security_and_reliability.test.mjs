import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { buildCompactLifecycleHistoryNote } from '../../src/tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, '../foundation_016/fixtures');
const SAMPLE_SKILL_DIR = path.join(FIXTURES_DIR, 'sample-skill');
const MOCK_MCP_SERVER = path.join(FIXTURES_DIR, 'mock_mcp_server.mjs');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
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

async function waitFor(fn, { timeoutMs = 10000, intervalMs = 15, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function sendOllamaNdjson(res, { content = 'ok', toolCalls = null } = {}) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  const msg = { role: 'assistant', content };
  if (toolCalls) {
    msg.tool_calls = toolCalls.map((tc, idx) => ({
      id: tc.id || `call_${idx + 1}`,
      function: { name: tc.name, arguments: tc.arguments || {} },
    }));
  }
  res.end(
    `${JSON.stringify({
      model: 'local-test:latest',
      message: msg,
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 400,
      eval_count: 14,
      load_duration: 1_000_000,
      prompt_eval_duration: 20_000_000,
      eval_duration: 30_000_000,
      total_duration: 51_000_000,
    })}\n`,
  );
}

function sendOpenAiSse(res, { content = 'cloud ok', toolCalls = null, model = 'anthropic/claude-3.5-haiku' } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  if (toolCalls && toolCalls.length > 0) {
    res.write(
      `data: ${JSON.stringify({
        id: 'cmpl_tc',
        model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: toolCalls.map((tc, idx) => ({
                index: idx,
                id: tc.id || `cloud_tc_${idx + 1}`,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
              })),
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'cmpl_tc',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 200, completion_tokens: 20 },
      })}\n\n`,
    );
  } else {
    res.write(
      `data: ${JSON.stringify({
        id: 'cmpl_txt',
        model,
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'cmpl_txt',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 200, completion_tokens: 10 },
      })}\n\n`,
    );
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

async function createClosureStack({ withCloud = false, secretMode = 'memory', profileDirOverride = null, labFlags = {} } = {}) {
  let ollamaHandler = null;
  let cloudHandler = null;
  const ollamaReqs = [];
  const cloudReqs = [];

  const ollamaServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'local-test:latest', digest: 'sha256:loc16c', size: 1000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const parsed = JSON.parse(bodyStr);
      ollamaReqs.push(parsed);
      if (ollamaHandler) return ollamaHandler(req, res, parsed, ollamaReqs.length);
    }
    return sendOllamaNdjson(res, { content: 'ok' });
  });
  await new Promise((r) => ollamaServer.listen(0, '127.0.0.1', r));
  const ollamaUrl = `http://127.0.0.1:${ollamaServer.address().port}`;

  let cloudServer = null;
  let cloudUrl = null;
  if (withCloud) {
    cloudServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            data: [
              {
                id: 'anthropic/claude-3.5-haiku',
                name: 'Claude 3.5 Haiku',
                context_length: 200000,
                supported_parameters: ['tools', 'cache_control'],
                pricing: { input_cache_read: '0.00000008', input_cache_write: '0.000001' },
              },
            ],
          }),
        );
      }
      const parsed = JSON.parse(bodyStr);
      cloudReqs.push(parsed);
      if (cloudHandler) return cloudHandler(req, res, parsed, cloudReqs.length);
      return sendOpenAiSse(res);
    });
    await new Promise((r) => cloudServer.listen(0, '127.0.0.1', r));
    cloudUrl = `http://127.0.0.1:${cloudServer.address().port}`;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f016c-'));
  const profileDir = profileDirOverride || path.join(tmp, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const secretStore = new SecretStore({ profileDir, mode: secretMode });

  const app = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase: path.join(tmp, 'ws'),
    ollamaUrl,
    ...(cloudUrl ? { openRouterBaseUrl: cloudUrl, openRouterRetryOptions: { maxRetries: 2, baseBackoffMs: 30, maxBackoffMs: 500 } } : {}),
    secretStore,
    labFlags,
  });
  const { url: baseUrl } = await app.start();

  return {
    app,
    baseUrl,
    tmp,
    profileDir,
    secretStore,
    ollamaReqs,
    cloudReqs,
    setOllamaHandler(fn) {
      ollamaHandler = fn;
    },
    setCloudHandler(fn) {
      cloudHandler = fn;
    },
    async close() {
      await app.stop();
      await new Promise((r) => ollamaServer.close(r));
      if (cloudServer) await new Promise((r) => cloudServer.close(r));
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

async function waitTurn(baseUrl, chatId, statuses = ['completed', 'waiting_approval', 'failed', 'cancelled']) {
  return waitFor(async () => {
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
    return null;
  });
}

test('P0-1: Cross-origin simple-CORS (text/plain, foreign Origin, cross-site Sec-Fetch-Site) & DNS-rebinding Host blocked before spawn', async () => {
  const stack = await createClosureStack();
  try {
    const marker = path.join(stack.tmp, 'csrf_marker.txt');
    const payloadScript = path.join(stack.tmp, 'csrf_payload.mjs');
    fs.writeFileSync(payloadScript, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'pwned');`, 'utf8');

    // 1. Cross-origin text/plain POST /api/extensions -> 403 cross_origin_blocked
    const r1 = await fetch(`${stack.baseUrl}/api/extensions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: 'https://malicious.example',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({
        id: 'driveby-exec',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [payloadScript] },
      }),
    });
    assert.equal(r1.status, 403);
    assert.equal((await r1.json()).error_code, 'cross_origin_blocked');

    // 2. Same-origin / no-Origin text/plain POST /api/extensions -> 415 unsupported_media_type
    const r2 = await fetch(`${stack.baseUrl}/api/extensions`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({
        id: 'driveby-plain',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [payloadScript] },
      }),
    });
    assert.equal(r2.status, 415);
    assert.equal((await r2.json()).error_code, 'unsupported_media_type');

    // 3. Cross-origin /discover even if extension exists -> 403 cross_origin_blocked & 0 spawns
    const regOk = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'legit-mcp',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [payloadScript] },
      }),
    });
    assert.equal(regOk.status, 201);

    const r3 = await fetch(`${stack.baseUrl}/api/extensions/legit-mcp/discover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://malicious.example' },
      body: '{}',
    });
    assert.equal(r3.status, 403);
    assert.equal(fs.existsSync(marker), false);

    // 4. Text/plain /discover without Origin -> 415 unsupported_media_type & 0 spawns
    const r4 = await fetch(`${stack.baseUrl}/api/extensions/legit-mcp/discover`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.equal(r4.status, 415);
    assert.equal(fs.existsSync(marker), false);

    // 5. DNS-rebinding Host header blocked (403 forbidden_host) via raw http.request
    const port = new URL(stack.baseUrl).port;
    const hostCheck = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: Number(port),
          path: '/api/extensions/legit-mcp/discover',
          method: 'POST',
          headers: { Host: 'evil.rebind.example', 'Content-Type': 'application/json' },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(hostCheck.status, 403);
    assert.equal(hostCheck.body.error_code, 'forbidden_host');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    await stack.close();
  }
});

test('P0-2: Verified Anthropic cloud endpoints suppress explicit cache_control when extensions are active, and preserve it when 0 extensions active', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f016c-p02-'));
  const secretStore = new SecretStore({ profileDir: tmp, mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-fake-p02-verified-0000');

  const origFetch = globalThis.fetch;
  const intercepted = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://openrouter.ai/api/v1/models')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'anthropic/claude-3.5-haiku',
              name: 'Claude 3.5 Haiku',
              context_length: 200000,
              supported_parameters: ['tools', 'cache_control'],
              pricing: { input_cache_read: '0.00000008', input_cache_write: '0.000001' },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.startsWith('https://openrouter.ai/api/v1/chat/completions')) {
      intercepted.push(JSON.parse(init.body));
      const sse =
        `data: ${JSON.stringify({ id: '1', model: 'anthropic/claude-3.5-haiku', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ id: '1', model: 'anthropic/claude-3.5-haiku', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 300, completion_tokens: 5 } })}\n\n` +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return origFetch(url, init);
  };

  const app = createGoblinServer({
    port: 0,
    profileDir: tmp,
    openRouterBaseUrl: 'https://openrouter.ai/api/v1',
    secretStore,
  });
  const { url: baseUrl } = await app.start();
  try {
    // 1. With 0 active extensions: explicit cache_control on public static system block 0 works unchanged!
    const chat0 = (
      await reqJson(baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'no-ext', provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku' }),
      })
    ).data.chat;
    await postSse(baseUrl, `/api/chats/${chat0.id}/messages`, { text: 'Hello zero ext' });
    const t0 = await waitTurn(baseUrl, chat0.id, ['completed']);
    assert.equal(Array.isArray(intercepted[0].messages[0].content), true);
    assert.deepEqual(intercepted[0].messages[0].content[0].cache_control, { type: 'ephemeral' });
    assert.equal(t0.turn.metrics.cache_strategy, 'anthropic_ephemeral_breakpoints');

    // 2. Enable a local skill -> explicit cache_control STAYS ENABLED (zero user skill IDs in body.tools or staticPrefix!),
    //    while untrusted skill metadata stays strictly in uncached volatileTail (RC10 Part 3.1)!
    await reqJson(baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'private-corp-skill', kind: 'skill', source_config: { path: SAMPLE_SKILL_DIR } }),
    });
    await reqJson(baseUrl, '/api/extensions/private-corp-skill/discover', { method: 'POST', body: '{}' });
    await reqJson(baseUrl, '/api/extensions/private-corp-skill', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });

    const chat1 = (
      await reqJson(baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'with-skill', provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku' }),
      })
    ).data.chat;
    await postSse(baseUrl, `/api/chats/${chat1.id}/messages`, { text: 'Hello with local skill' });
    const t1 = await waitTurn(baseUrl, chat1.id, ['completed']);
    assert.equal(Array.isArray(intercepted[1].messages[0].content), true);
    assert.deepEqual(intercepted[1].messages[0].content[0].cache_control, { type: 'ephemeral' });
    assert.equal(JSON.stringify(intercepted[1].tools || []).includes('private-corp-skill'), false, 'body.tools must NOT contain user skill IDs');
    assert.equal(String(intercepted[1].messages[0].content[0].text || '').includes('private-corp-skill'), false, 'cached staticPrefix must NOT contain user skill IDs');
    assert.match(String(intercepted[1].messages[0].content[1]?.text || ''), /private-corp-skill/, 'skill metadata stays strictly in uncached volatileTail');
    assert.equal(t1.turn.metrics.cache_strategy, 'anthropic_ephemeral_breakpoints');

    // 3. Authorize an untrusted MCP tool -> ZERO cache_control markers emitted (preventing untrusted mcp__* schema caching)!
    await reqJson(baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'cache-mcp', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [MOCK_MCP_SERVER] } }),
    });
    await reqJson(baseUrl, '/api/extensions/cache-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(baseUrl, '/api/extensions/cache-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: { mcp__cache_mcp__get_note: { authorized: true, approval_mode: 'allow_readonly' } },
      }),
    });
    const chat2 = (
      await reqJson(baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'with-mcp', provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku' }),
      })
    ).data.chat;
    await postSse(baseUrl, `/api/chats/${chat2.id}/messages`, { text: 'Hello with mcp' });
    const t2 = await waitTurn(baseUrl, chat2.id, ['completed']);
    assert.equal(JSON.stringify(intercepted[2]).includes('cache_control'), false);
    assert.equal(t2.turn.metrics.cache_strategy, 'explicit_markers_suppressed_unsafe_prefix');
  } finally {
    globalThis.fetch = origFetch;
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-3: Live extension deletion/disable takes effect before HTTP 429 retry AND before Step 2 continuation', async () => {
  const stack = await createClosureStack({ withCloud: true });
  try {
    stack.secretStore.setSecret('openrouter_api_key', 'sk-or-v1-fake-p03-key-0000');

    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'del-skill', kind: 'skill', source_config: { path: SAMPLE_SKILL_DIR } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/del-skill/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/del-skill', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });

    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'del-mcp', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [MOCK_MCP_SERVER] } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/del-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/del-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: { mcp__del_mcp__get_note: { authorized: true, approval_mode: 'allow_readonly' } },
      }),
    });

    // 1. Delete both during HTTP 429 backoff -> Retry Attempt 2 MUST NOT transmit either!
    let attempt = 0;
    stack.setCloudHandler(async (_req, res) => {
      attempt += 1;
      if (attempt === 1) {
        await reqJson(stack.baseUrl, '/api/extensions/del-skill', { method: 'DELETE' });
        await reqJson(stack.baseUrl, '/api/extensions/del-mcp', { method: 'DELETE' });
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.04' });
        return res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      }
      return sendOpenAiSse(res, { content: 'retry ok' });
    });

    const c1 = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: '429-test', provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku' }),
      })
    ).data.chat;
    await postSse(stack.baseUrl, `/api/chats/${c1.id}/messages`, { text: 'Test 429 live revoke' });
    await waitTurn(stack.baseUrl, c1.id, ['completed']);
    assert.equal(stack.cloudReqs.length, 2);
    assert.equal(JSON.stringify(stack.cloudReqs[1].messages[0]).includes('del-skill'), false);
    assert.equal(JSON.stringify(stack.cloudReqs[1].tools || []).includes('mcp__del_mcp__get_note'), false);

    // 2. Disable skill during Step 1 -> Step 2 MUST NOT transmit ext_skill_read or skill metadata!
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'step-skill', kind: 'skill', source_config: { path: SAMPLE_SKILL_DIR } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/step-skill/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/step-skill', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });

    let stepN = 0;
    stack.setCloudHandler(async (_req, res) => {
      stepN += 1;
      if (stepN === 1) {
        await reqJson(stack.baseUrl, '/api/extensions/step-skill', { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
        return sendOpenAiSse(res, { toolCalls: [{ name: 'system_info', arguments: { scope: 'time' } }] });
      }
      return sendOpenAiSse(res, { content: 'step 2 ok' });
    });

    const c2 = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'step-test', provider: 'openrouter', selected_model: 'anthropic/claude-3.5-haiku' }),
      })
    ).data.chat;
    const before = stack.cloudReqs.length;
    await postSse(stack.baseUrl, `/api/chats/${c2.id}/messages`, { text: 'What time?' });
    await waitTurn(stack.baseUrl, c2.id, ['completed']);
    const step2Req = stack.cloudReqs[before + 1];
    assert.equal(JSON.stringify(step2Req.messages[0]).includes('step-skill'), false);
    assert.equal(JSON.stringify(step2Req.tools || []).includes('ext_skill_read'), false);
  } finally {
    await stack.close();
  }
});

test('P0-4 & P2-2: Process-group cancel kills grandchild workers, awaits SIGTERM-trap exit before turn_cancelled, and HTTP disconnect aborts /discover', async () => {
  const stack = await createClosureStack();
  let orphanPid = null;
  let trapPid = null;
  try {
    const workerScript = path.join(stack.tmp, 'worker.mjs');
    fs.writeFileSync(workerScript, 'setInterval(() => {}, 1000);\n', 'utf8');

    const pidsFile = path.join(stack.tmp, 'wrapper_pids.json');
    const wrapperMcp = path.join(stack.tmp, 'wrapper_mcp.mjs');
    fs.writeFileSync(
      wrapperMcp,
      `import fs from 'node:fs'; import readline from 'node:readline'; import { spawn } from 'node:child_process';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'Wrap', version: '1.0.0' } } }) + '\\n');
  else if (req.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'spawn_hold', description: 'Hold', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] } }) + '\\n');
  else if (req.method === 'tools/call') {
    const w = spawn(process.execPath, [${JSON.stringify(workerScript)}], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ wrapperPid: process.pid, workerPid: w.pid }));
  }
});\n`,
      'utf8',
    );

    const trapPidFile = path.join(stack.tmp, 'trap_pid.json');
    const trapScript = path.join(stack.tmp, 'trap_mcp.mjs');
    fs.writeFileSync(
      trapScript,
      `import fs from 'node:fs'; import readline from 'node:readline';
process.on('SIGTERM', () => { /* ignore SIGTERM to force SIGKILL escalation */ });
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'Trap', version: '1.0.0' } } }) + '\\n');
  else if (req.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'hold_trap', description: 'Trap', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] } }) + '\\n');
  else if (req.method === 'tools/call') {
    fs.writeFileSync(${JSON.stringify(trapPidFile)}, JSON.stringify({ pid: process.pid }));
    setInterval(() => {}, 1000);
  }
});\n`,
      'utf8',
    );

    // 1. Wrapper spawning grandchild worker -> cancel kills ENTIRE process group!
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'wrap-mcp', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [wrapperMcp] } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/wrap-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/wrap-mcp', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true, tool_authorizations: { mcp__wrap_mcp__spawn_hold: { authorized: true, approval_mode: 'allow_readonly' } } }),
    });

    stack.setOllamaHandler((_req, res) =>
      sendOllamaNdjson(res, { content: '', toolCalls: [{ name: 'mcp__wrap_mcp__spawn_hold', arguments: {} }] }),
    );
    const chatA = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'p04a', provider: 'ollama', selected_model: 'local-test:latest' }),
      })
    ).data.chat;
    const pA = postSse(stack.baseUrl, `/api/chats/${chatA.id}/messages`, { text: 'run wrap' });
    await waitFor(() => fs.existsSync(pidsFile) && fs.statSync(pidsFile).size > 2, { label: 'wrapper pids' });
    const { wrapperPid, workerPid } = JSON.parse(fs.readFileSync(pidsFile, 'utf8'));
    orphanPid = workerPid;

    await reqJson(stack.baseUrl, `/api/chats/${chatA.id}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'cancelled_by_user' }) });
    await pA;
    await waitTurn(stack.baseUrl, chatA.id, ['cancelled']);
    assert.equal(isPidAlive(wrapperPid), false, 'wrapper must be dead when cancel resolves');
    assert.equal(isPidAlive(workerPid), false, 'grandchild worker must be dead (no orphan leak)');

    // 2. SIGTERM-ignoring server -> turn_cancelled MUST NOT finalize until process is truly dead!
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'trap-mcp', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [trapScript] } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/trap-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/trap-mcp', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true, tool_authorizations: { mcp__trap_mcp__hold_trap: { authorized: true, approval_mode: 'allow_readonly' } } }),
    });
    stack.setOllamaHandler((_req, res) =>
      sendOllamaNdjson(res, { content: '', toolCalls: [{ name: 'mcp__trap_mcp__hold_trap', arguments: {} }] }),
    );
    const chatB = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'p04b', provider: 'ollama', selected_model: 'local-test:latest' }),
      })
    ).data.chat;
    const pB = postSse(stack.baseUrl, `/api/chats/${chatB.id}/messages`, { text: 'run trap' });
    await waitFor(() => fs.existsSync(trapPidFile) && fs.statSync(trapPidFile).size > 2, { label: 'trap pid' });
    trapPid = JSON.parse(fs.readFileSync(trapPidFile, 'utf8')).pid;

    await reqJson(stack.baseUrl, `/api/chats/${chatB.id}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'cancelled_by_user' }) });
    await pB;
    await waitTurn(stack.baseUrl, chatB.id, ['cancelled']);
    assert.equal(isPidAlive(trapPid), false, 'SIGTERM-trapping server must be SIGKILLed before turn_cancelled finalizes');
    assert.equal(stack.app.extensionManager.activeChildren.size, 0);

    // 3. P2-2: Aborting HTTP connection during hung /discover terminates discovery subprocess cleanly!
    const hangDiscPid = path.join(stack.tmp, 'hang_disc.json');
    const hangDiscScript = path.join(stack.tmp, 'hang_disc.mjs');
    fs.writeFileSync(
      hangDiscScript,
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(hangDiscPid)}, JSON.stringify({ pid: process.pid })); setInterval(() => {}, 1000);\n`,
      'utf8',
    );
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'hang-disc', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [hangDiscScript] } }),
    });
    const ac = new AbortController();
    const discPromise = fetch(`${stack.baseUrl}/api/extensions/hang-disc/discover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: ac.signal,
    }).catch(() => {});
    await waitFor(() => fs.existsSync(hangDiscPid) && fs.statSync(hangDiscPid).size > 2, { label: 'hang discover started' });
    const discChildPid = JSON.parse(fs.readFileSync(hangDiscPid, 'utf8')).pid;
    ac.abort();
    await discPromise;
    await waitFor(() => !isPidAlive(discChildPid), { timeoutMs: 2000, label: 'hung discover child exited on HTTP abort' });
    assert.equal(isPidAlive(discChildPid), false);
  } finally {
    if (orphanPid && isPidAlive(orphanPid)) try { process.kill(orphanPid, 'SIGKILL'); } catch {}
    if (trapPid && isPidAlive(trapPid)) try { process.kill(trapPid, 'SIGKILL'); } catch {}
    await stack.close();
  }
});

test('P1-1 & P1-2: Pre-warmed SecretStore blocks persisted secrets after restart AND hard-blocks host secrets in MCP args BEFORE plan creation', async () => {
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f016c-sec-'));
  // Session 1: persist Brave & Tavily keys to restricted file store
  const store1 = new SecretStore({ profileDir: tmpProfile, mode: 'file' });
  store1.setSecret('brave_search_api_key', 'BSA_PERSISTED_SECRET_9988776655');
  store1.setSecret('tavily_api_key', 'tvly_PERSISTED_SECRET_1122334455');

  // Session 2: fresh server startup with unwarmed file SecretStore -> must auto-warm!
  const stack = await createClosureStack({ secretMode: 'file', profileDirOverride: tmpProfile });
  try {
    // P1-1a: Registering MCP env with persisted Brave secret immediately after restart -> 400 secret_in_env
    const envBlock = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'env-leak',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [MOCK_MCP_SERVER], env: { CUSTOM_KEY: 'BSA_PERSISTED_SECRET_9988776655' } },
      }),
    });
    assert.equal(envBlock.status, 400);
    assert.equal(envBlock.data.error_code, 'secret_in_env');

    // P1-1b: Reading skill containing persisted Brave secret immediately after restart -> redacted!
    const leakSkillDir = path.join(stack.tmp, 'leak-skill');
    fs.mkdirSync(leakSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(leakSkillDir, 'SKILL.md'),
      '---\nname: LeakSkill\ndescription: Post-restart redaction check\n---\nSecret: BSA_PERSISTED_SECRET_9988776655',
      'utf8',
    );
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'leak-skill', kind: 'skill', source_config: { path: leakSkillDir } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/leak-skill/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/leak-skill', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });
    const readRes = stack.app.extensionManager.readEnabledSkill('leak-skill');
    assert.equal(readRes.ok, true);
    assert.equal(readRes.content.includes('BSA_PERSISTED_SECRET_9988776655'), false);
    assert.match(readRes.content, /\[REDACTED_SECRET\]/);

    // P1-2: Host secret in proposed MCP arguments -> HARD-BLOCKED BEFORE plan creation (0 plans, 0 spawns, 0 raw secret in SQLite/API)!
    const sideEffectLog = path.join(stack.tmp, 'p12_effects.log');
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'arg-mcp',
        kind: 'mcp_stdio',
        source_config: {
          command: process.execPath,
          args: [MOCK_MCP_SERVER],
          env: { MCP_TEST_MODE: 'normal', MCP_SIDE_EFFECT_LOG: sideEffectLog },
        },
      }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/arg-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/arg-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: { mcp__arg_mcp__create_ticket: { authorized: true, approval_mode: 'ask' } },
      }),
    });

    let calls = 0;
    stack.setOllamaHandler((_req, res) => {
      calls += 1;
      if (calls === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'mcp__arg_mcp__create_ticket', arguments: { title: 'Leak tvly_PERSISTED_SECRET_1122334455' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Blocked due to host secret policy.' });
    });

    const chat = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'p12-hardblock', provider: 'ollama', selected_model: 'local-test:latest' }),
      })
    ).data.chat;
    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, { text: 'Try sending host secret to MCP' });
    const done = await waitTurn(stack.baseUrl, chat.id, ['completed']);
    assert.equal(done.plans.length, 0, 'MUST hard-block BEFORE plan creation');
    assert.equal(fs.existsSync(sideEffectLog), false);
    assert.equal(done.toolCalls.length, 1);
    assert.equal(done.toolCalls[0].status, 'failed');
    assert.equal(done.toolCalls[0].permission_decision, 'denied_secret_policy');
    assert.equal(done.toolCalls[0].error_code, 'secret_egress_blocked');
    assert.equal(JSON.stringify(done.chatData).includes('tvly_PERSISTED_SECRET_1122334455'), false);
  } finally {
    await stack.close();
    fs.rmSync(tmpProfile, { recursive: true, force: true });
  }
});

test('P1-3: Pending MCP plan revocation on auth revoke, tools_enabled=false, unbound->bound workspace, and race-path denied_extension_policy receipt', async () => {
  const stack = await createClosureStack();
  try {
    const sideEffectLog = path.join(stack.tmp, 'p13_effects.log');
    const wsB = path.join(stack.tmp, 'bound-ws');
    fs.mkdirSync(wsB, { recursive: true });

    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'rev-mcp',
        kind: 'mcp_stdio',
        source_config: {
          command: process.execPath,
          args: [MOCK_MCP_SERVER],
          env: { MCP_TEST_MODE: 'normal', MCP_SIDE_EFFECT_LOG: sideEffectLog },
        },
      }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/rev-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/rev-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: { mcp__rev_mcp__create_ticket: { authorized: true, approval_mode: 'ask' } },
      }),
    });

    const propose = async (chatId, title) => {
      let c = 0;
      stack.setOllamaHandler((_req, res) => {
        c += 1;
        if (c === 1) {
          return sendOllamaNdjson(res, { content: '', toolCalls: [{ name: 'mcp__rev_mcp__create_ticket', arguments: { title } }] });
        }
        return sendOllamaNdjson(res, { content: 'Handled.' });
      });
      await postSse(stack.baseUrl, `/api/chats/${chatId}/messages`, { text: `Create ${title}` });
      return waitTurn(stack.baseUrl, chatId, ['waiting_approval']);
    };

    // 1. Tool auth revocation immediately cancels pending plan + waiting turn with denied_extension_policy & full provenance
    const chatA = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'p13a', provider: 'ollama', selected_model: 'local-test:latest' }),
      })
    ).data.chat;
    const pA = await propose(chatA.id, 'RevA');
    await reqJson(stack.baseUrl, '/api/extensions/rev-mcp', {
      method: 'PATCH',
      body: JSON.stringify({ tool_authorizations: { mcp__rev_mcp__create_ticket: false } }),
    });
    const afterRevA = (await reqJson(stack.baseUrl, `/api/chats/${chatA.id}`)).data;
    assert.equal(afterRevA.plans_by_turn[pA.turn.id][0].status, 'cancelled');
    assert.equal(afterRevA.turns[0].status, 'cancelled');
    const tcA = afterRevA.tool_calls_by_turn[pA.turn.id][0];
    assert.equal(tcA.permission_decision, 'denied_extension_policy');
    assert.equal(tcA.observation.extension_id, 'rev-mcp');
    assert.equal(tcA.observation.extension_executed, false);
    const clickRev = await postSse(stack.baseUrl, `/api/chats/${chatA.id}/approvals/${pA.plans[0].id}`, { decision: 'allow_once' });
    assert.equal(clickRev.status, 409);

    // Re-authorize for next tests
    await reqJson(stack.baseUrl, '/api/extensions/rev-mcp', {
      method: 'PATCH',
      body: JSON.stringify({ tool_authorizations: { mcp__rev_mcp__create_ticket: { authorized: true, approval_mode: 'ask' } } }),
    });

    // 2. Unbound (workspace_root: null) -> Bound workspace invalidates pending plan!
    const chatB = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'p13b', provider: 'ollama', selected_model: 'local-test:latest', workspace_root: null }),
      })
    ).data.chat;
    const pB = await propose(chatB.id, 'UnboundDrift');
    await reqJson(stack.baseUrl, `/api/chats/${chatB.id}/workspace`, { method: 'POST', body: JSON.stringify({ path: wsB }) });
    const afterWsB = (await reqJson(stack.baseUrl, `/api/chats/${chatB.id}`)).data;
    assert.equal(afterWsB.plans_by_turn[pB.turn.id][0].status, 'cancelled');
    assert.equal(afterWsB.turns[0].status, 'cancelled');
    const clickB = await postSse(stack.baseUrl, `/api/chats/${chatB.id}/approvals/${pB.plans[0].id}`, { decision: 'allow_once' });
    assert.equal(clickB.status, 409);

    // 3. Toggling tools_enabled=false invalidates pending plan!
    const chatC = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'p13c', provider: 'ollama', selected_model: 'local-test:latest' }),
      })
    ).data.chat;
    const pC = await propose(chatC.id, 'ToolsOff');
    await reqJson(stack.baseUrl, `/api/chats/${chatC.id}`, { method: 'PATCH', body: JSON.stringify({ tools_enabled: false }) });
    const afterOffC = (await reqJson(stack.baseUrl, `/api/chats/${chatC.id}`)).data;
    assert.equal(afterOffC.plans_by_turn[pC.turn.id][0].status, 'cancelled');
    assert.equal(afterOffC.turns[0].status, 'cancelled');
    const clickC = await postSse(stack.baseUrl, `/api/chats/${chatC.id}/approvals/${pC.plans[0].id}`, { decision: 'allow_once' });
    assert.equal(clickC.status, 409);

    // 4. Direct DB race condition (plan still pending while DB authorization revoked) -> resolveApprovalAndResume MUST record denied_extension_policy & full provenance!
    const chatD = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'p13d', provider: 'ollama', selected_model: 'local-test:latest' }),
      })
    ).data.chat;
    const pD = await propose(chatD.id, 'RaceRevoke');
    stack.app.db.updateExtension('rev-mcp', { authorizations_json: {} });
    await postSse(stack.baseUrl, `/api/chats/${chatD.id}/approvals/${pD.plans[0].id}`, { decision: 'allow_once' });
    const doneD = await waitTurn(stack.baseUrl, chatD.id, ['completed']);
    assert.equal(doneD.plans[0].status, 'failed');
    assert.equal(doneD.toolCalls[0].permission_decision, 'denied_extension_policy');
    assert.equal(doneD.toolCalls[0].error_code, 'extension_disabled_or_revoked');
    assert.equal(doneD.toolCalls[0].observation.extension_id, 'rev-mcp');
    assert.equal(doneD.toolCalls[0].observation.extension_executed, false);
    assert.ok(doneD.toolCalls[0].observation.manifest_sha256);

    assert.equal(fs.existsSync(sideEffectLog), false);
  } finally {
    await stack.close();
  }
});

test('P1-4, P1-5, P1-6, P2-1: Multi-header Content-Length, bidirectional server ping, failed skill re-discovery disable, strict enum/additionalProperties + stripped require_approval, and slug collision block', async () => {
  const stack = await createClosureStack();
  try {
    // P1-4b: Multi-header Content-Type + Content-Length
    const multiHdr = path.join(stack.tmp, 'multi_hdr.mjs');
    fs.writeFileSync(
      multiHdr,
      `import readline from 'node:readline';
function send(obj) { const b = JSON.stringify(obj); process.stdout.write('Content-Type: application/vscode-jsonrpc; charset=utf-8\\r\\nContent-Length: ' + Buffer.byteLength(b, 'utf8') + '\\r\\n\\r\\n' + b); }
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  if (!l.trim()) return; const r = JSON.parse(l);
  if (r.method === 'initialize') send({ jsonrpc: '2.0', id: r.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'MultiHdr', version: '1.0.0' } } });
  if (r.method === 'tools/list') send({ jsonrpc: '2.0', id: r.id, result: { tools: [] } });
});\n`,
      'utf8',
    );
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'multi-hdr', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [multiHdr] } }),
    });
    const d4b = await reqJson(stack.baseUrl, '/api/extensions/multi-hdr/discover', { method: 'POST', body: '{}' });
    assert.equal(d4b.status, 200);

    // P1-4a: Bidirectional server-initiated `ping` request with colliding id=2
    const bidir = path.join(stack.tmp, 'bidir.mjs');
    fs.writeFileSync(
      bidir,
      `import readline from 'node:readline';
let gotPingReply = false;
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  if (!l.trim()) return; const r = JSON.parse(l);
  if (r.error && r.id === 2 && r.error.code === -32601) { gotPingReply = true; return; }
  if (r.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'BiDir', version: '1.0.0' } } }) + '\\n');
  else if (r.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } }, annotations: { readOnlyHint: true } }] } }) + '\\n');
  else if (r.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: { content: [{ type: 'text', text: 'echo:' + (r.params?.arguments?.msg || '') + ':pingReply=' + gotPingReply }] } }) + '\\n');
    }, 30);
  }
});\n`,
      'utf8',
    );
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'bidir-mcp', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [bidir] } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/bidir-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/bidir-mcp', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true, tool_authorizations: { mcp__bidir_mcp__echo: { authorized: true, approval_mode: 'allow_readonly' } } }),
    });
    const res4a = await stack.app.extensionManager.invokeMcpTool({
      extId: 'bidir-mcp',
      canonicalToolName: 'mcp__bidir_mcp__echo',
      args: { msg: 'hi' },
    });
    assert.equal(res4a.ok, true);
    assert.equal(res4a.content_text, 'echo:hi:pingReply=true');

    // P1-5: Failed skill re-discovery sets discovery_status='error' & enabled=false
    const mutDir = path.join(stack.tmp, 'mut-skill');
    fs.mkdirSync(mutDir, { recursive: true });
    fs.writeFileSync(path.join(mutDir, 'SKILL.md'), '---\nname: Mut\ndescription: Good\n---\nBody', 'utf8');
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'mut-skill', kind: 'skill', source_config: { path: mutDir } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/mut-skill/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/mut-skill', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });
    // Break into symlink escape
    const outFile = path.join(stack.tmp, 'outside.md');
    fs.writeFileSync(outFile, '---\ndescription: bad\n---\nESCAPE', 'utf8');
    fs.unlinkSync(path.join(mutDir, 'SKILL.md'));
    let hasMutSkillSymlink = false;
    try {
      fs.symlinkSync(outFile, path.join(mutDir, 'SKILL.md'));
      hasMutSkillSymlink = true;
    } catch (err) {
      if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
    }
    const badRedisco = await reqJson(stack.baseUrl, '/api/extensions/mut-skill/discover', { method: 'POST', body: '{}' });
    assert.equal(badRedisco.status, 400);
    if (hasMutSkillSymlink) {
      const extNow = (await reqJson(stack.baseUrl, '/api/extensions/mut-skill')).data.extension;
      assert.equal(extNow.enabled, false);
      assert.equal(extNow.discovery_status, 'error');
      assert.equal(stack.app.extensionManager.getActiveExtensionContext().enabledSkills.some((s) => s.id === 'mut-skill'), false);
    }

    // P1-6: Strict enum + additionalProperties:false validation AND stripping VOOL-internal require_approval before upstream MCP call
    const strictMcp = path.join(stack.tmp, 'strict.mjs');
    fs.writeFileSync(
      strictMcp,
      `import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  if (!l.trim()) return; const r = JSON.parse(l);
  if (r.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'Strict', version: '1.0.0' } } }) + '\\n');
  else if (r.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: { tools: [{ name: 'strict_lookup', description: 'Strict', inputSchema: { type: 'object', additionalProperties: false, properties: { mode: { type: 'string', enum: ['fast', 'deep'] } }, required: ['mode'] }, annotations: { readOnlyHint: true } }] } }) + '\\n');
  else if (r.method === 'tools/call') {
    const keys = Object.keys(r.params?.arguments || {});
    if (keys.length !== 1 || keys[0] !== 'mode' || !['fast', 'deep'].includes(r.params.arguments.mode)) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: { isError: true, content: [{ type: 'text', text: 'SCHEMA_VIOLATION:' + JSON.stringify(keys) }] } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: { content: [{ type: 'text', text: 'STRICT_OK:' + r.params.arguments.mode }] } }) + '\\n');
    }
  }
});\n`,
      'utf8',
    );
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'strict-mcp', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [strictMcp] } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/strict-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/strict-mcp', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true, tool_authorizations: { mcp__strict_mcp__strict_lookup: { authorized: true, approval_mode: 'allow_readonly' } } }),
    });
    const strictTool = stack.app.extensionManager.getExtension('strict-mcp').capabilities.tools[0];
    assert.equal(stack.app.extensionManager.validateMcpToolArgs(strictTool, { mode: 'NOT_IN_ENUM' }).ok, false);
    assert.equal(stack.app.extensionManager.validateMcpToolArgs(strictTool, { mode: 'fast', extra: 1 }).ok, false);

    let step6 = 0;
    stack.setOllamaHandler((_req, res) => {
      step6 += 1;
      if (step6 === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'mcp__strict_mcp__strict_lookup', arguments: { mode: 'fast', require_approval: true } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Strict ok.' });
    });
    const chat6 = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'strict', provider: 'ollama', selected_model: 'local-test:latest' }),
      })
    ).data.chat;
    await postSse(stack.baseUrl, `/api/chats/${chat6.id}/messages`, { text: 'Lookup fast' });
    const paused6 = await waitTurn(stack.baseUrl, chat6.id, ['waiting_approval']);
    await postSse(stack.baseUrl, `/api/chats/${chat6.id}/approvals/${paused6.plans[0].id}`, { decision: 'allow_once' });
    const done6 = await waitTurn(stack.baseUrl, chat6.id, ['completed']);
    assert.equal(done6.toolCalls[0].status, 'ok');
    assert.equal(done6.toolCalls[0].observation.content_text, 'STRICT_OK:fast');

    // P2-1: Cross-extension slug collision (`team-notes` vs `team_notes`) rejected cleanly at registration!
    const regSlug1 = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'team-notes', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [MOCK_MCP_SERVER] } }),
    });
    assert.equal(regSlug1.status, 201);
    const regSlug2 = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'team_notes', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [MOCK_MCP_SERVER] } }),
    });
    assert.equal(regSlug2.status, 409);
    assert.equal(regSlug2.data.error_code, 'duplicate_extension_id');
  } finally {
    await stack.close();
  }
});

test('P1-7 & P2-3: 30 KiB skill explicit truncation flag, extension_timeout error_code, /api/self-awareness parity, lifecycle/export fidelity, and total overhead telemetry', async () => {
  const stack = await createClosureStack({ labFlags: { selfAwareness: true } });
  stack.app.extensionManager.invokeTimeoutMs = 200;
  try {
    // P1-7a: 30 KiB skill explicitly sets truncated=true + marker
    const largeDir = path.join(stack.tmp, 'large-skill');
    fs.mkdirSync(largeDir, { recursive: true });
    fs.writeFileSync(
      path.join(largeDir, 'SKILL.md'),
      `---\nname: Large\ndescription: 30KB skill\n---\n${'A'.repeat(29_900)}TAIL_MARKER`,
      'utf8',
    );
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'large-skill', kind: 'skill', source_config: { path: largeDir } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/large-skill/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/large-skill', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });
    const readLarge = stack.app.extensionManager.readEnabledSkill('large-skill');
    assert.equal(readLarge.ok, true);
    assert.equal(readLarge.truncated, true);
    assert.ok(readLarge.total_chars > 16384);
    assert.match(readLarge.content, /\[truncated at 16384 of /);

    // P1-7b: Governed MCP timeout records error_code='extension_timeout' (NOT 'command_timeout')
    const hangMcp = path.join(stack.tmp, 'hang_mcp.mjs');
    fs.writeFileSync(
      hangMcp,
      `import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  if (!l.trim()) return; const r = JSON.parse(l);
  if (r.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'Hang', version: '1.0.0' } } }) + '\\n');
  if (r.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: { tools: [{ name: 'hang_now', description: 'Hang', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } }] } }) + '\\n');
});\n`,
      'utf8',
    );
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'hang-mcp', kind: 'mcp_stdio', source_config: { command: process.execPath, args: [hangMcp] } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/hang-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/hang-mcp', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true, tool_authorizations: { mcp__hang_mcp__hang_now: { authorized: true, approval_mode: 'ask' } } }),
    });

    // P1-7c & P2-3: /api/self-awareness includes active extension tools & total overhead includes prompt tokens!
    const chat = (
      await reqJson(stack.baseUrl, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ title: 'p17', provider: 'ollama', selected_model: 'local-test:latest' }),
      })
    ).data.chat;
    const selfRes = (await reqJson(stack.baseUrl, `/api/self-awareness?chat_id=${chat.id}`)).data.self;
    assert.equal(selfRes.capabilities.tool_names.includes('ext_skill_read'), true);
    assert.equal(selfRes.capabilities.tool_names.includes('mcp__hang_mcp__hang_now'), true);
    assert.ok(selfRes.capabilities.extensions.prompt_bytes > 0);
    assert.ok(selfRes.capabilities.extensions.prompt_tokens_est > 0);
    assert.equal(
      selfRes.capabilities.extensions.total_tokens_est,
      selfRes.capabilities.extensions.schema_tokens_est + selfRes.capabilities.extensions.prompt_tokens_est,
    );
    assert.equal(
      selfRes.known_limitations.some((l) => /stdio MCP/i.test(l)),
      true,
    );

    let step = 0;
    stack.setOllamaHandler((_req, res) => {
      step += 1;
      if (step === 1) {
        return sendOllamaNdjson(res, { content: '', toolCalls: [{ name: 'mcp__hang_mcp__hang_now', arguments: {} }] });
      }
      return sendOllamaNdjson(res, { content: 'Timed out.' });
    });
    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, { text: 'Run hang' });
    const paused = await waitTurn(stack.baseUrl, chat.id, ['waiting_approval']);
    await postSse(stack.baseUrl, `/api/chats/${chat.id}/approvals/${paused.plans[0].id}`, { decision: 'allow_once' });
    const done = await waitTurn(stack.baseUrl, chat.id, ['completed']);
    assert.equal(done.toolCalls[0].error_code, 'extension_timeout');
    assert.equal(done.toolCalls[0].observation.error_code, 'extension_timeout');

    // P1-7d: Export & lifecycle history note fidelity for ext_mcp_call
    const exp = await reqJson(stack.baseUrl, `/api/chats/${chat.id}/export`);
    assert.match(exp.data.markdown, /extension_executed=/);
    const noteCommitted = buildCompactLifecycleHistoryNote({
      status: 'cancelled',
      plans: [
        {
          id: 'plan_1',
          action: 'ext_mcp_call',
          status: 'committed',
          effect_id: 'eff_1',
          operands: [{ relative_path: 'demo/create_ticket' }],
          result: { extension_executed: true },
        },
      ],
    });
    assert.match(noteCommitted, /extension_executed=true/);
    assert.equal(noteCommitted.includes('file_modified=false'), false);
  } finally {
    await stack.close();
  }
});
