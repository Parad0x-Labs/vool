import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { APP_CODENAME, APP_NAME, APP_VERSION, resolveRuntimeConfig } from '../../src/config.mjs';
import {
  buildServerChildArgs,
  buildServerChildEnv,
  computeProfileIdentityHash,
  inspectOsProcessCommandLine,
  isPidAlive,
  parseGoblinProcessIdentityFromCmdLine,
  parseLauncherCliArgs,
  runLauncherCommand,
  terminateVerifiedProcess,
  verifyOwnedGoblinProcess,
} from '../../src/launcher_ctl.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { compactObservationForHistory, compactObservationForWire } from '../../src/tools.mjs';
import { buildReleasePackages } from '../../scripts/foundation_018/build_packages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function runCmd(bin, args, { cwd, env, timeout = 20_000 } = {}) {
  let effectiveBin = bin;
  let effectiveArgs = args;
  const effectiveEnv = { ...process.env, GOBLIN_NO_OPEN: '1', GOBLIN_SECRET_STORE: 'memory', ...(env || {}) };
  if (process.platform === 'win32') {
    if (env?.HOME && !env?.LOCALAPPDATA) {
      effectiveEnv.LOCALAPPDATA = path.join(env.HOME, 'AppData', 'Local');
    }
    if (path.basename(String(bin)) === 'goblin.sh') {
      effectiveBin = process.execPath;
      effectiveArgs = [path.join(cwd, 'src', 'launcher_ctl.mjs'), ...args];
    }
  }
  const res = spawnSync(effectiveBin, effectiveArgs, {
    cwd,
    env: effectiveEnv,
    encoding: 'utf8',
    timeout,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    combined: `${res.stdout || ''}\n${res.stderr || ''}`,
  };
}

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...(opts.headers || {}) },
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

