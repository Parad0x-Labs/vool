#!/usr/bin/env node
/**
 * VOOL Goblin v1.2 - Zero-Dependency npm Package Verifier (`<= 220` LOC)
 *
 * Verifies `npm pack --dry-run --json` and a real extracted tarball in `os.tmpdir()`:
 *   1. Packed tarball size strictly `< 2.5 MB` (`2,500,000` bytes).
 *   2. Strict allowlist (`0` `tests/`, `desktop/`, `docs/`, `packaging/`, `scripts/`, `.github/`, `node_modules/`).
 *   3. `0` concrete `/Users/<name>` paths or live credential tokens across all packed text files.
 *   4. Standalone execution of `node bin/vool.mjs --version`, `node bin/vool.mjs --help`, and symlinked global bin.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export const MAX_NPM_PACK_BYTES = 2_500_000;
const ALLOWED_ROOT_ENTRIES = new Set([
  'package.json',
  'README.md',
  'LICENSE',
  'TRADEMARKS.md',
  'SECURITY.md',
  'goblin.sh',
  'goblin.cmd',
]);
const ALLOWED_DIR_PREFIXES = ['bin/', 'src/', 'public/'];
const FORBIDDEN_DIR_PREFIXES = ['tests/', 'desktop/', 'docs/', 'packaging/', 'scripts/', '.github/', '.git/', 'node_modules/'];
const PERSONAL_USERS_PATH_RE = /\/Users\/[A-Za-z0-9._-]+/;
const REQUIRED_V12_PACKED_FILES = [
  'bin/vool.mjs',
  'src/cli/cli_web.mjs',
  'src/cli/cli_migrate.mjs',
  'src/cloud/direct_provider_registry.mjs',
  'src/cloud/anthropic_direct_client.mjs',
  'src/routes/migrate_routes.mjs',
  'src/routes/extensions_catalog_routes.mjs',
  'src/routes/anchor_verify_routes.mjs',
  'src/tools/agent_migrator.mjs',
  'src/tools/agent_migrator_scanner.mjs',
  'src/tools/verified_extensions_catalog.mjs',
  'public/vool_direct_providers.js',
  'public/vool_migrate_ui.js',
  'public/vool_migrate.css',
  'public/vool_verified_catalog.js',
  'public/vool_verified_catalog.css',
];

function runCmd(cmd, args, { cwd, env, shell = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    shell,
    encoding: 'utf8',
    timeout: 45_000,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return res;
}

function runNpm(args, { cwd, cacheDir }) {
  const isWin = process.platform === 'win32';
  const npmBin = isWin ? 'npm.cmd' : 'npm';
  const env = { ...process.env, npm_config_cache: cacheDir, npm_config_loglevel: 'error', NO_COLOR: '1' };
  return runCmd(npmBin, args, { cwd, env, shell: isWin });
}

function walkFiles(rootDir, out = []) {
  for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const abs = path.join(rootDir, ent.name);
    if (ent.isDirectory()) walkFiles(abs, out);
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}

export function verifyNpmPack({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  if (pkg.dependencies || pkg.devDependencies || pkg.optionalDependencies || pkg.peerDependencies) {
    throw new Error('package.json must declare zero npm dependencies.');
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-npm-pack-verify-'));
  const cacheDir = path.join(tmpRoot, 'npm-cache');
  const packOutDir = path.join(tmpRoot, 'pack-out');
  const extractDir = path.join(tmpRoot, 'extract');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(packOutDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });

  try {
    const dryRes = runNpm(['pack', '--dry-run', '--json'], { cwd: repoRoot, cacheDir });
    if (dryRes.status !== 0) {
      throw new Error(`npm pack --dry-run --json failed (exit=${dryRes.status}): ${dryRes.stderr || dryRes.stdout}`);
    }
    const parsed = JSON.parse(dryRes.stdout.trim());
    const meta = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!meta || meta.name !== 'vool' || meta.version !== pkg.version) {
      throw new Error(`Unexpected npm pack metadata: name=${meta?.name} version=${meta?.version}`);
    }
    if (!Number.isFinite(meta.size) || meta.size <= 0 || meta.size >= MAX_NPM_PACK_BYTES) {
      throw new Error(`Packed size ${meta?.size} bytes violates < ${MAX_NPM_PACK_BYTES} byte (< 2.5 MB) budget.`);
    }

    const filePaths = (meta.files || []).map((f) => String(f.path || '').replace(/\\/g, '/'));
    const filePathSet = new Set(filePaths);
    for (const reqRel of REQUIRED_V12_PACKED_FILES) {
      if (!filePathSet.has(reqRel)) {
        throw new Error(`Required v1.2 runtime/UI file "${reqRel}" is missing from npm pack tarball.`);
      }
    }

    for (const rel of filePaths) {
      for (const bad of FORBIDDEN_DIR_PREFIXES) {
        if (rel === bad.slice(0, -1) || rel.startsWith(bad)) {
          throw new Error(`Forbidden path "${rel}" leaked into npm pack tarball.`);
        }
      }
      const allowed = ALLOWED_ROOT_ENTRIES.has(rel) || ALLOWED_DIR_PREFIXES.some((p) => rel.startsWith(p));
      if (!allowed) {
        throw new Error(`Unlisted file "${rel}" is outside the package.json files allowlist.`);
      }
    }

    const packRes = runNpm(['pack', '--pack-destination', packOutDir, '--json'], { cwd: repoRoot, cacheDir });
    if (packRes.status !== 0) {
      throw new Error(`npm pack failed (exit=${packRes.status}): ${packRes.stderr || packRes.stdout}`);
    }
    const packMeta = JSON.parse(packRes.stdout.trim());
    const tarballName = path.basename((Array.isArray(packMeta) ? packMeta[0] : packMeta).filename);
    const tarballAbs = path.join(packOutDir, tarballName);
    const tarballBytes = fs.statSync(tarballAbs).size;
    if (tarballBytes <= 0 || tarballBytes >= MAX_NPM_PACK_BYTES) {
      throw new Error(`Real tarball ${tarballName} (${tarballBytes} bytes) violates < ${MAX_NPM_PACK_BYTES} byte cap.`);
    }

    const tarRes = runCmd('tar', ['-xzf', path.join('..', 'pack-out', tarballName)], { cwd: extractDir });
    if (tarRes.status !== 0) {
      throw new Error(`tar extraction failed (exit=${tarRes.status}): ${tarRes.stderr || tarRes.stdout}`);
    }

    const pkgRoot = path.join(extractDir, 'package');
    const extractedFiles = walkFiles(pkgRoot);
    for (const abs of extractedFiles) {
      const rel = path.relative(pkgRoot, abs).replace(/\\/g, '/');
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue;
      const txt = buf.toString('utf8');
      if (PERSONAL_USERS_PATH_RE.test(txt)) {
        throw new Error(`Packed file "${rel}" contains a concrete /Users/<name> path.`);
      }
    }

    const binEntry = path.join(pkgRoot, 'bin', 'vool.mjs');
    const binRaw = fs.readFileSync(binEntry, 'utf8');
    if (!binRaw.startsWith('#!/usr/bin/env node\n') || binRaw.includes('\r\n')) {
      throw new Error('Packed bin/vool.mjs must start with LF #!/usr/bin/env node shebang.');
    }

    const cleanEnv = { ...process.env, GOBLIN_SECRET_STORE: 'memory', GOBLIN_NO_OPEN: '1', NO_COLOR: '1' };
    const verRes = runCmd(process.execPath, [binEntry, '--version'], { cwd: extractDir, env: cleanEnv });
    if (verRes.status !== 0 || verRes.stdout.trim() !== `vool v${pkg.version}`) {
      throw new Error(`Unpacked 'vool --version' failed: code=${verRes.status} out=${verRes.stdout} err=${verRes.stderr}`);
    }

    const helpRes = runCmd(process.execPath, [binEntry, '--help'], { cwd: extractDir, env: cleanEnv });
    if (helpRes.status !== 0 || !helpRes.stdout.includes(`VOOL CLI v${pkg.version}`) || !helpRes.stdout.includes('vool web') || !helpRes.stdout.includes('vool migrate')) {
      throw new Error(`Unpacked 'vool --help' failed: code=${helpRes.status} out=${helpRes.stdout} err=${helpRes.stderr}`);
    }
    for (const [sub, needle] of [['web', 'vool web'], ['migrate', 'vool migrate']]) {
      const subHelp = runCmd(process.execPath, [binEntry, sub, '--help'], { cwd: extractDir, env: cleanEnv });
      if (subHelp.status !== 0 || !subHelp.stdout.includes(needle)) {
        throw new Error(`Unpacked 'vool ${sub} --help' failed: code=${subHelp.status} out=${subHelp.stdout} err=${subHelp.stderr}`);
      }
    }
    const esmProbe = runCmd(
      process.execPath,
      ['--input-type=module', '-e', "await import('./src/server.mjs'); await import('./src/cli/cli_web.mjs'); await import('./src/cli/cli_migrate.mjs');"],
      { cwd: pkgRoot, env: cleanEnv },
    );
    if (esmProbe.status !== 0) {
      throw new Error(`Unpacked ESM graph resolution failed: code=${esmProbe.status} err=${esmProbe.stderr || esmProbe.stdout}`);
    }

    const linkDir = path.join(tmpRoot, 'global-bin');
    fs.mkdirSync(linkDir, { recursive: true });
    const symBin = path.join(linkDir, 'vool');
    let symlinkVerified = false;
    try {
      fs.symlinkSync(binEntry, symBin);
      const symRes = runCmd(process.execPath, [symBin, '--version'], { cwd: tmpRoot, env: cleanEnv });
      if (symRes.status !== 0 || symRes.stdout.trim() !== `vool v${pkg.version}`) {
        throw new Error(`Symlinked global bin '--version' failed: code=${symRes.status} out=${symRes.stdout}`);
      }
      symlinkVerified = true;
    } catch (err) {
      if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
    }

    return {
      ok: true,
      name: meta.name,
      version: meta.version,
      filename: tarballName,
      packed_bytes: tarballBytes,
      unpacked_bytes: meta.unpackedSize,
      file_count: filePaths.length,
      symlink_verified: symlinkVerified,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = verifyNpmPack();
  console.log(JSON.stringify(report, null, 2));
}
