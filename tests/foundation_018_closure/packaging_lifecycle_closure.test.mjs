import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  MIN_NODE_VERSION,
  resolveLauncherStatePaths,
  resolveRuntimeConfig,
  verifyRuntimePrerequisites,
} from '../../src/config.mjs';
import {
  commandLineMatchesGoblinServer,
  isPidAlive,
  verifyOwnedGoblinProcess,
} from '../../src/launcher_ctl.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { executeApprovedShellCommand, inspectShellCommand } from '../../src/shell.mjs';
import { WorkspaceError } from '../../src/workspace.mjs';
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
  const effectiveEnv = {
    ...process.env,
    GOBLIN_NO_OPEN: '1',
    GOBLIN_SECRET_STORE: 'memory',
    GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK: '1',
    ...(env || {}),
  };
  if (process.platform === 'win32') {
    if (env?.HOME && !env?.LOCALAPPDATA) {
      effectiveEnv.LOCALAPPDATA = path.join(env.HOME, 'AppData', 'Local');
    }
    const base = path.basename(String(bin));
    if (base === 'goblin.sh') {
      effectiveBin = process.execPath;
      effectiveArgs = [path.join(cwd, 'src', 'launcher_ctl.mjs'), ...args];
    } else if (base === 'Start VOOL Goblin.command') {
      effectiveBin = process.execPath;
      effectiveArgs = [path.join(cwd, 'src', 'launcher_ctl.mjs'), 'start', '--use-os-appdata', '--open-browser', ...args];
    } else if (base === 'Stop VOOL Goblin.command') {
      effectiveBin = process.execPath;
      effectiveArgs = [path.join(cwd, 'src', 'launcher_ctl.mjs'), 'stop', '--use-os-appdata', ...args];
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

test('F018C-1: Unpacked macOS launcher rejects occupied ports (unrelated HTTP 200 /healthz fixture & second GOBLIN instance) without false-positive start or harming the occupying process', async () => {
  const pkgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18c-pkg-occ-'));
  const unpackA = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18c-unpackA-'));
  const unpackB = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18c-unpackB-'));

  // Controlled loopback fixture answering HTTP 200 `{"ok": true}` on `/healthz` (exact reviewer reproducer!)
  let fixtureHits = 0;
  const occupySrv = http.createServer((req, res) => {
    fixtureHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'unrelated-local-fixture' }));
  });
  await new Promise((r) => occupySrv.listen(0, '127.0.0.1', r));
  const occupiedPort = occupySrv.address().port;

  let freeGoblinPort = null;
  let macRootA = null;
  let macRootB = null;

  try {
    const manifest = buildReleasePackages({ outDir: pkgTmp });
    execFileSync('tar', ['-xzf', path.join(pkgTmp, manifest.packages.macos.filename), '-C', unpackA]);
    execFileSync('tar', ['-xzf', path.join(pkgTmp, manifest.packages.macos.filename), '-C', unpackB]);
    macRootA = path.join(unpackA, manifest.packages.macos.root_folder);
    macRootB = path.join(unpackB, manifest.packages.macos.root_folder);

    // 1. Attempt `./goblin.sh start` against port occupied by unrelated `{ ok: true }` HTTP fixture
    const badStart = runCmd('./goblin.sh', ['start'], {
      cwd: macRootA,
      env: { GOBLIN_PORT: String(occupiedPort) },
    });
    assert.notEqual(badStart.status, 0, `Occupied port start must fail non-zero, got output:\n${badStart.combined}`);
    assert.doesNotMatch(badStart.stdout, /\bstarted \(PID/i, 'Must NEVER print false-positive "started" on occupied port');
    assert.match(badStart.stderr, /occupied|already in use/i);
    assert.equal(fs.existsSync(path.join(macRootA, 'profile', 'goblin.pid')), false, 'Failed start must leave zero goblin.pid');
    assert.equal(
      fs.existsSync(path.join(macRootA, 'profile', 'goblin.instance.json')),
      false,
      'Failed start must leave zero goblin.instance.json',
    );

    // Confirm unrelated loopback fixture is still 100% alive and answering
    const checkFixture = await reqJson(`http://127.0.0.1:${occupiedPort}`, '/healthz');
    assert.equal(checkFixture.status, 200);
    assert.equal(checkFixture.data.service, 'unrelated-local-fixture');
    assert.ok(fixtureHits >= 1);

    // `./goblin.sh status` and `./goblin.sh stop` on occupied port must NOT treat unrelated service as GOBLIN
    const occStatus = runCmd('./goblin.sh', ['status'], {
      cwd: macRootA,
      env: { GOBLIN_PORT: String(occupiedPort) },
    });
    assert.equal(occStatus.status, 1);
    assert.match(occStatus.stdout, /stopped/i);

    const occStop = runCmd('./goblin.sh', ['stop'], {
      cwd: macRootA,
      env: { GOBLIN_PORT: String(occupiedPort) },
    });
    assert.equal(occStop.status, 0);
    const checkFixtureAfterStop = await reqJson(`http://127.0.0.1:${occupiedPort}`, '/healthz');
    assert.equal(checkFixtureAfterStop.data.service, 'unrelated-local-fixture');

    // 2. Start legitimate unpacked GOBLIN Instance A on a free port, then try starting unpacked Instance B on the SAME port
    freeGoblinPort = await getFreePort();
    const startA = runCmd('./goblin.sh', ['start'], {
      cwd: macRootA,
      env: { GOBLIN_PORT: String(freeGoblinPort) },
    });
    assert.equal(startA.status, 0, startA.combined);

    const conflictB = runCmd('./goblin.sh', ['start'], {
      cwd: macRootB,
      env: { GOBLIN_PORT: String(freeGoblinPort) },
    });
    assert.notEqual(conflictB.status, 0, 'Second GOBLIN install on occupied port must fail');
    assert.match(conflictB.stderr, /different GOBLIN root|occupied/i);
    assert.equal(fs.existsSync(path.join(macRootB, 'profile', 'goblin.pid')), false);

    // Stopping B must NEVER stop A!
    runCmd('./goblin.sh', ['stop'], {
      cwd: macRootB,
      env: { GOBLIN_PORT: String(freeGoblinPort) },
    });
    const healthA = await reqJson(`http://127.0.0.1:${freeGoblinPort}`, '/healthz');
    assert.equal(healthA.status, 200);
    assert.equal(healthA.data.ok, true);
  } finally {
    if (macRootA && freeGoblinPort) {
      runCmd('./goblin.sh', ['stop'], { cwd: macRootA, env: { GOBLIN_PORT: String(freeGoblinPort) } });
    }
    await new Promise((r) => occupySrv.close(() => r()));
    fs.rmSync(pkgTmp, { recursive: true, force: true });
    fs.rmSync(unpackA, { recursive: true, force: true });
    fs.rmSync(unpackB, { recursive: true, force: true });
  }
});