test('F018RC-1: Storage-mode precedence — explicit --portable/-Portable overrides inherited GOBLIN_USE_OS_APPDATA=1 identically in launcher and child, rejects conflicting flags, isolates failed launches, and preserves Windows parity', async () => {
  // 1. Pure CLI parser & child-env precedence unit checks
  const pPort = parseLauncherCliArgs(['start', '--portable', '--port', '41842']);
  assert.equal(pPort.useOsAppData, false);
  assert.equal(pPort.storageModeConflict, false);

  const pWinPort = parseLauncherCliArgs(['start', '-Portable']);
  assert.equal(pWinPort.useOsAppData, false);
  assert.equal(pWinPort.storageModeConflict, false);

  const pConflictPosix = parseLauncherCliArgs(['start', '--portable', '--use-os-appdata']);
  assert.equal(pConflictPosix.storageModeConflict, true);

  const pConflictWin = parseLauncherCliArgs(['start', '-UseOsAppData', '-Portable']);
  assert.equal(pConflictWin.storageModeConflict, true);

  const cfgPortableOverride = resolveRuntimeConfig({
    repoRoot: '/opt/goblin',
    env: { HOME: '/Users/tester', GOBLIN_USE_OS_APPDATA: '1' },
    platform: 'darwin',
    useOsAppData: false,
  });
  assert.equal(cfgPortableOverride.dataLocationMode, 'portable');
  const childEnvPortable = buildServerChildEnv({
    baseEnv: { HOME: '/Users/tester', GOBLIN_USE_OS_APPDATA: '1' },
    config: cfgPortableOverride,
    useOsAppData: false,
    launchInstanceId: 'inst_test_portable',
  });
  assert.equal(
    childEnvPortable.GOBLIN_USE_OS_APPDATA,
    undefined,
    'Explicit --portable MUST strip inherited GOBLIN_USE_OS_APPDATA=1 from child server env',
  );
  const childResolvedPortable = resolveRuntimeConfig({
    repoRoot: '/opt/goblin',
    env: childEnvPortable,
    platform: 'darwin',
  });
  assert.equal(childResolvedPortable.dataLocationMode, 'portable');
  assert.equal(childResolvedPortable.profileDir, cfgPortableOverride.profileDir);
  assert.equal(childResolvedPortable.workspaceBase, cfgPortableOverride.workspaceBase);

  const cfgAppDataFlag = resolveRuntimeConfig({
    repoRoot: '/opt/goblin',
    env: { HOME: '/Users/tester', GOBLIN_USE_OS_APPDATA: '0' },
    platform: 'darwin',
    useOsAppData: true,
  });
  assert.equal(cfgAppDataFlag.dataLocationMode, 'os_appdata');
  const childEnvAppData = buildServerChildEnv({
    baseEnv: { HOME: '/Users/tester', GOBLIN_USE_OS_APPDATA: '0' },
    config: cfgAppDataFlag,
    useOsAppData: true,
    launchInstanceId: 'inst_test_appdata',
  });
  assert.equal(childEnvAppData.GOBLIN_USE_OS_APPDATA, '1');
  const childResolvedAppData = resolveRuntimeConfig({
    repoRoot: '/opt/goblin',
    env: childEnvAppData,
    platform: 'darwin',
  });
  assert.equal(childResolvedAppData.dataLocationMode, 'os_appdata');
  assert.equal(childResolvedAppData.profileDir, cfgAppDataFlag.profileDir);

  // Explicit GOBLIN_PROFILE_DIR retains highest precedence while workspace follows explicit --portable
  const cfgExplicitCustom = resolveRuntimeConfig({
    repoRoot: '/opt/goblin',
    env: { HOME: '/Users/tester', GOBLIN_USE_OS_APPDATA: '1', GOBLIN_PROFILE_DIR: '/custom/profile' },
    platform: 'darwin',
    useOsAppData: false,
  });
  const childEnvCustom = buildServerChildEnv({
    baseEnv: { HOME: '/Users/tester', GOBLIN_USE_OS_APPDATA: '1', GOBLIN_PROFILE_DIR: '/custom/profile' },
    config: cfgExplicitCustom,
    useOsAppData: false,
    launchInstanceId: 'inst_test_custom',
  });
  const childResolvedCustom = resolveRuntimeConfig({
    repoRoot: '/opt/goblin',
    env: childEnvCustom,
    platform: 'darwin',
  });
  assert.equal(childResolvedCustom.profileLocationMode, 'custom_override');
  assert.equal(childResolvedCustom.workspaceLocationMode, 'portable');
  assert.equal(childResolvedCustom.profileDir, cfgExplicitCustom.profileDir);
  assert.equal(childResolvedCustom.workspaceBase, cfgExplicitCustom.workspaceBase);

  // 2. Live unpacked macOS lifecycle test: inherited GOBLIN_USE_OS_APPDATA=1 + explicit --portable
  const pkgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18rc-pkg-mode-'));
  const workTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18rc-work-mode-'));
  const fakeHome = path.join(workTmp, 'fake-home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const appDataProfile = resolveRuntimeConfig({
    env: {
      HOME: fakeHome,
      ...(process.platform === 'win32' ? { LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local') } : {}),
      XDG_DATA_HOME: '',
    },
    useOsAppData: true,
  }).profileDir;
  const port = await getFreePort();
  let macRoot = null;

  try {
    const manifest = buildReleasePackages({ outDir: pkgTmp });
    execFileSync('tar', ['-xzf', path.join(pkgTmp, manifest.packages.macos.filename), '-C', workTmp]);
    macRoot = path.join(workTmp, manifest.packages.macos.root_folder);

    // 2a. Conflicting flags fail cleanly with exit code 2 without creating any profile
    const conflictRun = runCmd('./goblin.sh', ['start', '--portable', '--use-os-appdata'], {
      cwd: macRoot,
      env: { HOME: fakeHome, GOBLIN_PORT: String(port) },
    });
    assert.equal(conflictRun.status, 2, conflictRun.combined);
    assert.match(conflictRun.stderr, /Conflicting storage-mode flags/i);
    assert.equal(fs.existsSync(path.join(macRoot, 'profile')), false);
    assert.equal(fs.existsSync(appDataProfile), false);

    // 2b. `paths --portable` under inherited GOBLIN_USE_OS_APPDATA=1 resolves portable
    const pathsRes = runCmd('./goblin.sh', ['paths', '--portable'], {
      cwd: macRoot,
      env: { HOME: fakeHome, GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '1' },
    });
    assert.equal(pathsRes.status, 0, pathsRes.combined);
    const parsedPaths = JSON.parse(pathsRes.stdout);
    assert.equal(parsedPaths.mode, 'portable');
    assert.equal(fs.realpathSync.native(path.dirname(parsedPaths.profile_dir)), fs.realpathSync.native(macRoot));

    // 2c. `start --portable` -> `status --portable` -> `restart --portable` -> `stop --portable` with inherited GOBLIN_USE_OS_APPDATA=1
    const startPortable = runCmd('./goblin.sh', ['start', '--portable'], {
      cwd: macRoot,
      env: { HOME: fakeHome, GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '1' },
    });
    assert.equal(startPortable.status, 0, startPortable.combined);
    assert.equal(fs.existsSync(path.join(macRoot, 'profile', 'goblin.sqlite')), true);
    assert.equal(fs.existsSync(path.join(macRoot, 'profile', 'goblin.pid')), true);
    assert.equal(
      fs.existsSync(appDataProfile),
      false,
      'CRITICAL: explicit --portable with inherited GOBLIN_USE_OS_APPDATA=1 must NEVER create or touch OS AppData',
    );

    const health = await reqJson(`http://127.0.0.1:${port}`, '/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.data.paths.data_location_mode, 'portable');
    assert.equal(
      fs.realpathSync.native(health.data.paths.profile_dir),
      fs.realpathSync.native(path.join(macRoot, 'profile')),
    );

    const statusPortable = runCmd('./goblin.sh', ['status', '--portable'], {
      cwd: macRoot,
      env: { HOME: fakeHome, GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '1' },
    });
    assert.equal(statusPortable.status, 0, statusPortable.combined);

    const restartPortable = runCmd('./goblin.sh', ['restart', '--portable'], {
      cwd: macRoot,
      env: { HOME: fakeHome, GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '1' },
    });
    assert.equal(restartPortable.status, 0, restartPortable.combined);
    assert.equal(fs.existsSync(appDataProfile), false, 'Restart under --portable must never touch OS AppData');

    const stopPortable = runCmd('./goblin.sh', ['stop', '--portable'], {
      cwd: macRoot,
      env: { HOME: fakeHome, GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '1' },
    });
    assert.equal(stopPortable.status, 0, stopPortable.combined);
    assert.equal(fs.existsSync(appDataProfile), false);

    // 2d. Failed launch under `--portable` with inherited `GOBLIN_USE_OS_APPDATA=1` must NOT touch unselected OS AppData
    fs.rmSync(path.join(macRoot, 'profile'), { recursive: true, force: true });
    fs.mkdirSync(path.join(macRoot, 'profile', 'goblin.sqlite'), { recursive: true });
    const failedPortable = runCmd('./goblin.sh', ['start', '--portable'], {
      cwd: macRoot,
      env: { HOME: fakeHome, GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '1' },
    });
    assert.notEqual(failedPortable.status, 0);
    assert.equal(fs.existsSync(path.join(macRoot, 'profile', 'goblin.pid')), false);
    assert.equal(fs.existsSync(path.join(macRoot, 'profile', 'goblin.instance.json')), false);
    assert.equal(
      fs.existsSync(appDataProfile),
      false,
      'Failed --portable launch with inherited GOBLIN_USE_OS_APPDATA=1 must NEVER touch OS AppData',
    );

    // 2e. Explicit `--use-os-appdata` without env selects AppData without touching portable dir
    fs.rmSync(path.join(macRoot, 'profile'), { recursive: true, force: true });
    const startAppData = runCmd('./goblin.sh', ['start', '--use-os-appdata'], {
      cwd: macRoot,
      env: { HOME: fakeHome, XDG_DATA_HOME: '', GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '' },
    });
    assert.equal(startAppData.status, 0, startAppData.combined);
    assert.equal(fs.existsSync(path.join(appDataProfile, 'goblin.sqlite')), true);
    assert.equal(fs.existsSync(path.join(macRoot, 'profile')), false, 'Explicit --use-os-appdata must not create portable profile');

    const stopAppData = runCmd('./goblin.sh', ['stop', '--use-os-appdata'], {
      cwd: macRoot,
      env: { HOME: fakeHome, XDG_DATA_HOME: '', GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '' },
    });
    assert.equal(stopAppData.status, 0, stopAppData.combined);

    // 3. Windows PowerShell & batch wrapper parity check
    const ps1Text = fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'windows', 'goblin.ps1'), 'utf8');
    assert.match(ps1Text, /\[switch\]\$Portable/);
    assert.match(ps1Text, /'--portable'/);
    const startCmdText = fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'windows', 'Start-VOOL-Goblin.cmd'), 'utf8');
    const stopCmdText = fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'windows', 'Stop-VOOL-Goblin.cmd'), 'utf8');
    assert.match(startCmdText, /%\*/);
    assert.match(stopCmdText, /%\*/);
  } finally {
    if (macRoot) {
      runCmd('./goblin.sh', ['stop', '--portable'], { cwd: macRoot, env: { HOME: fakeHome, GOBLIN_PORT: String(port) } });
      runCmd('./goblin.sh', ['stop', '--use-os-appdata'], { cwd: macRoot, env: { HOME: fakeHome, GOBLIN_PORT: String(port) } });
    }
    fs.rmSync(pkgTmp, { recursive: true, force: true });
    fs.rmSync(workTmp, { recursive: true, force: true });
  }
});

