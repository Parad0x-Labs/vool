#!/usr/bin/env node
/**
 * VOOL Goblin — Tree-Locked Local CI Presubmit Gate (`0` Red CI Pushes)
 *
 * Mirrors `.github/workflows/ci.yml` Jobs 1, 2, 3 & 4b locally and locks the verified
 * Git tree SHA into `.git/.vool_verified_tree`. Wired into `.git/hooks/pre-push`
 * and `scripts/export_public_release.mjs` so if even 1 byte is edited after running
 * tests, `git push` / release export blocks and runs the full CI mirror automatically.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function fail(msg) {
  console.error(`\n❌ [VOOL CI PRESUBMIT BLOCKED] ${msg}\n`);
  process.exit(1);
}

function getCurrentWorktreeSignature() {
  if (!fs.existsSync(path.join(REPO_ROOT, '.git'))) return null;
  const dirty = execFileSync(
    'git',
    ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).trim();
  if (dirty) return null;
  return execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
}

function getStampPath() {
  if (!fs.existsSync(path.join(REPO_ROOT, '.git'))) return null;
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    return path.resolve(REPO_ROOT, gitDir, '.vool_verified_tree');
  } catch {
    return null;
  }
}

function runStaticGate() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  if (pkg.dependencies || pkg.devDependencies || pkg.optionalDependencies || pkg.peerDependencies) {
    fail('package.json must have ZERO npm dependencies');
  }
  if (fs.existsSync(path.join(REPO_ROOT, 'node_modules'))) fail('node_modules directory must not exist');
  if (pkg.license !== 'Apache-2.0') fail(`Expected Apache-2.0 license, got ${pkg.license}`);

  const tauriConf = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'desktop/src-tauri/tauri.conf.json'), 'utf8'));
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'desktop/src-tauri/capabilities/default.json'), 'utf8'));
  const cargoToml = fs.readFileSync(path.join(REPO_ROOT, 'desktop/src-tauri/Cargo.toml'), 'utf8');
  const pkgBlock = cargoToml.match(/\[package\]([\s\S]*?)(?:\n\[|$)/);
  const cargoVer = (pkgBlock && pkgBlock[1].match(/^\s*version\s*=\s*"([^"]+)"/m) || [])[1];
  if (!cargoVer || cargoVer !== tauriConf.version || cargoVer !== pkg.version) {
    fail(`Version parity mismatch: Cargo.toml=${cargoVer} tauri.conf.json=${tauriConf.version} package.json=${pkg.version}`);
  }
  const depBlock = cargoToml.match(/\n\[dependencies\]([\s\S]*?)(?:\n\[|$)/);
  const cargoDeps = (depBlock ? depBlock[1] : '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split('=')[0].trim());
  if (cargoDeps.length > 5) fail(`Cargo direct dependency bloat (${cargoDeps.length}): ${cargoDeps.join(', ')}`);

  for (const reqDoc of ['LICENSE', 'TRADEMARKS.md', 'SECURITY.md', 'README.md']) {
    if (!fs.existsSync(path.join(REPO_ROOT, reqDoc))) fail(`Missing required public document: ${reqDoc}`);
  }

  for (const ent of fs.readdirSync(path.join(REPO_ROOT, 'public'), { recursive: true, withFileTypes: true })) {
    if (!ent.isFile() || !/\.(?:js|mjs|html|css)$/.test(ent.name)) continue;
    const p = path.join(ent.parentPath || ent.path || path.join(REPO_ROOT, 'public'), ent.name);
    const txt = fs.readFileSync(p, 'utf8');
    if (/\.innerHTML\b|insertAdjacentHTML\b|\beval\s*\(|new\s+Function\s*\(/.test(txt)) {
      fail(`DOM XSS / CSP violation in ${path.relative(REPO_ROOT, p)}`);
    }
    if (ent.name.endsWith('.html') && /\bstyle\s*=\s*["']/.test(txt)) {
      fail(`Inline style="" CSP violation in ${path.relative(REPO_ROOT, p)}`);
    }
  }
  for (const scanDir of ['bin', 'src', 'public', 'scripts', 'tests']) {
    const absScan = path.join(REPO_ROOT, scanDir);
    if (!fs.existsSync(absScan)) continue;
    for (const ent of fs.readdirSync(absScan, { recursive: true, withFileTypes: true })) {
      if (!ent.isFile() || !/\.(?:js|mjs|cjs)$/.test(ent.name)) continue;
      const p = path.join(ent.parentPath || ent.path || absScan, ent.name);
      if (path.resolve(p) === __filename) continue;
      const txt = fs.readFileSync(p, 'utf8');
      if (/\.replace\(\s*\/\\\.\//.test(txt)) {
        fail(`CodeQL js/incomplete-sanitization risk (.replace(/\\./g, ...)) in ${path.relative(REPO_ROOT, p)}; use full regex escape [.*+?^\${}()|[\\]\\\\] or String.includes()`);
      }
      if (/\bAIza[0-9A-Za-z_-]{35}\b|\bghp_[A-Za-z0-9]{36}\b|\bAKIA[0-9A-Z]{16}\b/.test(txt)) {
        fail(`GitHub Secret-Scanner literal token shape detected in ${path.relative(REPO_ROOT, p)}; split dummy test fixture prefixes (e.g. ['AIza', '...'].join(''))`);
      }
    }
  }

  const countLines = (relDir) => {
    const absDir = path.join(REPO_ROOT, relDir);
    if (!fs.existsSync(absDir)) return 0;
    let n = 0;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name === 'target' || ent.name === 'node_modules') continue;
      const relChild = path.posix.join(relDir, ent.name);
      const absChild = path.join(absDir, ent.name);
      if (ent.isDirectory()) n += countLines(relChild);
      else if (ent.isFile() && /\.(?:mjs|js|cjs|html|css|rs|toml|json|sh)$/.test(ent.name)) {
        const lines = fs.readFileSync(absChild, 'utf8').split(/\r?\n/).length;
        if (/^(?:bin\/|src\/(?:cli|tools|cloud|local|routes)\/)/.test(relChild) && lines > 400) {
          fail(`Modular helper ${relChild} (${lines} lines) exceeds 400-line anti-monolith cap`);
        }
        n += lines;
      }
    }
    return n;
  };

  const shippedLoc =
    countLines('bin') + countLines('src') + countLines('public') + countLines('desktop/src-tauri/src') + countLines('packaging');
  if (shippedLoc >= 100_000) fail(`Shipped LOC ${shippedLoc} exceeds 100,000 budget`);
  return { version: pkg.version, shippedLoc };
}

function collectTests(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) collectTests(p, out);
    else if (ent.isFile() && ent.name.endsWith('.test.mjs')) out.push(path.relative(REPO_ROOT, p));
  }
  return out;
}

function runNodeMatrixMirror() {
  const allTests = collectTests(path.join(REPO_ROOT, 'tests')).sort();
  const concurrency = Math.max(4, Math.min(8, os.cpus().length));
  const env = {
    ...process.env,
    GOBLIN_SECRET_STORE: 'memory',
    GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK: '1',
    GOBLIN_DISABLE_SOUND: '1',
  };
  console.log(`[CI-PRESUBMIT] Running all ${allTests.length} recursive test files (--test-concurrency=${concurrency})...`);
  const fast = spawnSync(process.execPath, ['--test', `--test-concurrency=${concurrency}`, ...allTests], {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  });
  if (fast.status !== 0) {
    fail(`Node 22 stdlib test suite failed (exit=${fast.status}). Fix failing tests before committing/pushing.`);
  }
  return allTests.length;
}

function runCargoGate() {
  if (process.argv.includes('--skip-cargo')) return;
  const hasCargo = spawnSync('cargo', ['--version'], { cwd: REPO_ROOT, stdio: 'ignore' }).status === 0;
  if (!hasCargo) {
    let rustTouched = false;
    try {
      const diff = execFileSync('git', ['diff', '--name-only', 'HEAD~1...HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
      rustTouched = /^desktop\/src-tauri\//m.test(diff);
    } catch {}
    if (rustTouched) fail('desktop/src-tauri/ was modified, so Rust/Cargo is required to run cargo test --locked.');
    console.log('[CI-PRESUBMIT] cargo not found on PATH (desktop/src-tauri untouched — skipping local Rust check).');
    return;
  }
  const binDir = path.join(REPO_ROOT, 'desktop', 'src-tauri', 'binaries');
  const hasSidecar = fs.existsSync(binDir) && fs.readdirSync(binDir).some((f) => f.startsWith('vool-goblin-node-'));
  if (!hasSidecar) {
    const stage = spawnSync(process.execPath, ['desktop/scripts/stage_desktop_runtime.mjs'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
    if (stage.status !== 0) fail(`Failed to stage desktop runtime before cargo test (exit=${stage.status}).`);
  }
  const cargoCheck = spawnSync('cargo', ['test', '--locked', '--manifest-path', 'desktop/src-tauri/Cargo.toml'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (cargoCheck.status !== 0) {
    fail(`Rust Tauri ACL / cargo test --locked failed (exit=${cargoCheck.status}).`);
  }
}

function shouldRunUiE2eGate({ force = false } = {}) {
  if (process.argv.includes('--skip-ui')) return false;
  if (force || process.argv.includes('--with-ui')) return true;
  try {
    let baseRef = 'HEAD~1';
    if (spawnSync('git', ['rev-parse', '--verify', 'origin/main'], { cwd: REPO_ROOT, stdio: 'ignore' }).status === 0) {
      baseRef = 'origin/main';
    }
    const diff = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' });
    const combined = `${diff}\n${dirty}`;
    return /^(?:[ MADRCU?!]{0,2}\s*)?(?:bin|src|public|desktop|packaging|scripts\/foundation_01[89]|package\.json)\b/m.test(
      combined,
    );
  } catch {
    return true;
  }
}

function runPlaywrightUiGate({ force = false } = {}) {
  if (!shouldRunUiE2eGate({ force })) {
    console.log('[CI-PRESUBMIT] UI/runtime paths untouched vs origin/main — skipping Job 4b Chrome Playwright UI E2E.');
    return;
  }
  const hasPlaywright =
    spawnSync('python3', ['-c', 'import playwright'], { cwd: REPO_ROOT, stdio: 'ignore' }).status === 0;
  if (!hasPlaywright) {
    console.log(
      '[CI-PRESUBMIT] python3 playwright not installed locally — skipping Job 4b UI E2E (install via: pip install playwright && playwright install chrome).',
    );
    return;
  }
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-presubmit-ui-'));
  const env = {
    ...process.env,
    GOBLIN_SECRET_STORE: 'memory',
    GOBLIN_DISABLE_SOUND: '1',
    GOBLIN_F18_UI_OUT: path.join(tmpOut, 'f018'),
    GOBLIN_F19_UI_OUT: path.join(tmpOut, 'f019'),
  };
  try {
    for (const scriptRel of [
      'scripts/foundation_018/verify_f018_ui_and_reload.py',
      'scripts/foundation_019/verify_f019_desktop_ui.py',
    ]) {
      console.log(`[CI-PRESUBMIT] Running Job 4b Chrome Playwright UI E2E: ${scriptRel}...`);
      const res = spawnSync('python3', [scriptRel], {
        cwd: REPO_ROOT,
        env,
        stdio: 'inherit',
      });
      if (res.status !== 0) {
        fail(`Job 4b Chrome Playwright UI E2E failed in ${scriptRel} (exit=${res.status}).`);
      }
    }
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}

function resolveRemoteWindowsHost() {
  if (process.argv.includes('--skip-win') || process.platform === 'win32') return null;
  const fromEnv = String(process.env.VOOL_PRESUBMIT_WIN_SSH || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const commonGitDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    const hostFile = path.resolve(REPO_ROOT, commonGitDir, '.vool_win_ssh_host');
    if (fs.existsSync(hostFile)) {
      const h = fs.readFileSync(hostFile, 'utf8').trim();
      if (h) return h;
    }
  } catch {}
  return null;
}

function runRemoteWindowsGate() {
  const winHost = resolveRemoteWindowsHost();
  if (!winHost) return;
  const ping = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', winHost, 'echo WIN_PRESUBMIT_READY'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (ping.status !== 0 || !String(ping.stdout || '').includes('WIN_PRESUBMIT_READY')) {
    fail(`Remote Windows presubmit host (${winHost}) is unreachable. Wake Windows host or pass --skip-win only when authorized.`);
  }
  console.log(`[CI-PRESUBMIT] Cloning HEAD bundle & running full Node 22 test matrix on Windows host (${winHost})...`);
  const tmpBundle = path.join(os.tmpdir(), `vool-win-presubmit-${process.pid}.bundle`);
  try {
    const pack = spawnSync('git', ['bundle', 'create', tmpBundle, 'HEAD'], { cwd: REPO_ROOT, stdio: 'inherit' });
    if (pack.status !== 0) fail(`Failed to create git bundle for Windows presubmit (exit=${pack.status}).`);
    const scp = spawnSync('scp', ['-q', tmpBundle, `${winHost}:vool-presubmit-head.bundle`], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
    if (scp.status !== 0) fail(`Failed to transfer git bundle via scp to ${winHost} (exit=${scp.status}).`);
    const psCmd = [
      '$ErrorActionPreference = "Stop"',
      '$bundle = Join-Path (Get-Location).Path "vool-presubmit-head.bundle"',
      '$root = Join-Path $env:TEMP "vool-presubmit-gate"',
      'if (Test-Path $root) { cmd /c "rmdir /s /q `"$root`"" | Out-Null }',
      'git clone -q -c core.autocrlf=true $bundle $root',
      'Remove-Item -Force $bundle -ErrorAction SilentlyContinue',
      'Set-Location $root',
      'node scripts/ci_presubmit_gate.mjs --force --skip-cargo --skip-ui --skip-win',
    ].join('; ');
    const remote = spawnSync('ssh', [winHost, psCmd], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
    if (remote.status !== 0) {
      fail(`Windows Node 22 test matrix failed on ${winHost} (exit=${remote.status}).`);
    }
  } finally {
    fs.rmSync(tmpBundle, { recursive: true, force: true });
  }
}

export function verifyOrRunPresubmitGate({ force = false } = {}) {
  const treeSha = getCurrentWorktreeSignature();
  const stampPath = getStampPath();
  if (!force && treeSha && stampPath && fs.existsSync(stampPath)) {
    const stamped = fs.readFileSync(stampPath, 'utf8').trim();
    if (stamped === treeSha) {
      console.log(`✅ [CI-PRESUBMIT] Tree ${treeSha.slice(0, 12)} already verified 100% green.`);
      return { ok: true, cached: true, tree: treeSha };
    }
  }
  const started = Date.now();
  const staticRes = runStaticGate();
  const testCount = runNodeMatrixMirror();
  runCargoGate();
  runPlaywrightUiGate({ force });
  runRemoteWindowsGate();
  const afterTree = getCurrentWorktreeSignature();
  if (afterTree && stampPath) {
    fs.writeFileSync(stampPath, `${afterTree}\n`, 'utf8');
  }
  console.log(
    `✅ [CI-PRESUBMIT] ALL GATES GREEN in ${((Date.now() - started) / 1000).toFixed(1)}s (v${staticRes.version}, shippedLoc=${staticRes.shippedLoc}, testSuites=${testCount}${afterTree ? `, stampedTree=${afterTree.slice(0, 12)}` : ', unstamped-dirty-worktree'})`,
  );
  return { ok: true, cached: false, tree: afterTree };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  verifyOrRunPresubmitGate({ force: process.argv.includes('--force') });
}