test('F018C-2: Stale & recycled unowned PID protection, failed launch state cleanup, clean start/status/restart/stop, and Windows ownership verification', async () => {
  const pkgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18c-pkg-life-'));
  const unpackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18c-unpack-life-'));
  const port = await getFreePort();
  let macRoot = null;

  // Controlled unrelated Node process simulating OS PID recycling onto an active unowned PID
  const unrelatedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: 'ignore',
  });

  try {
    const manifest = buildReleasePackages({ outDir: pkgTmp });
    execFileSync('tar', ['-xzf', path.join(pkgTmp, manifest.packages.macos.filename), '-C', unpackDir]);
    macRoot = path.join(unpackDir, manifest.packages.macos.root_folder);
    const profDir = path.join(macRoot, 'profile');
    fs.mkdirSync(profDir, { recursive: true });

    // 1. Seed `goblin.pid` & `goblin.instance.json` with the LIVE PID of an unrelated Node process!
    assert.equal(isPidAlive(unrelatedChild.pid), true);
    fs.writeFileSync(path.join(profDir, 'goblin.pid'), `${unrelatedChild.pid}\n`, 'utf8');
    fs.writeFileSync(
      path.join(profDir, 'goblin.instance.json'),
      JSON.stringify({ pid: unrelatedChild.pid, launch_instance_id: 'inst_stale_recycled', port }),
      'utf8',
    );

    // `status` must report stopped (exit 1), and `stop` must clean stale files WITHOUT killing `unrelatedChild`!
    const staleStatus = runCmd('./goblin.sh', ['status'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(port) },
    });
    assert.equal(staleStatus.status, 1);

    const safeStop = runCmd('./goblin.sh', ['stop'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(port) },
    });
    assert.equal(safeStop.status, 0);
    assert.equal(isPidAlive(unrelatedChild.pid), true, 'CRITICAL: stop must NEVER terminate an unrelated process on recycled PID');
    assert.equal(fs.existsSync(path.join(profDir, 'goblin.pid')), false, 'Stale PID file must be cleaned');
    assert.equal(fs.existsSync(path.join(profDir, 'goblin.instance.json')), false, 'Stale instance file must be cleaned');

    // 2. Failed launch cleanup: create `goblin.sqlite` as a DIRECTORY in an isolated profile so server crashes on boot
    const brokenProfile = path.join(unpackDir, 'broken-profile');
    fs.mkdirSync(path.join(brokenProfile, 'goblin.sqlite'), { recursive: true });
    const failedLaunch = runCmd('./goblin.sh', ['start'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(port), GOBLIN_PROFILE_DIR: brokenProfile },
    });
    assert.notEqual(failedLaunch.status, 0, 'Failed DB boot must exit non-zero');
    assert.equal(fs.existsSync(path.join(brokenProfile, 'goblin.pid')), false, 'Failed launch must clean up goblin.pid');
    assert.equal(
      fs.existsSync(path.join(brokenProfile, 'goblin.instance.json')),
      false,
      'Failed launch must clean up goblin.instance.json',
    );

    // 3. Seed dead PID `999993`, run clean `start` -> `status` -> data write -> `restart` -> `stop`
    fs.writeFileSync(path.join(profDir, 'goblin.pid'), '999993\n', 'utf8');
    const cleanStart = runCmd('./goblin.sh', ['start'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(port) },
    });
    assert.equal(cleanStart.status, 0, cleanStart.combined);
    const inst1 = JSON.parse(fs.readFileSync(path.join(profDir, 'goblin.instance.json'), 'utf8'));
    assert.ok(inst1.pid > 0 && inst1.launch_instance_id.startsWith('inst_'));

    const health1 = await reqJson(`http://127.0.0.1:${port}`, '/healthz');
    assert.equal(health1.status, 200);
    assert.equal(health1.data.instance.pid, inst1.pid);
    assert.equal(health1.data.instance.launch_instance_id, inst1.launch_instance_id);
    assert.equal(health1.data.provenance.packaged_distribution, true);
    assert.equal(health1.data.provenance.git_dirty, false);

    // Persist a chat across `restart`
    const createdChat = await reqJson(`http://127.0.0.1:${port}`, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'F018C Restart Survival Chat' }),
    });
    assert.equal(createdChat.status, 201);

    const restarted = runCmd('./goblin.sh', ['restart'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(port) },
    });
    assert.equal(restarted.status, 0, restarted.combined);
    const inst2 = JSON.parse(fs.readFileSync(path.join(profDir, 'goblin.instance.json'), 'utf8'));
    assert.notEqual(inst2.pid, inst1.pid, 'Restart must spawn a fresh verified process');
    assert.notEqual(inst2.launch_instance_id, inst1.launch_instance_id, 'Restart must mint a fresh launch_instance_id');
    assert.equal(isPidAlive(inst1.pid), false, 'Previous GOBLIN PID must be terminated on restart');

    const persistedChat = await reqJson(`http://127.0.0.1:${port}`, `/api/chats/${createdChat.data.chat.id}`);
    assert.equal(persistedChat.status, 200);
    assert.equal(persistedChat.data.chat.title, 'F018C Restart Survival Chat');

    const stopped = runCmd('./goblin.sh', ['stop'], {
      cwd: macRoot,
      env: { GOBLIN_PORT: String(port) },
    });
    assert.equal(stopped.status, 0, stopped.combined);
    assert.equal(isPidAlive(inst2.pid), false, 'Stopped GOBLIN PID must exit completely');
    assert.equal(fs.existsSync(path.join(profDir, 'goblin.pid')), false);
    assert.equal(fs.existsSync(path.join(profDir, 'goblin.instance.json')), false);

    // 4. Deterministic Windows (`win32`) process-ownership command-line verification
    assert.equal(
      commandLineMatchesGoblinServer(
        'node.exe|"C:\\Program Files\\nodejs\\node.exe" "c:\\apps\\vool-goblin\\src\\server.mjs"',
        'C:\\Apps\\VOOL-Goblin',
        { platform: 'win32' },
      ),
      true,
    );
    assert.equal(
      commandLineMatchesGoblinServer(
        'node.exe|"C:\\Program Files\\nodejs\\node.exe" "C:\\OtherApp\\server.js"',
        'C:\\Apps\\VOOL-Goblin',
        { platform: 'win32' },
      ),
      false,
    );
    const winUnowned = await verifyOwnedGoblinProcess({
      pid: 4242,
      repoRoot: 'C:\\Apps\\VOOL-Goblin',
      profileDir: 'C:\\Apps\\VOOL-Goblin\\profile',
      port: 0,
      platform: 'win32',
      pidAliveFn: () => true,
      psInspector: () => 'node.exe|"C:\\Program Files\\nodejs\\node.exe" "C:\\Unrelated\\index.mjs"',
    });
    assert.equal(winUnowned.alive, true);
    assert.equal(winUnowned.owned, false);
  } finally {
    try {
      unrelatedChild.kill('SIGKILL');
    } catch {
      // ignore
    }
    if (macRoot) {
      runCmd('./goblin.sh', ['stop'], { cwd: macRoot, env: { GOBLIN_PORT: String(port) } });
    }
    fs.rmSync(pkgTmp, { recursive: true, force: true });
    fs.rmSync(unpackDir, { recursive: true, force: true });
  }
});

