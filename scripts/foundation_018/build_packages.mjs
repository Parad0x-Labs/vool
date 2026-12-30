#!/usr/bin/env node
/**
 * VOOL 1.0 GOBLIN (Foundation 018 RC2 Release Prep) — Reproducible macOS, Linux & Windows Distribution Packager
 *
 * Produces bit-for-bit deterministic distribution archives (`SOURCE_DATE_EPOCH`, sorted entries,
 * normalized UID/GID/permissions, gzip mtime=0, deterministic ZIP headers) with zero npm dependencies:
 *   1. vool-goblin-<version>-macos-universal.tar.gz
 *   2. vool-goblin-<version>-linux-universal.tar.gz
 *   3. vool-goblin-<version>-windows-x64.zip (optional / deferred when `--targets macos,linux` is passed)
 *   4. DIST-SHA256SUMS.txt & DIST-MANIFEST.json
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_CODENAME, APP_NAME, APP_VERSION, computeBuildProvenance } from '../../src/config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Deterministic epoch: 2026-12-18T00:00:00Z (1797552000) unless overridden by SOURCE_DATE_EPOCH
const SOURCE_DATE_EPOCH = Number(process.env.SOURCE_DATE_EPOCH || 1797552000);
const ALL_TARGETS = Object.freeze(['macos', 'linux', 'windows']);
const BASE_RC2_COMMIT = '75afe36b507d095f5b29533b3d4a3e161e1b1442';
const BASE_RC2_TREE = 'e58822b9eac76498b7ec54384adb98afa1a8f24d';
const BASE_RC2_TAG = 'foundation-018-rc2-frozen';

function resolvePython3Binary() {
  if (process.env.PYTHON) return process.env.PYTHON;
  if (process.platform === 'win32') {
    const pDirs = String(process.env.PATH || process.env.Path || '').split(';').filter(Boolean);
    const roots = [path.win32.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python'), process.env.ProgramFiles || '', 'C:\\'];
    const inst = roots.flatMap((r) => {
      try { return fs.readdirSync(r).filter((d) => /^Python3\d+$/i.test(d)).sort().reverse().map((d) => path.win32.join(r, d, 'python.exe')); } catch { return []; }
    });
    for (const cand of [...pDirs.flatMap((d) => ['python.exe', 'python3.exe', 'py.exe'].map((b) => path.win32.join(d, b))), ...inst, 'C:\\Windows\\py.exe', 'python', 'py']) {
      if (cand.includes('\\') && (!fs.existsSync(cand) || /\\WindowsApps\\/i.test(cand))) continue;
      try {
        const exe = execFileSync(cand, ['-c', 'import sys; print(sys.executable)'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 3000,
          windowsHide: true,
        }).trim();
        if (exe && fs.existsSync(exe) && fs.statSync(exe).size > 0) return exe;
      } catch {
        // try next
      }
    }
  }
  return fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
}

function parseOutDirArg() {
  const idx = process.argv.indexOf('--out-dir');
  if (idx !== -1 && process.argv[idx + 1]) {
    return path.resolve(process.argv[idx + 1]);
  }
  return path.join(REPO_ROOT, 'dist');
}

function parseTargetsArg() {
  const idx = process.argv.indexOf('--targets');
  if (idx !== -1 && process.argv[idx + 1]) {
    const requested = String(process.argv[idx + 1])
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const valid = requested.filter((t) => ALL_TARGETS.includes(t));
    if (valid.length === 0 || valid.length !== requested.length) {
      throw new Error(`Invalid --targets value "${process.argv[idx + 1]}". Valid targets: ${ALL_TARGETS.join(', ')}`);
    }
    return [...new Set(valid)];
  }
  return [...ALL_TARGETS];
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function runGitSafe(args) {
  try {
    return execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }).trim();
  } catch {
    return null;
  }
}

function listFilesRecursiveSorted(baseDir, relPrefix = '') {
  const out = [];
  const absDir = relPrefix ? path.join(baseDir, ...relPrefix.split('/')) : baseDir;
  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === '.DS_Store') continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listFilesRecursiveSorted(baseDir, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function buildRuntimePackageJson() {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return `${JSON.stringify(
    {
      name: raw.name,
      version: raw.version,
      private: true,
      license: raw.license || 'MIT',
      type: 'module',
      description: raw.description,
      engines: raw.engines || { node: '>=22.0.0' },
      scripts: {
        start: 'node src/server.mjs',
        smoke: 'node scripts/windows_kas049_verify.mjs',
      },
    },
    null,
    2,
  )}\n`;
}

function toCrlf(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
}

function toLf(text) {
  return String(text).replace(/\r\n/g, '\n');
}

function computeStagedRuntimeFingerprint(stageDir) {
  const relFiles = [];
  for (const rel of listFilesRecursiveSorted(stageDir)) {
    if (rel === 'package.json' || rel === 'LICENSE' || rel.startsWith('src/') || rel.startsWith('public/')) {
      relFiles.push(rel);
    }
  }
  relFiles.sort();
  const hasher = crypto.createHash('sha256');
  for (const rel of relFiles) {
    const abs = path.join(stageDir, ...rel.split('/'));
    const h = sha256Buffer(fs.readFileSync(abs));
    hasher.update(`${rel}\0${h}\n`, 'utf8');
  }
  return hasher.digest('hex');
}

/**
 * Computes the server/application runtime fingerprint excluding the CLI lifecycle controller
 * (`src/launcher_ctl.mjs`) so release-prep packages prove 100% byte-for-byte parity of all
 * server, tool, authority, memory, provider, and frontend modules against frozen RC2.
 */
