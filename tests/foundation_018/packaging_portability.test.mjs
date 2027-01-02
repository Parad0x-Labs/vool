import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  APP_VERSION,
  computeBuildProvenance,
  resolveDefaultUserDataPaths,
  resolveRuntimeConfig,
} from '../../src/config.mjs';
import { createGoblinServer, isDirectCliEntry } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { hasSandboxExec, inspectShellCommand, resolvePlatformShell } from '../../src/shell.mjs';
import { isContainedForPlatform } from '../../src/workspace.mjs';
import {
  buildStrippedChildEnv,
  isPathInsideDir,
  resolveMcpSpawnSpec,
} from '../../src/extensions.mjs';
import { parseWindowsOsInfo, parseWindowsStorageVolumes } from '../../src/system_info.mjs';
import { buildReleasePackages } from '../../scripts/foundation_018/build_packages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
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

async function startCustomMockOllama(handlerFn = null) {
  const requests = [];
  const queue = [];
  const srv = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.2-f018-mock' }));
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
              digest: 'sha256:f018parity00112233445566778899aa',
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
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      if (handlerFn) {
        return handlerFn(body, res);
      }
      const step = queue.shift() || { reportedModel: 'qwen3.5:9b', content: 'Deterministic F018 reply.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const repModel = step.reportedModel !== undefined ? step.reportedModel : 'qwen3.5:9b';
      if (step.toolCalls) {
        res.write(
          `${JSON.stringify({
            ...(repModel !== null ? { model: repModel } : {}),
            message: {
              role: 'assistant',
              content: '',
              tool_calls: step.toolCalls.map((tc, idx) => ({
                id: `call_${idx + 1}`,
                function: { name: tc.name, arguments: tc.arguments || {} },
              })),
            },
            done: false,
          })}\n`,
        );
      } else {
        res.write(
          `${JSON.stringify({
            ...(repModel !== null ? { model: repModel } : {}),
            message: { role: 'assistant', content: step.content || 'OK' },
            done: false,
          })}\n`,
        );
      }
      res.end(
        `${JSON.stringify({
          ...(repModel !== null ? { model: repModel } : {}),
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 412,
          eval_count: 24,
          load_duration: 3_000_000,
          prompt_eval_duration: 15_000_000,
          eval_duration: 35_000_000,
          total_duration: 53_000_000,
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
    requests,
    queue,
    close: () => new Promise((r) => srv.close(() => r())),
  };
}

test('F018-1: Candidate identity (1.0.0 / 41866 / vool-desktop / VOOL v0.45), zero dependencies, and strict CSP DOM safety', () => {
  assert.equal(APP_VERSION, '1.1.5');
  const savedPort = process.env.GOBLIN_PORT;
  delete process.env.GOBLIN_PORT;
  try {
    const cfg = resolveRuntimeConfig({});
    assert.equal(cfg.port, 41866);
  } finally {
    if (savedPort !== undefined) process.env.GOBLIN_PORT = savedPort;
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'vool');
  assert.equal(pkg.version, '1.1.5');
  assert.equal(pkg.engines?.node, '>=22.13.0');
  assert.equal(pkg.dependencies, undefined, 'Must add zero runtime npm dependencies');
  assert.equal(pkg.devDependencies, undefined, 'Must add zero dev npm dependencies');

  const store = new SecretStore({ mode: 'memory' });
  assert.equal(store.serviceName, 'vool-desktop');

  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.match(html, />v1\.1(?:\.\d+)?</);
  assert.match(html, /\/vool-icon\.png/);
  assert.equal(/stay on this Mac/.test(html), false, 'Privacy copy must be cross-platform ("stay on this machine")');

  for (const name of fs.readdirSync(PUBLIC_DIR)) {
    if (!/\.(html|js|mjs|css)$/.test(name)) continue;
    const raw = fs.readFileSync(path.join(PUBLIC_DIR, name), 'utf8');
    if (name.endsWith('.js') || name.endsWith('.mjs')) {
      const noComments = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.equal(/\.\s*(innerHTML|outerHTML)\s*=/.test(noComments), false, `${name} must not assign innerHTML/outerHTML`);
      assert.equal(/insertAdjacentHTML\s*\(/.test(noComments), false, `${name} must not call insertAdjacentHTML`);
      assert.equal(/setAttribute\s*\(\s*['"]style['"]/.test(noComments), false, `${name} must not set inline style`);
    }
  }
});

test('F018-2: Cross-platform user-data path resolution (portable vs OS AppData) and symlink/case-safe CLI entrypoint detection', () => {
  const winPortable = resolveDefaultUserDataPaths({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
    repoRoot: 'D:\\PortableApps\\VOOL-Goblin',
    useOsAppData: false,
  });
  assert.equal(winPortable.mode, 'portable');
  assert.equal(winPortable.profileDir, 'D:\\PortableApps\\VOOL-Goblin\\profile');
  assert.equal(winPortable.workspaceBase, 'D:\\PortableApps\\VOOL-Goblin\\workspace');

  const winAppData = resolveDefaultUserDataPaths({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local', GOBLIN_USE_OS_APPDATA: '1' },
    repoRoot: 'C:\\Program Files\\VOOL-Goblin',
  });
  assert.equal(winAppData.mode, 'os_appdata');
  assert.equal(winAppData.profileDir, 'C:\\Users\\Alice\\AppData\\Local\\VOOL-Goblin\\profile');
  assert.equal(winAppData.workspaceBase, 'C:\\Users\\Alice\\AppData\\Local\\VOOL-Goblin\\workspace');

  const macAppData = resolveDefaultUserDataPaths({
    platform: 'darwin',
    env: { HOME: '/Users/alice' },
    repoRoot: '/Applications/VOOL-Goblin',
    useOsAppData: true,
  });
  assert.equal(macAppData.mode, 'os_appdata');
  assert.equal(macAppData.profileDir, '/Users/alice/Library/Application Support/VOOL-Goblin/profile');

  // Verify symlink (/tmp -> /private/tmp) and Windows lowercase drive-letter CLI entry detection
  const tmpBase = process.platform !== 'win32' && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const tmpDir = fs.mkdtempSync(path.join(tmpBase, 'goblin-cli-sym-'));
  try {
    const dummyScript = path.join(tmpDir, 'entry.mjs');
    fs.writeFileSync(dummyScript, 'export const ok = 1;\n', 'utf8');
    const realHref = pathToFileURL(fs.realpathSync.native(dummyScript)).href;
    // Pass un-realpathed `/tmp/...` as argv1 while metaUrl uses `/private/tmp/...`
    assert.equal(isDirectCliEntry(realHref, dummyScript, process.platform === 'win32' ? 'win32' : 'darwin'), true);
    // Windows drive-letter casing difference (`file:///C:/Apps/src/server.mjs` vs `c:\Apps\src\server.mjs`)
    assert.equal(
      isDirectCliEntry('file:///C:/Apps/VOOL/src/server.mjs', 'c:\\Apps\\VOOL\\src\\server.mjs', 'win32'),
      true,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F018-3: Windows shell portability (PowerShell & cmd.exe resolution, honest host_unconfined fallback, and Windows destructive pattern warnings)', () => {
  const psSpec = resolvePlatformShell({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
  });
  assert.equal(psSpec.kind, 'powershell');
  assert.equal(psSpec.shell, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(psSpec.buildArgs('Get-Location'), [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    'Get-Location',
  ]);

  const cmdSpec = resolvePlatformShell({
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', GOBLIN_WINDOWS_SHELL: 'cmd' },
  });
  assert.equal(cmdSpec.kind, 'cmd');
  assert.deepEqual(cmdSpec.buildArgs('dir'), ['/d', '/s', '/c', 'dir']);

  assert.equal(hasSandboxExec({ platform: 'win32', pathExists: () => true }), false);

  const wsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18-win-shell-'));
  try {
    const inspected = inspectShellCommand({
      command: 'Remove-Item -Recurse -Force C:\\Users\\kas049\\Downloads\\old',
      cwd: '.',
      workspaceRoot: wsTmp,
      requestedScope: 'workspace_sandbox',
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
    });
    assert.equal(inspected.execution_scope, 'host_unconfined', 'Windows must honestly downgrade workspace_sandbox to host_unconfined');
    assert.equal(inspected.sandbox_available, false);
    assert.match(inspected.shell, /powershell\.exe$/i);
    assert.ok(inspected.warnings.some((w) => /Windows host has no OS write sandbox/i.test(w)));
    assert.ok(inspected.warnings.some((w) => /Remove-Item -Recurse/i.test(w)));
    assert.ok(inspected.warnings.some((w) => /Windows system or profile path/i.test(w)));

    const rmdirInspected = inspectShellCommand({
      command: 'rmdir /s /q build & del /f /q out.bin',
      cwd: '.',
      workspaceRoot: wsTmp,
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
    });
    assert.ok(rmdirInspected.warnings.some((w) => /rmdir \/s/i.test(w)));
    assert.ok(rmdirInspected.warnings.some((w) => /del/i.test(w)));
  } finally {
    fs.rmSync(wsTmp, { recursive: true, force: true });
  }
});

test('F018-4: Windows case-insensitive drive-letter path containment & skill directory boundary enforcement', () => {
  // Valid case-insensitive drive containment on Windows (`C:\` realpath vs `c:\` caller input)
  assert.equal(isContainedForPlatform('C:\\Users\\kas049\\workspace\\proj', 'c:\\users\\kas049\\workspace\\proj\\src\\a.js', 'win32'), true);
  assert.equal(isContainedForPlatform('C:\\Users\\kas049\\workspace\\proj', 'c:\\Users\\kas049\\workspace\\proj', 'win32'), true);

  // Sibling prefix collision, parent escape, and cross-drive escape MUST all be blocked on win32
  assert.equal(isContainedForPlatform('C:\\Users\\kas049\\workspace\\proj', 'C:\\Users\\kas049\\workspace\\proj-other\\a.js', 'win32'), false);
  assert.equal(isContainedForPlatform('C:\\Users\\kas049\\workspace\\proj', 'C:\\Users\\kas049\\workspace\\a.js', 'win32'), false);
  assert.equal(isContainedForPlatform('C:\\Users\\kas049\\workspace\\proj', 'D:\\Users\\kas049\\workspace\\proj\\a.js', 'win32'), false);

  // Extension skill directory boundary helper (`isPathInsideDir`)
  assert.equal(isPathInsideDir('C:\\Skills\\my-skill', 'c:\\skills\\my-skill\\SKILL.md', { platform: 'win32' }), true);
  assert.equal(isPathInsideDir('C:\\Skills\\my-skill', 'C:\\Skills\\my-skill', { platform: 'win32' }), false);
  assert.equal(isPathInsideDir('C:\\Skills\\my-skill', 'C:\\Skills\\my-skill-evil\\SKILL.md', { platform: 'win32' }), false);
  assert.equal(isPathInsideDir('C:\\Skills\\my-skill', 'D:\\Skills\\my-skill\\SKILL.md', { platform: 'win32' }), false);
});

test('F018-5: Windows MCP stripped environment safety & .cmd/.bat CVE-2024-27980 wrapper spawn resolution', () => {
  const winEnv = buildStrippedChildEnv(
    { CUSTOM_FLAG: '1' },
    {
      platform: 'win32',
      hostEnv: {
        Path: 'C:\\Program Files\\nodejs;C:\\Windows\\System32',
        SystemRoot: 'C:\\Windows',
        COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        USERPROFILE: 'C:\\Users\\kas049',
        APPDATA: 'C:\\Users\\kas049\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\kas049\\AppData\\Local',
        TEMP: 'C:\\Users\\kas049\\AppData\\Local\\Temp',
        OPENROUTER_API_KEY: 'sk-or-v1-must-never-leak',
        OPENAI_API_KEY: 'sk-must-never-leak',
        MY_CUSTOM_SECRET: 'top-secret-token',
        GITHUB_TOKEN: 'ghp_must_never_leak',
        NODE_OPTIONS: '--require evil.js',
      },
    },
  );
  assert.equal(winEnv.SystemRoot, 'C:\\Windows');
  assert.equal(winEnv.PATHEXT, '.COM;.EXE;.BAT;.CMD');
  assert.equal(winEnv.APPDATA, 'C:\\Users\\kas049\\AppData\\Roaming');
  assert.equal(winEnv.Path, 'C:\\Program Files\\nodejs;C:\\Windows\\System32');
  assert.equal(winEnv.CUSTOM_FLAG, '1');
  assert.equal(winEnv.OPENROUTER_API_KEY, undefined);
  assert.equal(winEnv.OPENAI_API_KEY, undefined);
  assert.equal(winEnv.MY_CUSTOM_SECRET, undefined);
  assert.equal(winEnv.GITHUB_TOKEN, undefined);
  assert.equal(winEnv.NODE_OPTIONS, undefined);

  // Direct .exe spawns cleanly without cmd.exe wrapper
  const exeSpec = resolveMcpSpawnSpec('C:\\Program Files\\nodejs\\node.exe', ['C:\\mcp\\srv.mjs'], {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  });
  assert.equal(exeSpec.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(exeSpec.windowsVerbatimArguments, false);

  // .cmd wrapper resolves safely through ComSpec with verbatim double-quoting
  const cmdWrap = resolveMcpSpawnSpec('C:\\Program Files\\nodejs\\npx.cmd', ['-y', '@demo/local-mcp'], {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  });
  assert.equal(cmdWrap.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(cmdWrap.windowsVerbatimArguments, true);
  assert.deepEqual(cmdWrap.args.slice(0, 3), ['/d', '/s', '/c']);

  // Metacharacter injection in .cmd arguments MUST be rejected deterministically
  assert.throws(
    () =>
      resolveMcpSpawnSpec('npx.cmd', ['foo & calc.exe'], {
        platform: 'win32',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      }),
    /unsafe cmd\.exe metacharacters/,
  );
  assert.throws(
    () =>
      resolveMcpSpawnSpec('npx.cmd', ['%OPENROUTER_API_KEY%'], {
        platform: 'win32',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      }),
    /unsafe cmd\.exe metacharacters/,
  );
});

test('F018-6: Windows OS product & mounted logical disk storage parsers', () => {
  const osInfo = parseWindowsOsInfo({ osVersion: 'Windows 11 Pro', osRelease: '10.0.22631' });
  assert.equal(osInfo.platform, 'win32');
  assert.equal(osInfo.product_name, 'Windows 11 Pro');
  assert.equal(osInfo.build_version, '22631');
  assert.match(osInfo.label, /Windows 11 Pro · NT 10\.0\.22631 \(build 22631\)/);

  const storage = parseWindowsStorageVolumes({
    psJsonText: JSON.stringify([
      { DeviceID: 'C:', DriveType: 3, VolumeName: 'OS', Size: 512 * 1024 ** 3, FreeSpace: 180 * 1024 ** 3 },
      { DeviceID: 'E:', DriveType: 2, VolumeName: 'KAS-USB', Size: 64 * 1024 ** 3, FreeSpace: 48 * 1024 ** 3 },
    ]),
  });
  assert.equal(storage.ok, true);
  assert.equal(storage.internal_mounted_count, 1);
  assert.equal(storage.external_mounted_count, 1);
  assert.equal(storage.mounted_volumes[0].mount_point, 'C:\\');
  assert.equal(storage.mounted_volumes[0].total_gib, 512);
  assert.equal(storage.mounted_volumes[0].available_gib, 180);
  assert.equal(storage.mounted_volumes[1].location, 'external');
});

test('F018-7: waiting_approval persists provider-reported model and digest from call #1 while preserving null when genuinely unreported', async () => {
  const mock = await startCustomMockOllama();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18-model-'));
  const wsDir = path.join(tmp, 'workspace', 'p1');
  fs.mkdirSync(wsDir, { recursive: true });
  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    ollamaUrl: mock.url,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    const chatRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    const chatId = chatRes.data.chat.id;
    await reqJson(url, `/api/chats/${chatId}/workspace`, {
      method: 'POST',
      body: JSON.stringify({ path: wsDir }),
    });

    // Turn 1: provider reports exact snapshot `qwen3.5:9b-instruct-q4_K_M` and proposes governed shell_run
    mock.queue.push({
      reportedModel: 'qwen3.5:9b-instruct-q4_K_M',
      toolCalls: [{ name: 'shell_run', arguments: { command: 'echo hi' } }],
    });
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Run echo hi' });
    const pausedData = (await reqJson(url, `/api/chats/${chatId}`)).data;
    const turn1 = pausedData.turns[0];
    assert.equal(turn1.status, 'waiting_approval');
    assert.equal(turn1.requested_model, 'qwen3.5:9b');
    assert.equal(turn1.reported_model, 'qwen3.5:9b-instruct-q4_K_M', 'Must persist reported_model on waiting_approval');
    assert.equal(turn1.model_digest, 'sha256:f018parity00112233445566778899aa', 'Must persist model_digest on waiting_approval');

    // Deny the shell_run so Turn 1 settles cleanly
    mock.queue.push({ reportedModel: 'qwen3.5:9b-instruct-q4_K_M', content: 'Understood, command was denied.' });
    await postSse(url, `/api/chats/${chatId}/approvals/${pausedData.pending_plans[0].id}`, { decision: 'deny' });

    // Turn 2: provider omits `model` field (`reportedModel: null`) -> reported_model MUST stay null (never fabricated!)
    mock.queue.push({ reportedModel: null, content: 'Unreported model stream.' });
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Plain reply without reported model' });
    const turn2 = (await reqJson(url, `/api/chats/${chatId}`)).data.turns[1];
    assert.equal(turn2.status, 'completed');
    assert.equal(turn2.requested_model, 'qwen3.5:9b');
    assert.equal(turn2.reported_model, null, 'Must never fabricate reported_model when provider did not report one');
  } finally {
    await app.stop();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F018-8 & F018-9: UI & Export contracts for honest model identity, execution-scope labels, restored detailed timing metrics, and reload URL sync', () => {
  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
  const exportMjs = fs.readFileSync(path.join(REPO_ROOT, 'src/export.mjs'), 'utf8');

  // 1. Model identity helper explicitly distinguishes requested, reported (or 'unreported'), and digest (or 'unavailable')
  assert.match(appJs, /function formatTurnModelIdentity\(turn\)/);
  assert.match(appJs, /requested: \$\{reqModel \|\| 'unavailable'\} · reported: \$\{repModel \|\| 'unreported'\} · digest: \$\{digestShort \|\| 'unavailable'\}/);

  // 2. Execution-scope labels never default missing/denied scopes to 'sandbox' or 'Workspace write sandbox'
  assert.equal(/tc\.observation\.execution_scope\s*\|\|\s*['"]sandbox['"]/.test(appJs), false, 'Must never default missing shell_run scope to "sandbox"');
  assert.match(appJs, /SCOPE UNAVAILABLE \(UNVERIFIED\)/);
  assert.match(appJs, /UNCONFINED HOST PROCESS/);
  assert.match(appJs, /scope: \$\{mcpScope\}/);
  assert.match(appJs, /not executed \(proposed scope: \$\{mcpScope\}\)/);
  assert.equal(/p\.execution_scope\s*\|\|\s*['"]workspace_sandbox['"]/.test(exportMjs), false, 'Export must not fabricate workspace_sandbox');

  // 3. Detailed timing metrics restored in .receipt-kv-grid and per-call breakdown
  assert.match(appJs, /'Timing Scopes'/);
  assert.match(appJs, /end_to_end=\$\{fmtMs\(m\.end_to_end_wall_ms\)\}/);
  assert.match(appJs, /queue_wait=\$\{fmtMs\(m\.queue_wait_ms \?\? 0\)\}/);
  assert.match(appJs, /approval_wait=\$\{fmtMs\(m\.approval_wait_ms \?\? 0\)\}/);
  assert.match(appJs, /'Compute Breakdown'/);
  assert.match(appJs, /load=\$\{fmtMs\(m\.provider_load_ms \?\? m\.ollama_load_ms\)\}/);
  assert.match(appJs, /prompt_eval=\$\{fmtMs\(m\.provider_prompt_eval_ms\)\}/);
  assert.match(appJs, /eval=\$\{fmtMs\(m\.provider_eval_ms\)\}/);
  assert.match(appJs, /overhead=\$\{fmtMs\(m\.orchestration_overhead_ms\)\}/);
  assert.match(appJs, /ttft=\$\{fmtCallMs\(c\.ttft_ms\)\}, load=\$\{fmtCallMs\(c\.load_ms\)\}, peval=\$\{fmtCallMs\(c\.prompt_eval_ms\)\}, eval=\$\{fmtCallMs\(c\.eval_ms\)\}, total=/);

  // 4. Reload persistence synchronizes ?chat= query parameter when present so switching chats survives page.reload()
  assert.match(appJs, /curUrl\.searchParams\.set\('chat', cleanId\)/);
  assert.match(appJs, /window\.history\.replaceState\(null, '', curUrl\.toString\(\)\)/);
});

test('F018-10: Disabled-extension byte-for-byte parity & bounded F019 folder-access schema overhead vs frozen F015c', async () => {
  const baselineDirs = [
    { label: 'F015-CLOSURE', dir: path.resolve(REPO_ROOT, '..', 'FOUNDATION-015-CLOSURE'), registerDisabled: false },
    { label: 'F019-CLEAN', dir: REPO_ROOT, registerDisabled: false },
    { label: 'F019-DISABLED-EXT', dir: REPO_ROOT, registerDisabled: true },
  ].filter((b) => fs.existsSync(path.join(b.dir, 'src/server.mjs')));

  assert.ok(baselineDirs.length >= 2, 'Expected F019 clean and disabled-extension runs for parity check');

  const sharedWsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-parity-shared-ws-'));
  const mock = await startCustomMockOllama();
  const snapshots = [];
  try {
    for (const b of baselineDirs) {
      mock.requests.length = 0;
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goblin-parity-${b.label}-`));
      const modServer = await import(pathToFileURL(path.join(b.dir, 'src/server.mjs')).href);
      const modSecrets = await import(pathToFileURL(path.join(b.dir, 'src/secrets.mjs')).href);
      const app = modServer.createGoblinServer({
        profileDir: path.join(tmp, 'profile'),
        workspaceBase: sharedWsTmp,
        port: 0,
        ollamaUrl: mock.url,
        secretStore: new modSecrets.SecretStore({ mode: 'memory' }),
      });
      const { url } = await app.start();
      try {
        if (b.registerDisabled) {
          await reqJson(url, '/api/extensions', {
            method: 'POST',
            body: JSON.stringify({
              id: 'disabled-skill',
              kind: 'skill',
              source_config: { path: path.join(REPO_ROOT, 'tests/foundation_016/fixtures/sample-skill') },
            }),
          });
        }
        const chatRes = await reqJson(url, '/api/chats', {
          method: 'POST',
          body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
        });
        const chatId = chatRes.data.chat.id;
        await reqJson(url, `/api/chats/${chatId}/workspace`, {
          method: 'POST',
          body: JSON.stringify({ path: sharedWsTmp }),
        });
        await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Parity verification prompt.' });
        assert.equal(mock.requests.length, 1, `${b.label} must issue exactly 1 LLM call (0 hidden inference)`);
        const wireReq = mock.requests[0];
        const chatDetail = (await reqJson(url, `/api/chats/${chatId}`)).data;
        const turn = chatDetail.turns[0];
        const pCall = turn.metrics.provider_call_breakdown[0];
        snapshots.push({
          label: b.label,
          toolCount: (wireReq.tools || []).length,
          toolsSha256: sha256(JSON.stringify(wireReq.tools || [])),
          systemSha256: sha256(String(wireReq.messages?.[0]?.content || '')),
          schemaTokens: turn.budget.schema_tokens,
          systemTokens: turn.budget.system_tokens,
          totalInputTokensEst: turn.budget.total_input_tokens_est,
          prefixHash: pCall.prefix_hash,
        });
      } finally {
        await app.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  } finally {
    await mock.close();
    fs.rmSync(sharedWsTmp, { recursive: true, force: true });
  }

  const f19Clean = snapshots.find((s) => s.label === 'F019-CLEAN');
  const f19Dis = snapshots.find((s) => s.label === 'F019-DISABLED-EXT');
  assert.equal(f19Dis.toolCount, f19Clean.toolCount, 'Disabled extension must add 0 tools');
  assert.equal(f19Dis.toolsSha256, f19Clean.toolsSha256, 'Disabled extension must match toolsSha256 byte-for-byte');
  assert.equal(f19Dis.systemSha256, f19Clean.systemSha256, 'Disabled extension must match systemSha256 byte-for-byte');
  assert.equal(f19Dis.schemaTokens, f19Clean.schemaTokens, 'Disabled extension must add 0 schema tokens');
  assert.equal(f19Dis.systemTokens, f19Clean.systemTokens, 'Disabled extension must add 0 system tokens');
  assert.equal(f19Dis.totalInputTokensEst, f19Clean.totalInputTokensEst, 'Disabled extension must add 0 input tokens');
  assert.equal(f19Dis.prefixHash, f19Clean.prefixHash, 'Disabled extension must preserve prefixHash identically');

  const f15 = snapshots.find((s) => s.label === 'F015-CLOSURE');
  if (f15) {
    assert.equal(f19Clean.toolCount, f15.toolCount + 2, 'F019 RC10 adds exactly 2 permanent native tools (fs_request_folder_access + ext_skill_save) over F015c');
    assert.ok(
      f19Clean.totalInputTokensEst - f15.totalInputTokensEst <= 220,
      `F019 RC10 permanent schema/prompt delta vs F015c must remain tightly bounded (<=220 tokens, got +${f19Clean.totalInputTokensEst - f15.totalInputTokensEst})`,
    );
  }
});

test('F018-11 & F018-12: Reproducible macOS & Windows distribution packages + unpacked install, provenance, restart persistence, and shutdown', async () => {
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18-dist1-'));
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18-dist2-'));
  const unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18-unpack-'));
  try {
    const m1 = buildReleasePackages({ outDir: tmp1 });
    const m2 = buildReleasePackages({ outDir: tmp2 });

    // 1. Bit-for-bit reproducibility across independent builds
    assert.equal(m1.packages.macos.sha256, m2.packages.macos.sha256, 'macOS .tar.gz must be bit-for-bit reproducible');
    assert.equal(m1.packages.windows.sha256, m2.packages.windows.sha256, 'Windows .zip must be bit-for-bit reproducible');
    assert.ok(m1.packages.macos.size_bytes < 1_500_000, 'macOS package must remain lightweight (<1.5 MB)');
    assert.ok(m1.packages.windows.size_bytes < 1_500_000, 'Windows package must remain lightweight (<1.5 MB)');

    // 2. Unpack both archives outside any git repository
    const tarBin = fs.existsSync('/usr/bin/tar') ? '/usr/bin/tar' : 'tar';
    execFileSync(tarBin, ['-xzf', path.join(tmp1, m1.packages.macos.filename), '-C', unpackDir]);
    if (process.platform === 'win32') {
      execFileSync(tarBin, ['-xf', path.join(tmp1, m1.packages.windows.filename), '-C', unpackDir]);
    } else {
      execFileSync('/usr/bin/unzip', ['-q', path.join(tmp1, m1.packages.windows.filename), '-d', unpackDir]);
    }

    const macRoot = path.join(unpackDir, m1.packages.macos.root_folder);
    const winRoot = path.join(unpackDir, m1.packages.windows.root_folder);

    // Confirm zero dev/git/profile bloat in either archive
    for (const root of [macRoot, winRoot]) {
      for (const forbidden of ['.git', 'tests', 'evidence', 'profile', 'workspace', 'node_modules']) {
        assert.equal(fs.existsSync(path.join(root, forbidden)), false, `${forbidden} must not be shipped in distribution`);
      }
      assert.equal(fs.existsSync(path.join(root, 'BUILD-PROVENANCE.json')), true);
      assert.equal(fs.existsSync(path.join(root, 'MANIFEST.sha256')), true);
      assert.equal(fs.existsSync(path.join(root, 'README-INSTALL.md')), true);

      // Verify computeBuildProvenance on unpacked folder without .git
      const prov = computeBuildProvenance(root);
      assert.equal(prov.packaged_distribution, true);
      assert.equal(prov.git_dirty, false);
      assert.equal(prov.dirty_file_count, 0);
      assert.ok(prov.runtime_manifest_sha256);
    }

    // Windows package specifics: CRLF scripts + Windows installation README
    assert.equal(
      fs.existsSync(path.join(winRoot, 'README-WINDOWS.md')) || fs.existsSync(path.join(winRoot, 'KAS-049-WINDOWS-TESTING.md')),
      true,
    );
    const ps1Raw = fs.readFileSync(path.join(winRoot, 'goblin.ps1'), 'utf8');
    const cmdRaw = fs.readFileSync(path.join(winRoot, 'goblin.cmd'), 'utf8');
    assert.ok(ps1Raw.includes('\r\n'), 'goblin.ps1 must use CRLF line endings for Windows PowerShell');
    assert.ok(cmdRaw.includes('\r\n'), 'goblin.cmd must use CRLF line endings for Windows cmd.exe');

    // 3. Execute full unpacked smoke test (startup -> governed tools -> MCP/skill -> shutdown -> cold restart -> vault restore -> stop)
    const smokeOut = execFileSync(process.execPath, [path.join(winRoot, 'scripts', 'windows_kas049_verify.mjs')], {
      cwd: winRoot,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.match(smokeOut, /\[SUCCESS\] All 8 Foundation 018 packaged smoke checks passed/);
  } finally {
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
    fs.rmSync(unpackDir, { recursive: true, force: true });
  }
});
