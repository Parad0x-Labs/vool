import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { OpenRouterClient, resolveOpenRouterCacheStrategy } from '../../src/openrouter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const SAMPLE_SKILL_DIR = path.join(FIXTURES_DIR, 'sample-skill');
const MALFORMED_SKILL_DIR = path.join(FIXTURES_DIR, 'malformed-skill');
const MOCK_MCP_SERVER = path.join(FIXTURES_DIR, 'mock_mcp_server.mjs');

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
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
  const events = [];
  for (const block of text.split('\n\n')) {
    const evMatch = block.match(/^event:\s*(.+)$/m);
    const dataMatch = block.match(/^data:\s*(.+)$/m);
    if (evMatch && dataMatch) {
      try {
        events.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
      } catch {
        events.push({ event: evMatch[1].trim(), data: dataMatch[1] });
      }
    }
  }
  return { status: res.status, ok: res.ok, text, events };
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 20, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function sendOllamaNdjson(res, { content = 'local ok', toolCalls = null, promptEval = 500, evalCount = 15 } = {}) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  const msg = { role: 'assistant', content };
  if (toolCalls) {
    msg.tool_calls = toolCalls.map((tc, idx) => ({
      id: tc.id || `loc_call_${idx + 1}`,
      function: { name: tc.name, arguments: tc.arguments || {} },
    }));
  }
  const chunk = {
    model: 'local-test:latest',
    message: msg,
    done: true,
    done_reason: 'stop',
    prompt_eval_count: promptEval,
    eval_count: evalCount,
    load_duration: 2_000_000,
    prompt_eval_duration: 50_000_000,
    eval_duration: 80_000_000,
    total_duration: 132_000_000,
  };
  res.end(`${JSON.stringify(chunk)}\n`);
}

function sendOpenAiSse(res, { content = 'cloud ok', model = 'anthropic/claude-3.5-haiku' } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id: 'cmpl', model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      id: 'cmpl',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 150, completion_tokens: 12 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

async function createF016Stack({ withFakeCloud = false } = {}) {
  let ollamaHandler = null;
  const ollamaRequests = [];
  const cloudRequests = [];
  let cloudHandler = null;

  const ollamaServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'local-test:latest', digest: 'sha256:loc16', size: 1000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      ollamaRequests.push(JSON.parse(bodyStr));
    }
    if (ollamaHandler) return ollamaHandler(req, res, bodyStr, ollamaRequests.length);
    return sendOllamaNdjson(res, { content: 'local ok' });
  });

  await new Promise((r) => ollamaServer.listen(0, '127.0.0.1', r));
  const ollamaUrl = `http://127.0.0.1:${ollamaServer.address().port}`;

  let cloudServer = null;
  let cloudUrl = null;
  if (withFakeCloud) {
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
      cloudRequests.push(JSON.parse(bodyStr));
      if (cloudHandler) return cloudHandler(req, res, bodyStr, cloudRequests.length);
      return sendOpenAiSse(res, { content: 'cloud ok' });
    });
    await new Promise((r) => cloudServer.listen(0, '127.0.0.1', r));
    cloudUrl = `http://127.0.0.1:${cloudServer.address().port}`;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f016-'));
  const profileDir = path.join(tmpDir, 'profile');
  const wsDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const secretStore = new SecretStore({ profileDir, mode: 'memory' });

  const app = createGoblinServer({
    port: 0,
    profileDir,
    ollamaUrl,
    secretStore,
    ...(cloudUrl ? { openRouterBaseUrl: cloudUrl } : {}),
  });
  const { url: baseUrl } = await app.start();

  return {
    app,
    baseUrl,
    tmpDir,
    wsDir,
    secretStore,
    ollamaRequests,
    cloudRequests,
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
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function createChat(baseUrl, { workspaceRoot = null, toolsEnabled = true, provider = 'ollama', model = 'local-test:latest' } = {}) {
  const res = await reqJson(baseUrl, '/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      title: 'F016 test chat',
      provider,
      selected_model: model,
      tools_enabled: toolsEnabled,
      workspace_root: null,
    }),
  });
  assert.equal(res.status, 201);
  if (workspaceRoot) {
    const bindRes = await reqJson(baseUrl, `/api/chats/${res.data.chat.id}/workspace`, {
      method: 'POST',
      body: JSON.stringify({ path: workspaceRoot }),
    });
    assert.equal(bindRes.status, 200);
    return bindRes.data.chat;
  }
  return res.data.chat;
}

async function waitTurnSettled(baseUrl, chatId, expectedStatuses = ['completed', 'waiting_approval', 'failed', 'cancelled']) {
  return waitFor(async () => {
    const r = await reqJson(baseUrl, `/api/chats/${chatId}`);
    const turns = r.data?.turns || [];
    const last = turns[turns.length - 1];
    if (last && expectedStatuses.includes(last.status)) {
      return {
        turn: last,
        toolCalls: r.data.tool_calls_by_turn?.[last.id] || [],
        plans: r.data.plans_by_turn?.[last.id] || [],
        full: r.data,
      };
    }
    return null;
  }, { label: `turn settled (${expectedStatuses.join('/')})` });
}