test('F018RC-2: Strict launcher process ownership verification (no fallthrough on contradictory /healthz, positive profile/instance cmdline verification, fail-safe on inconclusive ownership, confirmed termination, and live multi-profile isolation)', async () => {
  const repoPath = '/opt/vool-goblin';
  const profileA = '/opt/vool-goblin/profile-a';
  const profileB = '/opt/vool-goblin/profile-b';
  const hashA = computeProfileIdentityHash(profileA, { platform: 'darwin' });
  const hashB = computeProfileIdentityHash(profileB, { platform: 'darwin' });
  assert.notEqual(hashA, hashB);
  assert.equal(hashA.length, 16);

  // 1. Live contradictory `/healthz` (same repoRoot, DIFFERENT profile_dir) MUST NEVER fall through to psInspector!
  let psCallsContradictory = 0;
  const contradictoryRes = await verifyOwnedGoblinProcess({
    pid: 5151,
    repoRoot: repoPath,
    profileDir: profileA,
    port: 41842,
    expectedInstanceId: 'inst_A',
    platform: 'darwin',
    pidAliveFn: () => true,
    healthInspector: async () => ({
      reachable: true,
      statusCode: 200,
      json: {
        ok: true,
        provenance: { app_name: APP_NAME, codename: APP_CODENAME, pid: 5151 },
        instance: { pid: 5151, launch_instance_id: 'inst_B' },
        paths: { repo_root: repoPath, profile_dir: profileB },
      },
    }),
    psInspector: () => {
      psCallsContradictory += 1;
      return `node ${repoPath}/src/server.mjs --goblin-instance=inst_A --goblin-profile-hash=${hashA}`;
    },
  });
  assert.equal(contradictoryRes.alive, true);
  assert.equal(contradictoryRes.owned, false);
  assert.equal(contradictoryRes.reason, 'contradictory_healthz_identity');
  assert.equal(psCallsContradictory, 0, 'Contradictory live /healthz MUST NOT fall through to OS cmdline inspection');

  // 2. Live non-GOBLIN `/healthz` MUST NEVER fall through to psInspector!
  let psCallsNonGoblin = 0;
  const nonGoblinRes = await verifyOwnedGoblinProcess({
    pid: 5152,
    repoRoot: repoPath,
    profileDir: profileA,
    port: 41842,
    expectedInstanceId: 'inst_A',
    platform: 'darwin',
    pidAliveFn: () => true,
    healthInspector: async () => ({
      reachable: true,
      statusCode: 200,
      json: { ok: true, service: 'other-local-app' },
    }),
    psInspector: () => {
      psCallsNonGoblin += 1;
      return `node ${repoPath}/src/server.mjs --goblin-instance=inst_A --goblin-profile-hash=${hashA}`;
    },
  });
  assert.equal(nonGoblinRes.owned, false);
  assert.equal(nonGoblinRes.reason, 'port_serving_non_goblin_service');
  assert.equal(psCallsNonGoblin, 0);

  // 3. Unreachable `/healthz` + generic `node <repoRoot>/src/server.mjs` without profile/instance tokens -> INCONCLUSIVE (fail safely)
  const genericFallback = await verifyOwnedGoblinProcess({
    pid: 5153,
    repoRoot: repoPath,
    profileDir: profileA,
    port: 41842,
    expectedInstanceId: 'inst_A',
    platform: 'darwin',
    pidAliveFn: () => true,
    healthInspector: async () => ({ reachable: false, errorCode: 'ECONNREFUSED', statusCode: 0, json: null }),
    psInspector: () => `node ${repoPath}/src/server.mjs`,
  });
  assert.equal(genericFallback.alive, true);
  assert.equal(genericFallback.owned, false);
  assert.equal(genericFallback.inconclusive, true);
  assert.equal(genericFallback.reason, 'inconclusive_process_ownership');

  // 4. Unreachable `/healthz` + null/unreadable OS cmdline -> INCONCLUSIVE (fail safely)
  const unreadableCmd = await verifyOwnedGoblinProcess({
    pid: 5154,
    repoRoot: repoPath,
    profileDir: profileA,
    port: 41842,
    expectedInstanceId: 'inst_A',
    platform: 'darwin',
    pidAliveFn: () => true,
    healthInspector: async () => ({ reachable: false, errorCode: 'ECONNREFUSED', statusCode: 0, json: null }),
    psInspector: () => null,
  });
  assert.equal(unreadableCmd.owned, false);
  assert.equal(unreadableCmd.inconclusive, true);
  assert.equal(unreadableCmd.reason, 'inconclusive_process_ownership');

  // 5. Unreachable `/healthz` + cmdline belonging to Profile B (different profile hash or instance) -> CONTRADICTORY
  const wrongProfileCmd = await verifyOwnedGoblinProcess({
    pid: 5155,
    repoRoot: repoPath,
    profileDir: profileA,
    port: 41842,
    expectedInstanceId: 'inst_A',
    platform: 'darwin',
    pidAliveFn: () => true,
    healthInspector: async () => ({ reachable: false, errorCode: 'ECONNREFUSED', statusCode: 0, json: null }),
    psInspector: () => `node ${repoPath}/src/server.mjs --goblin-instance=inst_B --goblin-profile-hash=${hashB}`,
  });
  assert.equal(wrongProfileCmd.owned, false);
  assert.equal(wrongProfileCmd.reason, 'contradictory_cmdline_identity');

  // 6. Unreachable `/healthz` + positively matching POSIX AND Windows cmdlines -> OWNED
  const posixArgs = buildServerChildArgs({
    repoRoot: repoPath,
    profileDir: profileA,
    launchInstanceId: 'inst_A',
    platform: 'darwin',
  });
  const posixMatched = await verifyOwnedGoblinProcess({
    pid: 5156,
    repoRoot: repoPath,
    profileDir: profileA,
    port: 41842,
    expectedInstanceId: 'inst_A',
    platform: 'darwin',
    pidAliveFn: () => true,
    healthInspector: async () => ({ reachable: false, errorCode: 'ETIMEDOUT', statusCode: 0, json: null }),
    psInspector: () => `/usr/local/bin/node ${posixArgs.join(' ')}`,
  });
  assert.equal(posixMatched.owned, true);
  assert.equal(posixMatched.verifiedBy, 'os_cmdline');
  assert.equal(posixMatched.profileHash, hashA);
  assert.equal(posixMatched.instanceId, 'inst_A');

  const winArgs = buildServerChildArgs({
    repoRoot: 'C:\\Apps\\VOOL-Goblin',
    profileDir: 'C:\\Users\\Tester\\AppData\\Local\\VOOL-Goblin\\profile',
    launchInstanceId: 'inst_win_01',
    platform: 'win32',
  });
  const winParsed = parseGoblinProcessIdentityFromCmdLine(
    `node.exe|"C:\\Program Files\\nodejs\\node.exe" "${winArgs[0]}" ${winArgs[1]} ${winArgs[2]}`,
  );
  assert.equal(winParsed.instanceId, 'inst_win_01');
  assert.equal(
    winParsed.profileHash,
    computeProfileIdentityHash('C:\\Users\\Tester\\AppData\\Local\\VOOL-Goblin\\profile', { platform: 'win32' }),
  );
  const winMatched = await verifyOwnedGoblinProcess({
    pid: 5157,
    repoRoot: 'C:\\Apps\\VOOL-Goblin',
    profileDir: 'C:\\Users\\Tester\\AppData\\Local\\VOOL-Goblin\\profile',
    port: 0,
    expectedInstanceId: 'inst_win_01',
    platform: 'win32',
    pidAliveFn: () => true,
    psInspector: () =>
      `node.exe|"C:\\Program Files\\nodejs\\node.exe" "${winArgs[0]}" ${winArgs[1]} ${winArgs[2]}`,
  });
  assert.equal(winMatched.owned, true);
  assert.equal(winMatched.verifiedBy, 'os_cmdline');

  // 7. Termination confirmation: if process remains alive after signals, terminateVerifiedProcess MUST report terminated: false,
  //    and `stop` / `restart` MUST exit non-zero, preserve state, and NEVER falsely report stop success!
  const sentSignals = [];
  const stuckPosix = await terminateVerifiedProcess(8888, {
    platform: 'darwin',
    pidAliveFn: () => true,
    signalFn: (pid, sig) => sentSignals.push(`${pid}:${sig}`),
    gracefulPolls: 2,
    gracefulPollMs: 1,
    forcePolls: 2,
    forcePollMs: 1,
  });
  assert.equal(stuckPosix.terminated, false);
  assert.equal(stuckPosix.forced, true);
  assert.equal(stuckPosix.reason, 'process_still_alive_after_sigkill');
  assert.deepEqual(sentSignals, ['8888:SIGTERM', '8888:SIGKILL']);

  const stuckWin = await terminateVerifiedProcess(8889, {
    platform: 'win32',
    pidAliveFn: () => true,
    winTaskkillFn: () => {},
    winPolls: 2,
    winPollMs: 1,
  });
  assert.equal(stuckWin.terminated, false);
  assert.equal(stuckWin.reason, 'process_still_alive_after_taskkill');

  const tmpCtl = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18rc-ctl-'));
  try {
    const profCtl = path.join(tmpCtl, 'profile');
    fs.mkdirSync(profCtl, { recursive: true });
    fs.writeFileSync(path.join(profCtl, 'goblin.pid'), '8888\n', 'utf8');
    fs.writeFileSync(
      path.join(profCtl, 'goblin.instance.json'),
      JSON.stringify({ pid: 8888, launch_instance_id: 'inst_stuck', port: 41898 }),
      'utf8',
    );

    // 7a. Unconfirmed termination -> `stop` exits 1, does NOT say stopped, preserves PID/instance state
    const outLines1 = [];
    const errLines1 = [];
    const stopFailCode = await runLauncherCommand(['stop', '--port', '41898'], {
      repoRoot: REPO_ROOT,
      env: { ...process.env, GOBLIN_PROFILE_DIR: profCtl },
      stdout: (l) => outLines1.push(l),
      stderr: (l) => errLines1.push(l),
      ownershipVerifier: async () => ({ alive: true, owned: true, verifiedBy: 'os_cmdline' }),
      terminator: async () => ({ terminated: false, forced: true, reason: 'process_still_alive_after_sigkill' }),
    });
    assert.equal(stopFailCode, 1);
    assert.equal(outLines1.length, 0, 'Must NEVER report stop success when process exit is unconfirmed');
    assert.match(errLines1.join('\n'), /Failed to confirm termination/i);
    assert.equal(fs.existsSync(path.join(profCtl, 'goblin.pid')), true, 'State must be preserved when termination fails');

    // 7b. `restart` aborts when `stop` fails instead of spawning a duplicate server
    const outLines2 = [];
    const errLines2 = [];
    const restartFailCode = await runLauncherCommand(['restart', '--port', '41898'], {
      repoRoot: REPO_ROOT,
      env: { ...process.env, GOBLIN_PROFILE_DIR: profCtl },
      stdout: (l) => outLines2.push(l),
      stderr: (l) => errLines2.push(l),
      ownershipVerifier: async () => ({ alive: true, owned: true, verifiedBy: 'os_cmdline' }),
      terminator: async () => ({ terminated: false, forced: true, reason: 'process_still_alive_after_sigkill' }),
    });
    assert.equal(restartFailCode, 1);
    assert.equal(outLines2.length, 0);

    // 7c. Inconclusive ownership -> `stop` exits 1, sends ZERO signals, preserves state
    let termInvocations = 0;
    const errLines3 = [];
    const incCode = await runLauncherCommand(['stop', '--port', '41898'], {
      repoRoot: REPO_ROOT,
      env: { ...process.env, GOBLIN_PROFILE_DIR: profCtl },
      stdout: () => {},
      stderr: (l) => errLines3.push(l),
      ownershipVerifier: async () => ({
        alive: true,
        owned: false,
        inconclusive: true,
        reason: 'inconclusive_process_ownership',
        detail: 'Missing profile token.',
      }),
      terminator: async () => {
        termInvocations += 1;
        return { terminated: true, forced: false };
      },
    });
    assert.equal(incCode, 1);
    assert.equal(termInvocations, 0, 'Inconclusive ownership must NEVER invoke terminator');
    assert.match(errLines3.join('\n'), /inconclusive_process_ownership/i);
    assert.equal(fs.existsSync(path.join(profCtl, 'goblin.pid')), true);
  } finally {
    fs.rmSync(tmpCtl, { recursive: true, force: true });
  }

  // 8. Live two-profile isolation from the SAME unpacked macOS install:
  //    tampering Profile A's state to point at Profile B's live PID must NEVER terminate Profile B!
  const pkgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18rc-pkg-own-'));
  const unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18rc-unpack-own-'));
  const liveProfA = path.join(unpackDir, 'profile-alpha');
  const liveProfB = path.join(unpackDir, 'profile-beta');
  const portA = await getFreePort();
  const portB = await getFreePort();
  const deadPort = await getFreePort();
  let macRoot = null;

  try {
    const manifest = buildReleasePackages({ outDir: pkgTmp });
    execFileSync('tar', ['-xzf', path.join(pkgTmp, manifest.packages.macos.filename), '-C', unpackDir]);
    macRoot = path.join(unpackDir, manifest.packages.macos.root_folder);

    const startA = runCmd('./goblin.sh', ['start'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(portA), GOBLIN_PROFILE_DIR: liveProfA },
    });
    assert.equal(startA.status, 0, startA.combined);

    const startB = runCmd('./goblin.sh', ['start'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(portB), GOBLIN_PROFILE_DIR: liveProfB },
    });
    assert.equal(startB.status, 0, startB.combined);

    const instA = JSON.parse(fs.readFileSync(path.join(liveProfA, 'goblin.instance.json'), 'utf8'));
    const instB = JSON.parse(fs.readFileSync(path.join(liveProfB, 'goblin.instance.json'), 'utf8'));
    assert.notEqual(instA.pid, instB.pid);
    assert.notEqual(instA.profile_identity_hash, instB.profile_identity_hash);

    // Confirm real OS command lines carry distinct profile-hash & instance tokens
    const cmdA = inspectOsProcessCommandLine(instA.pid);
    const cmdB = inspectOsProcessCommandLine(instB.pid);
    const parsedA = parseGoblinProcessIdentityFromCmdLine(cmdA);
    const parsedB = parseGoblinProcessIdentityFromCmdLine(cmdB);
    assert.equal(parsedA.instanceId, instA.launch_instance_id);
    assert.equal(parsedA.profileHash, instA.profile_identity_hash);
    assert.equal(parsedB.instanceId, instB.launch_instance_id);
    assert.equal(parsedB.profileHash, instB.profile_identity_hash);

    // Save Profile A's legitimate state, then tamper Profile A to point to Profile B's PID (both live portB and unreachable deadPort!)
    const savedPidA = fs.readFileSync(path.join(liveProfA, 'goblin.pid'), 'utf8');
    const savedInstA = fs.readFileSync(path.join(liveProfA, 'goblin.instance.json'), 'utf8');

    // Case 8a: Contradictory live /healthz on portB
    fs.writeFileSync(path.join(liveProfA, 'goblin.pid'), `${instB.pid}\n`, 'utf8');
    fs.writeFileSync(
      path.join(liveProfA, 'goblin.instance.json'),
      JSON.stringify({ pid: instB.pid, launch_instance_id: instA.launch_instance_id, port: portB }),
      'utf8',
    );
    const tamperedStopLive = runCmd('./goblin.sh', ['stop'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(portA), GOBLIN_PROFILE_DIR: liveProfA },
    });
    assert.equal(tamperedStopLive.status, 1, tamperedStopLive.combined);
    assert.match(tamperedStopLive.stderr, /contradictory_healthz_identity/i);
    assert.equal(isPidAlive(instB.pid), true, 'CRITICAL: Profile B must stay alive when Profile A stop sees contradictory /healthz');

    // Case 8b: Unreachable port fallback against Profile B's PID (same repoRoot, DIFFERENT profile hash!)
    fs.writeFileSync(
      path.join(liveProfA, 'goblin.instance.json'),
      JSON.stringify({ pid: instB.pid, launch_instance_id: instA.launch_instance_id, port: deadPort }),
      'utf8',
    );
    const tamperedStopFallback = runCmd('./goblin.sh', ['stop'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(deadPort), GOBLIN_PROFILE_DIR: liveProfA },
    });
    assert.equal(tamperedStopFallback.status, 1, tamperedStopFallback.combined);
    assert.match(tamperedStopFallback.stderr, /contradictory_cmdline_identity/i);
    assert.equal(isPidAlive(instB.pid), true, 'CRITICAL: Profile B must stay alive when Profile A stop hits OS cmdline fallback');

    const healthB = await reqJson(`http://127.0.0.1:${portB}`, '/healthz');
    assert.equal(healthB.status, 200);
    assert.equal(healthB.data.instance.pid, instB.pid);

    // Restore Profile A's genuine state and cleanly stop both instances
    fs.writeFileSync(path.join(liveProfA, 'goblin.pid'), savedPidA, 'utf8');
    fs.writeFileSync(path.join(liveProfA, 'goblin.instance.json'), savedInstA, 'utf8');
    const stopA = runCmd('./goblin.sh', ['stop'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(portA), GOBLIN_PROFILE_DIR: liveProfA },
    });
    assert.equal(stopA.status, 0, stopA.combined);
    assert.equal(isPidAlive(instA.pid), false);

    const stopB = runCmd('./goblin.sh', ['stop'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(portB), GOBLIN_PROFILE_DIR: liveProfB },
    });
    assert.equal(stopB.status, 0, stopB.combined);
    assert.equal(isPidAlive(instB.pid), false);
  } finally {
    if (macRoot) {
      runCmd('./goblin.sh', ['stop'], { cwd: macRoot, env: { GOBLIN_PORT: String(portA), GOBLIN_PROFILE_DIR: liveProfA } });
      runCmd('./goblin.sh', ['stop'], { cwd: macRoot, env: { GOBLIN_PORT: String(portB), GOBLIN_PROFILE_DIR: liveProfB } });
    }
    fs.rmSync(pkgTmp, { recursive: true, force: true });
    fs.rmSync(unpackDir, { recursive: true, force: true });
  }
});

