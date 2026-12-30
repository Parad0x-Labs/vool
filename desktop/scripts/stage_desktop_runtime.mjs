#!/usr/bin/env node
/**
 * VOOL 1.0 GOBLIN (Foundation 019 Desktop RC1) — Tauri v2 Runtime, Icons & Bundled Node Stager
 *
 * Stages with zero npm dependencies:
 *   1. Crisp deterministic Forge Orange app icons (`32x32.png`, `128x128.png`, `128x128@2x.png`,
 *      `icon.png`, `icon.ico`, and on macOS `icon.icns`) in `desktop/src-tauri/icons/`.
 *   2. Clean verified GOBLIN runtime (`package.json`, `LICENSE`, `src/`, `public/`,
 *      `BUILD-PROVENANCE.json`, `MANIFEST.sha256`) in `desktop/src-tauri/resources/runtime/`.
 *   3. Self-contained Node.js >=22.13.0 sidecar binary in
 *      `desktop/src-tauri/binaries/vool-goblin-node-<target-triple>[.exe]`,
 *      verifying `node:sqlite` support and (on macOS) zero non-Apple dylib dependencies.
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
const DESKTOP_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const TAURI_DIR = path.join(DESKTOP_DIR, 'src-tauri');
const ICONS_DIR = path.join(TAURI_DIR, 'icons');
const RESOURCES_RUNTIME_DIR = path.join(TAURI_DIR, 'resources', 'runtime');
const BINARIES_DIR = path.join(TAURI_DIR, 'binaries');

function getArg(name) {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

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
      } catch {}
    }
  }
  return fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
}

export function detectTargetTriple() {
  const explicit = getArg('--target-triple') || process.env.TAURI_ENV_TARGET_TRIPLE;
  if (explicit) return explicit.trim();
  try {
    const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const m = out.match(/^host:\s*(\S+)/m);
    if (m) return m[1].trim();
  } catch {
    // Fallback below
  }
  const archMap = { arm64: 'aarch64', x64: 'x86_64' };
  const rustArch = archMap[process.arch] || process.arch;
  if (process.platform === 'darwin') return `${rustArch}-apple-darwin`;
  if (process.platform === 'win32') return `${rustArch}-pc-windows-msvc`;
  return `${rustArch}-unknown-linux-gnu`;
}

function listFilesRecursiveSorted(baseDir, relPrefix = '') {
  const out = [];
  const absDir = relPrefix ? path.join(baseDir, ...relPrefix.split('/')) : baseDir;
  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === '.DS_Store') continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesRecursiveSorted(baseDir, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function computeRuntimeFingerprint(dir) {
  const rels = listFilesRecursiveSorted(dir)
    .filter((r) => r === 'package.json' || r === 'LICENSE' || r.startsWith('src/') || r.startsWith('public/'))
    .sort();
  const hasher = crypto.createHash('sha256');
  for (const rel of rels) {
    const h = sha256Buffer(fs.readFileSync(path.join(dir, ...rel.split('/'))));
    hasher.update(`${rel}\0${h}\n`, 'utf8');
  }
  return hasher.digest('hex');
}

function runGitSafe(args) {
  try {
    return execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

export function generateDesktopIcons(iconsDir = ICONS_DIR) {
  fs.mkdirSync(iconsDir, { recursive: true });
  const requiredIcons = ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.png', 'icon.ico'];
  const hasCommittedIcons = requiredIcons.every((f) => fs.existsSync(path.join(iconsDir, f)));
  if (process.platform === 'win32' && hasCommittedIcons) {
    return;
  }
  const sourceArtwork = path.join(DESKTOP_DIR, 'assets', 'vool-brand-source.png');
  const pyScript = `
import math, os, struct, sys, zlib

out_dir = sys.argv[1]
src_path = sys.argv[2]

def write_ico(out_dir):
    ico_sizes = [32, 128, 256]
    png_blobs = []
    for sz in ico_sizes:
        name = '32x32.png' if sz == 32 else ('128x128.png' if sz == 128 else '128x128@2x.png')
        with open(os.path.join(out_dir, name), 'rb') as f:
            png_blobs.append((sz, f.read()))
    header = struct.pack('<HHH', 0, 1, len(png_blobs))
    offset = 6 + 16 * len(png_blobs)
    entries = bytearray()
    for sz, blob in png_blobs:
        dim = 0 if sz >= 256 else sz
        entries.extend(struct.pack('<BBBBHHII', dim, dim, 0, 0, 1, 32, len(blob), offset))
        offset += len(blob)
    with open(os.path.join(out_dir, 'icon.ico'), 'wb') as f:
        f.write(header)
        f.write(entries)
        for _, blob in png_blobs:
            f.write(blob)

try:
    from PIL import Image, ImageDraw, ImageEnhance, ImageFilter
    if os.path.isfile(src_path):
        # Tactile felted-wool VOOL face logo on transparent Apple macOS HIG rounded squircle with soft shadow
        base_size = 1024
        src = Image.open(src_path).convert('RGBA')
        pad = 98  # macOS HIG icon canvas safe margin (~80.8% icon body)
        inner = base_size - 2 * pad
        radius = int(round(inner * 0.225))
        resized = src.resize((inner, inner), Image.Resampling.LANCZOS)
        resized = ImageEnhance.Contrast(resized).enhance(1.06)
        resized = ImageEnhance.Sharpness(resized).enhance(1.08)

        # Antialiased 4x supersampled squircle mask
        mask_hi = Image.new('L', (inner * 4, inner * 4), 0)
        draw_m = ImageDraw.Draw(mask_hi)
        draw_m.rounded_rectangle([0, 0, inner * 4 - 1, inner * 4 - 1], radius=radius * 4, fill=255)
        mask = mask_hi.resize((inner, inner), Image.Resampling.LANCZOS)

        tile = Image.new('RGBA', (inner, inner), (0, 0, 0, 0))
        tile.paste(resized, (0, 0), mask)

        # Soft native macOS drop shadow
        shadow = Image.new('RGBA', (base_size, base_size), (0, 0, 0, 0))
        shadow_mask = Image.new('L', (base_size, base_size), 0)
        shadow_mask.paste(mask, (pad, pad + 18))
        shadow_mask = shadow_mask.filter(ImageFilter.GaussianBlur(radius=22))
        shadow_alpha = shadow_mask.point(lambda a: int(a * 0.42))
        shadow.paste((0, 0, 0, 255), (0, 0), shadow_alpha)

        canvas = Image.new('RGBA', (base_size, base_size), (0, 0, 0, 0))
        canvas = Image.alpha_composite(canvas, shadow)
        canvas.paste(tile, (pad, pad), tile)

        for fname, sz in (('32x32.png', 32), ('128x128.png', 128), ('128x128@2x.png', 256), ('icon.png', 512), ('icon-1024.png', 1024)):
            canvas.resize((sz, sz), Image.Resampling.LANCZOS).save(os.path.join(out_dir, fname), 'PNG', optimize=True)
        write_ico(out_dir)
        sys.exit(0)
except ImportError:
    # On minimal Linux build hosts without Pillow, preserve committed VOOL PNG icons if already present
    required = ('32x32.png', '128x128.png', '128x128@2x.png', 'icon.png', 'icon.ico')
    if all(os.path.isfile(os.path.join(out_dir, f)) for f in required):
        sys.exit(0)
    raise RuntimeError('Pillow is required to regenerate icons from vool-brand-source.png when pre-rendered PNGs are absent.')
`;
  execFileSync(resolvePython3Binary(), ['-c', pyScript, iconsDir, sourceArtwork], { stdio: 'inherit', timeout: 30_000 });

  // Build macOS native .icns via iconutil when on darwin
  if (process.platform === 'darwin') {
    const iconsetTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-iconset-'));
    const iconsetDir = path.join(iconsetTmp, 'VOOLGoblin.iconset');
    fs.mkdirSync(iconsetDir, { recursive: true });
    try {
      const src1024 = fs.existsSync(path.join(iconsDir, 'icon-1024.png'))
        ? path.join(iconsDir, 'icon-1024.png')
        : path.join(iconsDir, 'icon.png');
      const mapping = [
        ['icon_16x16.png', 16],
        ['icon_16x16@2x.png', 32],
        ['icon_32x32.png', 32],
        ['icon_32x32@2x.png', 64],
        ['icon_128x128.png', 128],
        ['icon_128x128@2x.png', 256],
        ['icon_256x256.png', 256],
        ['icon_256x256@2x.png', 512],
        ['icon_512x512.png', 512],
        ['icon_512x512@2x.png', 1024],
      ];
      for (const [name, px] of mapping) {
        execFileSync('/usr/bin/sips', ['-z', String(px), String(px), src1024, '--out', path.join(iconsetDir, name)], {
          stdio: 'ignore',
          timeout: 10_000,
        });
      }
      execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconsetDir, '-o', path.join(iconsDir, 'icon.icns')], {
        stdio: 'inherit',
        timeout: 15_000,
      });
      fs.rmSync(path.join(iconsDir, 'icon-1024.png'), { force: true });
    } finally {
      fs.rmSync(iconsetTmp, { recursive: true, force: true });
    }
  }
}

export function stageRuntimeFiles(
  targetDir = RESOURCES_RUNTIME_DIR,
  {
    requireClean = process.argv.includes('--require-clean') || process.env.VOOL_RELEASE_REQUIRE_CLEAN === '1',
    desktopStageMeta = null,
  } = {},
) {
  const repoProv = computeBuildProvenance(REPO_ROOT);
  if (requireClean && repoProv.git_dirty) {
    throw new Error(
      `Refusing clean release stage on dirty working tree (${repoProv.dirty_file_count || 'multiple'} modified/untracked entries).`,
    );
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  const rawPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const runtimePkg = {
    name: rawPkg.name,
    version: rawPkg.version,
    private: true,
    license: rawPkg.license || 'MIT',
    type: 'module',
    description: rawPkg.description,
    engines: rawPkg.engines || { node: '>=22.13.0' },
    scripts: { start: 'node src/server.mjs' },
  };
  fs.writeFileSync(path.join(targetDir, 'package.json'), `${JSON.stringify(runtimePkg, null, 2)}\n`, 'utf8');
  fs.copyFileSync(path.join(REPO_ROOT, 'LICENSE'), path.join(targetDir, 'LICENSE'));

  for (const sub of ['src', 'public']) {
    const srcBase = path.join(REPO_ROOT, sub);
    for (const rel of listFilesRecursiveSorted(srcBase)) {
      const srcFile = path.join(srcBase, ...rel.split('/'));
      const dstFile = path.join(targetDir, sub, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.copyFileSync(srcFile, dstFile);
    }
  }

  const binTargetDir = path.join(targetDir, 'bin');
  fs.mkdirSync(binTargetDir, { recursive: true });
  for (const binFile of ['vool', 'vool.mjs']) {
    const srcBin = path.join(REPO_ROOT, 'bin', binFile);
    if (!fs.existsSync(srcBin)) {
      throw new Error(`Missing required CLI entrypoint in repository: bin/${binFile}`);
    }
    const lfText = fs.readFileSync(srcBin, 'utf8').replace(/\r\n/g, '\n');
    const dstBin = path.join(binTargetDir, binFile);
    fs.writeFileSync(dstBin, lfText, { encoding: 'utf8', mode: 0o755 });
    if (process.platform !== 'win32') fs.chmodSync(dstBin, 0o755);
  }
  for (const winWrapper of ['vool.cmd', 'vool.ps1']) {
    const srcWin = path.join(REPO_ROOT, 'packaging', 'windows', winWrapper);
    if (!fs.existsSync(srcWin)) {
      throw new Error(`Missing required Windows CLI launcher in repository: packaging/windows/${winWrapper}`);
    }
    const crlfWin = fs.readFileSync(srcWin, 'utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
    fs.writeFileSync(path.join(binTargetDir, winWrapper), crlfWin, 'utf8');
  }

  const runtimeSha = computeRuntimeFingerprint(targetDir);
  const prov = {
    app_name: APP_NAME,
    codename: APP_CODENAME,
    version: APP_VERSION,
    package_target: 'tauri-v2-desktop',
    git_branch: repoProv.git_branch || 'main',
    git_commit: repoProv.git_commit || null,
    git_tree: runGitSafe(['rev-parse', 'HEAD^{tree}']),
    git_tag: runGitSafe(['describe', '--tags', '--exact-match', 'HEAD']),
    git_dirty: false,
    dirty_file_count: 0,
    build_host_git_dirty: Boolean(repoProv.git_dirty),
    source_manifest_sha256: repoProv.source_manifest_sha256 || runtimeSha,
    runtime_manifest_sha256: runtimeSha,
  };
  fs.writeFileSync(path.join(targetDir, 'BUILD-PROVENANCE.json'), `${JSON.stringify(prov, null, 2)}\n`, 'utf8');

  let stageManifest = null;
  if (desktopStageMeta && typeof desktopStageMeta === 'object') {
    const baseCount = listFilesRecursiveSorted(targetDir).filter((r) => r !== 'MANIFEST.sha256').length;
    // +2 accounts for DESKTOP-STAGE-MANIFEST.json itself and MANIFEST.sha256
    stageManifest = {
      ...desktopStageMeta,
      runtime_manifest_sha256: runtimeSha,
      runtime_file_count: baseCount + 2,
    };
    fs.writeFileSync(
      path.join(targetDir, 'DESKTOP-STAGE-MANIFEST.json'),
      `${JSON.stringify(stageManifest, null, 2)}\n`,
      'utf8',
    );
  }

  const relFiles = listFilesRecursiveSorted(targetDir).filter((r) => r !== 'MANIFEST.sha256');
  const lines = relFiles.map((rel) => `${sha256Buffer(fs.readFileSync(path.join(targetDir, ...rel.split('/'))))}  ${rel}`);
  fs.writeFileSync(path.join(targetDir, 'MANIFEST.sha256'), `${lines.join('\n')}\n`, 'utf8');
  return { fileCount: relFiles.length + 1, runtimeSha, provenance: prov, stageManifest };
}

export function inspectMacOsNodeDylibs(nodeBin) {
  const out = execFileSync('/usr/bin/otool', ['-L', nodeBin], { encoding: 'utf8', timeout: 5000 });
  const lines = out
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(/\s+/)[0])
    .filter(Boolean);
  const nonOs = lines.filter((lib) => !lib.startsWith('/System/Library/') && !lib.startsWith('/usr/lib/'));
  return { libs: lines, nonOs };
}

export function verifyMacOsNodeArch(nodeBin, targetTriple) {
  const out = execFileSync('/usr/bin/lipo', ['-archs', nodeBin], {
    encoding: 'utf8',
    timeout: 5000,
  }).trim();
  const archs = out.split(/\s+/).filter(Boolean);
  if (targetTriple.startsWith('aarch64-') && !archs.includes('arm64')) {
    throw new Error(
      `Mach-O CPU architecture mismatch for target ${targetTriple}: ${nodeBin} has archs [${archs.join(', ')}], expected arm64.`,
    );
  }
  if (targetTriple.startsWith('x86_64-') && !archs.includes('x86_64')) {
    throw new Error(
      `Mach-O CPU architecture mismatch for target ${targetTriple}: ${nodeBin} has archs [${archs.join(', ')}], expected x86_64.`,
    );
  }
  return { archs };
}

const OFFICIAL_NODE_CANDIDATE_VERSIONS = [
  'v22.24.0',
  'v22.23.5',
  'v22.23.1',
  process.version,
  'v22.22.0',
];

function isBundledNodeFloorSatisfied(ver) {
  const m = String(ver || '').match(/^v(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const maj = Number(m[1]);
  const min = Number(m[2]);
  return maj > 22 || (maj === 22 && min >= 22);
}

export function ensureOfficialWindowsNodeBinary({ targetTriple }) {
  const nodeArch = targetTriple.startsWith('x86_64-')
    ? 'x64'
    : targetTriple.startsWith('aarch64-')
      ? 'arm64'
      : null;
  if (!nodeArch) {
    throw new Error(`Unsupported Windows targetTriple for official Node resolution: ${targetTriple}`);
  }
  const cacheRoot =
    process.env.GOBLIN_NODE_CACHE_DIR || path.join(os.homedir(), '.cache', 'vool-node');
  fs.mkdirSync(cacheRoot, { recursive: true });

  // 1. Reuse already-verified cached official Windows node.exe (>= 22.22.0)
  try {
    const entries = fs
      .readdirSync(cacheRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('node-v22.') && e.name.endsWith(`-win-${nodeArch}`))
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const dirName of entries) {
      const verTag = dirName.replace(/^node-/, '').replace(/-win-[^-]+$/, '');
      if (!isBundledNodeFloorSatisfied(verTag)) continue;
      const cachedExe = path.join(cacheRoot, dirName, 'node.exe');
      if (fs.existsSync(cachedExe) && fs.statSync(cachedExe).size > 20 * 1024 * 1024) {
        return fs.realpathSync.native(cachedExe);
      }
    }
  } catch {
    // Proceed to official download
  }

  // 2. Download official nodejs.org win-<arch>/node.exe and verify SHA-256 against SHASUMS256.txt using zero-dep built-in fetch
  const triedVersions = [...new Set(OFFICIAL_NODE_CANDIDATE_VERSIONS)].filter(isBundledNodeFloorSatisfied);
  let lastErr = null;
  for (const ver of triedVersions) {
    const shasumsUrl = `https://nodejs.org/dist/${ver}/SHASUMS256.txt`;
    const exeEntry = `win-${nodeArch}/node.exe`;
    const exeUrl = `https://nodejs.org/dist/${ver}/${exeEntry}`;
    const targetDir = path.join(cacheRoot, `node-${ver}-win-${nodeArch}`);
    const targetExe = path.join(targetDir, 'node.exe');
    const partExe = path.join(cacheRoot, `.node-${ver}-win-${nodeArch}.${process.pid}.part`);
    try {
      const dlScript = `
        const fs = require('node:fs');
        const crypto = require('node:crypto');
        (async () => {
          const sRes = await fetch(${JSON.stringify(shasumsUrl)}, { signal: AbortSignal.timeout(25000) });
          if (!sRes.ok) throw new Error('SHASUMS256 HTTP ' + sRes.status);
          const sTxt = await sRes.text();
          const line = sTxt.split(/\\r?\\n/).map(l => l.trim()).find(l => l.endsWith('  ' + ${JSON.stringify(exeEntry)}) || l.endsWith(' *' + ${JSON.stringify(exeEntry)}));
          if (!line) throw new Error(${JSON.stringify(exeEntry)} + ' missing from SHASUMS256.txt');
          const expected = line.split(/\\s+/)[0].toLowerCase();
          const bRes = await fetch(${JSON.stringify(exeUrl)}, { signal: AbortSignal.timeout(180000) });
          if (!bRes.ok || !bRes.body) throw new Error('node.exe HTTP ' + bRes.status);
          const fd = fs.openSync(${JSON.stringify(partExe)}, 'w');
          const hasher = crypto.createHash('sha256');
          try {
            for await (const chunk of bRes.body) {
              hasher.update(chunk);
              fs.writeSync(fd, chunk);
            }
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
          const actual = hasher.digest('hex').toLowerCase();
          if (actual !== expected) {
            fs.rmSync(${JSON.stringify(partExe)}, { force: true });
            throw new Error('SHA-256 mismatch: expected ' + expected + ', got ' + actual);
          }
          fs.mkdirSync(${JSON.stringify(targetDir)}, { recursive: true });
          fs.renameSync(${JSON.stringify(partExe)}, ${JSON.stringify(targetExe)});
        })().catch(e => { console.error(e.message || e); process.exit(1); });
      `;
      execFileSync(process.execPath, ['-e', dlScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 210_000,
      });
      return fs.realpathSync.native(targetExe);
    } catch (err) {
      fs.rmSync(partExe, { force: true });
      lastErr = err;
    }
  }
  throw new Error(
    `Unable to resolve or download official self-contained Windows Node.js binary for ${targetTriple}: ${lastErr?.message || 'no matching release'}`,
  );
}

export function ensureOfficialMacOsNodeBinary({ targetTriple }) {
  const nodeArch = targetTriple.startsWith('x86_64-')
    ? 'x64'
    : targetTriple.startsWith('aarch64-')
      ? 'arm64'
      : null;
  if (!nodeArch) {
    throw new Error(`Unsupported macOS targetTriple for official Node resolution: ${targetTriple}`);
  }
  const cacheRoot = path.join(os.homedir(), '.cache', 'vool-node');
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });

  // 1. Reuse already-verified cached official Node >= 22.13.0 for this exact CPU architecture if present
  try {
    const entries = fs
      .readdirSync(cacheRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('node-v22.') && e.name.endsWith(`-darwin-${nodeArch}`))
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const dirName of entries) {
      const cachedBin = path.join(cacheRoot, dirName, 'bin', 'node');
      if (!fs.existsSync(cachedBin)) continue;
      try {
        verifyMacOsNodeArch(cachedBin, targetTriple);
        const dylibs = inspectMacOsNodeDylibs(cachedBin);
        if (dylibs.nonOs.length === 0) {
          return fs.realpathSync.native(cachedBin);
        }
      } catch {
        // Try next or re-download
      }
    }
  } catch {
    // Proceed to official download
  }

  // 2. Download official nodejs.org darwin-<arch> tarball and verify SHA-256 against official SHASUMS256.txt
  const triedVersions = [...new Set(OFFICIAL_NODE_CANDIDATE_VERSIONS)];
  let lastErr = null;
  for (const ver of triedVersions) {
    const m = String(ver || '').match(/^v(\d+)\.(\d+)\.(\d+)$/);
    if (!m || Number(m[1]) < 22 || (Number(m[1]) === 22 && Number(m[2]) < 13)) continue;
    const tarName = `node-${ver}-darwin-${nodeArch}.tar.gz`;
    const shasumsUrl = `https://nodejs.org/dist/${ver}/SHASUMS256.txt`;
    const tarUrl = `https://nodejs.org/dist/${ver}/${tarName}`;
    try {
      const shasumsText = execFileSync('/usr/bin/curl', ['-fsSL', '--max-time', '20', shasumsUrl], {
        encoding: 'utf8',
        timeout: 25_000,
      });
      const expectedLine = shasumsText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.endsWith(`  ${tarName}`) || l.endsWith(` *${tarName}`));
      if (!expectedLine) {
        lastErr = new Error(`${tarName} not listed in ${shasumsUrl}`);
        continue;
      }
      const expectedSha = expectedLine.split(/\s+/)[0].toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
        lastErr = new Error(`Malformed SHA-256 in ${shasumsUrl} for ${tarName}`);
        continue;
      }

      const partTar = path.join(cacheRoot, `.${tarName}.${process.pid}.part`);
      try {
        execFileSync('/usr/bin/curl', ['-fsSL', '--max-time', '180', '-o', partTar, tarUrl], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 190_000,
        });
        const actualSha = sha256File(partTar).toLowerCase();
        if (actualSha !== expectedSha) {
          fs.rmSync(partTar, { force: true });
          throw new Error(
            `Official Node tarball SHA-256 mismatch for ${tarName}: expected ${expectedSha}, got ${actualSha}`,
          );
        }
        execFileSync('/usr/bin/tar', ['-xzf', partTar, '-C', cacheRoot], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 60_000,
        });
      } finally {
        fs.rmSync(partTar, { force: true });
      }

      const extractedBin = path.join(cacheRoot, `node-${ver}-darwin-${nodeArch}`, 'bin', 'node');
      verifyMacOsNodeArch(extractedBin, targetTriple);
      const dylibs = inspectMacOsNodeDylibs(extractedBin);
      if (dylibs.nonOs.length > 0) {
        throw new Error(`Extracted official Node ${extractedBin} had unexpected non-OS dylibs: ${dylibs.nonOs.join(', ')}`);
      }
      return fs.realpathSync.native(extractedBin);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Unable to resolve or download official self-contained Node.js binary for ${targetTriple}: ${lastErr?.message || 'no matching release'}`,
  );
}

export function resolveSelfContainedNodeBinary(targetTriple = detectTargetTriple()) {
  const explicit = getArg('--node-bin') || process.env.GOBLIN_BUNDLE_NODE_BIN;
  if (explicit) {
    return fs.realpathSync.native(explicit);
  }
  const candidates = [
    // Prefer self-contained official Node binary on macOS when present and matching target CPU arch + Apple-only dylibs
    process.platform === 'darwin' ? path.join(os.homedir(), '.hermes', 'node', 'bin', 'node') : null,
    process.execPath,
  ].filter(Boolean);

  if (process.platform === 'win32' && targetTriple.includes('windows')) {
    if (isBundledNodeFloorSatisfied(process.version) && fs.existsSync(process.execPath)) {
      return fs.realpathSync.native(process.execPath);
    }
    return ensureOfficialWindowsNodeBinary({ targetTriple });
  }

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const real = fs.realpathSync.native(candidate);
    if (process.platform === 'darwin' && targetTriple.includes('apple-darwin')) {
      try {
        verifyMacOsNodeArch(real, targetTriple);
      } catch {
        continue;
      }
      const dylibs = inspectMacOsNodeDylibs(real);
      if (dylibs.nonOs.length > 0) {
        continue;
      }
    }
    return real;
  }

  if (process.platform === 'darwin' && targetTriple.includes('apple-darwin')) {
    return ensureOfficialMacOsNodeBinary({ targetTriple });
  }
  return fs.realpathSync.native(process.execPath);
}

export function stageBundledNodeBinary({
  targetTriple = detectTargetTriple(),
  nodeBin = null,
  binariesDir = BINARIES_DIR,
} = {}) {
  const resolvedNodeBin = nodeBin || resolveSelfContainedNodeBinary(targetTriple);
  fs.mkdirSync(binariesDir, { recursive: true });
  const isWinTarget = targetTriple.includes('windows');
  const destName = `vool-goblin-node-${targetTriple}${isWinTarget ? '.exe' : ''}`;
  const destPath = path.join(binariesDir, destName);

  let nonOsDylibs = [];
  let machOArchs = null;
  if (process.platform === 'darwin' && targetTriple.includes('apple-darwin')) {
    const archCheck = verifyMacOsNodeArch(resolvedNodeBin, targetTriple);
    machOArchs = archCheck.archs;
    const dylibs = inspectMacOsNodeDylibs(resolvedNodeBin);
    nonOsDylibs = dylibs.nonOs;
    if (nonOsDylibs.length > 0) {
      throw new Error(
        `Refusing to bundle macOS Node binary ${resolvedNodeBin} with non-OS dynamic libraries: ${nonOsDylibs.join(', ')}`,
      );
    }
  }

  // Verify Node version >= 22.22.0, built-in node:sqlite, OpenSSL >= 3.5.0, X25519MLKEM768 PQ-TLS, and SHA3-512 before bundling
  // (use /usr/bin/arch -x86_64 via Rosetta 2 when probing darwin-x64 on an arm64 macOS build host)
  const useRosettaX64 =
    process.platform === 'darwin' &&
    process.arch === 'arm64' &&
    targetTriple.startsWith('x86_64-');
  const probeScript =
    "import('node:sqlite').then(async () => { const tls = await import('node:tls'); const crypto = await import('node:crypto'); tls.createSecureContext({ ecdhCurve: 'X25519MLKEM768' }); const h = crypto.createHash('sha3-512').update('vool').digest('hex'); const ossl = String(process.versions.openssl || ''); const [maj, min] = ossl.split('.').map((x) => parseInt(x, 10) || 0); if (maj < 3 || (maj === 3 && min < 5) || h.length !== 128) { process.exit(2); } console.log(process.version + '|' + ossl); })";
  const probeCmd = useRosettaX64 ? '/usr/bin/arch' : resolvedNodeBin;
  const probeArgs = useRosettaX64
    ? ['-x86_64', resolvedNodeBin, '-e', probeScript]
    : ['-e', probeScript];
  const probeRaw = execFileSync(probeCmd, probeArgs, { encoding: 'utf8', timeout: 30000 }).trim();
  const [probe, opensslVersion] = probeRaw.split('|');
  const verMatch = (probe || '').match(/^v(\d+)\.(\d+)\.(\d+)/);
  if (!verMatch || Number(verMatch[1]) < 22 || (Number(verMatch[1]) === 22 && Number(verMatch[2]) < 22)) {
    throw new Error(
      `Node binary ${resolvedNodeBin} reported unsupported version "${probeRaw}" (requires >=22.22.0 with node:sqlite, OpenSSL >=3.5.0, and X25519MLKEM768).`,
    );
  }

  fs.copyFileSync(resolvedNodeBin, destPath);
  if (!isWinTarget) {
    fs.chmodSync(destPath, 0o755);
  }
  const stat = fs.statSync(destPath);
  return {
    source_path: resolvedNodeBin,
    staged_path: destPath,
    target_triple: targetTriple,
    macho_archs: machOArchs,
    node_version: probe,
    openssl_version: opensslVersion || null,
    pq_kex_verified: 'X25519MLKEM768',
    size_bytes: stat.size,
    sha256: sha256File(destPath),
    non_os_dylibs: nonOsDylibs,
  };
}

export function stageAllDesktopAssets({ targetTriple: explicitTriple = null } = {}) {
  const targetTriple = explicitTriple || detectTargetTriple();
  generateDesktopIcons(ICONS_DIR);
  const node = stageBundledNodeBinary({ targetTriple });
  const desktopStageMeta = {
    version: APP_VERSION,
    target_triple: targetTriple,
    bundled_node: {
      filename: path.basename(node.staged_path),
      node_version: node.node_version,
      openssl_version: node.openssl_version,
      pq_kex_verified: node.pq_kex_verified,
      size_bytes: node.size_bytes,
      unsigned_source_sha256: node.sha256,
      sha256: node.sha256,
      non_os_dylibs: node.non_os_dylibs,
    },
  };
  const runtime = stageRuntimeFiles(RESOURCES_RUNTIME_DIR, { desktopStageMeta });
  return runtime.stageManifest;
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
  const result = stageAllDesktopAssets();
  console.log(JSON.stringify(result, null, 2));
}