test('F016-1: Zero disabled overhead — byte-identical native schemas & system prompt, zero subprocesses', async () => {
  const stack = await createF016Stack();
  try {
    const sideEffectLog = path.join(stack.tmpDir, 'mcp_effects.log');
    const chatA = await createChat(stack.baseUrl);
    await postSse(stack.baseUrl, `/api/chats/${chatA.id}/messages`, { text: 'Hello baseline' });
    await waitTurnSettled(stack.baseUrl, chatA.id, ['completed']);
    assert.equal(stack.ollamaRequests.length, 1);
    const baselineReq = stack.ollamaRequests[0];
    const baselineToolsHash = sha256(JSON.stringify(baselineReq.tools));
    const baselineSysHash = sha256(baselineReq.messages[0].content);

    // Register & discover both a skill and an MCP server, leaving BOTH DISABLED
    const regSkill = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'sample-skill', kind: 'skill', source_config: { path: SAMPLE_SKILL_DIR } }),
    });
    assert.equal(regSkill.status, 201);
    assert.equal(regSkill.data.extension.enabled, false);

    const discSkill = await reqJson(stack.baseUrl, '/api/extensions/sample-skill/discover', { method: 'POST', body: '{}' });
    assert.equal(discSkill.status, 200);
    assert.equal(discSkill.data.extension.enabled, false);
    assert.equal(discSkill.data.active_summary.offered_schema_count, 0);
    assert.equal(discSkill.data.active_summary.schema_bytes, 0);

    const regMcp = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'demo-mcp',
        kind: 'mcp_stdio',
        source_config: {
          command: process.execPath,
          args: [MOCK_MCP_SERVER],
          env: { MCP_TEST_MODE: 'normal', MCP_SIDE_EFFECT_LOG: sideEffectLog },
        },
      }),
    });
    assert.equal(regMcp.status, 201);
    assert.equal(regMcp.data.extension.enabled, false);

    const discMcp = await reqJson(stack.baseUrl, '/api/extensions/demo-mcp/discover', { method: 'POST', body: '{}' });
    assert.equal(discMcp.status, 200);
    assert.equal(discMcp.data.extension.enabled, false);
    assert.equal(discMcp.data.extension.capabilities.tools.length, 2);
    // Discovery MUST NEVER auto-authorize tools or execute any tool
    assert.equal(discMcp.data.extension.capabilities.tools.every((t) => t.authorized === false), true);
    assert.equal(fs.existsSync(sideEffectLog), false);

    // Healthz shows 0 offered schemas / 0 schema bytes
    const health = await reqJson(stack.baseUrl, '/healthz');
    assert.equal(health.data.extensions.registered_count, 2);
    assert.equal(health.data.extensions.offered_schema_count, 0);
    assert.equal(health.data.extensions.schema_bytes, 0);

    // Run a new chat turn while extensions remain disabled: tools & system prompt MUST be 100% byte-identical!
    const chatB = await createChat(stack.baseUrl);
    await postSse(stack.baseUrl, `/api/chats/${chatB.id}/messages`, { text: 'Hello baseline' });
    await waitTurnSettled(stack.baseUrl, chatB.id, ['completed']);
    assert.equal(stack.ollamaRequests.length, 2);
    const disabledReq = stack.ollamaRequests[1];
    assert.equal(sha256(JSON.stringify(disabledReq.tools)), baselineToolsHash);
    assert.equal(sha256(disabledReq.messages[0].content), baselineSysHash);
    assert.equal(fs.existsSync(sideEffectLog), false);

    // Direct call attempt to ext_skill_read while disabled is deterministically rejected
    stack.setOllamaHandler((req, res, _body, callNum) => {
      if (callNum === 3) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'ext_skill_read', arguments: { skill_id: 'sample-skill' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Tool unavailable as expected.' });
    });
    await postSse(stack.baseUrl, `/api/chats/${chatB.id}/messages`, { text: 'Try calling disabled skill' });
    const resTurn = await waitTurnSettled(stack.baseUrl, chatB.id, ['completed']);
    assert.equal(resTurn.toolCalls.length, 1);
    assert.equal(resTurn.toolCalls[0].status, 'failed');
    assert.equal(resTurn.toolCalls[0].error_code, 'unknown_tool');
  } finally {
    await stack.close();
  }
});