test('F018RC-3: Search-result compaction preserves complete standard snippets (fixing Phase A S19 tail truncation), avoids silent clipping on oversized snippets, and retains relevant snippet facts on multi-turn DB replay', async () => {
  // Exact Phase A S19 scenario: 210-char snippet whose target fact sits past char 170!
  const s19Snippet =
    'RFC 9876 specifies the Structured Container Protocol (SCP/2) wire framing, header checksums, stream multiplexing windows, flow-control credits, and enforces a maximum container nesting depth of 32.';
  assert.ok(s19Snippet.length > 170 && s19Snippet.length <= 360, `Expected 170 < len <= 360, got ${s19Snippet.length}`);

  // 1. Single-query wire compaction preserves 100% of 210-char & 360-char snippets verbatim
  const snippet360 = `${'x'.repeat(325)} tail-fact-preserved-at-360-chars!`;
  assert.ok(snippet360.length <= 360);
  const oversized500 = `${'word '.repeat(90)}final-oversized-tail-beyond-360`;
  assert.ok(oversized500.length > 360);

  const wireSingle = compactObservationForWire('web_search', {
    ok: true,
    query: 'SCP/2 maximum container nesting depth',
    results: [
      {
        result_id: 'r1',
        title: 'RFC 9876 — Structured Container Protocol (SCP/2) Specification Overview and Framing Limits',
        url: 'https://specs.example.test/rfc9876',
        snippet: s19Snippet,
      },
      {
        result_id: 'r2',
        title: 'Full 360-char Adapter Result',
        url: 'https://specs.example.test/full360',
        snippet: snippet360,
      },
      {
        result_id: 'r3',
        title: 'Oversized Result',
        url: 'https://specs.example.test/oversized',
        snippet: oversized500,
      },
    ],
  });
  assert.equal(wireSingle.results[0].snippet, s19Snippet, 'S19 210-char snippet must be preserved 100% verbatim');
  assert.equal(wireSingle.results[0].snippet_truncated, undefined, 'Non-truncated snippet must not set snippet_truncated');
  assert.equal(wireSingle.results[1].snippet, snippet360, 'Standard 360-char adapter snippet must be preserved verbatim');
  assert.equal(wireSingle.results[1].snippet_truncated, undefined);
  assert.equal(wireSingle.results[2].snippet_truncated, true, 'Oversized >360-char snippet must explicitly mark truncation');
  assert.ok(wireSingle.results[2].snippet.length <= 360);
  assert.ok(wireSingle.results[2].snippet.endsWith('…'));

  // 2. Batch search wire compaction preserves S19-length snippets cleanly (previously clipped at 150 chars!)
  const wireBatch = compactObservationForWire('web_search', {
    ok: true,
    batches: [
      {
        query: 'SCP/2 nesting limit',
        ok: true,
        results: [
          {
            title: 'RFC 9876 Spec',
            url: 'https://specs.example.test/rfc9876',
            snippet: s19Snippet,
          },
        ],
      },
    ],
  });
  assert.equal(wireBatch.batches[0].results[0].snippet, s19Snippet);
  assert.equal(wireBatch.batches[0].results[0].snippet_truncated, undefined);

  // 3. Multi-turn DB history compaction preserves compact relevant snippets (both single-query and batch)
  const histSingle = JSON.parse(
    compactObservationForHistory('web_search', {
      ok: true,
      query: 'SCP/2 maximum container nesting depth',
      retrieved_at: '2026-12-19T00:00:00Z',
      results: [
        {
          title: 'RFC 9876 Spec',
          url: 'https://specs.example.test/rfc9876',
          snippet: s19Snippet,
        },
      ],
    }),
  );
  assert.equal(histSingle.top_sources.length, 1);
  assert.match(histSingle.top_sources[0].snippet, /maximum container nesting depth of 32/);

  const histBatch = JSON.parse(
    compactObservationForHistory('web_search', {
      ok: true,
      batches: [
        {
          query: 'SCP/2 nesting limit',
          ok: true,
          results: [{ title: 'RFC 9876 Spec', url: 'https://specs.example.test/rfc9876', snippet: s19Snippet }],
        },
      ],
    }),
  );
  assert.equal(histBatch.batches_count, 1);
  assert.match(histBatch.batches[0].top_sources[0].snippet, /maximum container nesting depth of 32/);

  // 4. End-to-end HTTP `web_search` (5 results > 1200 chars -> exercises BOTH wire compaction on Turn 1 AND DB replay on Turn 2!)
  const searchFixtureSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        results: [
          {
            title: 'RFC 9876 — Structured Container Protocol (SCP/2) Wire Framing',
            url: 'https://specs.example.test/rfc9876',
            snippet: s19Snippet,
          },
          {
            title: 'SCP/2 Implementer Notes — Stream Multiplexing & Flow Credits',
            url: 'https://specs.example.test/scp2-notes',
            snippet:
              'Implementation guide detailing backpressure window sizing, frame priority queues, keepalive ping intervals, and interoperability test vectors for production brokers.',
          },
          {
            title: 'SCP/2 Security Considerations — Header Checksums',
            url: 'https://specs.example.test/scp2-sec',
            snippet:
              'Security analysis covering CRC-32C framing verification, replay rejection windows, and bounded parser allocations under untrusted peer inputs.',
          },
          {
            title: 'SCP/2 Migration Guide from SCP/1',
            url: 'https://specs.example.test/scp2-mig',
            snippet:
              'Step-by-step upgrade notes for services moving from SCP/1 single-stream frames to SCP/2 multiplexed sessions with zero downtime.',
          },
          {
            title: 'SCP/2 Benchmark Report',
            url: 'https://specs.example.test/scp2-bench',
            snippet:
              'Throughput and tail-latency measurements across reference C, Rust, and Node.js implementations under 10k concurrent streams.',
          },
        ],
      }),
    );
  });
  await new Promise((r) => searchFixtureSrv.listen(0, '127.0.0.1', r));
  const searchEndpoint = `http://127.0.0.1:${searchFixtureSrv.address().port}/search`;

  const capturedChatRequests = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.2-mock' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', digest: 'sha256:s19' }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      capturedChatRequests.push(body);
      const toolMsgs = body.messages.filter((m) => m.role === 'tool');
      const userMsgs = body.messages.filter((m) => m.role === 'user');
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

      if (userMsgs.length === 1 && toolMsgs.length === 0) {
        // Turn 1 Step 1: call web_search
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'call_s19_1', function: { name: 'web_search', arguments: { query: 'SCP/2 nesting depth' } } }],
            },
            done: false,
          })}\n`,
        );
      } else if (userMsgs.length === 1) {
        // Turn 1 Step 2: verify full snippet arrived past char 170
        const hasDepth32 = toolMsgs.some((m) => String(m.content || '').includes('maximum container nesting depth of 32'));
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: hasDepth32
                ? 'Per RFC 9876, SCP/2 enforces a maximum container nesting depth of 32.'
                : 'Snippet was truncated before stating the limit.',
            },
            done: false,
          })}\n`,
        );
      } else {
        // Turn 2: verify replayed tool history still retains the fact without re-searching!
        const hasReplayedFact = toolMsgs.some((m) => String(m.content || '').includes('maximum container nesting depth of 32'));
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: hasReplayedFact ? 'Confirmed from prior search: nesting depth limit is 32.' : 'Fact lost on replay.',
            },
            done: false,
          })}\n`,
        );
      }
      return res.end(
        `${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 140, eval_count: 18 })}\n`,
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const mockOllamaUrl = `http://127.0.0.1:${mockOllama.address().port}`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18rc-s19-'));
  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    ollamaUrl: mockOllamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  try {
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        web_access_enabled: true,
        web_search_adapter: 'custom_json',
        web_search_endpoint: searchEndpoint,
      }),
    });

    const chatRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    const chatId = chatRes.data.chat.id;

    // Turn 1: web_search -> answer
    const t1 = await postSse(url, `/api/chats/${chatId}/messages`, {
      text: 'What is the SCP/2 maximum container nesting depth?',
    });
    assert.equal(t1.status, 200);
    const afterT1 = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.match(afterT1.turns[0].assistant_text, /maximum container nesting depth of 32/);
    assert.equal(capturedChatRequests.length, 2, 'Turn 1 must complete in 2 provider calls (search -> answer)');

    // Confirm the wire tool message sent on Turn 1 Step 2 was > 1200 chars (so Turn 2 exercises DB history compaction!)
    const turn1ToolWire = capturedChatRequests[1].messages.find((m) => m.role === 'tool');
    assert.ok(turn1ToolWire.content.length > 1200, `Expected >1200 chars to exercise history compaction, got ${turn1ToolWire.content.length}`);
    assert.match(turn1ToolWire.content, /maximum container nesting depth of 32/);

    // Turn 2: follow-up relying on replayed history without a second search
    const t2 = await postSse(url, `/api/chats/${chatId}/messages`, {
      text: 'Repeat that exact limit number.',
    });
    assert.equal(t2.status, 200);
    const afterT2 = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.match(afterT2.turns[1].assistant_text, /nesting depth limit is 32/);
    assert.equal(capturedChatRequests.length, 3, 'Turn 2 must answer in 1 provider call without redundant re-search');
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(() => r()));
    await new Promise((r) => searchFixtureSrv.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F018RC-4: Candidate identity (1.0.0 / 41866) and zero-overhead non-search parity preserved', async () => {
  assert.equal(APP_VERSION, '1.0.7');

  // Non-search wire compaction remains completely untouched
  const fsWire = compactObservationForWire('fs_read', {
    ok: true,
    relative_path: 'a.txt',
    content: 'hello world',
    canonical_path: '/tmp/secret/a.txt',
  });
  assert.equal(fsWire.canonical_path, undefined);
  assert.equal(fsWire.content, 'hello world');

  // Ordinary chat sends zero extension schemas and completes in 1 provider call
  const requests = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.2-mock' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', digest: 'sha256:p1' }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Hello!' }, done: false })}\n`);
      return res.end(
        `${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 42, eval_count: 4 })}\n`,
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18rc-parity-'));
  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    const chatRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    });
    await postSse(url, `/api/chats/${chatRes.data.chat.id}/messages`, { text: 'Say hello.' });
    assert.equal(requests.length, 1);
    const toolNames = (requests[0].tools || []).map((t) => t.function?.name || t.name);
    assert.equal(toolNames.filter((n) => (n.startsWith('ext_') && n !== 'ext_skill_save') || n.startsWith('mcp__')).length, 0);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