test('F018C-3: Shared storage-mode contract (portable vs OS AppData vs explicit override), Finder .command parity, PID/log placement, zero silent migration, and spaces/non-ASCII paths', async () => {
  const pkgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18c-pkg-paths-'));
  const unicodeBase = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18c-u-'));
  const installParent = path.join(unicodeBase, 'VOOL Göblin Space テスト');
  const fakeHome = path.join(unicodeBase, 'Home Søren ユーザー');
  const customOverrideProfile = path.join(unicodeBase, 'Custom Pröfile Override');
  fs.mkdirSync(installParent, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const port = await getFreePort();
  let macRoot = null;

  try {
    const manifest = buildReleasePackages({ outDir: pkgTmp });
    execFileSync('tar', ['-xzf', path.join(pkgTmp, manifest.packages.macos.filename)], { cwd: installParent });
    macRoot = path.join(installParent, manifest.packages.macos.root_folder);

    const expectedAppDataCfg = resolveRuntimeConfig({
      env: {
        HOME: fakeHome,
        ...(process.platform === 'win32' ? { LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local') } : {}),
        XDG_DATA_HOME: '',
      },
      useOsAppData: true,
    });
    const expectedAppDataProfile = expectedAppDataCfg.profileDir;
    const expectedAppDataWorkspace = expectedAppDataCfg.workspaceBase;

    // 1. Portable mode (`./goblin.sh start` inside directory with spaces & non-ASCII)
    const startPortable = runCmd('./goblin.sh', ['start'], {
      cwd: macRoot,
      env: { HOME: fakeHome, XDG_DATA_HOME: '', GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '' },
    });
    const expectedLogName = process.platform === 'win32' ? 'goblin.out.log' : 'goblin.log';
    assert.equal(startPortable.status, 0, startPortable.combined);
    assert.equal(fs.existsSync(path.join(macRoot, 'profile', 'goblin.sqlite')), true);
    assert.equal(fs.existsSync(path.join(macRoot, 'profile', 'goblin.pid')), true);
    assert.equal(fs.existsSync(path.join(macRoot, 'profile', expectedLogName)), true);
    assert.equal(fs.existsSync(expectedAppDataProfile), false, 'Portable mode must NOT touch OS AppData directory');

    const portableHealth = await reqJson(`http://127.0.0.1:${port}`, '/healthz');
    assert.equal(portableHealth.data.paths.data_location_mode, 'portable');
    await reqJson(`http://127.0.0.1:${port}`, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title: 'Portable Exclusive Chat' }),
    });

    const stopPortable = runCmd('./goblin.sh', ['stop'], {
      cwd: macRoot,
      env: { HOME: fakeHome, XDG_DATA_HOME: '', GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '' },
    });
    assert.equal(stopPortable.status, 0, stopPortable.combined);

    // 2. OS AppData mode via Finder entry point (`Start VOOL Goblin.command`) with `GOBLIN_USE_OS_APPDATA=1`
    const startFinderAppData = runCmd(path.join(macRoot, 'Start VOOL Goblin.command'), [], {
      cwd: macRoot,
      env: { HOME: fakeHome, XDG_DATA_HOME: '', GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '1', GOBLIN_NO_OPEN: '1' },
    });
    assert.equal(startFinderAppData.status, 0, startFinderAppData.combined);

    // PID, instance metadata, log, and SQLite DB must ALL follow the selected AppData profile!
    assert.equal(fs.existsSync(path.join(expectedAppDataProfile, 'goblin.sqlite')), true);
    assert.equal(fs.existsSync(path.join(expectedAppDataProfile, 'goblin.pid')), true);
    assert.equal(fs.existsSync(path.join(expectedAppDataProfile, 'goblin.instance.json')), true);
    assert.equal(fs.existsSync(path.join(expectedAppDataProfile, expectedLogName)), true);
    assert.equal(fs.existsSync(path.join(macRoot, 'profile', 'goblin.pid')), false, 'AppData mode must not write PID to portable profile');

    const appDataHealth = await reqJson(`http://127.0.0.1:${port}`, '/healthz');
    assert.equal(appDataHealth.data.paths.data_location_mode, 'os_appdata');
    assert.equal(
      fs.realpathSync.native(appDataHealth.data.paths.profile_dir),
      fs.realpathSync.native(expectedAppDataProfile),
    );
    assert.equal(appDataHealth.data.paths.workspace_base, path.resolve(expectedAppDataWorkspace));

    // Verify ZERO silent migration from portable profile into OS AppData profile!
    const appDataChats = await reqJson(`http://127.0.0.1:${port}`, '/api/chats');
    assert.equal(appDataChats.data.chats.length, 0, 'OS AppData mode must NEVER silently migrate portable profile chats');

    // Stop via Finder `Stop VOOL Goblin.command` using the same path rules
    const stopFinderAppData = runCmd(path.join(macRoot, 'Stop VOOL Goblin.command'), [], {
      cwd: macRoot,
      env: { HOME: fakeHome, XDG_DATA_HOME: '', GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '1' },
    });
    assert.equal(stopFinderAppData.status, 0, stopFinderAppData.combined);
    assert.equal(fs.existsSync(path.join(expectedAppDataProfile, 'goblin.pid')), false);

    // 3. Explicit `GOBLIN_PROFILE_DIR` override ALWAYS wins even when `GOBLIN_USE_OS_APPDATA=1` is set
    const pathsOverride = runCmd('./goblin.sh', ['paths'], {
      cwd: macRoot,
      env: {
        HOME: fakeHome,
        GOBLIN_PORT: String(port),
        GOBLIN_USE_OS_APPDATA: '1',
        GOBLIN_PROFILE_DIR: customOverrideProfile,
      },
    });
    assert.equal(pathsOverride.status, 0, pathsOverride.combined);
    const parsedPaths = JSON.parse(pathsOverride.stdout);
    assert.equal(parsedPaths.mode, 'custom_override');
    assert.equal(parsedPaths.profile_mode, 'custom_override');
    assert.equal(parsedPaths.workspace_mode, 'os_appdata');
    assert.equal(parsedPaths.profile_dir, path.resolve(customOverrideProfile));
    assert.equal(parsedPaths.pid_file, path.join(path.resolve(customOverrideProfile), 'goblin.pid'));
    assert.equal(parsedPaths.workspace_base, expectedAppDataWorkspace);

    // Also verify pure `resolveRuntimeConfig` + `resolveLauncherStatePaths` for Windows (`win32`) with spaces & Unicode
    const winCfg = resolveRuntimeConfig({
      platform: 'win32',
      repoRoot: 'C:\\Program Files\\VOOL Göblin',
      env: {
        LOCALAPPDATA: 'C:\\Users\\Søren Test\\AppData\\Local',
        GOBLIN_USE_OS_APPDATA: '1',
      },
    });
    assert.equal(winCfg.dataLocationMode, 'os_appdata');
    assert.equal(winCfg.profileDir, 'C:\\Users\\Søren Test\\AppData\\Local\\VOOL-Goblin\\profile');
    const winState = resolveLauncherStatePaths(winCfg, { platform: 'win32' });
    assert.equal(winState.pidFile, 'C:\\Users\\Søren Test\\AppData\\Local\\VOOL-Goblin\\profile\\goblin.pid');
  } finally {
    if (macRoot) {
      runCmd('./goblin.sh', ['stop'], { cwd: macRoot, env: { HOME: fakeHome, GOBLIN_PORT: String(port) } });
      runCmd('./goblin.sh', ['stop'], {
        cwd: macRoot,
        env: { HOME: fakeHome, GOBLIN_PORT: String(port), GOBLIN_USE_OS_APPDATA: '1' },
      });
    }
    fs.rmSync(pkgTmp, { recursive: true, force: true });
    fs.rmSync(unicodeBase, { recursive: true, force: true });
  }
});