test('F016-2: Explicit local-only validation, duplicate ID rejection, remote URL block, and secret env block', async () => {
  const stack = await createF016Stack();
  try {
    stack.secretStore.setSecret('openrouter_api_key', 'sk-or-v1-super-secret-value-9999');

    // Remote URL blocked for skill
    const remSkill = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'remote-skill', kind: 'skill', source_config: { path: 'https://example.com/skill' } }),
    });
    assert.equal(remSkill.status, 400);
    assert.equal(remSkill.data.error_code, 'remote_source_blocked');

    // Remote URL blocked for MCP command
    const remMcp = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'remote-mcp', kind: 'mcp_stdio', source_config: { command: 'https://evil.example/mcp' } }),
    });
    assert.equal(remMcp.status, 400);
    assert.equal(remMcp.data.error_code, 'remote_source_blocked');

    // Blocked secret env key name
    const secKey = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'env-bad-key',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [MOCK_MCP_SERVER], env: { OPENROUTER_API_KEY: 'abc' } },
      }),
    });
    assert.equal(secKey.status, 400);
    assert.equal(secKey.data.error_code, 'blocked_env_key');

    // Known host secret value smuggled in custom env key name
    const secVal = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'env-bad-val',
        kind: 'mcp_stdio',
        source_config: {
          command: process.execPath,
          args: [MOCK_MCP_SERVER],
          env: { NORMAL_VAR: 'sk-or-v1-super-secret-value-9999' },
        },
      }),
    });
    assert.equal(secVal.status, 400);
    assert.equal(secVal.data.error_code, 'secret_in_env');

    // Register valid skill + reject duplicate ID + reject enabling before discovery
    const first = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'dup-check', kind: 'skill', source_config: { path: SAMPLE_SKILL_DIR } }),
    });
    assert.equal(first.status, 201);

    const dup = await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'dup-check', kind: 'skill', source_config: { path: SAMPLE_SKILL_DIR } }),
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.error_code, 'duplicate_extension_id');

    const enableEarly = await reqJson(stack.baseUrl, '/api/extensions/dup-check', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableEarly.status, 400);
    assert.equal(enableEarly.data.error_code, 'extension_not_discovered');
  } finally {
    await stack.close();
  }
});

test('F016-3: Local skill discovery, malformed rejection, symlink escape defense, fresh read, and Copy All provenance', async () => {
  const stack = await createF016Stack();
  try {
    // 1. Malformed skill (no description) fails cleanly
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'bad-skill', kind: 'skill', source_config: { path: MALFORMED_SKILL_DIR } }),
    });
    const badDisc = await reqJson(stack.baseUrl, '/api/extensions/bad-skill/discover', { method: 'POST', body: '{}' });
    assert.equal(badDisc.status, 400);
    assert.equal(badDisc.data.error_code, 'extension_malformed_schema');

    // 2. Symlink escape outside skill directory is blocked!
    const outsideFile = path.join(stack.tmpDir, 'outside_secret.txt');
    fs.writeFileSync(outsideFile, '---\ndescription: escaped\n---\nSECRET', 'utf8');
    const escapeSkillDir = path.join(stack.tmpDir, 'escape-skill');
    fs.mkdirSync(escapeSkillDir, { recursive: true });
    let hasEscapeSkillLink = false;
    try {
      fs.symlinkSync(outsideFile, path.join(escapeSkillDir, 'SKILL.md'));
      hasEscapeSkillLink = true;
    } catch (err) {
      if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
    }
    if (hasEscapeSkillLink) {
      await reqJson(stack.baseUrl, '/api/extensions', {
        method: 'POST',
        body: JSON.stringify({ id: 'escape-skill', kind: 'skill', source_config: { path: escapeSkillDir } }),
      });
      const escDisc = await reqJson(stack.baseUrl, '/api/extensions/escape-skill/discover', { method: 'POST', body: '{}' });
      assert.equal(escDisc.status, 400);
      assert.equal(escDisc.data.error_code, 'extension_path_escape');
    }

    // 3. Mutable copy of sample-skill to verify fresh disk reads + untrusted content tagging
    const liveSkillDir = path.join(stack.tmpDir, 'live-skill');
    fs.cpSync(SAMPLE_SKILL_DIR, liveSkillDir, { recursive: true });
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'live-skill', kind: 'skill', source_config: { path: liveSkillDir } }),
    });
    const disc = await reqJson(stack.baseUrl, '/api/extensions/live-skill/discover', { method: 'POST', body: '{}' });
    assert.equal(disc.status, 200);
    assert.equal(disc.data.extension.version, '1.2.0');
    assert.match(disc.data.extension.manifest_sha256, /^[0-9a-f]{64}$/);

    const en = await reqJson(stack.baseUrl, '/api/extensions/live-skill', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(en.status, 200);
    assert.equal(en.data.active_summary.enabled_skills_count, 1);
    assert.equal(en.data.active_summary.offered_schema_count, 1);
    assert.ok(en.data.active_summary.schema_bytes > 0);
    assert.ok(en.data.active_summary.schema_tokens_est > 0);

    // Edit SKILL.md on disk after discovery to prove fresh read & drift visibility
    fs.appendFileSync(path.join(liveSkillDir, 'SKILL.md'), '\n- Fresh edit marker: FRESH-999\n', 'utf8');

    const chat = await createChat(stack.baseUrl);
    stack.setOllamaHandler((req, res, _body, callNum) => {
      if (callNum === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'ext_skill_read', arguments: { skill_id: 'live-skill' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Read CODE-SK-416 and FRESH-999 from local skill.' });
    });

    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, { text: 'Read my live-skill guide.' });
    const settled = await waitTurnSettled(stack.baseUrl, chat.id, ['completed']);
    assert.equal(settled.toolCalls.length, 1);
    const obs = settled.toolCalls[0].observation;
    assert.equal(obs.ok, true);
    assert.equal(obs.untrusted_extension_content, true);
    assert.equal(obs.content_changed_since_discovery, true);
    assert.match(obs.content, /CODE-SK-416/);
    assert.match(obs.content, /FRESH-999/);

    // Verify offered schema ordering: ext_skill_read appended AFTER native schemas
    const offeredNames = stack.ollamaRequests[0].tools.map((t) => t.function.name);
    assert.equal(offeredNames[offeredNames.length - 1], 'ext_skill_read');

    // Verify Copy All Markdown export includes skill provenance
    const exp = await reqJson(stack.baseUrl, `/api/chats/${chat.id}/export`);
    assert.equal(exp.status, 200);
    assert.match(exp.data.markdown, /extension_id=live-skill/);
    assert.match(exp.data.markdown, /untrusted_extension_content=true/);
  } finally {
    await stack.close();
  }
});

