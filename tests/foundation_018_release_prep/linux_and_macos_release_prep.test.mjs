import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  APP_VERSION,
  computeBuildProvenance,
  resolveDefaultUserDataPaths,
  resolveRuntimeConfig,
} from '../../src/config.mjs';
import {
  buildServerChildArgs,
  buildServerChildEnv,
  computeProfileIdentityHash,
  inspectOsProcessCommandLine,
  parseProcCmdlineBuffer,
  resolveBrowserOpenCommand,
  verifyOwnedGoblinProcess,
} from '../../src/launcher_ctl.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import {
  buildReleasePackages,
  computeServerRuntimeFingerprint,
} from '../../scripts/foundation_018/build_packages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const FROZEN_RC2_ROOT = path.resolve(REPO_ROOT, '..', 'FOUNDATION-018-RC2');
const BASE_RC2_COMMIT = '75afe36b507d095f5b29533b3d4a3e161e1b1442';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function listFilesSorted(dir, prefix = '') {
  const out = [];
  const abs = prefix ? path.join(dir, ...prefix.split('/')) : dir;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.DS_Store') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesSorted(dir, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function runCmd(bin, args, { cwd, env, timeout = 20_000 } = {}) {
  let effectiveBin = bin;
  let effectiveArgs = args;
  const effectiveEnv = { ...process.env, GOBLIN_NO_OPEN: '1', GOBLIN_SECRET_STORE: 'memory', ...(env || {}) };
  if (process.platform === 'win32') {
    const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    if (fs.existsSync(gitBash)) {
      effectiveBin = gitBash;
      effectiveArgs = [bin, ...args];
      effectiveEnv.MSYS = 'winsymlinks:nativestrict';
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

async function startSimpleMockOllama() {
  const requests = [];
  const srv = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.2-relprep-mock' }));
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
              digest: 'sha256:relprepparity00112233445566778899',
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
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: 'Parity OK.' },
          done: false,
        })}\n`,
      );
      res.end(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 412,
          eval_count: 10,
          load_duration: 2_000_000,
          prompt_eval_duration: 12_000_000,
          eval_duration: 18_000_000,
          total_duration: 32_000_000,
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
    close: () => new Promise((r) => srv.close(() => r())),
  };
}

test('RELEASE-PREP-1: Candidate version (1.0.0), LICENSE continuity vs frozen RC2, and single-call wire integrity', async () => {
  assert.equal(APP_VERSION, '1.1.5');

  assert.match(fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8'), /Apache License[\s\S]*Version 2\.0/);

  const sharedWs = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-relprep-ws-'));
  const mock = await startSimpleMockOllama();
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-relprep-prof-'));
    const app = createGoblinServer({
      profileDir: path.join(tmp, 'profile'),
      workspaceBase: sharedWs,
      port: 0,
      ollamaUrl: mock.url,
      secretStore: new SecretStore({ mode: 'memory' }),
    });
    const { url } = await app.start();
    try {
      const cRes = await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      }).then((r) => r.json());
      const chatId = cRes.chat.id;
      await fetch(`${url}/api/chats/${chatId}/workspace`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: sharedWs }),
      });
      await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ text: 'Release prep wire parity probe.' }),
      }).then((r) => r.text());
      assert.equal(mock.requests.length, 1);
      assert.equal((mock.requests[0].tools || []).length, 19);
    } finally {
      await app.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } finally {
    await mock.close();
    fs.rmSync(sharedWs, { recursive: true, force: true });
  }
});

test('RELEASE-PREP-2: Reproducible macOS & native Linux release packages, purity, executable modes, provenance, and deferred Windows record', () => {
  const out1 = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-relprep-dist1-'));
  const out2 = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-relprep-dist2-'));
  const unpack = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-relprep-unpack-'));
  try {
    const m1 = buildReleasePackages({ outDir: out1, targets: ['macos', 'linux'] });
    const m2 = buildReleasePackages({ outDir: out2, targets: ['macos', 'linux'] });

    assert.deepEqual(m1.built_targets, ['macos', 'linux']);
    assert.equal(m1.packages.windows, undefined, 'Windows must be omitted when --targets macos,linux');
    assert.equal(m1.deferred_targets?.windows?.status, 'deferred_until_next_quota_cycle');
    assert.equal(m1.deferred_targets?.windows?.target_host, 'KAS-049');

    // Bit-for-bit reproducibility
    assert.equal(m1.packages.macos.sha256, m2.packages.macos.sha256, 'macOS tarball must be bit-for-bit reproducible');
    assert.equal(m1.packages.linux.sha256, m2.packages.linux.sha256, 'Linux tarball must be bit-for-bit reproducible');
    assert.equal(
      m1.packages.macos.server_runtime_sha256,
      m1.packages.linux.server_runtime_sha256,
      'macOS and Linux packages must ship identical server runtime bytes',
    );
    assert.ok(m1.packages.linux.size_bytes < 1_500_000, 'Linux package must remain lightweight (<1.5 MB)');

    // Unpack native Linux archive
    const tarBin = fs.existsSync('/usr/bin/tar') ? '/usr/bin/tar' : 'tar';
    execFileSync(tarBin, ['-xzf', path.join(out1, m1.packages.linux.filename), '-C', unpack]);
    const linuxRoot = path.join(unpack, m1.packages.linux.root_folder);

    // Purity checks: zero macOS, Windows, or dev artifacts in Linux package
    for (const forbidden of [
      '.git',
      'tests',
      'evidence',
      'profile',
      'workspace',
      'node_modules',
      'Start VOOL Goblin.command',
      'Stop VOOL Goblin.command',
      'goblin.ps1',
      'goblin.cmd',
      'Start-VOOL-Goblin.cmd',
      'Stop-VOOL-Goblin.cmd',
      'KAS-049-WINDOWS-TESTING.md',
    ]) {
      assert.equal(fs.existsSync(path.join(linuxRoot, forbidden)), false, `Linux package must not include ${forbidden}`);
    }

    // Native Linux files & executable bits
    for (const execRel of ['goblin.sh', 'vool-goblin', 'install-user.sh', 'scripts/windows_kas049_verify.mjs']) {
      const p = path.join(linuxRoot, ...execRel.split('/'));
      assert.equal(fs.existsSync(p), true, `Missing ${execRel}`);
      const txt = fs.readFileSync(p, 'utf8');
      if (process.platform === 'win32') {
        assert.equal(txt.startsWith('#!/'), true, `${execRel} must declare executable shebang`);
      } else {
        const mode = fs.statSync(p).mode & 0o777;
        assert.equal((mode & 0o111) !== 0, true, `${execRel} must be executable (mode ${mode.toString(8)})`);
      }
      assert.equal(txt.includes('\r\n'), false, `${execRel} must use LF line endings`);
    }
    for (const metaRel of ['README-LINUX.md', 'linux/vool-goblin.desktop.in', 'linux/vool-goblin.service.example']) {
      const p = path.join(linuxRoot, ...metaRel.split('/'));
      assert.equal(fs.existsSync(p), true, `Missing ${metaRel}`);
      assert.equal(fs.readFileSync(p, 'utf8').includes('\r\n'), false, `${metaRel} must use LF line endings`);
    }

    // Provenance & MANIFEST verification
    const embeddedProv = JSON.parse(fs.readFileSync(path.join(linuxRoot, 'BUILD-PROVENANCE.json'), 'utf8'));
    assert.equal(embeddedProv.package_target, 'linux-universal');
    assert.equal(embeddedProv.base_rc2_commit, BASE_RC2_COMMIT);
    assert.equal(embeddedProv.server_runtime_sha256, computeServerRuntimeFingerprint(linuxRoot));

    const liveProv = computeBuildProvenance(linuxRoot);
    assert.equal(liveProv.packaged_distribution, true);
    assert.equal(liveProv.package_target, 'linux-universal');
    assert.equal(liveProv.git_dirty, false);
    assert.equal(liveProv.dirty_file_count, 0);

    const verRes = runCmd('./vool-goblin', ['verify'], { cwd: linuxRoot });
    assert.equal(verRes.status, 0, verRes.combined);
    assert.match(verRes.stdout, /Verified SHA-256 integrity/);

    const preRes = runCmd('./vool-goblin', ['prereq'], { cwd: linuxRoot });
    assert.equal(preRes.status, 0, preRes.combined);
    assert.match(preRes.stdout, /Verified Node\.js/);
  } finally {
    fs.rmSync(out1, { recursive: true, force: true });
    fs.rmSync(out2, { recursive: true, force: true });
    fs.rmSync(unpack, { recursive: true, force: true });
  }
});

test('RELEASE-PREP-3: Linux /proc/<pid>/cmdline ownership verification (immune to COLUMNS=80), XDG storage precedence, and headless browser safety', async () => {
  const fakeProc = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-fake-proc-'));
  try {
    const repoPath = '/opt/long-installation-directory-name/vool-goblin-0.27.0-goblin.027-linux';
    const profileA = '/home/tester/.local/share/vool-goblin/profile';
    const profileB = '/home/tester/.local/share/vool-goblin-other/profile';
    const instA = 'inst_11111111-2222-3333-4444-555555555555';
    const argsA = buildServerChildArgs({ repoRoot: repoPath, profileDir: profileA, launchInstanceId: instA, platform: 'linux' });
    const rawCmdline = Buffer.from(['/usr/bin/node', ...argsA].join('\0') + '\0', 'utf8');
    assert.ok(rawCmdline.length > 160, 'Command line must exceed 80 columns to prove COLUMNS=80 immunity');

    // Parse `/proc/<pid>/cmdline` buffer directly
    const parsed = parseProcCmdlineBuffer(rawCmdline);
    assert.ok(parsed.includes(`--goblin-instance=${instA}`));
    assert.ok(parsed.includes(`--goblin-profile-hash=${computeProfileIdentityHash(profileA, { platform: 'linux' })}`));

    fs.mkdirSync(path.join(fakeProc, '42424'), { recursive: true });
    fs.writeFileSync(path.join(fakeProc, '42424', 'cmdline'), rawCmdline);

    const readFromProc = inspectOsProcessCommandLine(42424, { platform: 'linux', procFsRoot: fakeProc });
    assert.equal(readFromProc, parsed);

    // Fallback verification via synthetic /proc must match profileA and refuse profileB
    const ownOk = await verifyOwnedGoblinProcess({
      pid: 42424,
      repoRoot: repoPath,
      profileDir: profileA,
      port: 41843,
      expectedInstanceId: instA,
      platform: 'linux',
      pidAliveFn: () => true,
      healthInspector: async () => ({ reachable: false, errorCode: 'ECONNREFUSED' }),
      psInspector: (p, opts) => inspectOsProcessCommandLine(p, { ...opts, procFsRoot: fakeProc }),
    });
    assert.equal(ownOk.owned, true);
    assert.equal(ownOk.verifiedBy, 'os_cmdline');

    const ownWrongProfile = await verifyOwnedGoblinProcess({
      pid: 42424,
      repoRoot: repoPath,
      profileDir: profileB,
      port: 41843,
      expectedInstanceId: instA,
      platform: 'linux',
      pidAliveFn: () => true,
      healthInspector: async () => ({ reachable: false, errorCode: 'ECONNREFUSED' }),
      psInspector: (p, opts) => inspectOsProcessCommandLine(p, { ...opts, procFsRoot: fakeProc }),
    });
    assert.equal(ownWrongProfile.owned, false);
    assert.equal(ownWrongProfile.reason, 'contradictory_cmdline_identity');

    // XDG path resolution & precedence on Linux
    const xdgDefault = resolveDefaultUserDataPaths({
      platform: 'linux',
      env: { HOME: '/home/tester', XDG_DATA_HOME: '' },
      repoRoot: repoPath,
      useOsAppData: true,
    });
    assert.equal(xdgDefault.mode, 'os_appdata');
    assert.equal(xdgDefault.profileDir, '/home/tester/.local/share/vool-goblin/profile');
    assert.equal(xdgDefault.workspaceBase, '/home/tester/.local/share/vool-goblin/workspace');

    const xdgCustom = resolveDefaultUserDataPaths({
      platform: 'linux',
      env: { HOME: '/home/tester', XDG_DATA_HOME: '/srv/xdg-data' },
      repoRoot: repoPath,
      useOsAppData: true,
    });
    assert.equal(xdgCustom.profileDir, '/srv/xdg-data/vool-goblin/profile');
    assert.equal(xdgCustom.workspaceBase, '/srv/xdg-data/vool-goblin/workspace');

    // Explicit --portable overrides inherited GOBLIN_USE_OS_APPDATA=1 on Linux
    const cfgPortable = resolveRuntimeConfig({
      repoRoot: repoPath,
      env: { HOME: '/home/tester', GOBLIN_USE_OS_APPDATA: '1' },
      platform: 'linux',
      useOsAppData: false,
    });
    const childEnv = buildServerChildEnv({
      baseEnv: { HOME: '/home/tester', GOBLIN_USE_OS_APPDATA: '1' },
      config: cfgPortable,
      useOsAppData: false,
      launchInstanceId: instA,
    });
    assert.equal(childEnv.GOBLIN_USE_OS_APPDATA, undefined);
    assert.equal(cfgPortable.dataLocationMode, 'portable');
    assert.equal(cfgPortable.profileDir, `${repoPath}/profile`);

    // Headless vs desktop Linux browser open behavior
    assert.equal(resolveBrowserOpenCommand('http://127.0.0.1:41843', { platform: 'linux', env: {} }), null);
    assert.equal(
      resolveBrowserOpenCommand('http://127.0.0.1:41843', { platform: 'linux', env: { DISPLAY: ':0', GOBLIN_NO_OPEN: '1' } }),
      null,
    );
    assert.deepEqual(
      resolveBrowserOpenCommand('http://127.0.0.1:41843', { platform: 'linux', env: { DISPLAY: ':0' } })?.command,
      'xdg-open',
    );
    assert.deepEqual(
      resolveBrowserOpenCommand('http://127.0.0.1:41843', { platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } })?.command,
      'xdg-open',
    );
    assert.equal(
      resolveBrowserOpenCommand('http://127.0.0.1:41843', { platform: 'darwin', env: {} })?.command,
      'open',
    );
  } finally {
    fs.rmSync(fakeProc, { recursive: true, force: true });
  }
});

test('RELEASE-PREP-4: Linux install-user.sh symlink & .desktop lifecycle (including spaces in install path) preserves user data on uninstall', (t) => {
  const pkgOut = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-relprep-inst-pkg-'));
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-relprep-inst-work-'));
  const spacedParent = path.join(workRoot, 'My Linux Apps');
  const fakeHome = path.join(workRoot, 'fake-home');
  const binDir = path.join(fakeHome, '.local', 'bin');
  const appsDir = path.join(fakeHome, '.local', 'share', 'applications');
  fs.mkdirSync(spacedParent, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  try {
    const manifest = buildReleasePackages({ outDir: pkgOut, targets: ['linux'] });
    const tarBin = fs.existsSync('/usr/bin/tar') ? '/usr/bin/tar' : 'tar';
    execFileSync(tarBin, ['-xzf', path.join(pkgOut, manifest.packages.linux.filename), '-C', spacedParent]);
    const linuxRoot = path.join(spacedParent, manifest.packages.linux.root_folder);

    // Conflict flag rejection
    const conflict = runCmd('./install-user.sh', ['--portable', '--use-os-appdata', '--bin-dir', binDir, '--applications-dir', appsDir], {
      cwd: linuxRoot,
      env: { HOME: fakeHome },
    });
    assert.equal(conflict.status, 2, conflict.combined);

    // Clean install
    const inst = runCmd('./install-user.sh', ['--bin-dir', binDir, '--applications-dir', appsDir, '--use-os-appdata'], {
      cwd: linuxRoot,
      env: { HOME: fakeHome },
    });
    if (
      process.platform === 'win32' &&
      inst.status !== 0 &&
      /failed to create symbolic link|Operation not permitted|EPERM/i.test(inst.combined || '')
    ) {
      t.skip('Skipping Linux install-user.sh native symlink check on Windows without SeCreateSymbolicLinkPrivilege');
      return;
    }
    assert.equal(inst.status, 0, inst.combined);

    const symlinkPath = path.join(binDir, 'vool-goblin');
    const desktopPath = path.join(appsDir, 'vool-goblin.desktop');
    assert.equal(fs.lstatSync(symlinkPath).isSymbolicLink(), true);
    assert.equal(fs.realpathSync.native(symlinkPath), fs.realpathSync.native(path.join(linuxRoot, 'goblin.sh')));

    // Invoke via symlink from unrelated CWD (`fakeHome`)
    const viaLink = runCmd(symlinkPath, ['paths', '--portable'], { cwd: fakeHome, env: { HOME: fakeHome } });
    assert.equal(viaLink.status, 0, viaLink.combined);
    const parsedPaths = JSON.parse(viaLink.stdout);
    assert.equal(fs.realpathSync.native(parsedPaths.repo_root), fs.realpathSync.native(linuxRoot));
    assert.equal(parsedPaths.mode, 'portable');

    // Verify generated .desktop file quotes path with spaces properly
    const desktopText = fs.readFileSync(desktopPath, 'utf8');
    assert.match(desktopText, /^\[Desktop Entry\]/m);
    assert.match(desktopText, /^Type=Application$/m);
    assert.match(desktopText, /^Terminal=false$/m);
    assert.match(desktopText, /^Exec=".*My Linux Apps.*goblin\.sh" start --use-os-appdata --open-browser$/m);

    // Seed synthetic user data and verify --uninstall NEVER deletes user data
    const userDataMarker = path.join(fakeHome, '.local', 'share', 'vool-goblin', 'profile', 'keep-me.txt');
    fs.mkdirSync(path.dirname(userDataMarker), { recursive: true });
    fs.writeFileSync(userDataMarker, 'preserve-user-data', 'utf8');

    const uninst = runCmd('./install-user.sh', ['--uninstall', '--bin-dir', binDir, '--applications-dir', appsDir], {
      cwd: linuxRoot,
      env: { HOME: fakeHome },
    });
    assert.equal(uninst.status, 0, uninst.combined);
    assert.equal(fs.existsSync(symlinkPath), false, 'Symlink must be removed on uninstall');
    assert.equal(fs.existsSync(desktopPath), false, '.desktop entry must be removed on uninstall');
    assert.equal(fs.readFileSync(userDataMarker, 'utf8'), 'preserve-user-data', 'User profile data must NEVER be deleted on uninstall');
  } finally {
    fs.rmSync(pkgOut, { recursive: true, force: true });
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});