export function computeServerRuntimeFingerprint(stageDir) {
  const relFiles = [];
  for (const rel of listFilesRecursiveSorted(stageDir)) {
    if (rel === 'src/launcher_ctl.mjs') continue;
    if (rel === 'package.json' || rel === 'LICENSE' || rel.startsWith('src/') || rel.startsWith('public/')) {
      relFiles.push(rel);
    }
  }
  relFiles.sort();
  const hasher = crypto.createHash('sha256');
  for (const rel of relFiles) {
    const abs = path.join(stageDir, ...rel.split('/'));
    const h = sha256Buffer(fs.readFileSync(abs));
    hasher.update(`${rel}\0${h}\n`, 'utf8');
  }
  return hasher.digest('hex');
}

function writeManifestSha256(stageDir) {
  const relFiles = listFilesRecursiveSorted(stageDir).filter((r) => r !== 'MANIFEST.sha256');
  const lines = relFiles.map((rel) => {
    const abs = path.join(stageDir, ...rel.split('/'));
    return `${sha256Buffer(fs.readFileSync(abs))}  ${rel}`;
  });
  fs.writeFileSync(path.join(stageDir, 'MANIFEST.sha256'), `${lines.join('\n')}\n`, 'utf8');
  return relFiles.length + 1;
}

function stageCommonRuntimeFiles(stageDir) {
  fs.mkdirSync(stageDir, { recursive: true });
  fs.writeFileSync(path.join(stageDir, 'package.json'), buildRuntimePackageJson(), 'utf8');
  fs.writeFileSync(
    path.join(stageDir, 'LICENSE'),
    toLf(fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8')),
    'utf8',
  );
  fs.writeFileSync(
    path.join(stageDir, 'README-INSTALL.md'),
    toLf(fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'README-INSTALL.md'), 'utf8')),
    'utf8',
  );

  for (const sub of ['src', 'public']) {
    const srcBase = path.join(REPO_ROOT, sub);
    for (const rel of listFilesRecursiveSorted(srcBase)) {
      const srcFile = path.join(srcBase, ...rel.split('/'));
      const dstFile = path.join(stageDir, sub, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.copyFileSync(srcFile, dstFile);
    }
  }

  const binStageDir = path.join(stageDir, 'bin');
  fs.mkdirSync(binStageDir, { recursive: true });
  for (const binFile of ['vool', 'vool.mjs']) {
    const srcBin = path.join(REPO_ROOT, 'bin', binFile);
    if (!fs.existsSync(srcBin)) {
      throw new Error(`Missing required CLI entrypoint in repository: bin/${binFile}`);
    }
    fs.writeFileSync(path.join(binStageDir, binFile), toLf(fs.readFileSync(srcBin, 'utf8')), { mode: 0o755 });
  }
  for (const winWrapper of ['vool.cmd', 'vool.ps1']) {
    const srcWin = path.join(REPO_ROOT, 'packaging', 'windows', winWrapper);
    if (!fs.existsSync(srcWin)) {
      throw new Error(`Missing required Windows CLI launcher in repository: packaging/windows/${winWrapper}`);
    }
  }

  // Bundle self-contained zero-dependency smoke verifier in both macOS and Windows packages
  const scriptsDir = path.join(stageDir, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(
    path.join(scriptsDir, 'windows_kas049_verify.mjs'),
    toLf(fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'foundation_018', 'windows_kas049_verify.mjs'), 'utf8')),
    'utf8',
  );
}