test('F016-4: MCP schema validation rejects malformed schemas, duplicate tool IDs, and native tool collisions', async () => {
  const stack = await createF016Stack();
  try {
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'mixed-mcp',
        kind: 'mcp_stdio',
        source_config: {
          command: process.execPath,
          args: [MOCK_MCP_SERVER],
          env: { MCP_TEST_MODE: 'mixed_invalid' },
        },
      }),
    });
    const disc = await reqJson(stack.baseUrl, '/api/extensions/mixed-mcp/discover', { method: 'POST', body: '{}' });
    assert.equal(disc.status, 200);
    const tools = disc.data.extension.capabilities.tools;
    const errs = disc.data.extension.capabilities.validation_errors;
    assert.equal(tools.length, 1);
    assert.equal(tools[0].server_name, 'ping');
    assert.equal(tools[0].canonical_name, 'mcp__mixed_mcp__ping');
    assert.equal(errs.length, 3);
    assert.deepEqual(
      errs.map((e) => e.code).sort(),
      ['duplicate_tool_id', 'malformed_tool_schema', 'native_tool_collision'],
    );
  } finally {
    await stack.close();
  }
});

test('F016-5: MCP native approval card, Deny terminal block, Allow Once + idempotent replay, YOLO non-bypass, and opt-in allow_readonly', async () => {
  const stack = await createF016Stack();
  try {
    const sideEffectLog = path.join(stack.tmpDir, 'mcp_effects.log');
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'demo',
        kind: 'mcp_stdio',
        source_config: {
          command: process.execPath,
          args: [MOCK_MCP_SERVER],
          env: { MCP_TEST_MODE: 'normal', MCP_SIDE_EFFECT_LOG: sideEffectLog },
        },
      }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/demo/discover', { method: 'POST', body: '{}' });

    // Enabling extension WITHOUT authorizing tools still offers 0 schemas
    const enOnly = await reqJson(stack.baseUrl, '/api/extensions/demo', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enOnly.status, 200);
    assert.equal(enOnly.data.active_summary.offered_schema_count, 0);

    // Refusing allow_readonly on mutating create_ticket (readOnlyHint=false)
    const badRo = await reqJson(stack.baseUrl, '/api/extensions/demo', {
      method: 'PATCH',
      body: JSON.stringify({
        tool_authorizations: {
          mcp__demo__create_ticket: { authorized: true, approval_mode: 'allow_readonly' },
        },
      }),
    });
    assert.equal(badRo.status, 400);
    assert.equal(badRo.data.error_code, 'readonly_hint_required');

    // Authorize create_ticket with default 'ask', and get_note with opt-in 'allow_readonly'
    const authRes = await reqJson(stack.baseUrl, '/api/extensions/demo', {
      method: 'PATCH',
      body: JSON.stringify({
        tool_authorizations: {
          mcp__demo__create_ticket: { authorized: true, approval_mode: 'ask' },
          mcp__demo__get_note: { authorized: true, approval_mode: 'allow_readonly' },
        },
      }),
    });
    assert.equal(authRes.status, 200);
    assert.equal(authRes.data.active_summary.authorized_mcp_tools_count, 2);
    assert.equal(authRes.data.active_summary.offered_schema_count, 2);

    // Create chat WITH active Workspace YOLO grant to prove YOLO NEVER bypasses MCP explicit approval!
    const chat = await createChat(stack.baseUrl, { workspaceRoot: stack.wsDir });
    const grantRes = await reqJson(stack.baseUrl, `/api/chats/${chat.id}/workspace-grant`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'workspace_yolo' }),
    });
    assert.equal(grantRes.status, 200);

    // 1. Propose mcp__demo__create_ticket -> MUST pause on native approval card even with Workspace YOLO!
    let stepCalls = 0;
    stack.setOllamaHandler((req, res) => {
      stepCalls += 1;
      if (stepCalls === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'mcp__demo__create_ticket', arguments: { title: 'Fix cache', priority: 'high' } }],
        });
      }
      if (stepCalls === 2) {
        // After denial, even if model tries to call mcp__demo__create_ticket again, post-denial guard blocks it!
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'mcp__demo__create_ticket', arguments: { title: 'Retry sneaky' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Understood, ticket creation was denied and nothing executed.' });
    });

    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, { text: 'Create a ticket titled Fix cache' });
    const pausedDeny = await waitTurnSettled(stack.baseUrl, chat.id, ['waiting_approval']);
    assert.equal(pausedDeny.plans.length, 1);
    const denyPlan = pausedDeny.plans[0];
    assert.equal(denyPlan.action, 'ext_mcp_call');
    assert.equal(denyPlan.requires_explicit_approval, true);
    assert.deepEqual(denyPlan.supported_choices, ['allow_once', 'deny']);
    assert.equal(fs.existsSync(sideEffectLog), false);

    // Verify deterministic lexicographical schema ordering AFTER native tools!
    const offeredNames = stack.ollamaRequests[0].tools.map((t) => t.function.name);
    assert.deepEqual(offeredNames.slice(-2), ['mcp__demo__create_ticket', 'mcp__demo__get_note']);

    // Deny the plan -> 0 executions, terminal denial
    const denyResp = await postSse(stack.baseUrl, `/api/chats/${chat.id}/approvals/${denyPlan.id}`, {
      decision: 'deny',
    });
    assert.equal(denyResp.status, 200);
    const afterDeny = await waitTurnSettled(stack.baseUrl, chat.id, ['completed']);
    assert.equal(fs.existsSync(sideEffectLog), false);
    assert.equal(afterDeny.plans[0].status, 'denied');
    assert.equal(afterDeny.plans[0].result.extension_executed, false);
    assert.equal(afterDeny.turn.disposition.execution_summary.outcome, 'action_denied');

    // 2. Propose mcp__demo__create_ticket again -> Allow Once executes ONCE + records lossless provenance!
    stepCalls = 0;
    stack.setOllamaHandler((req, res) => {
      stepCalls += 1;
      if (stepCalls === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'mcp__demo__create_ticket', arguments: { title: 'Ship F016', priority: 'p1' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Ticket created via MCP extension.' });
    });
    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, { text: 'Create ticket Ship F016' });
    const pausedAllow = await waitTurnSettled(stack.baseUrl, chat.id, ['waiting_approval']);
    const allowPlan = pausedAllow.plans[0];
    assert.equal(fs.existsSync(sideEffectLog), false);

    const allowResp = await postSse(stack.baseUrl, `/api/chats/${chat.id}/approvals/${allowPlan.id}`, {
      decision: 'allow_once',
    });
    assert.equal(allowResp.status, 200);
    const afterAllow = await waitTurnSettled(stack.baseUrl, chat.id, ['completed']);
    assert.equal(afterAllow.plans[0].status, 'committed');
    assert.ok(afterAllow.plans[0].effect_id);
    assert.equal(afterAllow.toolCalls[0].observation.ok, true);
    assert.equal(afterAllow.toolCalls[0].observation.untrusted_extension_output, true);
    assert.match(afterAllow.toolCalls[0].observation.content_text, /Ship F016/);
    assert.equal(afterAllow.turn.disposition.execution_summary.outcome, 'verified_actions');
    assert.equal(afterAllow.turn.disposition.execution_summary.extension_actions.length, 1);

    const logLines1 = fs.readFileSync(sideEffectLog, 'utf8').trim().split('\n');
    assert.equal(logLines1.length, 1);

    // Replaying an already committed plan MUST be rejected (409 plan_already_closed) with 0 second execution!
    const replay = await postSse(stack.baseUrl, `/api/chats/${chat.id}/approvals/${allowPlan.id}`, {
      decision: 'allow_once',
    });
    assert.equal(replay.status, 409);
    assert.equal(JSON.parse(replay.text).error_code, 'plan_already_closed');
    assert.equal(fs.readFileSync(sideEffectLog, 'utf8').trim().split('\n').length, 1);

    // Export Markdown contains full MCP plan & observation provenance
    const exp = await reqJson(stack.baseUrl, `/api/chats/${chat.id}/export`);
    assert.match(exp.data.markdown, /MCP Extension: `demo` v`1\.0\.0`/);
    assert.match(exp.data.markdown, /Tool Schema Digest:/);
    assert.match(exp.data.markdown, /untrusted_extension_output=true/);

    // 3. Opt-in allow_readonly on get_note runs without card when user does NOT request explicit approval
    stepCalls = 0;
    stack.setOllamaHandler((req, res) => {
      stepCalls += 1;
      if (stepCalls === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'mcp__demo__get_note', arguments: { note_id: 'note-alpha' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Code is F016-ALPHA-901.' });
    });
    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, { text: 'Read note-alpha from demo MCP' });
    const roTurn = await waitTurnSettled(stack.baseUrl, chat.id, ['completed']);
    assert.equal(roTurn.plans.length, 0);
    assert.equal(roTurn.toolCalls[0].permission_decision, 'allowed_extension_readonly');
    assert.match(roTurn.toolCalls[0].observation.content_text, /F016-ALPHA-901/);

    // 4. Even on allow_readonly, if user explicitly asks for approval, runtime MUST pause for approval card!
    stepCalls = 0;
    stack.setOllamaHandler((req, res) => {
      stepCalls += 1;
      if (stepCalls === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'mcp__demo__get_note', arguments: { note_id: 'note-alpha' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Done.' });
    });
    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, {
      text: 'Read note-alpha, but require my explicit approval first.',
    });
    const roPaused = await waitTurnSettled(stack.baseUrl, chat.id, ['waiting_approval']);
    assert.equal(roPaused.plans.length, 1);
    assert.equal(roPaused.plans[0].action, 'ext_mcp_call');
  } finally {
    await stack.close();
  }
});

