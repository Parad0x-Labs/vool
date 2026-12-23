#!/usr/bin/env node
/**
 * VOOL 1.0 GOBLIN (Foundation 018) — Self-Contained Distribution & KAS-049 Verification Suite
 *
 * Zero external dependencies (Node.js >= 22 built-ins only). Zero paid cloud inference ($0.00).
 * Works directly inside an unpacked Windows (`.\goblin.cmd smoke`) or macOS distribution folder
 * using an isolated temporary profile/workspace so user data is never polluted.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve distribution root whether invoked from `<dist>/scripts/windows_kas049_verify.mjs`
// or `<repo>/scripts/foundation_018/windows_kas049_verify.mjs`
const DIST_ROOT = fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '..', '..');

process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK = '1';

const { createGoblinServer } = await import(pathToFileURL(path.join(DIST_ROOT, 'src', 'server.mjs')).href);
const { SecretStore } = await import(pathToFileURL(path.join(DIST_ROOT, 'src', 'secrets.mjs')).href);
const { APP_VERSION, resolveDefaultUserDataPaths, verifyRuntimePrerequisites } = await import(
  pathToFileURL(path.join(DIST_ROOT, 'src', 'config.mjs')).href
);

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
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

async function startMockOllama() {
  const queue = [];
  const requests = [];
  const srv = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.2-kas049-mock' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: [
            {
              name: 'qwen3.5:9b',
              model: 'qwen3.5:9b',
              size: 6_000_000_000,
              digest: 'sha256:kas049f018mockdigest001122334455',
              details: { family: 'qwen35', parameter_size: '9B', quantization_level: 'Q4_K_M' },
            },
          ],
        }),
      );
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools', 'thinking'],
          model_info: { 'qwen35.context_length': 32768 },
        }),
      );
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(parsed);
      const step = queue.shift() || { content: 'Verified response.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (step.toolCalls) {
        res.write(
          `${JSON.stringify({
            model: step.reportedModel || 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: step.toolCalls.map((tc, i) => ({
                id: `call_${i + 1}`,
                function: { name: tc.name, arguments: tc.arguments || {} },
              })),
            },
            done: false,
          })}\n`,
        );
      } else {
        res.write(
          `${JSON.stringify({
            model: step.reportedModel || 'qwen3.5:9b',
            message: { role: 'assistant', content: step.content || 'OK' },
            done: false,
          })}\n`,
        );
      }
      res.end(
        `${JSON.stringify({
          model: step.reportedModel || 'qwen3.5:9b',
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 320,
          eval_count: 28,
          load_duration: 4_000_000,
          prompt_eval_duration: 18_000_000,
          eval_duration: 42_000_000,
          total_duration: 64_000_000,
        })}\n`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    queue,
    requests,
    close: () => new Promise((r) => srv.close(() => r())),
  };
}

const checks = [];
function recordCheck(id, ok, details = {}) {
  checks.push({ id, ok: Boolean(ok), ...details });
  if (!ok) {
    throw new Error(`Check failed: ${id} ${JSON.stringify(details)}`);
  }
  console.log(`[PASS] ${id}`);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f018-smoke-'));
const profileDir = path.join(tmpRoot, 'profile');
const workspaceBase = path.join(tmpRoot, 'workspace');
const wsDir = path.join(workspaceBase, 'proj1');
const skillDir = path.join(tmpRoot, 'kas-skill');
const mcpScriptPath = path.join(tmpRoot, 'kas_mock_mcp.mjs');
fs.mkdirSync(wsDir, { recursive: true });
fs.mkdirSync(skillDir, { recursive: true });

// Minimal local SKILL.md + stdio MCP server fixtures so unpacked dist has zero dependency on tests/
fs.writeFileSync(
  path.join(skillDir, 'SKILL.md'),
  [
    '---',
    'name: KAS-049 Portable Skill',
    'version: 1.0.0',
    'description: Verifies local skill discovery and confined reading on Windows and macOS',
    '---',
    '# KAS-049 Skill Body',
    'MARKER_KAS049_SKILL_OK',
  ].join('\n'),
  'utf8',
);

fs.writeFileSync(
  mcpScriptPath,
  `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'kas049-mcp', version: '1.0.0' } }
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'ping_host',
          description: 'Echoes platform and checks stripped env safety',
          annotations: { readOnlyHint: false },
          inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'], additionalProperties: false }
        }]
      }
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const leaked = Boolean(process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY);
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ platform: process.platform, tag: msg.params?.arguments?.tag, has_system_root: process.platform === 'win32' ? Boolean(process.env.SystemRoot || process.env.SYSTEMROOT) : true, leaked }) }]
      }
    }) + '\\n');
  }
});
`,
  'utf8',
);

const mockOllama = await startMockOllama();
let app1 = null;
let app2 = null;

try {
  // 0. Verify Node.js >= 22.13.0 and live built-in node:sqlite capability
  const prereq = await verifyRuntimePrerequisites();
  assert.equal(prereq.ok, true, prereq.message);
  assert.equal(prereq.sqlite_builtin, true);
  recordCheck('node_and_builtin_sqlite_capability', true, {
    node_version: prereq.node_version,
    minimum_required: prereq.minimum_required,
    sqlite_builtin: prereq.sqlite_builtin,
  });

  // 1. Verify MANIFEST.sha256 if running inside a packaged distribution
  const manifestPath = path.join(DIST_ROOT, 'MANIFEST.sha256');
  if (fs.existsSync(manifestPath)) {
    const lines = fs.readFileSync(manifestPath, 'utf8').split(/\r?\n/).filter(Boolean);
    let verifiedCount = 0;
    for (const line of lines) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
      assert.ok(m, `Invalid MANIFEST.sha256 line: ${line}`);
      const rel = m[2].trim();
      const target = path.join(DIST_ROOT, ...rel.split('/'));
      assert.ok(fs.existsSync(target), `Missing packaged file ${rel}`);
      assert.equal(sha256File(target), m[1].toLowerCase(), `SHA-256 mismatch for ${rel}`);
      verifiedCount += 1;
    }
    recordCheck('manifest_sha256_integrity', verifiedCount >= 20, { verified_files: verifiedCount });
  } else {
    recordCheck('manifest_sha256_integrity', true, { skipped_in_git_checkout: true });
  }

  // 2. Verify cross-platform AppData path resolution helper
  const winPaths = resolveDefaultUserDataPaths({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\kas049\\AppData\\Local' },
    repoRoot: 'C:\\Apps\\vool-goblin',
    useOsAppData: true,
  });
  assert.equal(winPaths.profileDir, 'C:\\Users\\kas049\\AppData\\Local\\VOOL-Goblin\\profile');
  recordCheck('windows_appdata_path_resolution', true, winPaths);

  // 3. Boot Server #1 against isolated profile (file secret store, matching Windows production mode)
  app1 = createGoblinServer({
    repoRoot: DIST_ROOT,
    profileDir,
    workspaceBase,
    port: 0,
    ollamaUrl: mockOllama.url,
    secretStore: new SecretStore({ mode: 'file', profileDir }),
  });
  const { url: url1 } = await app1.start();

  const health1 = await reqJson(url1, '/healthz');
  assert.equal(health1.status, 200);
  assert.equal(health1.data.ok, true);
  assert.equal(health1.data.provenance.version, APP_VERSION);
  if (fs.existsSync(path.join(DIST_ROOT, 'BUILD-PROVENANCE.json')) && !fs.existsSync(path.join(DIST_ROOT, '.git'))) {
    assert.equal(health1.data.provenance.packaged_distribution, true);
    assert.equal(health1.data.provenance.git_dirty, false);
    assert.ok(health1.data.provenance.git_commit);
  }
  recordCheck('startup_and_healthz_provenance', true, {
    version: health1.data.provenance.version,
    packaged: health1.data.provenance.packaged_distribution,
    git_dirty: health1.data.provenance.git_dirty,
  });

  // 4. Persist settings, restricted file secret, chat, workspace file, vault deletion, and shell_run
  const secRes = await reqJson(url1, '/api/secrets', {
    method: 'POST',
    body: JSON.stringify({ key: 'brave_search_api_key', value: 'bsa_kas049_test_secret_998877' }),
  });
  assert.equal(secRes.status, 200);
  assert.ok(fs.existsSync(path.join(profileDir, '.secrets.json')));

  const setPatch = await reqJson(url1, '/api/settings', {
    method: 'PATCH',
    body: JSON.stringify({ temperature: 0.25, memory_policy: 'explicit_only' }),
  });
  assert.equal(setPatch.status, 200);

  const chatRes = await reqJson(url1, '/api/chats', {
    method: 'POST',
    body: JSON.stringify({ title: 'KAS-049 Persistence Chat', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
  });
  assert.equal(chatRes.status, 201);
  const chatId = chatRes.data.chat.id;

  const bindWs = await reqJson(url1, `/api/chats/${chatId}/workspace`, {
    method: 'POST',
    body: JSON.stringify({ path: wsDir }),
  });
  assert.equal(bindWs.status, 200);

  // Governed fs_write + waiting_approval reported_model check
  mockOllama.queue.push(
    {
      reportedModel: 'qwen3.5:9b',
      toolCalls: [{ name: 'fs_write', arguments: { path: 'notes/hello.txt', content: 'KAS-049 portable workspace bytes\n' } }],
    },
    { reportedModel: 'qwen3.5:9b', content: 'Wrote notes/hello.txt cleanly.' },
  );
  await postSse(url1, `/api/chats/${chatId}/messages`, { text: 'Create notes/hello.txt' });
  const pausedWrite = (await reqJson(url1, `/api/chats/${chatId}`)).data;
  const t1Paused = pausedWrite.turns[0];
  assert.equal(t1Paused.status, 'waiting_approval');
  assert.equal(t1Paused.reported_model, 'qwen3.5:9b', 'waiting_approval turn must persist provider-reported model');
  const writePlan = pausedWrite.pending_plans[0];
  const allowWrite = await postSse(url1, `/api/chats/${chatId}/approvals/${writePlan.id}`, { decision: 'allow_once' });
  assert.equal(allowWrite.status, 200);
  assert.equal(fs.readFileSync(path.join(wsDir, 'notes', 'hello.txt'), 'utf8'), 'KAS-049 portable workspace bytes\n');
  recordCheck('governed_fs_write_and_reported_model_truth', true);

  // Governed platform shell_run (PowerShell on Windows, zsh on macOS)
  mockOllama.queue.push(
    {
      reportedModel: 'qwen3.5:9b',
      toolCalls: [{ name: 'shell_run', arguments: { command: 'node -e "process.stdout.write(process.platform)"' } }],
    },
    { reportedModel: 'qwen3.5:9b', content: 'Checked platform via governed shell.' },
  );
  await postSse(url1, `/api/chats/${chatId}/messages`, { text: 'Run platform check in shell' });
  const pausedShell = (await reqJson(url1, `/api/chats/${chatId}`)).data;
  const shellPlan = pausedShell.pending_plans[0];
  let shellDecision = 'allow_once';
  if (process.platform === 'win32' || shellPlan.proposed_payload.execution_scope === 'host_unconfined') {
    assert.equal(shellPlan.proposed_payload.execution_scope, 'host_unconfined');
    assert.deepEqual(shellPlan.supported_choices, ['allow_unconfined_once', 'deny']);
    if (process.platform === 'win32') {
      assert.match(shellPlan.proposed_payload.shell, /powershell\.exe|cmd\.exe/i);
    }
    // Verify generic `allow_once` is REFUSED so default workspace-restricted intent is never silently weakened
    const refusedGeneric = await reqJson(url1, `/api/chats/${chatId}/approvals/${shellPlan.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(refusedGeneric.status, 409);
    assert.equal(refusedGeneric.data.error_code, 'unconfined_approval_required');
    shellDecision = 'allow_unconfined_once';
  } else {
    assert.equal(shellPlan.proposed_payload.execution_scope, 'workspace_sandbox');
    assert.deepEqual(shellPlan.supported_choices, ['allow_once', 'deny']);
  }
  const allowShell = await postSse(url1, `/api/chats/${chatId}/approvals/${shellPlan.id}`, { decision: shellDecision });
  assert.equal(allowShell.status, 200);
  const settledShell = (await reqJson(url1, `/api/chats/${chatId}`)).data;
  const shellTurn = settledShell.turns[1];
  const shellTc = settledShell.tool_calls_by_turn[shellTurn.id][0];
  assert.equal(shellTc.observation.exit_code, 0);
  assert.equal(shellTc.observation.stdout.trim(), process.platform);
  recordCheck('governed_platform_shell_execution', true, {
    platform: process.platform,
    shell: shellPlan.proposed_payload.shell,
    execution_scope: shellTc.observation.execution_scope,
  });

  // Governed fs_delete into Recovery Vault + Memory persistence before restart
  mockOllama.queue.push(
    {
      reportedModel: 'qwen3.5:9b',
      toolCalls: [
        {
          name: 'memory_remember',
          arguments: {
            entries: [
              {
                key: 'target_host',
                value: 'KAS-049 Windows Portability Target',
                source_quote: 'my target_host is KAS-049 Windows Portability Target',
              },
            ],
          },
        },
        { name: 'fs_delete', arguments: { path: 'notes/hello.txt' } },
      ],
    },
    { reportedModel: 'qwen3.5:9b', content: 'Saved memory and archived notes/hello.txt to recovery vault.' },
  );
  await postSse(url1, `/api/chats/${chatId}/messages`, {
    text: 'Remember that my target_host is KAS-049 Windows Portability Target, and delete notes/hello.txt',
  });
  const pausedDel = (await reqJson(url1, `/api/chats/${chatId}`)).data;
  const allowDel = await postSse(url1, `/api/chats/${chatId}/approvals/${pausedDel.pending_plans[0].id}`, {
    decision: 'allow_once',
  });
  assert.equal(allowDel.status, 200);
  assert.equal(fs.existsSync(path.join(wsDir, 'notes', 'hello.txt')), false);

  // Local Skill + Local Stdio MCP discovery & execution
  await reqJson(url1, '/api/extensions', {
    method: 'POST',
    body: JSON.stringify({ id: 'kas-skill', kind: 'skill', source_config: { path: skillDir } }),
  });
  await reqJson(url1, '/api/extensions/kas-skill/discover', { method: 'POST' });
  await reqJson(url1, '/api/extensions/kas-skill', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });

  await reqJson(url1, '/api/extensions', {
    method: 'POST',
    body: JSON.stringify({
      id: 'kas-mcp',
      kind: 'mcp_stdio',
      source_config: { command: process.execPath, args: [mcpScriptPath] },
    }),
  });
  const mcpDisc = await reqJson(url1, '/api/extensions/kas-mcp/discover', { method: 'POST' });
  assert.equal(mcpDisc.status, 200);
  await reqJson(url1, '/api/extensions/kas-mcp', {
    method: 'PATCH',
    body: JSON.stringify({
      enabled: true,
      tool_authorizations: { mcp__kas_mcp__ping_host: { authorized: true, approval_mode: 'ask' } },
    }),
  });

  process.env.OPENROUTER_API_KEY = 'sk-or-v1-host-env-must-not-leak-123456';
  mockOllama.queue.push(
    {
      reportedModel: 'qwen3.5:9b',
      toolCalls: [
        { name: 'ext_skill_read', arguments: { skill_id: 'kas-skill' } },
        { name: 'mcp__kas_mcp__ping_host', arguments: { tag: 'kas049-check' } },
      ],
    },
    { reportedModel: 'qwen3.5:9b', content: 'Skill and MCP verified.' },
  );
  await postSse(url1, `/api/chats/${chatId}/messages`, { text: 'Read skill and ping MCP' });
  const pausedMcp = (await reqJson(url1, `/api/chats/${chatId}`)).data;
  const allowMcp = await postSse(url1, `/api/chats/${chatId}/approvals/${pausedMcp.pending_plans[0].id}`, {
    decision: 'allow_once',
  });
  assert.equal(allowMcp.status, 200);
  delete process.env.OPENROUTER_API_KEY;

  const afterMcp = (await reqJson(url1, `/api/chats/${chatId}`)).data;
  const mcpTurn = afterMcp.turns[afterMcp.turns.length - 1];
  const mcpCalls = afterMcp.tool_calls_by_turn[mcpTurn.id];
  assert.ok(mcpCalls[0].observation.content.includes('MARKER_KAS049_SKILL_OK'));
  const mcpPayload = JSON.parse(mcpCalls[1].observation.content_text);
  assert.equal(mcpPayload.leaked, false, 'Host API keys must never leak into MCP child env');
  assert.equal(mcpPayload.has_system_root, true, 'Windows SystemRoot must be preserved in stripped MCP child env');
  recordCheck('local_skill_and_stdio_mcp_portability', true, mcpPayload);

  // 5. Clean Shutdown & Cold Restart Persistence Verification
  await app1.stop();
  app1 = null;

  app2 = createGoblinServer({
    repoRoot: DIST_ROOT,
    profileDir,
    workspaceBase,
    port: 0,
    ollamaUrl: mockOllama.url,
    secretStore: new SecretStore({ mode: 'file', profileDir }),
  });
  const { url: url2 } = await app2.start();

  const reloadedSettings = await reqJson(url2, '/api/settings');
  assert.equal(reloadedSettings.data.settings.temperature, 0.25);
  assert.equal(reloadedSettings.data.settings.memory_policy, 'explicit_only');
  assert.equal(reloadedSettings.data.secrets_status.brave_search_api_key, true);

  const reloadedChat = await reqJson(url2, `/api/chats/${chatId}`);
  assert.equal(reloadedChat.status, 200);
  assert.equal(reloadedChat.data.turns.length, 4);

  const reloadedMem = await reqJson(url2, '/api/memory');
  assert.ok(reloadedMem.data.entries.some((m) => m.key === 'target_host' && m.value.includes('KAS-049')));

  const reloadedVault = await reqJson(url2, `/api/chats/${chatId}/deletions`);
  assert.equal(reloadedVault.data.deletions.length, 1);

  // Restore deleted file from Recovery Vault AFTER server restart!
  mockOllama.queue.push(
    { reportedModel: 'qwen3.5:9b', toolCalls: [{ name: 'fs_restore', arguments: { path: 'notes/hello.txt' } }] },
    { reportedModel: 'qwen3.5:9b', content: 'Restored notes/hello.txt from vault after restart.' },
  );
  await postSse(url2, `/api/chats/${chatId}/messages`, { text: 'Restore notes/hello.txt' });
  const pausedRestore = (await reqJson(url2, `/api/chats/${chatId}`)).data;
  const allowRest = await postSse(url2, `/api/chats/${chatId}/approvals/${pausedRestore.pending_plans[0].id}`, {
    decision: 'allow_once',
  });
  assert.equal(allowRest.status, 200);
  assert.equal(fs.readFileSync(path.join(wsDir, 'notes', 'hello.txt'), 'utf8'), 'KAS-049 portable workspace bytes\n');
  recordCheck('cold_restart_sqlite_memory_vault_and_secret_persistence', true, {
    turns_after_restart: 5,
    restored_file_verified: true,
  });

  await app2.stop();
  app2 = null;

  const report = {
    ok: true,
    suite: 'VOOL-GOBLIN-F018-PACKAGED-SMOKE',
    version: APP_VERSION,
    host_hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    os_release: os.release(),
    os_version: typeof os.version === 'function' ? os.version() : null,
    node_version: process.version,
    paid_inference_usd: 0,
    checks_passed: checks.length,
    checks,
  };

  const outReportPath = process.env.GOBLIN_SMOKE_REPORT_PATH || null;
  if (outReportPath) {
    fs.mkdirSync(path.dirname(outReportPath), { recursive: true });
    fs.writeFileSync(outReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(`\n[SUCCESS] All ${checks.length} Foundation 018 packaged smoke checks passed on ${process.platform} (${os.hostname()}).`);
} finally {
  if (app1) await app1.stop().catch(() => {});
  if (app2) await app2.stop().catch(() => {});
  await mockOllama.close().catch(() => {});
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
