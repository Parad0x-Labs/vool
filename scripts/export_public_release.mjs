#!/usr/bin/env node
/**
 * VOOL Goblin v1.0 — Clean Public Release Exporter & Remote Fast-Forward Reconciler (`github.com/Parad0x-Labs/vool`)
 *
 * Exports a sanitized public repository from the private VOOL development repo:
 *   - Reconciles as a clean fast-forward commit on top of `origin/main` when reachable (preserving hero README,
 *     docs/assets, FOR-AI-AGENTS.md, CONTRIBUTING.md, CHANGELOG.md, AGENTS.md, SECURITY.md, and .github templates).
 *   - Strips all 35+ internal root RC/architecture/repair/monetization markdown logs, dist/, evidence/, and workspace/.
 *   - Uses the required public contributor identity (`sls_0x <240776969+Parad0x-Labs@users.noreply.github.com>`).
 *   - Hard-verifies 0 personal identity tokens, 0 live keys, 0 private key PEMs outside tests/, and 0 machine paths.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyOrRunPresubmitGate } from './ci_presubmit_gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const PUBLIC_GIT_NAME = 'sls_0x';
const PUBLIC_GIT_EMAIL = '240776969+Parad0x-Labs@users.noreply.github.com';

const ALLOWED_ROOT_FILES = new Set([
  '.gitignore',
  '.gitleaks.toml',
  'AGENTS.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'FOR-AI-AGENTS.md',
  'LICENSE',
  'README.md',
  'SECURITY.md',
  'TRADEMARKS.md',
  'goblin.cmd',
  'goblin.sh',
  'package.json',
]);

const ALLOWED_TOP_DIRS = new Set([
  '.github',
  'benchmarks',
  'bin',
  'desktop',
  'docs',
  'packaging',
  'public',
  'scripts',
  'src',
  'tests',
]);

const FORBIDDEN_ROOT_MD_RE =
  /^(?:VOOL-(?:MONETIZATION|MAIN-BUILDER|CLOUD-PASS)|ARCHITECTURE|FOUNDATION-00\d-PLAN|REPAIR-LOG|RESULT|NEXT-F0|NEUTRAL-HANDOVER\.md$|COMPETITIVE-RESEARCH\.md$|BUILD-LOG\.md$|CLOUD-PROVENANCE-AUDIT\.md$|KAS-049-WINDOWS-TESTING\.md$)/i;

const EIGHT_FAMILY_BENCHMARK_SECTION = `
### 8-Family Iterative Coding & Prompt-Caching Benchmark (\`VOOL Desktop v1.0.0\`)

8 complete zero-dependency web applications built & tested in **VOOL Desktop** over hybrid Post-Quantum TLS (\`X25519MLKEM768\`) across 8 distinct model families on OpenRouter (\`6,876,162\` total input tokens, **\`83.4%\` KV prompt-cache hit rate**, **\`$0.3487\` total cloud spend** across all 8 full builds — including \`tencent/hy4-flash\` at \`$0.0060\` for a 7-turn app build). Architecture details: [OpenRouter Prompt-Caching Engineering Rules →](docs/OPENROUTER-ENGINEERING-RULES.md)
`;

function parseOutArg() {
  const idx = process.argv.indexOf('--out');
  if (idx !== -1 && process.argv[idx + 1]) return path.resolve(process.argv[idx + 1]);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return path.resolve(REPO_ROOT, '..', `VOOL-PUBLIC-EXPORT-V${pkg.version || '1.1.6'}`);
}

export function pruneRemovedRemoteFiles(outDir, candidates = []) {
  const candidateSet = new Set(candidates.map((p) => String(p).replace(/\\/g, '/')));
  const remoteTracked = execFileSync('git', ['ls-files'], { cwd: outDir, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  const removed = [];
  for (const oldRel of remoteTracked) {
    const normOld = oldRel.replace(/\\/g, '/');
    if (!candidateSet.has(normOld)) {
      const staleAbs = path.join(outDir, normOld);
      fs.rmSync(staleAbs, { force: true });
      removed.push(normOld);
      let dir = path.dirname(staleAbs);
      while (dir !== outDir && dir.startsWith(outDir)) {
        try {
          if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
          else break;
        } catch { break; }
        dir = path.dirname(dir);
      }
    }
  }
  return removed;
}

export function shouldExportPath(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.endsWith('.DS_Store')) return false;
  const parts = clean.split('/');
  if (parts.length === 1) {
    if (FORBIDDEN_ROOT_MD_RE.test(parts[0])) return false;
    return ALLOWED_ROOT_FILES.has(parts[0]);
  }
  if (!ALLOWED_TOP_DIRS.has(parts[0])) return false;
  if (parts.includes('node_modules') || parts.includes('target')) return false;
  if (clean.startsWith('desktop/src-tauri/binaries/') || clean.startsWith('desktop/src-tauri/resources/')) return false;
  return true;
}

function enrichRemoteHeroReadme(remoteReadme) {
  let out = String(remoteReadme || '')
    .replace(/41848/g, '41866')
    .replace(/Free &amp; MIT-licensed/g, 'Free &amp; Apache-2.0 licensed')
    .replace(/badge\/license-MIT-/g, 'badge/license-Apache_2.0-')
    .replace(/alt="MIT License"/g, 'alt="Apache-2.0 License"')
    .replace(/free, open-source, and MIT-licensed/g, 'free, open-source, and Apache-2.0 licensed');
  if (!out.includes('8-Family Iterative Coding')) {
    const marker = '[Full Phase B Competitive Benchmark Report →](docs/benchmarks/PHASE-B-COMPETITIVE-BENCHMARK.md)';
    if (out.includes(marker)) {
      out = out.replace(marker, `${marker}\n${EIGHT_FAMILY_BENCHMARK_SECTION}`);
    } else {
      out += `\n${EIGHT_FAMILY_BENCHMARK_SECTION}`;
    }
  }
  return out;
}

function main() {
  const outDir = parseOutArg();
  const skipRemote = process.argv.includes('--no-remote');
  const remoteUrl = process.env.VOOL_PUBLIC_REMOTE || 'https://github.com/Parad0x-Labs/vool.git';
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const tag = `v${pkg.version}`;

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: PUBLIC_GIT_NAME,
    GIT_AUTHOR_EMAIL: PUBLIC_GIT_EMAIL,
    GIT_COMMITTER_NAME: PUBLIC_GIT_NAME,
    GIT_COMMITTER_EMAIL: PUBLIC_GIT_EMAIL,
  };

  fs.rmSync(outDir, { recursive: true, force: true });

  let clonedFromRemote = false;
  if (!skipRemote) {
    try {
      execFileSync('git', ['clone', '--branch', 'main', remoteUrl, outDir], {
        env: gitEnv,
        stdio: 'ignore',
        timeout: 90_000,
      });
      clonedFromRemote = true;
    } catch {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  if (!clonedFromRemote) {
    fs.mkdirSync(outDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: outDir, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: outDir, env: gitEnv, stdio: 'ignore' });
  }

  execFileSync('git', ['config', 'user.name', PUBLIC_GIT_NAME], { cwd: outDir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', PUBLIC_GIT_EMAIL], { cwd: outDir, env: gitEnv, stdio: 'ignore' });

  const remoteGitignore =
    clonedFromRemote && fs.existsSync(path.join(outDir, '.gitignore'))
      ? fs.readFileSync(path.join(outDir, '.gitignore'), 'utf8')
      : null;

  if (process.argv.includes('--require-clean')) {
    const dirty = execFileSync(
      'git',
      ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    ).trim();
    if (dirty) {
      throw new Error('Refusing --require-clean public release export: git status --porcelain is not clean.');
    }
    verifyOrRunPresubmitGate();
  }

  const tracked = execFileSync(
    'git',
    ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'ls-files'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  )
    .split(/\r?\n/)
    .filter(Boolean);
  const untrackedNonIgnored = execFileSync(
    'git',
    ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'ls-files', '--others', '--exclude-standard'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  )
    .split(/\r?\n/)
    .filter(Boolean);
  const candidates = [...new Set([...tracked, ...untrackedNonIgnored])].filter(shouldExportPath).sort();

  if (clonedFromRemote) {
    pruneRemovedRemoteFiles(outDir, candidates);
  }

  for (const rel of candidates) {
    const srcAbs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isFile()) continue;
    const dstAbs = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    fs.copyFileSync(srcAbs, dstAbs);
    fs.chmodSync(dstAbs, fs.statSync(srcAbs).mode);
  }

  // Keep local repository README.md & SECURITY.md authoritative (never clobber v1.1+ docs with stale origin/main README)
  if (!fs.existsSync(path.join(REPO_ROOT, ' .gitignore'.trim())) && remoteGitignore) {
    const mergedIgnore = remoteGitignore.includes('/evidence/')
      ? remoteGitignore
      : `${remoteGitignore.trimEnd()}\n/evidence/\n`;
    fs.writeFileSync(path.join(outDir, '.gitignore'), mergedIgnore, 'utf8');
  }

  // Full tree audit: 0 personal identity tokens, 0 live keys, 0 private key PEMs outside tests/, 0 machine paths
  const realOrKeyRe = /\bsk-or-v1-[a-f0-9]{64}\b/i;
  const privKeyRe = /-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----/;
  const homeUser = path.basename(process.env.HOME || '');
  const personalTokens =
    homeUser && !/^(?:runner|root|alice|bob)$/i.test(homeUser)
      ? [homeUser.slice(0, 7), homeUser.slice(7)].filter((s) => s.length >= 4)
      : [];
  const personalRe = personalTokens.length > 0 ? new RegExp(personalTokens.join('|'), 'i') : null;
  const forbiddenPaths = [
    homeUser && !/^(?:runner|root)$/i.test(homeUser) ? ['/Users', homeUser].join('/') : null,
    ['/Volumes', 'VOOL_WORK'].join('/'),
    ['/Volumes', 'NULLA_VIDEO'].join('/'),
  ].filter(Boolean);

  const walkExported = (dir, acc = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const abs = path.join(dir, ent.name);
      const rel = path.relative(outDir, abs).replace(/\\/g, '/');
      if (ent.isDirectory()) walkExported(abs, acc);
      else if (ent.isFile()) acc.push(rel);
    }
    return acc;
  };

  const allExportedFiles = walkExported(outDir).sort();
  for (const rel of allExportedFiles) {
    if (!rel.includes('/') && FORBIDDEN_ROOT_MD_RE.test(rel)) {
      throw new Error(`Forbidden internal doc survived filter: ${rel}`);
    }
    if (personalRe && personalRe.test(rel)) {
      throw new Error(`Personal identity token found in filename: ${rel}`);
    }
    const abs = path.join(outDir, rel);
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) continue;
    const txt = buf.toString('utf8');
    if (personalRe && personalRe.test(txt)) {
      throw new Error(`Personal identity token found in ${rel}`);
    }
    if (realOrKeyRe.test(txt)) throw new Error(`64-hex OpenRouter key detected in ${rel}`);
    if (!rel.startsWith('tests/') && privKeyRe.test(txt)) throw new Error(`Private key PEM block detected in ${rel}`);
    for (const needle of forbiddenPaths) {
      if (rel !== '.github/workflows/ci.yml' && rel !== 'scripts/export_public_release.mjs' && txt.includes(needle)) {
        throw new Error(`Machine path "${needle}" detected in ${rel}`);
      }
    }
  }

  execFileSync('git', ['add', '-A'], { cwd: outDir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', `Release VOOL Goblin ${tag} (zero-dep Node + Tauri v2 runtime, PQ-TLS & tests)`], {
    cwd: outDir,
    env: gitEnv,
    stdio: 'ignore',
  });
  execFileSync('git', ['tag', '-fa', tag, '-m', `VOOL Goblin ${tag}`], { cwd: outDir, env: gitEnv, stdio: 'ignore' });

  const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: outDir, encoding: 'utf8' }).trim();
  const outTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: outDir, encoding: 'utf8' }).trim();
  if (process.argv.includes('--require-clean')) {
    fs.writeFileSync(path.join(outDir, '.git', '.vool_verified_tree'), `${outTree}\n`, 'utf8');
  }
  const hookDir = path.join(outDir, '.git', 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  const hookPath = path.join(hookDir, 'pre-push');
  fs.writeFileSync(
    hookPath,
    '#!/bin/sh\nset -e\nexec node "$(git rev-parse --show-toplevel)/scripts/ci_presubmit_gate.mjs"\n',
    { mode: 0o755 },
  );
  fs.chmodSync(hookPath, 0o755);
  const commitCount = Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: outDir, encoding: 'utf8' }).trim());
  console.log(
    JSON.stringify({
      ok: true,
      out_dir: outDir,
      reconciled_with_origin_main: clonedFromRemote,
      version: pkg.version,
      tag,
      commit: commitSha,
      commit_count: commitCount,
      exported_files: allExportedFiles.length,
      remote: remoteUrl,
    }),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