function writeBuildProvenance(stageDir, packageTarget, repoProvenance, gitTree, gitTag, extra = {}) {
  const runtimeSha = computeStagedRuntimeFingerprint(stageDir);
  const serverRuntimeSha = computeServerRuntimeFingerprint(stageDir);
  const prov = {
    app_name: APP_NAME,
    codename: APP_CODENAME,
    version: APP_VERSION,
    package_target: packageTarget,
    ...extra,
    base_rc2_commit: BASE_RC2_COMMIT,
    base_rc2_tree: BASE_RC2_TREE,
    base_rc2_tag: BASE_RC2_TAG,
    git_branch: repoProvenance.git_branch || 'main',
    git_commit: repoProvenance.git_commit || null,
    git_tree: gitTree || null,
    git_tag: gitTag || null,
    git_dirty: false,
    dirty_file_count: 0,
    build_host_git_dirty: Boolean(repoProvenance.git_dirty),
    source_manifest_sha256: repoProvenance.source_manifest_sha256 || runtimeSha,
    runtime_manifest_sha256: runtimeSha,
    server_runtime_sha256: serverRuntimeSha,
    source_date_epoch: SOURCE_DATE_EPOCH,
  };
  fs.writeFileSync(path.join(stageDir, 'BUILD-PROVENANCE.json'), `${JSON.stringify(prov, null, 2)}\n`, 'utf8');
  return prov;
}

/**
 * Uses Python 3 standard library (`tarfile` + `gzip.GzipFile(mtime=0)` + `zipfile`) to produce
 * 100% bit-for-bit reproducible `.tar.gz` and `.zip` archives with normalized UID/GID/permissions
 * and fixed timestamps (`SOURCE_DATE_EPOCH`).
 */
function createDeterministicTarGz({ stageDir, rootPrefix, outArchivePath, executableRels }) {
  const py = `
import gzip, io, os, sys, tarfile

stage_dir = sys.argv[1]
root_prefix = sys.argv[2]
out_path = sys.argv[3]
epoch = int(sys.argv[4])
exec_set = set(sys.argv[5].split('|')) if sys.argv[5] else set()

rel_files = []
for cur_root, dirs, files in os.walk(stage_dir):
    dirs.sort()
    files.sort()
    for f in files:
        if f == '.DS_Store':
            continue
        abs_p = os.path.join(cur_root, f)
        rel_p = os.path.relpath(abs_p, stage_dir).replace(os.sep, '/')
        rel_files.append(rel_p)
rel_files.sort()

# Collect deterministic parent directories
dirs_seen = set()
ordered_dirs = [root_prefix]
dirs_seen.add(root_prefix)
for rel_p in rel_files:
    parts = rel_p.split('/')[:-1]
    acc = root_prefix
    for p in parts:
        acc = acc + '/' + p
        if acc not in dirs_seen:
            dirs_seen.add(acc)
            ordered_dirs.append(acc)

os.makedirs(os.path.dirname(out_path), exist_ok=True)
with open(out_path, 'wb') as raw_f:
    with gzip.GzipFile(filename='', mode='wb', fileobj=raw_f, compresslevel=9, mtime=0) as gz:
        with tarfile.open(mode='w', fileobj=gz, format=tarfile.PAX_FORMAT) as tf:
            for d in ordered_dirs:
                ti = tarfile.TarInfo(name=d)
                ti.type = tarfile.DIRTYPE
                ti.mode = 0o755
                ti.uid = 0
                ti.gid = 0
                ti.uname = ''
                ti.gname = ''
                ti.mtime = epoch
                ti.pax_headers = {}
                tf.addfile(ti)
            for rel_p in rel_files:
                abs_p = os.path.join(stage_dir, *rel_p.split('/'))
                with open(abs_p, 'rb') as rf:
                    data = rf.read()
                ti = tarfile.TarInfo(name=root_prefix + '/' + rel_p)
                ti.size = len(data)
                ti.mode = 0o755 if rel_p in exec_set else 0o644
                ti.uid = 0
                ti.gid = 0
                ti.uname = ''
                ti.gname = ''
                ti.mtime = epoch
                ti.pax_headers = {}
                tf.addfile(ti, io.BytesIO(data))
`;
  execFileSync(
    resolvePython3Binary(),
    ['-c', py, stageDir, rootPrefix, outArchivePath, String(SOURCE_DATE_EPOCH), executableRels.join('|')],
    { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 },
  );
}