test('F016-6: Stale permissions after schema/manifest drift hide tool AND invalidate pending plans before execution', async () => {
  const stack = await createF016Stack();
  try {
    const sideEffectLog = path.join(stack.tmpDir, 'drift_effects.log');
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'drift-mcp',
        kind: 'mcp_stdio',
        source_config: {
          command: process.execPath,
          args: [MOCK_MCP_SERVER],
          env: { MCP_TEST_MODE: 'normal', MCP_SIDE_EFFECT_LOG: sideEffectLog },
        },
      }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/drift-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/drift-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: {
          mcp__drift_mcp__create_ticket: { authorized: true, approval_mode: 'ask' },
        },
      }),
    });

    // Propose a plan under v1 schema
    const chat = await createChat(stack.baseUrl);
    let calls = 0;
    stack.setOllamaHandler((req, res) => {
      calls += 1;
      if (calls === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'mcp__drift_mcp__create_ticket', arguments: { title: 'Before drift' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Schema drifted; re-authorization required.' });
    });
    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, { text: 'Create ticket Before drift' });
    const paused = await waitTurnSettled(stack.baseUrl, chat.id, ['waiting_approval']);
    const pendingPlan = paused.plans[0];

    // Switch server to drift_v2 (simulating upstream local server update) and re-discover!
    stack.app.db.updateExtension('drift-mcp', {
      source_config_json: {
        command: process.execPath,
        args: [MOCK_MCP_SERVER],
        cwd: null,
        env: { MCP_TEST_MODE: 'drift_v2', MCP_SIDE_EFFECT_LOG: sideEffectLog },
      },
    });
    const redisco = await reqJson(stack.baseUrl, '/api/extensions/drift-mcp/discover', { method: 'POST', body: '{}' });
    assert.equal(redisco.status, 200);
    assert.equal(redisco.data.extension.version, '2.0.0');
    assert.equal(redisco.data.extension.has_stale_permissions, true);
    const ticketTool = redisco.data.extension.capabilities.tools.find((t) => t.server_name === 'create_ticket');
    assert.equal(ticketTool.stale_permission, true);
    assert.equal(ticketTool.authorized, false);
    // Stale tool MUST immediately drop from offered schemas!
    assert.equal(redisco.data.active_summary.offered_schema_count, 0);

    // Re-discovery with drifted schema immediately invalidates the pending v1 plan & waiting turn!
    const chatAfterDrift = (await reqJson(stack.baseUrl, `/api/chats/${chat.id}`)).data;
    assert.equal(chatAfterDrift.plans_by_turn[paused.turn.id][0].status, 'cancelled');
    assert.equal(chatAfterDrift.turns[0].status, 'cancelled');
    assert.equal(chatAfterDrift.tool_calls_by_turn[paused.turn.id][0].permission_decision, 'denied_extension_policy');
    assert.equal(chatAfterDrift.tool_calls_by_turn[paused.turn.id][0].error_code, 'extension_permission_stale');

    // Attempting to approve the already-invalidated v1 plan MUST return 409 plan_already_closed with 0 spawns!
    const approveRes = await postSse(stack.baseUrl, `/api/chats/${chat.id}/approvals/${pendingPlan.id}`, {
      decision: 'allow_once',
    });
    assert.equal(approveRes.status, 409);
    assert.equal(JSON.parse(approveRes.text).error_code, 'plan_already_closed');
    assert.equal(fs.existsSync(sideEffectLog), false);
  } finally {
    await stack.close();
  }
});

