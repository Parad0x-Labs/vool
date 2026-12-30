#!/usr/bin/env node
/**
 * VOOL Goblin — Cross-OS Zero-PII Tauri / Cargo Release Builder & Binary Leak Verifier
 *
 * Enforces `RUSTFLAGS` `--remap-path-prefix` across macOS, Linux, and Windows so ZERO
 * developer or runner home/repo/cargo paths (`/Users/`, `/home/`, `C:\Users\`) ever
 * enter compiled Mach-O, ELF, or PE binaries. Zero npm dependencies.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectTargetTriple, stageAllDesktopAssets } from './stage_desktop_runtime.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const TAURI_DIR = path.join(DESKTOP_DIR, 'src-tauri');

function collectPathVariants(rawPath) {
  const out = [];
  const clean = String(rawPath || '').trim();
  if (!clean) return out;
  const resolved = path.resolve(clean);
  out.push(resolved);
  try {
    if (fs.existsSync(resolved)) {
      const real = fs.realpathSync.native(resolved);
      if (real && !out.includes(real)) out.push(real);
    }
  } catch {}
  return out;
}

export function buildZeroPiiRustFlags({
  homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir(),
  repoRoot = REPO_ROOT,
  cargoHome = process.env.CARGO_HOME || path.join(homeDir || os.homedir(), '.cargo'),
  rustupHome = process.env.RUSTUP_HOME || path.join(homeDir || os.homedir(), '.rustup'),
  existingRustFlags = process.env.RUSTFLAGS || '',
} = {}) {
  const flags = [];
  if (existingRustFlags && existingRustFlags.trim()) {
    flags.push(existingRustFlags.trim());
  }
  // rustc evaluates --remap-path-prefix in reverse order (last flag wins first),
  // so emit general HOME=/vool first and specific REPO_ROOT=/vool-src & CARGO_HOME=/cargo after.
  for (const h of collectPathVariants(homeDir)) {
    flags.push(`--remap-path-prefix=${h}=/vool`);
  }
  for (const r of collectPathVariants(rustupHome)) {
    flags.push(`--remap-path-prefix=${r}=/rustup`);
  }
  for (const c of collectPathVariants(cargoHome)) {
    flags.push(`--remap-path-prefix=${c}=/cargo`);
  }
  for (const rp of collectPathVariants(repoRoot)) {
    flags.push(`--remap-path-prefix=${rp}=/vool-src`);
  }
  return flags.join(' ');
}

export function scanBinaryForPiiPaths(binaryPath, { extraNeedles = [] } = {}) {
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    throw new Error(`Compiled binary not found for Zero-PII verification: ${binaryPath}`);
  }
  const buf = fs.readFileSync(binaryPath);
  const latin = buf.toString('latin1');
  const utf16 = buf.toString('utf16le');
  const needles = ['/Users/', '/home/', 'C:\\Users\\', ...extraNeedles].filter(Boolean);
  const hits = [];
  for (const needle of needles) {
    const isWinNeedle = needle.includes('\\');
    const hay8 = isWinNeedle ? latin.toLowerCase() : latin;
    const hay16 = isWinNeedle ? utf16.toLowerCase() : utf16;
    const target = isWinNeedle ? needle.toLowerCase() : needle;
    let count = 0;
    let idx = 0;
    while ((idx = hay8.indexOf(target, idx)) !== -1) {
      count += 1;
      idx += target.length;
    }
    let idx16 = 0;
    while ((idx16 = hay16.indexOf(target, idx16)) !== -1) {
      count += 1;
      idx16 += target.length;
    }
    if (count > 0) {
      hits.push({ needle, count });
    }
  }
  return {
    ok: hits.length === 0,
    binary_path: binaryPath,
    size_bytes: buf.length,
    hits,
  };
}

export function resolveReleaseDesktopBinaryPath({
  tauriDir = TAURI_DIR,
  targetTriple = null,
  platform = process.platform,
} = {}) {
  const exeName = platform === 'win32' || String(targetTriple || '').includes('windows')
    ? 'vool-goblin-desktop.exe'
    : 'vool-goblin-desktop';
  if (targetTriple) {
    const targeted = path.join(tauriDir, 'target', targetTriple, 'release', exeName);
    if (fs.existsSync(targeted)) return targeted;
  }
  return path.join(tauriDir, 'target', 'release', exeName);
}

export function buildZeroPiiDesktopBinary({
  targetTriple = null,
  bundles = null,
  cargoOnly = false,
  skipStage = false,
} = {}) {
  const effectiveTriple = targetTriple || detectTargetTriple();
  if (!skipStage) {
    stageAllDesktopAssets({ targetTriple: effectiveTriple });
  }
  const rustFlags = buildZeroPiiRustFlags();
  const buildEnv = {
    ...process.env,
    RUSTFLAGS: rustFlags,
  };
  delete buildEnv.CARGO_ENCODED_RUSTFLAGS;

  if (cargoOnly || !bundles) {
    // Pass `--features tauri/custom-protocol` (matching `@tauri-apps/cli build`) so `tauri-codegen`
    // disables `cfg(dev)` and never embeds `context.with_config_parent(CARGO_MANIFEST_DIR)` into the binary.
    const cargoArgs = [
      'build',
      '--release',
      '--features',
      'tauri/custom-protocol',
      '--manifest-path',
      path.join(TAURI_DIR, 'Cargo.toml'),
    ];
    if (targetTriple) cargoArgs.push('--target', targetTriple);
    execFileSync('cargo', cargoArgs, {
      cwd: REPO_ROOT,
      env: buildEnv,
      stdio: 'inherit',
    });
  } else {
    const tauriArgs = [
      '--yes',
      '@tauri-apps/cli@2',
      'build',
      '--config',
      path.join(TAURI_DIR, 'tauri.conf.json'),
    ];
    if (targetTriple) tauriArgs.push('--target', targetTriple);
    if (bundles && bundles !== 'all') tauriArgs.push('--bundles', bundles);
    execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', tauriArgs, {
      cwd: REPO_ROOT,
      env: buildEnv,
      stdio: 'inherit',
    });
  }

  const binPath = resolveReleaseDesktopBinaryPath({ tauriDir: TAURI_DIR, targetTriple });
  const homeUser = path.basename(process.env.HOME || process.env.USERPROFILE || os.homedir() || '');
  const extraNeedles =
    homeUser && homeUser.length >= 5 && !/^(?:runner|ubuntu|admin|default|public|users|vool)$/i.test(homeUser)
      ? [homeUser]
      : [];
  const scan = scanBinaryForPiiPaths(binPath, { extraNeedles });
  if (!scan.ok) {
    const summary = scan.hits.map((h) => `${h.needle} (${h.count})`).join(', ');
    throw new Error(`Zero-PII binary verification FAILED on ${binPath}: found ${summary}`);
  }
  return { ok: true, binary_path: binPath, size_bytes: scan.size_bytes, rustflags_applied: true };
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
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
  const verifyOnlyPath = getArgValue('--verify-only');
  if (verifyOnlyPath) {
    const homeUser = path.basename(process.env.HOME || process.env.USERPROFILE || os.homedir() || '');
    const extraNeedles =
      homeUser && homeUser.length >= 5 && !/^(?:runner|ubuntu|admin|default|public|users|vool)$/i.test(homeUser)
        ? [homeUser]
        : [];
    const scan = scanBinaryForPiiPaths(path.resolve(verifyOnlyPath), { extraNeedles });
    if (!scan.ok) {
      console.error(`[ZERO-PII FAIL] ${scan.binary_path}:`, JSON.stringify(scan.hits));
      process.exit(1);
    }
    console.log(JSON.stringify(scan));
    process.exit(0);
  }
  const result = buildZeroPiiDesktopBinary({
    targetTriple: getArgValue('--target'),
    bundles: getArgValue('--bundles'),
    cargoOnly: process.argv.includes('--cargo-only'),
    skipStage: process.argv.includes('--skip-stage'),
  });
  console.log(JSON.stringify(result, null, 2));
}
