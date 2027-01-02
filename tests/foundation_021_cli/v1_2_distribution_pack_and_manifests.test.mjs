/**
 * VOOL v1.2 Pillar A - Zero-Dep npm Tarball, `vool web`, Homebrew Tap & WinGet Manifest Suite
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isVoolCliDirectMain } from '../../bin/vool.mjs';
import { MAX_NPM_PACK_BYTES, verifyNpmPack } from '../../scripts/verify_npm_pack.mjs';
import { detectPreferredUseOsAppData } from '../../src/cli/cli_daemon_bridge.mjs';
import { APP_VERSION, REPO_ROOT } from '../../src/config.mjs';

const EXPECTED_HOMEBREW_SHA256 = Object.freeze({
  arm64Dmg: 'a9e72b09b1e32b4505c87e7e03d10d99986fce50b6d6e7677076dad06f1d720d',
  intelDmg: '93b17f19e5ae48fe3331aea9b966bb2d0be99a93edd1177ad35d1deff65516cf',
  macosTar: 'e85863e0aa97ab59b07498f3fbb3a1bfcb26c9ff6afef20997627ed65bfb080e',
  linuxTar: '01f9e88bf9116ed719debfdca2ab2b32ca44eb7367b9ef7940fdc95acaaf0f95',
});
const EXPECTED_WINGET_SHA256 = '02B423062F18592C61CA1F2CB128F0FDD32B2F4B450B7B4D02267B096722337C';

function execSyncSafe(cmd, args, { cwd, env, shell = false, timeout = 45_000 } = {}) {
  return spawnSync(cmd, args, {
    cwd,
    env,
    shell,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
}

function parseSimpleYamlScalarsAndLists(yamlText) {
  const scalars = {};
  const lists = {};
  let activeListKey = null;
  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.match(/^(\s*)/)[1].length;
    if (indent > 0 && activeListKey && trimmed.startsWith('- ')) {
      const val = trimmed.slice(2).trim();
      if (!val.includes(':')) lists[activeListKey].push(val);
      continue;
    }
    if (indent === 0) {
      activeListKey = null;
      const kv = trimmed.match(/^([A-Za-z][A-Za-z0-9]*):\s*(.*)$/);
      if (!kv) continue;
      const [, key, rest] = kv;
      if (rest === '') {
        activeListKey = key;
        lists[key] = [];
      } else {
        scalars[key] = rest;
      }
    }
  }
  return { scalars, lists };
}

test('F021-DIST-1: package.json zero-dep registry metadata, npm pack < 2.5 MB hygiene, and symlink/npx AppData detection', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'vool');
  assert.equal(pkg.version, '1.1.6');
  assert.equal(pkg.version, APP_VERSION);
  assert.equal(pkg.homepage, 'https://vool.dev');
  assert.equal(pkg.repository?.type, 'git');
  assert.equal(pkg.repository?.url, 'git+https://github.com/Parad0x-Labs/vool.git');
  assert.equal(pkg.bugs?.url, 'https://github.com/Parad0x-Labs/vool/issues');
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('vool') && pkg.keywords.includes('cli'));
  assert.deepEqual(pkg.files, [
    'bin/',
    'src/',
    'public/',
    'goblin.sh',
    'goblin.cmd',
    'README.md',
    'LICENSE',
    'TRADEMARKS.md',
    'SECURITY.md',
  ]);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.optionalDependencies, undefined);
  assert.equal(pkg.peerDependencies, undefined);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'node_modules')), false);

  const report = verifyNpmPack({ repoRoot: REPO_ROOT });
  assert.equal(report.ok, true);
  assert.equal(report.name, 'vool');
  assert.equal(report.version, '1.1.6');
  assert.ok(report.packed_bytes > 100_000 && report.packed_bytes < MAX_NPM_PACK_BYTES, `packed_bytes=${report.packed_bytes}`);
  assert.ok(report.file_count >= 80, `file_count=${report.file_count}`);

  // Cross-platform global symlink & Windows npm shim direct-main resolution
  assert.equal(
    isVoolCliDirectMain(
      'file:///C:/Users/Alice/AppData/Roaming/npm/node_modules/vool/bin/vool.mjs',
      'c:\\users\\alice\\appdata\\roaming\\npm\\node_modules\\vool\\bin\\vool.mjs',
      'win32',
    ),
    true,
  );
  assert.equal(
    await detectPreferredUseOsAppData({
      env: {},
      platform: 'darwin',
      repoRoot: '/opt/npx-cache/_npx/8812/node_modules/vool',
    }),
    true,
  );
  assert.equal(
    await detectPreferredUseOsAppData({
      env: {},
      platform: 'win32',
      repoRoot: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\vool',
    }),
    true,
  );
  assert.equal(
    await detectPreferredUseOsAppData({
      env: {},
      platform: 'darwin',
      repoRoot: '/opt/homebrew/Cellar/vool-cli/1.1.6/libexec',
    }),
    true,
  );
  assert.equal(
    await detectPreferredUseOsAppData({
      env: {},
      platform: 'darwin',
      repoRoot: '/opt/npx-cache/_npx/8812/node_modules/vool',
      explicitUseOsAppData: false,
    }),
    false,
  );
});

test('F021-DIST-2: Unpacked npm tarball in isolated os.tmpdir() runs --version, --help, and vool web --print-url with authenticated boot-cookie handshake', { timeout: 45_000 }, async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-dist-e2e-'));
  const cacheDir = path.join(tmpRoot, 'npm-cache');
  const packDir = path.join(tmpRoot, 'pack');
  const extractDir = path.join(tmpRoot, 'unpacked');
  const profileDir = path.join(tmpRoot, 'profile');
  const wsBase = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });

  const isWin = process.platform === 'win32';
  const packRes = execSyncSafe(isWin ? 'npm.cmd' : 'npm', ['pack', '--pack-destination', packDir, '--json'], {
    cwd: REPO_ROOT,
    shell: isWin,
    env: { ...process.env, npm_config_cache: cacheDir, npm_config_loglevel: 'error', NO_COLOR: '1' },
  });
  assert.equal(packRes.status, 0, packRes.stderr || packRes.stdout);
  const packJson = JSON.parse(packRes.stdout.trim());
  const packEntry = Array.isArray(packJson) ? packJson[0] : packJson;
  const tgzName = path.basename(packEntry.filename);
  const tgzStat = fs.statSync(path.join(packDir, tgzName));
  assert.ok(tgzStat.size < MAX_NPM_PACK_BYTES);

  const untarRes = execSyncSafe('tar', ['-xzf', path.join('..', 'pack', tgzName)], { cwd: extractDir });
  assert.equal(untarRes.status, 0, untarRes.stderr || untarRes.stdout);

  const pkgDir = path.join(extractDir, 'package');
  for (const excluded of ['tests', 'desktop', 'docs', 'packaging', 'scripts', '.github', '.git', 'node_modules']) {
    assert.equal(fs.existsSync(path.join(pkgDir, excluded)), false, `Packed tarball must exclude ${excluded}`);
  }

  const binMjs = path.join(pkgDir, 'bin', 'vool.mjs');
  const baseEnv = {
    ...process.env,
    GOBLIN_SECRET_STORE: 'memory',
    GOBLIN_NO_OPEN: '1',
    GOBLIN_WORKSPACE_BASE: wsBase,
    NO_COLOR: '1',
  };
  delete baseEnv.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;

  try {
    const verOut = execSyncSafe(process.execPath, [binMjs, '--version'], { cwd: tmpRoot, env: baseEnv });
    assert.equal(verOut.status, 0, verOut.stderr);
    assert.equal(verOut.stdout.trim(), `vool v${APP_VERSION}`);

    const helpOut = execSyncSafe(process.execPath, [binMjs, '--help'], { cwd: tmpRoot, env: baseEnv });
    assert.equal(helpOut.status, 0, helpOut.stderr);
    assert.match(helpOut.stdout, /vool web \[open\|status\|stop\]/);
    assert.match(helpOut.stdout, /--print-url/);

    // First-run `vool web --print-url` starts detached loopback daemon and outputs authenticated /?boot=<nonce> URL
    const webStart = execSyncSafe(
      process.execPath,
      [binMjs, 'web', '--print-url', '--port', '0', '--profile-dir', profileDir],
      { cwd: tmpRoot, env: baseEnv },
    );
    assert.equal(webStart.status, 0, `stderr=${webStart.stderr}\nstdout=${webStart.stdout}`);
    const printedUrl = webStart.stdout.trim();
    const urlMatch = printedUrl.match(/^(http:\/\/127\.0\.0\.1:(\d+))\/\?boot=([0-9a-f]{64})$/);
    assert.ok(urlMatch, `Expected http://127.0.0.1:<port>/?boot=<64-hex>, got: ${printedUrl}`);
    const [, baseUrl] = urlMatch;

    // Unauthenticated API access without session cookie must fail closed (401)
    const unauthApi = await fetch(`${baseUrl}/api/settings`);
    assert.equal(unauthApi.status, 401);

    // Fetching printed /?boot=<nonce> URL exchanges boot token for HttpOnly SameSite=Strict session cookie
    const bootRes = await fetch(printedUrl);
    assert.equal(bootRes.status, 200);
    const setCookie = String(bootRes.headers.get('set-cookie') || '');
    assert.match(setCookie, /goblin_session=[0-9a-f]{64};\s*HttpOnly;\s*SameSite=Strict;\s*Path=\//);
    const htmlBody = await bootRes.text();
    assert.match(htmlBody, /VOOL/);

    const cookiePair = setCookie.split(';')[0];
    const authedApi = await fetch(`${baseUrl}/api/settings`, { headers: { Cookie: cookiePair } });
    assert.equal(authedApi.status, 200);
    const settingsPayload = await authedApi.json();
    assert.ok(settingsPayload?.settings);

    // Terminal `vool status --json` seamlessly attaches to the running web workbench daemon
    const cliStatus = execSyncSafe(
      process.execPath,
      [binMjs, 'status', '--json', '--profile-dir', profileDir],
      { cwd: tmpRoot, env: baseEnv },
    );
    assert.equal(cliStatus.status, 0, cliStatus.stderr);
    const statusDoc = JSON.parse(cliStatus.stdout.trim());
    assert.equal(statusDoc.ok, true);
    assert.equal(statusDoc.bridge_mode, 'attached');

    // Second `vool web --print-url` refreshes an idle daemon's one-time boot token cleanly
    const webRefresh = execSyncSafe(
      process.execPath,
      [binMjs, 'web', '--print-url', '--profile-dir', profileDir],
      { cwd: tmpRoot, env: baseEnv },
    );
    assert.equal(webRefresh.status, 0, webRefresh.stderr);
    const refreshedUrl = webRefresh.stdout.trim();
    assert.match(refreshedUrl, /^http:\/\/127\.0\.0\.1:\d+\/\?boot=[0-9a-f]{64}$/);
    assert.notEqual(refreshedUrl, printedUrl);
    const bootRes2 = await fetch(refreshedUrl, { headers: { Connection: 'close' } });
    assert.equal(bootRes2.status, 200);
    assert.match(String(bootRes2.headers.get('set-cookie') || ''), /goblin_session=[0-9a-f]{64}/);
    await bootRes2.text();
  } finally {
    const stopRes = execSyncSafe(
      process.execPath,
      [binMjs, 'web', 'stop', '--json', '--profile-dir', profileDir],
      { cwd: tmpRoot, env: baseEnv },
    );
    assert.equal(stopRes.status, 0, stopRes.stderr);
    assert.equal(fs.existsSync(path.join(profileDir, 'goblin.instance.json')), false);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('F021-DIST-3: Homebrew Cask and CLI Formula Ruby syntax (`ruby -c`) + exact v1.1.6 SHA-256 parity', () => {
  const caskPath = path.join(REPO_ROOT, 'packaging', 'homebrew', 'Casks', 'vool.rb');
  const formulaPath = path.join(REPO_ROOT, 'packaging', 'homebrew', 'Formula', 'vool-cli.rb');
  assert.equal(fs.existsSync(caskPath), true);
  assert.equal(fs.existsSync(formulaPath), true);

  const caskRaw = fs.readFileSync(caskPath, 'utf8');
  const formulaRaw = fs.readFileSync(formulaPath, 'utf8');
  assert.equal(caskRaw.includes('\r\n'), false, 'Cask must use LF line endings');
  assert.equal(formulaRaw.includes('\r\n'), false, 'Formula must use LF line endings');

  assert.ok(caskRaw.includes(`version "${APP_VERSION}"`), `Cask must pin version "${APP_VERSION}"`);
  assert.ok(caskRaw.includes(EXPECTED_HOMEBREW_SHA256.arm64Dmg), 'Cask must match AppleSilicon arm64 DMG SHA-256');
  assert.ok(caskRaw.includes(EXPECTED_HOMEBREW_SHA256.intelDmg), 'Cask must match Intel x64 DMG SHA-256');
  assert.ok(caskRaw.includes('https://github.com/Parad0x-Labs/vool/releases/download/v#{version}/VOOL_#{version}_#{arch}.dmg'));
  assert.ok(caskRaw.includes('app "VOOL.app"'));

  assert.match(formulaRaw, /class\s+VoolCli\s+<\s+Formula/);
  assert.ok(formulaRaw.includes(`version "${APP_VERSION}"`), `Formula must pin version "${APP_VERSION}"`);
  assert.match(formulaRaw, /license\s+"Apache-2\.0"/);
  assert.ok(formulaRaw.includes(EXPECTED_HOMEBREW_SHA256.macosTar), 'Formula must match macOS universal tarball SHA-256');
  assert.ok(formulaRaw.includes(EXPECTED_HOMEBREW_SHA256.linuxTar), 'Formula must match Linux universal tarball SHA-256');
  assert.ok(formulaRaw.includes('depends_on "node"'));

  const hasRuby = execSyncSafe('ruby', ['-v'], { cwd: REPO_ROOT }).status === 0;
  if (hasRuby) {
    const c1 = execSyncSafe('ruby', ['-c', caskPath], { cwd: REPO_ROOT });
    assert.equal(c1.status, 0, c1.stderr || c1.stdout);
    const c2 = execSyncSafe('ruby', ['-c', formulaPath], { cwd: REPO_ROOT });
    assert.equal(c2.status, 0, c2.stderr || c2.stdout);
  }
});

test('F021-DIST-4: WinGet 1.6.0 multi-file manifests (`Parad0xLabs.VOOL` 1.1.6) schema + exact InstallerSha256 + windowsHide hygiene', () => {
  const wingetDir = path.join(REPO_ROOT, 'packaging', 'winget', 'manifests', 'p', 'Parad0xLabs', 'VOOL', APP_VERSION);
  const verFile = path.join(wingetDir, 'Parad0xLabs.VOOL.yaml');
  const instFile = path.join(wingetDir, 'Parad0xLabs.VOOL.installer.yaml');
  const locFile = path.join(wingetDir, 'Parad0xLabs.VOOL.locale.en-US.yaml');
  for (const f of [verFile, instFile, locFile]) {
    assert.equal(fs.existsSync(f), true, `Missing WinGet manifest file: ${f}`);
  }

  const verRaw = fs.readFileSync(verFile, 'utf8');
  const instRaw = fs.readFileSync(instFile, 'utf8');
  const locRaw = fs.readFileSync(locFile, 'utf8');

  assert.match(verRaw, /^# yaml-language-server: \$schema=https:\/\/aka\.ms\/winget-manifest\.version\.1\.6\.0\.schema\.json/m);
  assert.match(instRaw, /^# yaml-language-server: \$schema=https:\/\/aka\.ms\/winget-manifest\.installer\.1\.6\.0\.schema\.json/m);
  assert.match(locRaw, /^# yaml-language-server: \$schema=https:\/\/aka\.ms\/winget-manifest\.defaultLocale\.1\.6\.0\.schema\.json/m);

  const ver = parseSimpleYamlScalarsAndLists(verRaw);
  assert.equal(ver.scalars.PackageIdentifier, 'Parad0xLabs.VOOL');
  assert.equal(ver.scalars.PackageVersion, APP_VERSION);
  assert.equal(ver.scalars.DefaultLocale, 'en-US');
  assert.equal(ver.scalars.ManifestType, 'version');
  assert.equal(ver.scalars.ManifestVersion, '1.6.0');

  const inst = parseSimpleYamlScalarsAndLists(instRaw);
  assert.equal(inst.scalars.PackageIdentifier, 'Parad0xLabs.VOOL');
  assert.equal(inst.scalars.PackageVersion, APP_VERSION);
  assert.equal(inst.scalars.InstallerType, 'nullsoft');
  assert.equal(inst.scalars.Scope, 'user');
  assert.equal(inst.scalars.ManifestType, 'installer');
  assert.equal(inst.scalars.ManifestVersion, '1.6.0');
  assert.ok(inst.lists.Commands?.includes('vool'));
  assert.match(instRaw, /Architecture:\s*x64/);
  assert.ok(
    instRaw.includes(
      `https://github.com/Parad0x-Labs/vool/releases/download/v${APP_VERSION}/VOOL_${APP_VERSION}_x64-setup.exe`,
    ),
    'WinGet InstallerUrl must match exact v1.1.6 x64-setup.exe asset URL',
  );
  assert.match(instRaw, new RegExp(`InstallerSha256:\\s*${EXPECTED_WINGET_SHA256}\\b`));

  const loc = parseSimpleYamlScalarsAndLists(locRaw);
  assert.equal(loc.scalars.PackageIdentifier, 'Parad0xLabs.VOOL');
  assert.equal(loc.scalars.PackageVersion, APP_VERSION);
  assert.equal(loc.scalars.PackageLocale, 'en-US');
  assert.equal(loc.scalars.Publisher, 'Parad0x Labs');
  assert.equal(loc.scalars.PackageName, 'VOOL');
  assert.equal(loc.scalars.License, 'Apache-2.0');
  assert.equal(loc.scalars.ManifestType, 'defaultLocale');
  assert.equal(loc.scalars.ManifestVersion, '1.6.0');
  assert.ok(loc.scalars.ShortDescription.length >= 3 && loc.scalars.ShortDescription.length <= 256);
  assert.ok(Array.isArray(loc.lists.Tags) && loc.lists.Tags.length >= 4 && loc.lists.Tags.length <= 16);
  for (const tag of loc.lists.Tags) {
    assert.match(tag, /^[a-z0-9][a-z0-9-]{0,39}$/, `WinGet tag "${tag}" must be lowercase single-token`);
  }

  // Verify windowsHide: true on all child_process spawns across Pillar A distribution modules
  for (const rel of ['bin/vool.mjs', 'src/cli/cli_web.mjs', 'scripts/verify_npm_pack.mjs']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(src.includes('windowsHide: true'), `Expected windowsHide: true in ${rel}`);
    assert.equal(/\/Users\/[A-Za-z0-9._-]+/.test(src), false, `Forbidden /Users/<name> path in ${rel}`);
  }
});
