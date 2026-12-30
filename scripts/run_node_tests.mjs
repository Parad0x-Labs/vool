#!/usr/bin/env node
/**
 * Zero-dependency cross-OS `node:test` runner for macOS, Linux, and Windows (`cmd.exe` / PowerShell).
 * Sets `GOBLIN_SECRET_STORE=memory` by default and expands `tests/<dir>/*.test.mjs` globs natively.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rawArgs = process.argv.slice(2);
const nodeFlags = [];
const targets = [];
let allowUnauthLoopback = false;

for (const arg of rawArgs) {
  if (arg === '--allow-unauth-loopback') {
    allowUnauthLoopback = true;
  } else if (arg.startsWith('--test-concurrency=')) {
    nodeFlags.push(arg);
  } else if (arg) {
    targets.push(arg);
  }
}

const files = [];
const seen = new Set();
const addFile = (absPath) => {
  const rel = path.relative(REPO_ROOT, absPath);
  if (!seen.has(rel)) {
    seen.add(rel);
    files.push(rel);
  }
};

for (const target of targets) {
  const norm = target.replace(/\\/g, '/');
  if (norm.endsWith('/*.test.mjs')) {
    const dirAbs = path.resolve(REPO_ROOT, norm.slice(0, -'/*.test.mjs'.length));
    if (fs.existsSync(dirAbs)) {
      for (const ent of fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (ent.isFile() && ent.name.endsWith('.test.mjs')) addFile(path.join(dirAbs, ent.name));
      }
    }
  } else {
    const abs = path.resolve(REPO_ROOT, target);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      for (const ent of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (ent.isFile() && ent.name.endsWith('.test.mjs')) addFile(path.join(abs, ent.name));
      }
    } else if (fs.existsSync(abs)) {
      addFile(abs);
    }
  }
}

if (files.length === 0) {
  console.error('run_node_tests.mjs: no *.test.mjs files matched.');
  process.exit(1);
}

const env = { ...process.env, GOBLIN_SECRET_STORE: process.env.GOBLIN_SECRET_STORE || 'memory' };
if (allowUnauthLoopback && env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK === undefined) {
  env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK = '1';
}

const res = spawnSync(process.execPath, ['--test', ...nodeFlags, ...files], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
  env,
  windowsHide: true,
});
process.exit(res.status ?? 1);