test('F016-7: Unreachable server, crashing/disconnected server, malformed result, and mid-flight cancellation', async () => {
  const stack = await createF016Stack();
  try {
    // 1. Unreachable executable fails discovery cleanly
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'missing-bin',
        kind: 'mcp_stdio',
        source_config: { command: '/nonexistent/vool-missing-mcp-binary', args: [] },
      }),
    });
    const missDisc = await reqJson(stack.baseUrl, '/api/extensions/missing-bin/discover', { method: 'POST', body: '{}' });
    assert.equal(missDisc.status, 502);
    assert.equal(missDisc.data.error_code, 'extension_unreachable');

    // 2. Crash on call -> extension_disconnected
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'crash-mcp',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [MOCK_MCP_SERVER], env: { MCP_TEST_MODE: 'crash_on_call' } },
      }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/crash-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/crash-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: { mcp__crash_mcp__get_note: { authorized: true, approval_mode: 'allow_readonly' } },
      }),
    });
    const crashRes = await stack.app.extensionManager.invokeMcpTool({
      extId: 'crash-mcp',
      canonicalToolName: 'mcp__crash_mcp__get_note',
      args: { note_id: 'note-alpha' },
    });
    assert.equal(crashRes.ok, false);
    assert.equal(crashRes.error_code, 'extension_disconnected');

    // 3. Malformed tool result -> extension_malformed_result
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'malformed-mcp',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [MOCK_MCP_SERVER], env: { MCP_TEST_MODE: 'malformed_result' } },
      }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/malformed-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/malformed-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: { mcp__malformed_mcp__get_note: { authorized: true, approval_mode: 'allow_readonly' } },
      }),
    });
    const malRes = await stack.app.extensionManager.invokeMcpTool({
      extId: 'malformed-mcp',
      canonicalToolName: 'mcp__malformed_mcp__get_note',
      args: { note_id: 'note-alpha' },
    });
    assert.equal(malRes.ok, false);
    assert.equal(malRes.error_code, 'extension_malformed_result');

    // 4. Cancellation kills slow MCP subprocess cleanly and leaves 0 active child processes!
    const slowLog = path.join(stack.tmpDir, 'slow.log');
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'slow-mcp',
        kind: 'mcp_stdio',
        source_config: {
          command: process.execPath,
          args: [MOCK_MCP_SERVER],
          env: { MCP_TEST_MODE: 'slow_cancellable', MCP_SIDE_EFFECT_LOG: slowLog },
        },
      }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/slow-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/slow-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: { mcp__slow_mcp__slow_task: { authorized: true, approval_mode: 'ask' } },
      }),
    });

    const chat = await createChat(stack.baseUrl);
    stack.setOllamaHandler((req, res) =>
      sendOllamaNdjson(res, {
        content: '',
        toolCalls: [{ name: 'mcp__slow_mcp__slow_task', arguments: { label: 'abort-me' } }],
      }),
    );
    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, { text: 'Run slow_task' });
    const paused = await waitTurnSettled(stack.baseUrl, chat.id, ['waiting_approval']);
    const planId = paused.plans[0].id;

    // Approve slow_task, wait until subprocess actually starts, then cancel the chat!
    const approvePromise = postSse(stack.baseUrl, `/api/chats/${chat.id}/approvals/${planId}`, {
      decision: 'allow_once',
    });
    await waitFor(() => fs.existsSync(slowLog), { label: 'slow_task started' });
    const cancelRes = await reqJson(stack.baseUrl, `/api/chats/${chat.id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'cancelled_by_user' }),
    });
    assert.equal(cancelRes.status, 200);
    await approvePromise;

    const cancelled = await waitTurnSettled(stack.baseUrl, chat.id, ['cancelled']);
    assert.equal(cancelled.plans[0].status, 'interrupted');
    assert.equal(cancelled.toolCalls[0].status, 'cancelled');
    assert.equal(stack.app.extensionManager.activeChildren.size, 0);
  } finally {
    await stack.close();
  }
});

test('F016-8: Stripped child environment (zero host/Keychain secret leakage) + Content-Length JSON-RPC framing', async () => {
  const stack = await createF016Stack();
  const prevKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-host-env-secret-must-not-leak';
  try {
    stack.secretStore.setSecret('openrouter_api_key', 'sk-or-v1-keychain-secret-must-not-leak');

    // 1. Stripped env test
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'env-mcp',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [MOCK_MCP_SERVER], env: { MCP_TEST_MODE: 'echo_env' } },
      }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/env-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/env-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: { mcp__env_mcp__inspect_env: { authorized: true, approval_mode: 'allow_readonly' } },
      }),
    });
    const envRes = await stack.app.extensionManager.invokeMcpTool({
      extId: 'env-mcp',
      canonicalToolName: 'mcp__env_mcp__inspect_env',
      args: {},
    });
    assert.equal(envRes.ok, true);
    const parsed = JSON.parse(envRes.content_text);
    assert.equal(parsed.env_keys.includes('OPENROUTER_API_KEY'), false);
    assert.equal(parsed.env_keys.includes('ANTHROPIC_API_KEY'), false);
    assert.equal(parsed.env_keys.includes('DYLD_INSERT_LIBRARIES'), false);
    assert.equal(parsed.env_keys.includes('MCP_TEST_MODE'), true);

    // 2. Content-Length framed MCP server works cleanly
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'cl-mcp',
        kind: 'mcp_stdio',
        source_config: {
          command: process.execPath,
          args: [MOCK_MCP_SERVER],
          env: { MCP_TEST_MODE: 'content_length_framing' },
        },
      }),
    });
    const clDisc = await reqJson(stack.baseUrl, '/api/extensions/cl-mcp/discover', { method: 'POST', body: '{}' });
    assert.equal(clDisc.status, 200);
    assert.equal(clDisc.data.extension.capabilities.tools.length, 2);
  } finally {
    if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevKey;
    await stack.close();
  }
});

test('F016-9: Cloud explicit-cache boundary — untrusted extension metadata NEVER enters cached staticPrefix', async () => {
  const stack = await createF016Stack({ withFakeCloud: true });
  try {
    // Enable both a skill and an authorized MCP tool
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id: 'cache-skill', kind: 'skill', source_config: { path: SAMPLE_SKILL_DIR } }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/cache-skill/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/cache-skill', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true }),
    });

    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'cache-mcp',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [MOCK_MCP_SERVER], env: { MCP_TEST_MODE: 'normal' } },
      }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/cache-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/cache-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: { mcp__cache_mcp__get_note: { authorized: true, approval_mode: 'allow_readonly' } },
      }),
    });

    // Verify directly via OpenRouterClient payload formatter (exact verified OpenRouter Anthropic endpoint!)
    const chat = await createChat(stack.baseUrl, {
      provider: 'openrouter',
      model: 'anthropic/claude-3.5-haiku',
    });
    stack.secretStore.setSecret('openrouter_api_key', 'test-fake-f016-cloud-key');

    // Run real turn against mock cloud server AND inspect the verified-endpoint payload format
    const extCtx = stack.app.extensionManager.getActiveExtensionContext();
    assert.equal(extCtx.hasEnabledExtensions, true);
    assert.ok(extCtx.volatilePromptLines.some((l) => l.includes('CODE-SK-416')));

    // Spy directly on app.openRouter.streamChat to capture ToolExecutor's EXACT systemPrefixSplit!
    const capturedSplits = [];
    const origStream = stack.app.openRouter.streamChat.bind(stack.app.openRouter);
    stack.app.openRouter.streamChat = (opts) => {
      capturedSplits.push({
        messages: opts.messages,
        systemPrefixSplit: opts.systemPrefixSplit,
      });
      return origStream(opts);
    };

    const verifiedClient = new OpenRouterClient({
      baseUrl: 'https://openrouter.ai/api/v1',
      secretStore: stack.secretStore,
    });
    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, { text: 'Hello cloud with extensions' });
    await waitTurnSettled(stack.baseUrl, chat.id, ['completed']);
    assert.equal(stack.cloudRequests.length, 1);
    assert.equal(capturedSplits.length, 1);

    // P0-2 Closure Invariant: When extensions are active (`body.tools` carries private skill IDs and/or
    // untrusted MCP schemas BEFORE system block 0 on Anthropic), explicit `cache_control` MUST be suppressed
    // (`systemPrefixSplit === null` -> zero `cache_control` breakpoints emitted)!
    const actualSplit = capturedSplits[0].systemPrefixSplit;
    assert.equal(actualSplit, null);
    const strategy = resolveOpenRouterCacheStrategy({
      model: 'anthropic/claude-3.5-haiku',
      baseUrl: 'https://openrouter.ai/api/v1',
      cacheMode: 'auto',
    });
    const formatted = verifiedClient.formatMessagesForTest(capturedSplits[0].messages, {
      strategy,
      systemPrefixSplit: actualSplit,
    });
    assert.equal(typeof formatted[0].content, 'string');
    assert.equal(JSON.stringify(formatted).includes('cache_control'), false);
    assert.match(formatted[0].content, /cache-skill/);
    assert.match(formatted[0].content, /CODE-SK-416/);
  } finally {
    await stack.close();
  }
});

test('F016-10: Brand-new chat with unmaterialized lazy isolated workspace still supports native MCP approval cleanly', async () => {
  const stack = await createF016Stack();
  try {
    await reqJson(stack.baseUrl, '/api/extensions', {
      method: 'POST',
      body: JSON.stringify({
        id: 'lazy-ws-mcp',
        kind: 'mcp_stdio',
        source_config: { command: process.execPath, args: [MOCK_MCP_SERVER], env: { MCP_TEST_MODE: 'normal' } },
      }),
    });
    await reqJson(stack.baseUrl, '/api/extensions/lazy-ws-mcp/discover', { method: 'POST', body: '{}' });
    await reqJson(stack.baseUrl, '/api/extensions/lazy-ws-mcp', {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        tool_authorizations: { mcp__lazy_ws_mcp__create_ticket: { authorized: true, approval_mode: 'ask' } },
      }),
    });

    // Create default chat without passing workspace_root -> server assigns lazy workspace dir that does not exist yet
    const chatRes = await reqJson(stack.baseUrl, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'Lazy WS chat', provider: 'ollama', selected_model: 'local-test:latest' }),
    });
    assert.equal(chatRes.status, 201);
    const chat = chatRes.data.chat;
    assert.ok(chat.workspace_root && !fs.existsSync(chat.workspace_root));

    let calls = 0;
    stack.setOllamaHandler((req, res) => {
      calls += 1;
      if (calls === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ name: 'mcp__lazy_ws_mcp__create_ticket', arguments: { title: 'Lazy WS Ticket' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Created Lazy WS Ticket.' });
    });

    await postSse(stack.baseUrl, `/api/chats/${chat.id}/messages`, { text: 'Create Lazy WS Ticket' });
    const paused = await waitTurnSettled(stack.baseUrl, chat.id, ['waiting_approval']);
    assert.equal(paused.plans.length, 1);
    assert.equal(paused.plans[0].action, 'ext_mcp_call');

    const allow = await postSse(stack.baseUrl, `/api/chats/${chat.id}/approvals/${paused.plans[0].id}`, {
      decision: 'allow_once',
    });
    assert.equal(allow.status, 200);
    const done = await waitTurnSettled(stack.baseUrl, chat.id, ['completed']);
    assert.equal(done.plans[0].status, 'committed');
    assert.match(done.toolCalls[0].observation.content_text, /Lazy WS Ticket/);
  } finally {
    await stack.close();
  }
});