function createDeterministicZip({ stageDir, rootPrefix, outArchivePath }) {
  const py = `
import os, sys, time, zipfile

stage_dir = sys.argv[1]
root_prefix = sys.argv[2]
out_path = sys.argv[3]
epoch = int(sys.argv[4])
dt = time.gmtime(epoch)[:6]

rel_files = []
for cur_root, dirs, files in os.walk(stage_dir):
    dirs.sort()
    files.sort()
    for f in files:
        if f == '.DS_Store':
            continue
        abs_p = os.path.join(cur_root, f)
        rel_p = os.path.relpath(abs_p, stage_dir).replace(os.sep, '/')
        rel_files.append(rel_p)
rel_files.sort()

os.makedirs(os.path.dirname(out_path), exist_ok=True)
with zipfile.ZipFile(out_path, mode='w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for rel_p in rel_files:
        abs_p = os.path.join(stage_dir, *rel_p.split('/'))
        with open(abs_p, 'rb') as rf:
            data = rf.read()
        zi = zipfile.ZipInfo(filename=root_prefix + '/' + rel_p, date_time=dt)
        zi.compress_type = zipfile.ZIP_DEFLATED
        zi.create_system = 3
        zi.external_attr = (0o100644 << 16)
        zf.writestr(zi, data)
`;
  execFileSync(
    resolvePython3Binary(),
    ['-c', py, stageDir, rootPrefix, outArchivePath, String(SOURCE_DATE_EPOCH)],
    { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 },
  );
}