test('F018C-4: Node.js >= 22.13.0 floor and live built-in node:sqlite capability check reject missing/older Node and missing SQLite clearly', async () => {
  assert.equal(MIN_NODE_VERSION, '22.13.0');

  // 1. Unit checks across Node versions and simulated missing `node:sqlite`
  const v20 = await verifyRuntimePrerequisites({ nodeVersion: '20.18.1' });
  assert.equal(v20.ok, false);
  assert.equal(v20.error_code, 'unsupported_node_version');
  assert.match(v20.message, />= 22\.13\.0/);

  const v220 = await verifyRuntimePrerequisites({ nodeVersion: '22.0.0' });
  assert.equal(v220.ok, false);
  assert.equal(v220.error_code, 'unsupported_node_version');
  assert.match(v220.message, /22\.0-22\.12 lack unflagged node:sqlite/);

  const v2212 = await verifyRuntimePrerequisites({ nodeVersion: '22.12.0' });
  assert.equal(v2212.ok, false);
  assert.equal(v2212.error_code, 'unsupported_node_version');

  const noSqlite = await verifyRuntimePrerequisites({
    nodeVersion: '22.23.1',
    sqliteImporter: async () => {
      throw new Error('No such built-in module: node:sqlite');
    },
  });
  assert.equal(noSqlite.ok, false);
  assert.equal(noSqlite.error_code, 'sqlite_capability_missing');
  assert.match(noSqlite.message, /node:sqlite capability check failed/);

  const currentOk = await verifyRuntimePrerequisites();
  assert.equal(currentOk.ok, true);
  assert.equal(currentOk.sqlite_builtin, true);

  // 2. End-to-end shell launcher check with missing `node` and fake `v22.4.0` `node` binary on PATH
  const shimTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18c-nodeshim-'));
  try {
    const emptyBin = path.join(shimTmp, 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    if (process.platform === 'win32') {
      const psBin = path.win32.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const psScript = path.join(REPO_ROOT, 'packaging', 'windows', 'goblin.ps1');
      const missingNodeRun = spawnSync(
        psBin,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript, 'start'],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, PATH: emptyBin, Path: emptyBin },
          encoding: 'utf8',
        },
      );
      assert.notEqual(missingNodeRun.status, 0);
      assert.match(missingNodeRun.stderr, /Node\.js >= 22\.13\.0.*not found on PATH/);

      const oldNodeDir = path.join(shimTmp, 'old-node-bin');
      fs.mkdirSync(oldNodeDir, { recursive: true });
      fs.writeFileSync(
        path.join(oldNodeDir, 'node.cmd'),
        '@echo off\r\nif "%1"=="-p" (\r\n  echo 22.4.0\r\n  exit /b 0\r\n)\r\nexit /b 1\r\n',
        'utf8',
      );
      const sys32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
      const oldNodeRun = spawnSync(
        psBin,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript, 'start'],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, PATH: `${oldNodeDir};${sys32}`, Path: `${oldNodeDir};${sys32}` },
          encoding: 'utf8',
        },
      );
      assert.notEqual(oldNodeRun.status, 0);
      assert.match(oldNodeRun.stderr, /Node\.js >= 22\.13\.0.*detected v22\.4\.0/);
    } else {
      // Symlink basic POSIX utilities (`dirname`, `pwd` are bash builtins; link `bash` env)
      const missingNodeRun = spawnSync('/bin/bash', [path.join(REPO_ROOT, 'goblin.sh'), 'start'], {
        cwd: REPO_ROOT,
        env: { PATH: emptyBin, HOME: shimTmp },
        encoding: 'utf8',
      });
      assert.notEqual(missingNodeRun.status, 0);
      assert.match(missingNodeRun.stderr, /Node\.js >= 22\.13\.0.*not found on PATH/);

      const oldNodeDir = path.join(shimTmp, 'old-node-bin');
      fs.mkdirSync(oldNodeDir, { recursive: true });
      const fakeNode = path.join(oldNodeDir, 'node');
      fs.writeFileSync(
        fakeNode,
        '#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v22.4.0"; exit 0; fi\nexit 1\n',
        { mode: 0o755 },
      );
      const oldNodeRun = spawnSync('/bin/bash', [path.join(REPO_ROOT, 'goblin.sh'), 'start'], {
        cwd: REPO_ROOT,
        env: { PATH: `${oldNodeDir}:/usr/bin:/bin`, HOME: shimTmp },
        encoding: 'utf8',
      });
      assert.notEqual(oldNodeRun.status, 0);
      assert.match(oldNodeRun.stderr, /Node\.js >= 22\.13\.0.*detected v22\.4\.0/);
    }
  } finally {
    fs.rmSync(shimTmp, { recursive: true, force: true });
  }
});

