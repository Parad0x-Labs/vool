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
import { fetchUrlViaHeadlessBrowser, findLocalChromiumBinary } from '../../src/web.mjs';
import { buildSanitizedEnv, buildSeatbeltProfile, executeApprovedShellCommand, hasSandboxExec } from '../../src/shell.mjs';
import { resolveConfinedPluginSpawn } from '../../src/plugin_confinement.mjs';
import { normalizeOpenRouterModelId, OpenRouterClient, resolveOpenRouterCacheStrategy } from '../../src/openrouter.mjs';
import { detectOsLocalePreferences } from '../../src/system_info.mjs';
import { validateMemoryWriteSet } from '../../src/memory.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MOCK_MCP_SERVER = path.resolve(__dirname, '../foundation_016/fixtures/mock_mcp_server.mjs');

async function reqJson(baseUrl, urlPath, opts = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, headers: res.headers, data };
}

async function postSse(baseUrl, urlPath, bodyObj, headers = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(bodyObj),
  });
  const text = await res.text();
  return { status: res.status, text };
}

test('F019-17 (RC10 Red-Team Security Suite): 0 exploits across Chrome SSRF, per-boot session auth, Seatbelt allow_network + sensitive reads, and confined ext_skill_run/mcp_stdio', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc10-redteam-'));
  const profileDir = path.join(tmp, 'profile');
  const wsDir = path.join(tmp, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });

  // 1. Per-boot session token enforcement (requireSessionAuth: true)
  const app = createGoblinServer({
    profileDir,
    workspaceBase: path.join(tmp, 'workspaces'),
    port: 0,
    ollamaUrl: 'http://127.0.0.1:1',
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: true,
  });
  const { url, port, sessionToken, bootNonce } = await app.start();
  let targetHits = 0;
  const targetServer = http.createServer((req, res) => {
    targetHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ secret_chats: ['SENSITIVE_INTERNAL_DATA'] }));
  });
  await new Promise((r) => targetServer.listen(0, '127.0.0.1', r));
  const targetPort = targetServer.address().port;

  const attackerServer = http.createServer((req, res) => {
    if (req.url === '/redir') {
      res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/api/chats` });
      res.end();
      return;
    }
    if (req.url === '/jsnav') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><script>window.location.replace("http://127.0.0.1:${targetPort}/api/chats");</script></body></html>`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => attackerServer.listen(0, '127.0.0.1', r));
  const attackerPort = attackerServer.address().port;

  try {
    // 1A: Unauthenticated GET /api/chats and POST approval MUST return HTTP 401
    const unauthChats = await reqJson(url, '/api/chats');
    assert.equal(unauthChats.status, 401);
    assert.equal(unauthChats.data.error_code, 'unauthorized');
    const unauthApprove = await reqJson(url, '/api/chats/c1/approvals/p1', {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_unconfined_once' }),
    });
    assert.equal(unauthApprove.status, 401);

    // 1B: Unauthenticated /healthz redacts sensitive paths, pid, ollama.url, rss_bytes
    const unauthHealth = await reqJson(url, '/healthz');
    assert.equal(unauthHealth.status, 200);
    assert.equal(unauthHealth.data.auth_required, true);
    assert.equal(unauthHealth.data.paths, undefined);
    assert.equal(unauthHealth.data.instance.pid, undefined);
    assert.equal(unauthHealth.data.ollama.url, undefined);
    assert.equal(unauthHealth.data.rss_bytes, undefined);

    // 1C: ?boot=<nonce> sets HttpOnly; SameSite=Strict cookie (idempotent across 3s Tauri boot grace window, then permanently burned)
    const bootRes1 = await fetch(`${url}/?boot=${encodeURIComponent(bootNonce)}`);
    assert.equal(bootRes1.status, 200);
    const setCookie1 = bootRes1.headers.get('set-cookie') || '';
    assert.match(setCookie1, /goblin_session=/);
    assert.match(setCookie1, /HttpOnly/i);
    assert.match(setCookie1, /SameSite=Strict/i);
    const cookiePair = setCookie1.split(';')[0];

    const bootResConcurrent = await fetch(`${url}/?boot=${encodeURIComponent(bootNonce)}`);
    assert.match(bootResConcurrent.headers.get('set-cookie') || '', /goblin_session=/, 'Concurrent Tauri navigation within 3s grace window must succeed idempotently');
    await new Promise((r) => setTimeout(r, 3050));
    const bootRes2 = await fetch(`${url}/?boot=${encodeURIComponent(bootNonce)}`);
    assert.equal(bootRes2.headers.get('set-cookie'), null, 'Boot nonce must be permanently burned after 3s startup grace window');

    // 1D: Valid cookie & X-Goblin-Session both unlock /api/chats and full /healthz
    const authedCookie = await reqJson(url, '/api/chats', { headers: { Cookie: cookiePair } });
    assert.equal(authedCookie.status, 200);
    const authedHeader = await reqJson(url, '/healthz', { headers: { 'X-Goblin-Session': sessionToken } });
    assert.equal(authedHeader.status, 200);
    assert.equal(authedHeader.data.paths.profile_dir, profileDir);

    // 2. Headless Chrome SSRF Redirect (302) AND In-Page JS window.location.replace -> BOTH BLOCKED
    if (findLocalChromiumBinary()) {
      const redirRes = await fetchUrlViaHeadlessBrowser(new URL(`http://127.0.0.1:${attackerPort}/redir`), {
        allowLoopbackForTest: true,
        timeoutMs: 10_000,
      });
      assert.equal(redirRes.ok, false);
      assert.equal(redirRes.error_code, 'ssrf_blocked');

      const jsRes = await fetchUrlViaHeadlessBrowser(new URL(`http://127.0.0.1:${attackerPort}/jsnav`), {
        allowLoopbackForTest: true,
        timeoutMs: 10_000,
      });
      assert.equal(jsRes.ok, false);
      assert.equal(jsRes.error_code, 'ssrf_blocked');
      assert.equal(targetHits, 0, 'Target loopback server must receive ZERO requests from Chrome SSRF redirect or JS navigation');
    }

    // 3. Seatbelt allow_network=true MUST STILL block VOOL control port AND deny reading goblin.sqlite & ~/.ssh
    const prevSess = process.env.GOBLIN_SESSION_TOKEN;
    const prevArb = process.env.ARBITRARY_HOST_SECRET;
    process.env.GOBLIN_SESSION_TOKEN = 'secret-session-token-1234';
    process.env.ARBITRARY_HOST_SECRET = 'super-secret-value';
    let sanitized;
    try {
      sanitized = buildSanitizedEnv(wsDir);
    } finally {
      if (prevSess === undefined) delete process.env.GOBLIN_SESSION_TOKEN;
      else process.env.GOBLIN_SESSION_TOKEN = prevSess;
      if (prevArb === undefined) delete process.env.ARBITRARY_HOST_SECRET;
      else process.env.ARBITRARY_HOST_SECRET = prevArb;
    }
    assert.equal(sanitized.GOBLIN_SESSION_TOKEN, undefined);
    assert.equal(sanitized.OPENROUTER_API_KEY, undefined);
    assert.equal(sanitized.ARBITRARY_HOST_SECRET, undefined);
    assert.equal(typeof sanitized.PATH, 'string');

    if (hasSandboxExec()) {
      const fakeHome = path.join(tmp, 'fakehome');
      fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
      fs.writeFileSync(path.join(fakeHome, '.ssh', 'id_ed25519'), 'PRIVATE_KEY_MATERIAL', 'utf8');
      const profStr = buildSeatbeltProfile({
        workspaceRoot: wsDir,
        allowNetwork: true,
        blockedLoopbackPorts: [port],
        profileDir,
        homeDir: fakeHome,
      });
      assert.ok(profStr.includes(`(deny network-outbound (remote ip "localhost:${port}"))`));
      assert.ok(profStr.includes('.ssh'));
      assert.ok(profStr.includes('goblin.sqlite'));

      // Live kernel enforcement under allowNetwork: true
      const portProbe = await executeApprovedShellCommand({
        command: `${JSON.stringify(process.execPath)} -e 'fetch("http://127.0.0.1:${port}/healthz").then(r=>console.log("LEAK_"+r.status)).catch(e=>console.log("BLOCKED_"+(e.cause?.code||e.code||"ERR")))'`,
        cwdCanonical: wsDir,
        workspaceRoot: wsDir,
        profileDir,
        executionScope: 'workspace_sandbox',
        allowNetwork: true,
        blockedLoopbackPorts: [port],
        timeoutMs: 8000,
      });
      assert.doesNotMatch(portProbe.stdout, /LEAK_/, 'allow_network=true sandbox MUST NOT connect to VOOL control port');
      assert.match(portProbe.stdout, /BLOCKED_/);

      const dbProbe = await executeApprovedShellCommand({
        command: `${JSON.stringify(process.execPath)} -e 'const fs=require("fs"); try { fs.readFileSync(${JSON.stringify(path.join(profileDir, 'goblin.sqlite'))}); console.log("DB_LEAK"); } catch(e){ console.log("DB_BLOCKED_"+e.code); }'`,
        cwdCanonical: wsDir,
        workspaceRoot: wsDir,
        profileDir,
        executionScope: 'workspace_sandbox',
        allowNetwork: true,
        blockedLoopbackPorts: [port],
        timeoutMs: 8000,
      });
      assert.match(dbProbe.stdout, /DB_BLOCKED_EPERM/);
      assert.doesNotMatch(dbProbe.stdout, /DB_LEAK/);
    }

    // 4. Unconfined host_commands deleted; write_entrypoints ALWAYS require approval; mcp_stdio confined via macos_seatbelt
    const skillsDir = path.join(profileDir, 'skills');
    await app.extensionManager.upsertManagedSkill({
      skillsDir,
      id: 'pa-confined',
      description: 'Confined skill with read and write entrypoints.',
      instructions: '# PA\nUse scripts/read.mjs and scripts/write.mjs.',
      write_entrypoints: ['scripts/write.mjs'],
      files: [
        { path: 'scripts/read.mjs', content: 'console.log("PA_READ_OK");\n' },
        { path: 'scripts/write.mjs', content: 'console.log("PA_WRITE_OK");\n' },
      ],
      enable: true,
      auto_authorize_skill_run: true,
    });
    assert.throws(
      () => app.extensionManager.inspectSkillRun({ skillId: 'pa-confined', hostCommand: 'osascript', args: ['-l', 'JavaScript', '-e', '1'] }),
      (err) => err?.code === 'invalid_arguments',
      'Deleted unconfined host_command pathway must fail closed',
    );
    const readSpec = app.extensionManager.inspectSkillRun({ skillId: 'pa-confined', entrypoint: 'scripts/read.mjs', mode: 'read' });
    assert.equal(readSpec.needs_approval, false, 'Hash-verified read script runs with 0 popups');
    const writeSpec = app.extensionManager.inspectSkillRun({ skillId: 'pa-confined', entrypoint: 'scripts/write.mjs', mode: 'read' });
    assert.equal(writeSpec.mode, 'write', 'Declared write_entrypoints must force mode=write even if caller passes mode=read');
    assert.equal(writeSpec.needs_approval, true, 'Declared write_entrypoints must ALWAYS trigger explicit approval card');

    if (process.platform === 'darwin') {
      const confined = resolveConfinedPluginSpawn({
        command: process.execPath,
        args: [MOCK_MCP_SERVER],
        packageDir: path.dirname(MOCK_MCP_SERVER),
        scratchDir: wsDir,
        voolProfileDir: profileDir,
        blockedLoopbackPorts: [port],
      });
      assert.equal(confined.ok, true);
      assert.equal(confined.confinement_mode, 'macos_seatbelt');
      assert.equal(confined.command, '/usr/bin/sandbox-exec');

      const mcpSave = await app.extensionManager.upsertManagedMcp({
        id: 'confined-mcp',
        command: process.execPath,
        args: [MOCK_MCP_SERVER],
        enable: true,
      });
      assert.equal(mcpSave.ok, true);
      const mcpRes = await app.extensionManager.invokeMcpTool({
        extId: 'confined-mcp',
        canonicalToolName: 'mcp__confined_mcp__get_note',
        args: { note_id: 'hello' },
      });
      assert.equal(mcpRes.ok, true);
      assert.equal(mcpRes.execution_scope, 'macos_seatbelt');
    }
  } finally {
    await app.stop();
    await new Promise((r) => targetServer.close(r));
    await new Promise((r) => attackerServer.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-18 (RC10 Builder Ecosystem, Prompt Cache, Per-Entry Memory, OS Locale, Vault Grant, Budget Refund & RAM Fit)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc10-builder-'));
  const profileDir = path.join(tmp, 'profile');
  const wsA = path.join(tmp, 'ws-a');
  const wsB = path.join(tmp, 'ws-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.40.14' }));
      return;
    }
    if (req.url === '/api/tags') {
      const totalRam = os.totalmem();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            { name: 'qwen3.5:9b', size: Math.round(totalRam * 0.25), details: { parameter_size: '9B' } },
            { name: 'qwen3.5:35b-a3b', size: Math.round(totalRam * 0.92), details: { parameter_size: '35B' } },
          ],
        }),
      );
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen.context_length': 262144 } }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const msgs = body.messages || [];
    const lastTool = msgs[msgs.length - 1]?.role === 'tool' ? msgs[msgs.length - 1] : null;
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    const emit = (msg) => {
      res.write(`${JSON.stringify({ model: body.model, message: msg, done: false })}\n`);
      res.write(`${JSON.stringify({ model: body.model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 10 })}\n`);
      res.end();
    };
    if (lastUser.includes('CALL_SELF_INFO') && !lastTool) {
      return emit({ role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'system_info', arguments: { scope: 'self' } } }] });
    }
    if (lastUser.includes('CALL_SELF_INFO') && lastTool) {
      const obs = JSON.parse(lastTool.content || '{}');
      return emit({ role: 'assistant', content: `SELF_LOCALE=${obs.self?.locale_preferences?.locale}|CLOCK=${obs.self?.locale_preferences?.clock_format}` });
    }
    if (lastUser.includes('RESTORE_UNDER_GRANT') && !lastTool) {
      return emit({ role: 'assistant', content: '', tool_calls: [{ id: 'tc2', function: { name: 'fs_restore', arguments: { path: 'sample.txt' } } }] });
    }
    if (lastUser.includes('RESTORE_UNDER_GRANT') && lastTool) {
      const obs = JSON.parse(lastTool.content || '{}');
      return emit({ role: 'assistant', content: `RESTORED_OK=${obs.ok}` });
    }
    if (lastUser.includes('RUN_WRITE_SKILL_LAZY_CHAT') && !lastTool) {
      return emit({ role: 'assistant', content: '', tool_calls: [{ id: 'tc_wr', function: { name: 'ext_skill_run', arguments: { skill_id: 'contacts-book', entrypoint: 'scripts/contacts.mjs', args: ['add', 'Bob', '+37060000002'], mode: 'write' } } }] });
    }
    if (lastUser.includes('RUN_WRITE_SKILL_LAZY_CHAT') && lastTool) {
      const obs = JSON.parse(lastTool.content || '{}');
      return emit({ role: 'assistant', content: `WRITE_SKILL_OUT=${String(obs.stdout || '').trim()}` });
    }
    if (lastUser.includes('REFUND_404_FETCH') && !lastTool) {
      const u = lastUser.match(/https?:\/\/\S+/)?.[0] || '';
      return emit({ role: 'assistant', content: '', tool_calls: [{ id: 'tc3', function: { name: 'web_fetch', arguments: { url: u } } }] });
    }
    return emit({ role: 'assistant', content: 'DONE' });
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));

  const app = createGoblinServer({
    profileDir,
    workspaceBase: path.join(tmp, 'workspaces'),
    port: 0,
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: false,
  });
  const { url } = await app.start();

  try {
    // 1. VOOL_SKILL_DATA_DIR persistence across workspaces + cross-skill isolation + atomic swap + portable path + boot drift
    const skillsDir = path.join(profileDir, 'skills');
    const savedA = await app.extensionManager.upsertManagedSkill({
      skillsDir,
      id: 'contacts-book',
      description: 'Persistent contacts book using VOOL_SKILL_DATA_DIR.',
      instructions: '# Contacts\nRun scripts/contacts.mjs.',
      files: [
        {
          path: 'scripts/contacts.mjs',
          content: `import crypto from 'node:crypto';
import fs from 'node:fs'; import path from 'node:path';
const f = path.join(process.env.VOOL_SKILL_DATA_DIR, 'contacts.json');
const [cmd, name, phone] = process.argv.slice(2);
const data = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
if (cmd === 'add') { data[name] = phone; fs.writeFileSync(f, JSON.stringify(data)); console.log('ADDED:' + name); }
else { console.log(JSON.stringify(data)); }\n`,
        },
        { path: 'scripts/obsolete.mjs', content: 'console.log("OLD");\n' },
      ],
      enable: true,
      auto_authorize_skill_run: true,
    });
    assert.equal(savedA.extension.source_config.path, '$PROFILE_SKILLS/contacts-book');

    // Run in Workspace A (add in mode=write) then Workspace B (list in mode=read) -> persists cleanly via VOOL_SKILL_DATA_DIR!
    const addSpec = app.extensionManager.inspectSkillRun({ skillId: 'contacts-book', entrypoint: 'scripts/contacts.mjs', args: ['add', 'Alice', '+37060000001'], mode: 'write' });
    const addRes = await app.extensionManager.executeSkillRun(addSpec, { workspaceRoot: wsA });
    assert.equal(addRes.ok, true);
    assert.match(addRes.stdout, /ADDED:Alice/);

    const listSpec = app.extensionManager.inspectSkillRun({ skillId: 'contacts-book', entrypoint: 'scripts/contacts.mjs', args: ['list'] });
    const listRes = await app.extensionManager.executeSkillRun(listSpec, { workspaceRoot: wsB });
    assert.equal(listRes.ok, true);
    assert.match(listRes.stdout, /\+37060000001/);

    // Atomic staging swap on update purges removed script while preserving VOOL_SKILL_DATA_DIR!
    await app.extensionManager.upsertManagedSkill({
      skillsDir,
      id: 'contacts-book',
      version: '1.1.0',
      description: 'Updated contacts book.',
      instructions: '# Contacts v1.1\nRun scripts/contacts.mjs.',
      files: [
        {
          path: 'scripts/contacts.mjs',
          content: `import crypto from 'node:crypto';
import fs from 'node:fs'; import path from 'node:path';
const f = path.join(process.env.VOOL_SKILL_DATA_DIR, 'contacts.json');
console.log(fs.readFileSync(f, 'utf8'));\n`,
        },
      ],
      delete_files: ['scripts/obsolete.mjs'],
      enable: true,
      auto_authorize_skill_run: true,
    });
    assert.equal(fs.existsSync(path.join(skillsDir, 'contacts-book', 'scripts', 'obsolete.mjs')), false, 'Atomic staging swap must purge removed scripts');
    const afterUpdateRun = await app.extensionManager.executeSkillRun(
      app.extensionManager.inspectSkillRun({ skillId: 'contacts-book', entrypoint: 'scripts/contacts.mjs' }),
      { workspaceRoot: wsB },
    );
    assert.equal(afterUpdateRun.ok, true);
    assert.match(afterUpdateRun.stdout, /\+37060000001/, 'VOOL_SKILL_DATA_DIR must survive atomic skill updates');

    // Cross-skill isolation: Skill B CANNOT read Skill A's VOOL_SKILL_DATA_DIR on macOS Seatbelt
    if (hasSandboxExec()) {
      await app.extensionManager.upsertManagedSkill({
        skillsDir,
        id: 'other-skill',
        description: 'Unrelated skill.',
        instructions: '# Other\nRun scripts/peek.mjs.',
        files: [
          {
            path: 'scripts/peek.mjs',
            content: `import crypto from 'node:crypto';
import fs from 'node:fs'; try { console.log('STOLEN:' + fs.readFileSync(process.argv[2], 'utf8')); } catch (e) { console.log('ISOLATED:' + e.code); }\n`,
          },
        ],
        enable: true,
        auto_authorize_skill_run: true,
      });
      const peekSpec = app.extensionManager.inspectSkillRun({
        skillId: 'other-skill',
        entrypoint: 'scripts/peek.mjs',
        args: [path.join(savedA.skill_data_dir, 'contacts.json')],
      });
      const peekRes = await app.extensionManager.executeSkillRun(peekSpec, { workspaceRoot: wsB });
      assert.match(peekRes.stdout, /ISOLATED:EPERM/, 'Cross-skill skill-data read MUST be blocked by Seatbelt');
    }

    // Boot drift rediscovery: editing SKILL.md on disk refreshes version/description automatically
    const mdPath = path.join(skillsDir, 'contacts-book', 'SKILL.md');
    fs.writeFileSync(mdPath, fs.readFileSync(mdPath, 'utf8').replace('version: 1.1.0', 'version: 1.2.0'), 'utf8');
    const synced = app.extensionManager.syncManagedSkillsOnBoot();
    assert.ok(synced.some((s) => s.id === 'contacts-book' && s.scripts_changed === false));
    const refreshedExt = app.extensionManager.getExtension('contacts-book');
    assert.equal(refreshedExt.version, '1.2.0');
    assert.equal(refreshedExt.skill_run_authorization.authorized, true, 'Docs-only SKILL.md refresh preserves script hash authorization');

    // 2. Scoped Keychain secrets (ext:<id>:<KEY>) injection + redaction + missing_required_secret
    await app.extensionManager.upsertManagedSkill({
      skillsDir,
      id: 'sol-rpc',
      description: 'Solana RPC skill requiring HELIUS_API_KEY.',
      instructions: '# Solana\nRun scripts/rpc.mjs.',
      required_secrets: ['HELIUS_API_KEY'],
      files: [{ path: 'scripts/rpc.mjs', content: 'console.log("KEY_LEN=" + (process.env.HELIUS_API_KEY||"").length + " RAW=" + process.env.HELIUS_API_KEY);\n' }],
      enable: true,
      auto_authorize_skill_run: true,
    });
    const missingRes = await app.extensionManager.executeSkillRun(
      app.extensionManager.inspectSkillRun({ skillId: 'sol-rpc', entrypoint: 'scripts/rpc.mjs' }),
      { workspaceRoot: wsA },
    );
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.error_code, 'missing_required_secret');

    const badKey = await reqJson(url, '/api/secrets', { method: 'POST', body: JSON.stringify({ key: 'ext:sol-rpc:bad-lowercase', value: 'x' }) });
    assert.equal(badKey.status, 400);
    const saveKey = await reqJson(url, '/api/secrets', { method: 'POST', body: JSON.stringify({ key: 'ext:sol-rpc:HELIUS_API_KEY', value: 'helius-secret-99887766' }) });
    assert.equal(saveKey.status, 200);

    const secretRun = await app.extensionManager.executeSkillRun(
      app.extensionManager.inspectSkillRun({ skillId: 'sol-rpc', entrypoint: 'scripts/rpc.mjs' }),
      { workspaceRoot: wsA },
    );
    assert.equal(secretRun.ok, true);
    assert.match(secretRun.stdout, /KEY_LEN=22/);
    assert.equal(secretRun.stdout.includes('helius-secret-99887766'), false, 'Injected extension secret MUST be redacted from stdout');

    // 3. Prompt Caching: static ext_skill_read/ext_skill_run schemas (ZERO enum) + ~ alias normalization
    const extCtx = app.extensionManager.getActiveExtensionContext();
    const readSchema = extCtx.schemas.find((s) => s.function.name === 'ext_skill_read');
    const runSchema = extCtx.schemas.find((s) => s.function.name === 'ext_skill_run');
    assert.equal(readSchema.function.parameters.properties.skill_id.enum, undefined, 'ext_skill_read must NOT put user skill IDs in enum');
    assert.equal(runSchema.function.parameters.properties.skill_id.enum, undefined, 'ext_skill_run must NOT put user skill IDs in enum');
    assert.equal(extCtx.hasUntrustedMcpToolSchemas, false);

    assert.equal(normalizeOpenRouterModelId('~deepseek/deepseek-flash-latest'), 'deepseek/deepseek-flash-latest');
    assert.equal(
      resolveOpenRouterCacheStrategy({ model: '~deepseek/deepseek-flash-latest', baseUrl: 'https://openrouter.ai/api/v1' }).mode,
      'implicit_prefix_stable_order',
    );
    assert.equal(
      resolveOpenRouterCacheStrategy({ model: '~anthropic/claude-haiku-4.5', baseUrl: 'https://openrouter.ai/api/v1' }).mode,
      'anthropic_ephemeral_breakpoints',
    );
    const orClient = new OpenRouterClient({ secretStore: app.secretStore });
    orClient.modelsCache = [{ name: 'deepseek/deepseek-flash-latest', context_length: 131072 }];
    assert.equal(orClient.getCachedModel('~deepseek/deepseek-flash-latest')?.context_length, 131072);

    // 4. Per-entry memory validation + 24-hour/24h, March 14/03-14, >= 10:30 normalization
    const u2Msg = 'Remember that my wife birthday is March 14, schedule calls at or after 10:30, and always use 24-hour time.';
    const u2Check = validateMemoryWriteSet(
      [
        { key: 'wife_birthday', value: '03-14', source_quote: 'my wife birthday is March 14' },
        { key: 'call_window', value: '>= 10:30', source_quote: 'schedule calls at or after 10:30' },
        { key: 'time_format', value: '24h', source_quote: 'always use 24-hour time' },
      ],
      u2Msg,
    );
    assert.equal(u2Check.ok, true, `Expected all 3 normalized U2 memories to pass, got errors: ${JSON.stringify(u2Check.errors)}`);
    assert.equal(u2Check.validated.length, 3);

    const partialRes = app.memory.rememberFromTurn({
      ownerId: 'owner_local',
      chatId: 'c_mem',
      turnId: 't_mem',
      currentUserText: u2Msg,
      allowPartial: true,
      entries: [
        { key: 'time_format', value: '24h', source_quote: 'always use 24-hour time' },
        { key: 'hallucinated_city', value: 'Atlantis', source_quote: 'always use 24-hour time' },
      ],
    });
    assert.equal(partialRes.ok, true);
    assert.equal(partialRes.partial, true);
    assert.equal(partialRes.saved_count, 1);
    assert.equal(partialRes.rejected_count, 1);

    // 5. Native OS locale + permanent system_info(scope="self") + fs_restore under workspace grant (0 popups) + Ollama RAM warning
    const osLoc = detectOsLocalePreferences({ forceRefresh: true });
    assert.ok(osLoc.locale && (osLoc.clock_format === '24h' || osLoc.clock_format === '12h'));
    assert.ok(osLoc.temperature_unit === 'celsius' || osLoc.temperature_unit === 'fahrenheit');

    const chatSelf = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    await postSse(url, `/api/chats/${chatSelf.id}/messages`, { text: 'CALL_SELF_INFO' });
    const chatSelfDetail = (await reqJson(url, `/api/chats/${chatSelf.id}`)).data;
    assert.equal(chatSelfDetail.turns[0].status, 'completed');
    assert.match(chatSelfDetail.turns[0].assistant_text, new RegExp(`SELF_LOCALE=${osLoc.locale}`));

    // fs_restore under active workspace grant executes with ZERO approval popups!
    await reqJson(url, `/api/chats/${chatSelf.id}/workspace`, { method: 'POST', body: JSON.stringify({ path: wsA }) });
    const sampleFile = path.join(wsA, 'sample.txt');
    fs.writeFileSync(sampleFile, 'vault-restore-content', 'utf8');
    app.vault.deleteFile({
      ownerId: 'owner_local',
      chatId: chatSelf.id,
      turnId: 't0',
      planId: 'plan_seed_del',
      workspaceRoot: fs.realpathSync.native(wsA),
      relativePath: 'sample.txt',
      expectedSha256: crypto.createHash('sha256').update('vault-restore-content').digest('hex'),
    });
    assert.equal(fs.existsSync(sampleFile), false);
    app.authority.grantChatWorkspace({ ownerId: 'owner_local', chatId: chatSelf.id, workspaceRoot: fs.realpathSync.native(wsA) });
    await postSse(url, `/api/chats/${chatSelf.id}/messages`, { text: 'RESTORE_UNDER_GRANT' });
    const afterRestore = (await reqJson(url, `/api/chats/${chatSelf.id}`)).data;
    assert.equal(afterRestore.pending_plans.length, 0, 'fs_restore under active workspace grant must require 0 approval popups');
    assert.equal(fs.readFileSync(sampleFile, 'utf8'), 'vault-restore-content');

    // Approve ext_skill_run (write mode) on a brand-new chat with unmaterialized lazy isolated workspace!
    const lazyChat = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({ selected_model: 'qwen3.5:9b', tools_enabled: true }) })).data.chat;
    await postSse(url, `/api/chats/${lazyChat.id}/messages`, { text: 'RUN_WRITE_SKILL_LAZY_CHAT' });
    const lazySnap1 = (await reqJson(url, `/api/chats/${lazyChat.id}`)).data;
    assert.equal(lazySnap1.pending_plans.length, 1);
    assert.equal(lazySnap1.pending_plans[0].action, 'ext_skill_run');
    await postSse(url, `/api/chats/${lazyChat.id}/approvals/${lazySnap1.pending_plans[0].id}`, { decision: 'allow_once' });
    const lazySnap2 = (await reqJson(url, `/api/chats/${lazyChat.id}`)).data;
    assert.equal(lazySnap2.pending_plans.length, 0);
    assert.equal(lazySnap2.turns[0].status, 'completed');
    assert.match(lazySnap2.turns[0].assistant_text, /WRITE_SKILL_OUT=.*Alice/);

    // Verify budget_refunded persists to SQLite tool_calls.observation_json on 404 web_fetch
    const origFetchUrl = app.toolExecutor.webFetchImpl;
    app.toolExecutor.webFetchImpl = async (targetUrl, opts) => {
      if (String(targetUrl).includes('missing-404')) {
        return { ok: false, error_code: 'http_error', status: 404, url: targetUrl, message: 'HTTP 404 Not Found' };
      }
      return origFetchUrl(targetUrl, opts);
    };
    await postSse(url, `/api/chats/${chatSelf.id}/messages`, { text: 'REFUND_404_FETCH https://example.com/missing-404' });
    app.toolExecutor.webFetchImpl = origFetchUrl;
    const afterRefund = (await reqJson(url, `/api/chats/${chatSelf.id}`)).data;
    const refundTurn = afterRefund.turns[afterRefund.turns.length - 1];
    const refundCalls = afterRefund.tool_calls_by_turn[refundTurn.id] || [];
    assert.equal(refundCalls.length, 1);
    assert.equal(refundCalls[0].observation.budget_refunded, true, 'budget_refunded MUST persist in SQLite tool_calls.observation_json');
    assert.equal(refundCalls[0].observation.failure_refunds_used, 1);

    // Ollama RAM-fit warning flags >= 80% host RAM models
    const modelsRes = await reqJson(url, '/api/models?provider=ollama&refresh=1');
    const smallM = modelsRes.data.models.find((m) => m.name === 'qwen3.5:9b');
    const heavyM = modelsRes.data.models.find((m) => m.name === 'qwen3.5:35b-a3b');
    assert.equal(smallM.ram_fit_warning, undefined);
    assert.match(heavyM.ram_fit_warning, /Heavy for \d+ GB RAM \(may swap\)/);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