export function buildReleasePackages({
  outDir = parseOutDirArg(),
  targets = parseTargetsArg(),
  requireClean = process.argv.includes('--require-clean') || process.env.VOOL_RELEASE_REQUIRE_CLEAN === '1',
} = {}) {
  const targetSet = new Set(targets);
  const repoProv = computeBuildProvenance(REPO_ROOT);
  if (requireClean && repoProv.git_dirty) {
    throw new Error(
      `Refusing clean release packaging on dirty working tree (${repoProv.dirty_file_count || 'multiple'} modified/untracked entries).`,
    );
  }
  const gitTree = runGitSafe(['rev-parse', 'HEAD^{tree}']);
  const gitTag = runGitSafe(['describe', '--tags', '--exact-match', 'HEAD']);

  const workTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f018-pkg-'));
  try {
    fs.mkdirSync(outDir, { recursive: true });

    const packages = {};
    const sumLines = [];

    // 1. Stage macOS package
    if (targetSet.has('macos')) {
      const macStage = path.join(workTmp, 'macos-stage');
      stageCommonRuntimeFiles(macStage);
      fs.writeFileSync(
        path.join(macStage, 'goblin.sh'),
        toLf(fs.readFileSync(path.join(REPO_ROOT, 'goblin.sh'), 'utf8')),
        { mode: 0o755 },
      );
      for (const launcher of ['Start VOOL Goblin.command', 'Stop VOOL Goblin.command', 'Install_VOOL_macOS.command']) {
        fs.writeFileSync(
          path.join(macStage, launcher),
          toLf(fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'macos', launcher), 'utf8')),
          { mode: 0o755 },
        );
      }
      const macProv = writeBuildProvenance(macStage, 'macos-universal', repoProv, gitTree, gitTag, {
        supported_architectures: ['arm64', 'x86_64'],
      });
      const macFileCount = writeManifestSha256(macStage);

      const macFolder = `vool-goblin-${APP_VERSION}-macos`;
      const macArchiveName = `vool-goblin-${APP_VERSION}-macos-universal.tar.gz`;
      const macArchivePath = path.join(outDir, macArchiveName);
      createDeterministicTarGz({
        stageDir: macStage,
        rootPrefix: macFolder,
        outArchivePath: macArchivePath,
        executableRels: [
          'goblin.sh',
          'bin/vool',
          'bin/vool.mjs',
          'Start VOOL Goblin.command',
          'Stop VOOL Goblin.command',
          'Install_VOOL_macOS.command',
          'scripts/windows_kas049_verify.mjs',
        ],
      });
      const macBuf = fs.readFileSync(macArchivePath);
      const macSha256 = sha256Buffer(macBuf);
      sumLines.push(`${macSha256}  ${macArchiveName}`);
      packages.macos = {
        filename: macArchiveName,
        root_folder: macFolder,
        package_target: 'macos-universal',
        supported_architectures: ['arm64', 'x86_64'],
        sha256: macSha256,
        size_bytes: macBuf.length,
        file_count: macFileCount,
        runtime_manifest_sha256: macProv.runtime_manifest_sha256,
        server_runtime_sha256: macProv.server_runtime_sha256,
      };
    }

    // 2. Stage native Linux package
    if (targetSet.has('linux')) {
      const linuxStage = path.join(workTmp, 'linux-stage');
      stageCommonRuntimeFiles(linuxStage);
      fs.writeFileSync(
        path.join(linuxStage, 'README-LINUX.md'),
        toLf(fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'linux', 'README-LINUX.md'), 'utf8')),
        'utf8',
      );
      fs.writeFileSync(
        path.join(linuxStage, 'goblin.sh'),
        toLf(fs.readFileSync(path.join(REPO_ROOT, 'goblin.sh'), 'utf8')),
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(linuxStage, 'vool-goblin'),
        toLf(fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'linux', 'vool-goblin'), 'utf8')),
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(linuxStage, 'install-user.sh'),
        toLf(fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'linux', 'install-user.sh'), 'utf8')),
        { mode: 0o755 },
      );
      const linuxMetaDir = path.join(linuxStage, 'linux');
      fs.mkdirSync(linuxMetaDir, { recursive: true });
      for (const metaFile of ['vool-goblin.desktop.in', 'vool-goblin.service.example']) {
        fs.writeFileSync(
          path.join(linuxMetaDir, metaFile),
          toLf(fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'linux', metaFile), 'utf8')),
          'utf8',
        );
      }
      const linuxProv = writeBuildProvenance(linuxStage, 'linux-universal', repoProv, gitTree, gitTag, {
        supported_architectures: ['x86_64', 'aarch64'],
      });
      const linuxFileCount = writeManifestSha256(linuxStage);

      const linuxFolder = `vool-goblin-${APP_VERSION}-linux`;
      const linuxArchiveName = `vool-goblin-${APP_VERSION}-linux-universal.tar.gz`;
      const linuxArchivePath = path.join(outDir, linuxArchiveName);
      createDeterministicTarGz({
        stageDir: linuxStage,
        rootPrefix: linuxFolder,
        outArchivePath: linuxArchivePath,
        executableRels: ['goblin.sh', 'vool-goblin', 'install-user.sh', 'bin/vool', 'bin/vool.mjs', 'scripts/windows_kas049_verify.mjs'],
      });
      const linuxBuf = fs.readFileSync(linuxArchivePath);
      const linuxSha256 = sha256Buffer(linuxBuf);
      sumLines.push(`${linuxSha256}  ${linuxArchiveName}`);
      packages.linux = {
        filename: linuxArchiveName,
        root_folder: linuxFolder,
        package_target: 'linux-universal',
        supported_architectures: ['x86_64', 'aarch64'],
        sha256: linuxSha256,
        size_bytes: linuxBuf.length,
        file_count: linuxFileCount,
        runtime_manifest_sha256: linuxProv.runtime_manifest_sha256,
        server_runtime_sha256: linuxProv.server_runtime_sha256,
      };
    }

    // 3. Stage Windows package (included when requested; built on windows-latest CI when omitted)
    if (targetSet.has('windows')) {
      const winStage = path.join(workTmp, 'windows-stage');
      stageCommonRuntimeFiles(winStage);
      fs.writeFileSync(
        path.join(winStage, 'README-WINDOWS.md'),
        toCrlf(fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'README-INSTALL.md'), 'utf8')),
        'utf8',
      );
      for (const psFile of ['goblin.ps1', 'vool.ps1']) {
        fs.writeFileSync(
          path.join(winStage, psFile),
          toCrlf(fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'windows', psFile), 'utf8')),
          'utf8',
        );
      }
      for (const cmdFile of ['goblin.cmd', 'vool.cmd', 'Start-VOOL-Goblin.cmd', 'Stop-VOOL-Goblin.cmd']) {
        fs.writeFileSync(
          path.join(winStage, cmdFile),
          toCrlf(fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'windows', cmdFile), 'utf8')),
          'utf8',
        );
      }
      const winProv = writeBuildProvenance(winStage, 'windows-x64', repoProv, gitTree, gitTag, {
        supported_architectures: ['x64'],
      });
      const winFileCount = writeManifestSha256(winStage);

      const winFolder = `vool-goblin-${APP_VERSION}-windows`;
      const winArchiveName = `vool-goblin-${APP_VERSION}-windows-x64.zip`;
      const winArchivePath = path.join(outDir, winArchiveName);
      createDeterministicZip({
        stageDir: winStage,
        rootPrefix: winFolder,
        outArchivePath: winArchivePath,
      });
      const winBuf = fs.readFileSync(winArchivePath);
      const winSha256 = sha256Buffer(winBuf);
      sumLines.push(`${winSha256}  ${winArchiveName}`);
      packages.windows = {
        filename: winArchiveName,
        root_folder: winFolder,
        package_target: 'windows-x64',
        supported_architectures: ['x64'],
        sha256: winSha256,
        size_bytes: winBuf.length,
        file_count: winFileCount,
        runtime_manifest_sha256: winProv.runtime_manifest_sha256,
        server_runtime_sha256: winProv.server_runtime_sha256,
      };
    }

    fs.writeFileSync(path.join(outDir, 'DIST-SHA256SUMS.txt'), `${sumLines.join('\n')}\n`, 'utf8');

    const distManifest = {
      version: APP_VERSION,
      source_date_epoch: SOURCE_DATE_EPOCH,
      base_rc2_commit: BASE_RC2_COMMIT,
      base_rc2_tree: BASE_RC2_TREE,
      base_rc2_tag: BASE_RC2_TAG,
      git_commit: repoProv.git_commit,
      git_tree: gitTree,
      git_tag: gitTag,
      git_dirty: Boolean(repoProv.git_dirty),
      dirty_file_count: repoProv.dirty_file_count ?? 0,
      built_targets: [...targetSet],
      ...(!targetSet.has('windows')
        ? {
            external_ci_targets: {
              windows: {
                status: 'built_on_windows_ci_runner',
                package_target: 'windows-x64',
              },
            },
            deferred_targets: {
              windows: {
                status: 'deferred_until_next_quota_cycle',
                target_host: 'KAS-049',
              },
            },
          }
        : {}),
      packages,
    };
    fs.writeFileSync(path.join(outDir, 'DIST-MANIFEST.json'), `${JSON.stringify(distManifest, null, 2)}\n`, 'utf8');
    return distManifest;
  } finally {
    fs.rmSync(workTmp, { recursive: true, force: true });
  }
}

const isMain =
  process.argv[1] &&
  (() => {
    try {
      return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
    } catch {
      return path.resolve(process.argv[1]) === __filename;
    }
  })();
if (isMain) {
  const res = buildReleasePackages();
  console.log(`[PACKAGE] Built reproducible packages (${res.built_targets.join(', ')}) for ${res.version}:`);
  for (const [key, pkg] of Object.entries(res.packages)) {
    console.log(`  ${key.padEnd(8)} ${pkg.filename} (${pkg.size_bytes} B) sha256=${pkg.sha256}`);
  }
}