test('F018C-5: Windows / unavailable-sandbox workspace-restricted default intent — blocks under strict policy, refuses generic allow_once (409), requires distinct allow_unconfined_once, and fails closed at spawn boundary', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18c-scope-'));
  const wsDir = path.join(tmp, 'workspace', 'proj');
  fs.mkdirSync(wsDir, { recursive: true });

  // 1. Strict block policy (`GOBLIN_UNCONFINED_SHELL_POLICY=block`) rejects unavailable workspace isolation BEFORE plan creation
  assert.throws(
    () =>
      inspectShellCommand({
        command: 'Get-Location',
        cwd: '.',
        workspaceRoot: wsDir,
        requestedScope: 'workspace_sandbox',
        platform: 'win32',
        env: { SystemRoot: 'C:\\Windows', GOBLIN_UNCONFINED_SHELL_POLICY: 'block' },
      }),
    (err) => err instanceof WorkspaceError && err.code === 'sandbox_isolation_unavailable',
  );

  // 2. Fail-closed spawn boundary: `executeApprovedShellCommand` NEVER runs `workspace_sandbox` if sandbox-exec is unavailable
  const failClosedExec = await executeApprovedShellCommand({
    command: 'echo SHOULD_NEVER_RUN',
    cwdCanonical: wsDir,
    workspaceRoot: wsDir,
    executionScope: 'workspace_sandbox',
    platform: 'darwin',
    sandboxDetector: () => false,
  });
  assert.equal(failClosedExec.ok, false);
  assert.equal(failClosedExec.command_executed, false);
  assert.equal(failClosedExec.error_code, 'sandbox_isolation_unavailable');

  // 3. Full HTTP + AuthorityManager flow: unconfined command refuses `allow_once` (409) even with active YOLO workspace grant,
  //    then executes ONLY upon distinct affirmative `allow_unconfined_once`
  const mockSrv = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.2-mock' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', digest: 'sha256:abc123' }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const hasToolObs = body.messages.some((m) => m.role === 'tool');
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (!hasToolObs) {
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_unconf_1',
                  function: {
                    name: 'shell_run',
                    arguments: { command: 'echo F018C_DISTINCT_UNCONFINED_OK', scope: 'host_unconfined' },
                  },
                },
              ],
            },
            done: false,
          })}\n`,
        );
      } else {
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: { role: 'assistant', content: 'Executed after distinct unconfined confirmation.' },
            done: false,
          })}\n`,
        );
      }
      return res.end(
        `${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 100, eval_count: 12 })}\n`,
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mockSrv.address().port}`;

  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    ollamaUrl: mockUrl,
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
    // Enable workspace_yolo grant — must STILL pause for distinct per-action approval on shell_run!
    app.authority.grantChatWorkspace({
      ownerId: app.config.ownerId,
      chatId,
      workspaceRoot: wsDir,
      mode: 'workspace_yolo',
      allowVaultDelete: true,
    });

    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Run unconfined command' });
    const paused = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(paused.turns[0].status, 'waiting_approval');
    assert.equal(paused.pending_plans.length, 1);
    const plan = paused.pending_plans[0];
    assert.deepEqual(plan.supported_choices, ['allow_unconfined_once', 'deny']);

    // Generic `allow_once` MUST be rejected with 409 `unconfined_approval_required` and leave plan `pending`!
    const rejectGeneric = await reqJson(url, `/api/chats/${chatId}/approvals/${plan.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(rejectGeneric.status, 409);
    assert.equal(rejectGeneric.data.error_code, 'unconfined_approval_required');

    const stillPending = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(stillPending.pending_plans.length, 1);
    assert.equal(stillPending.pending_plans[0].status, 'pending');

    // Distinct affirmative `allow_unconfined_once` succeeds cleanly
    const approveDistinct = await postSse(url, `/api/chats/${chatId}/approvals/${plan.id}`, {
      decision: 'allow_unconfined_once',
    });
    assert.equal(approveDistinct.status, 200);

    const settled = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.equal(settled.turns[0].status, 'completed');
    const tc = settled.tool_calls_by_turn[settled.turns[0].id][0];
    assert.equal(tc.permission_decision, 'approved_allow_unconfined_once');
    assert.equal(tc.observation.execution_scope, 'host_unconfined');
    assert.match(tc.observation.stdout, /F018C_DISTINCT_UNCONFINED_OK/);
  } finally {
    await app.stop();
    await new Promise((r) => mockSrv.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
