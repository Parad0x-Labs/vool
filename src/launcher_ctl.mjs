#!/usr/bin/env node
/**
 * VOOL 1.0 GOBLIN (Foundation 018 Closure) — Shared Cross-Platform Lifecycle Controller
 *
 * Single source of truth for macOS (`goblin.sh`, `*.command`), Linux (`goblin.sh`, `vool-goblin`), and Windows (`goblin.ps1`, `*.cmd`):
 *   1. Verifies Node.js >= 22.13.0 and live built-in `node:sqlite` capability before startup.
 *   2. Uses the single shared path resolution contract (`resolveRuntimeConfig` in `src/config.mjs`)
 *      across portable mode, OS AppData mode (`GOBLIN_USE_OS_APPDATA=1` / `--use-os-appdata`),
 *      and explicit `GOBLIN_PROFILE_DIR` / `GOBLIN_WORKSPACE_BASE` overrides (zero silent migration).
 *   3. Cryptographically binds each background launch to a `launch_instance_id`, PID, repoRoot,
 *      profileDir, and loopback port; detects occupied ports, early child exits, stale state,
 *      and startup timeouts; cleans up failed-start state files.
 *   4. Verifies process ownership (`/healthz` identity + OS command-line check) before sending
 *      any termination signal so unrelated processes are NEVER killed even under PID recycling.
 *
 * Note: Intentionally avoids top-level `import` of `src/db.mjs` or `src/server.mjs` so this module
 * loads cleanly and emits a clear diagnostic even on Node builds lacking `node:sqlite`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  APP_CODENAME,
  APP_NAME,
  APP_VERSION,
  REPO_ROOT,
  resolveLauncherStatePaths,
  resolveRuntimeConfig,
  verifyRuntimePrerequisites,
} from './config.mjs';

const __filename = fileURLToPath(import.meta.url);
const LABEL = 'VOOL (Foundation 019 · Desktop RC4)';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Canonicalizes a filesystem path for cross-process identity comparisons, resolving symlinks
 * (including macOS `/tmp` -> `/private/tmp` and `/var` -> `/private/var` even before leaf mkdir)
 * and normalizing Windows drive/path casing.
 */
export function canonicalizeComparablePath(rawPath, { platform = process.platform } = {}) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  if (platform === 'win32' && process.platform !== 'win32') {
    return path.win32.resolve(rawPath).replace(/[\\/]+$/, '').toLowerCase();
  }
  const abs = path.resolve(rawPath);
  const tail = [];
  let cur = abs;
  while (cur && !fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let resolved = abs;
  try {
    const baseReal = cur && fs.existsSync(cur) ? fs.realpathSync.native(cur) : cur;
    resolved = tail.length > 0 ? path.join(baseReal, ...tail) : baseReal;
  } catch {
    resolved = abs;
  }
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') {
      // Process exists under another OS user — alive, and definitely not owned by us.
      return true;
    }
    return false;
  }
}

/**
 * Queries `GET http://<host>:<port>/healthz` with `agent: false` and strict timeout.
 */
export function inspectHealthzEndpoint({ host = '127.0.0.1', port, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (resObj) => {
      if (settled) return;
      settled = true;
      resolve(resObj);
    };

    const req = http.request(
      {
        host,
        port: Number(port),
        path: '/healthz',
        method: 'GET',
        agent: false,
        timeout: timeoutMs,
        headers: { Accept: 'application/json', Connection: 'close' },
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          if (bytes < 128 * 1024) {
            chunks.push(chunk);
            bytes += chunk.length;
          }
        });
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = rawBody ? JSON.parse(rawBody) : null;
          } catch {
            json = null;
          }
          finish({
            reachable: true,
            statusCode: res.statusCode || 0,
            json,
            rawExcerpt: rawBody.slice(0, 200),
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish({ reachable: false, errorCode: 'ETIMEDOUT', statusCode: 0, json: null });
    });
    req.on('error', (err) => {
      finish({ reachable: false, errorCode: err?.code || 'ECONNERR', statusCode: 0, json: null });
    });
    req.end();
  });
}

/**
 * Evaluates whether a `/healthz` response belongs to VOOL GOBLIN and matches the expected
 * `(repoRoot, profileDir, pid, launchInstanceId)` tuple.
 */
export function evaluateHealthzMatch(
  healthResp,
  { expectedRepoRoot, expectedProfileDir, expectedPid = null, expectedInstanceId = null } = {},
  { platform = process.platform } = {},
) {
  if (!healthResp || !healthResp.reachable) {
    return { kind: 'unreachable', matched: false, reason: healthResp?.errorCode || 'unreachable' };
  }
  const data = healthResp.json;
  if (
    healthResp.statusCode !== 200 ||
    !data ||
    typeof data !== 'object' ||
    data.ok !== true ||
    data.provenance?.codename !== APP_CODENAME ||
    data.provenance?.app_name !== APP_NAME ||
    !data.paths?.repo_root ||
    !data.paths?.profile_dir
  ) {
    return {
      kind: 'non_goblin_service',
      matched: false,
      reason: `Endpoint returned HTTP ${healthResp.statusCode} from a non-GOBLIN service.`,
    };
  }

  const actualRepo = canonicalizeComparablePath(data.paths.repo_root, { platform });
  const actualProfile = canonicalizeComparablePath(data.paths.profile_dir, { platform });
  const wantRepo = expectedRepoRoot ? canonicalizeComparablePath(expectedRepoRoot, { platform }) : null;
  const wantProfile = expectedProfileDir ? canonicalizeComparablePath(expectedProfileDir, { platform }) : null;
  const actualPid = Number(data.instance?.pid ?? data.provenance?.pid ?? 0);
  const actualInstanceId = data.instance?.launch_instance_id || null;

  if (wantRepo && actualRepo !== wantRepo) {
    return {
      kind: 'goblin_other_instance',
      matched: false,
      actualPid,
      actualInstanceId,
      reason: `Port is serving a different GOBLIN root (${data.paths.repo_root}).`,
    };
  }
  if (wantProfile && actualProfile !== wantProfile) {
    return {
      kind: 'goblin_other_instance',
      matched: false,
      actualPid,
      actualInstanceId,
      reason: `Port is serving a different GOBLIN profile (${data.paths.profile_dir}).`,
    };
  }
  if (expectedPid != null && Number(expectedPid) !== actualPid) {
    return {
      kind: 'goblin_other_instance',
      matched: false,
      actualPid,
      actualInstanceId,
      reason: `Port is serving GOBLIN PID ${actualPid} rather than expected PID ${expectedPid}.`,
    };
  }
  if (expectedInstanceId && actualInstanceId !== expectedInstanceId) {
    return {
      kind: 'goblin_other_instance',
      matched: false,
      actualPid,
      actualInstanceId,
      reason: `Port is serving launch_instance_id ${actualInstanceId || 'none'} rather than expected ${expectedInstanceId}.`,
    };
  }

  return {
    kind: 'goblin_matched',
    matched: true,
    actualPid,
    actualInstanceId,
    data,
  };
}

/**
 * Probes whether `127.0.0.1:<port>` is already occupied by any TCP listener or unbindable.
 */
export async function probeLoopbackPort({ host = '127.0.0.1', port, timeoutMs = 450 } = {}) {
  const connected = await new Promise((resolve) => {
    const socket = net.createConnection({ host, port: Number(port) });
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(val);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
  if (connected) {
    return { occupied: true, method: 'tcp_connect' };
  }

  const bindCheck = await new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', (err) => {
      resolve({ occupied: err?.code === 'EADDRINUSE', errorCode: err?.code || 'ERROR' });
    });
    tester.listen(Number(port), host, () => {
      tester.close(() => resolve({ occupied: false, errorCode: null }));
    });
  });
  return { occupied: bindCheck.occupied, method: 'tcp_bind_probe', errorCode: bindCheck.errorCode };
}

/**
 * Inspects OS process command line for `pid` to verify it is a Node process executing
 * `<repoRoot>/src/server.mjs` (protecting against PID recycling when `/healthz` is down).
 *
 * On Linux, reads `/proc/<pid>/cmdline` directly first so command-line verification is immune
 * to `COLUMNS=80` truncation in `procps` `ps` and works in minimal environments without `ps`,
 * falling back to `ps -ww -p <pid> -o command=`.
 */
export function parseProcCmdlineBuffer(buf) {
  if (!buf || buf.length === 0) return null;
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  const parts = text.split('\0').filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  return parts.join(' ').trim() || null;
}

export function inspectOsProcessCommandLine(pid, { platform = process.platform, procFsRoot = '/proc' } = {}) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return null;
  try {
    if (platform === 'win32') {
      const psCmd = `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${num}" -ErrorAction SilentlyContinue; if ($p) { Write-Output ($p.Name + '|' + $p.CommandLine) }`;
      const out = execFileSync(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3500, windowsHide: true },
      ).trim();
      return out || null;
    }
    if (platform === 'linux') {
      try {
        const procCmd = parseProcCmdlineBuffer(fs.readFileSync(path.posix.join(procFsRoot, String(num), 'cmdline')));
        if (procCmd) return procCmd;
      } catch {
        // Fall through to `ps -ww` if `/proc/<pid>/cmdline` is unavailable or restricted
      }
    }
    const out = execFileSync('ps', ['-ww', '-p', String(num), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function commandLineMatchesGoblinServer(cmdLine, repoRoot, { platform = process.platform } = {}) {
  if (!cmdLine || typeof cmdLine !== 'string') return false;
  if (platform === 'win32') {
    const lower = cmdLine.toLowerCase();
    if (!/\bnode(?:\.exe)?\b/.test(lower)) return false;
    const expectedEntry = canonicalizeComparablePath(
      path.win32.join(String(repoRoot), 'src', 'server.mjs'),
      { platform: 'win32' },
    );
    const normalizedCmd = lower.replace(/\//g, '\\');
    return normalizedCmd.includes(expectedEntry);
  }
  if (!/(?:^|[\s/])node(?:\s|$)/.test(cmdLine)) return false;
  const canonEntry = path.join(canonicalizeComparablePath(repoRoot, { platform }), 'src', 'server.mjs');
  const rawEntry = path.join(path.resolve(repoRoot), 'src', 'server.mjs');
  return cmdLine.includes(canonEntry) || cmdLine.includes(rawEntry);
}

/**
 * Computes a deterministic, non-secret 16-hex fingerprint of the canonical profile directory
 * so OS process command lines positively bind each spawned server to its exact profile without
 * exposing raw home/user paths or secrets.
 */
export function computeProfileIdentityHash(profileDir, { platform = process.platform } = {}) {
  const canon = canonicalizeComparablePath(profileDir, { platform });
  if (!canon) return '';
  return crypto.createHash('sha256').update(canon, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Extracts positive GOBLIN launch-instance and profile-hash identity markers from an OS command line.
 */
export function parseGoblinProcessIdentityFromCmdLine(cmdLine) {
  if (!cmdLine || typeof cmdLine !== 'string') {
    return { instanceId: null, profileHash: null };
  }
  const instMatch = cmdLine.match(/(?:^|\s)["']?--goblin-instance=([A-Za-z0-9._-]+)["']?(?=\s|$)/);
  const profMatch = cmdLine.match(/(?:^|\s)["']?--goblin-profile-hash=([0-9a-fA-F]{16})["']?(?=\s|$)/);
  return {
    instanceId: instMatch ? instMatch[1] : null,
    profileHash: profMatch ? profMatch[1].toLowerCase() : null,
  };
}

/**
 * Builds argv for spawning `src/server.mjs` with benign profile/instance identity markers.
 */
export function buildServerChildArgs({ repoRoot, profileDir, launchInstanceId, platform = process.platform } = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path;
  const serverEntry = pathMod.join(String(repoRoot), 'src', 'server.mjs');
  const args = [serverEntry];
  if (launchInstanceId) {
    args.push(`--goblin-instance=${String(launchInstanceId)}`);
  }
  const profileHash = computeProfileIdentityHash(profileDir, { platform });
  if (profileHash) {
    args.push(`--goblin-profile-hash=${profileHash}`);
  }
  return args;
}

/**
 * Verifies both process liveness and strict ownership before any `stop` signal is sent.
 *
 * Security invariants:
 *   1. A reachable `/healthz` that contradicts the expected (repoRoot, profileDir, pid, instanceId)
 *      or serves a non-GOBLIN service NEVER falls through to OS command-line heuristics.
 *   2. When `/healthz` is unreachable, fallback OS command-line inspection must positively match
 *      BOTH `<repoRoot>/src/server.mjs` AND the expected profile/instance identity tokens.
 *   3. Inconclusive ownership fails closed (`owned: false, inconclusive: true`) so no signal is sent.
 */
export async function verifyOwnedGoblinProcess({
  pid,
  repoRoot,
  profileDir,
  port,
  expectedInstanceId = null,
  platform = process.platform,
  pidAliveFn = isPidAlive,
  healthInspector = inspectHealthzEndpoint,
  psInspector = inspectOsProcessCommandLine,
} = {}) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) {
    return { alive: false, owned: false, inconclusive: false, reason: 'invalid_pid' };
  }
  if (!pidAliveFn(numPid)) {
    return { alive: false, owned: false, inconclusive: false, reason: 'process_not_running' };
  }

  // 1. Primary verification: live `/healthz` endpoint matches PID, repoRoot, profileDir (& instanceId)
  if (port) {
    const health = await healthInspector({ port });
    const match = evaluateHealthzMatch(
      health,
      {
        expectedRepoRoot: repoRoot,
        expectedProfileDir: profileDir,
        expectedPid: numPid,
        expectedInstanceId,
      },
      { platform },
    );
    if (match.matched) {
      return { alive: true, owned: true, inconclusive: false, verifiedBy: 'healthz', health: match.data };
    }
    if (health && health.reachable) {
      return {
        alive: true,
        owned: false,
        inconclusive: false,
        reason:
          match.kind === 'goblin_other_instance'
            ? 'contradictory_healthz_identity'
            : 'port_serving_non_goblin_service',
        detail: match.reason,
        actualPid: match.actualPid ?? null,
        actualInstanceId: match.actualInstanceId ?? null,
      };
    }
  }

  // 2. Fallback verification (ONLY when `/healthz` is unreachable or no port is available):
  //    must positively identify BOTH `<repoRoot>/src/server.mjs` AND profile/instance identity.
  const cmdLine = psInspector(numPid, { platform });
  if (!cmdLine) {
    return {
      alive: true,
      owned: false,
      inconclusive: true,
      reason: 'inconclusive_process_ownership',
      detail: 'OS process command line unavailable; refusing to signal.',
      commandLine: null,
    };
  }
  if (!commandLineMatchesGoblinServer(cmdLine, repoRoot, { platform })) {
    return {
      alive: true,
      owned: false,
      inconclusive: false,
      reason: 'unrelated_process_on_pid',
      commandLine: cmdLine,
    };
  }

  const cmdIdentity = parseGoblinProcessIdentityFromCmdLine(cmdLine);
  const expectedProfileHash = profileDir ? computeProfileIdentityHash(profileDir, { platform }) : '';

  if (expectedProfileHash && cmdIdentity.profileHash && cmdIdentity.profileHash !== expectedProfileHash) {
    return {
      alive: true,
      owned: false,
      inconclusive: false,
      reason: 'contradictory_cmdline_identity',
      detail: 'Process command line belongs to a different GOBLIN profile.',
      commandLine: cmdLine,
    };
  }
  if (expectedInstanceId && cmdIdentity.instanceId && cmdIdentity.instanceId !== expectedInstanceId) {
    return {
      alive: true,
      owned: false,
      inconclusive: false,
      reason: 'contradictory_cmdline_identity',
      detail: 'Process command line belongs to a different GOBLIN launch instance.',
      commandLine: cmdLine,
    };
  }
  if (!expectedProfileHash && !expectedInstanceId) {
    return {
      alive: true,
      owned: false,
      inconclusive: true,
      reason: 'inconclusive_process_ownership',
      detail: 'Expected profile or launch instance identity is required for fallback ownership verification.',
      commandLine: cmdLine,
    };
  }
  if (expectedProfileHash && cmdIdentity.profileHash !== expectedProfileHash) {
    return {
      alive: true,
      owned: false,
      inconclusive: true,
      reason: 'inconclusive_process_ownership',
      detail: 'Process command line lacks verified profile identity token; refusing to signal.',
      commandLine: cmdLine,
    };
  }
  if (expectedInstanceId && cmdIdentity.instanceId !== expectedInstanceId) {
    return {
      alive: true,
      owned: false,
      inconclusive: true,
      reason: 'inconclusive_process_ownership',
      detail: 'Process command line lacks verified launch_instance_id token; refusing to signal.',
      commandLine: cmdLine,
    };
  }

  return {
    alive: true,
    owned: true,
    inconclusive: false,
    verifiedBy: 'os_cmdline',
    commandLine: cmdLine,
    profileHash: cmdIdentity.profileHash,
    instanceId: cmdIdentity.instanceId,
  };
}

export function readLauncherState({ pidFile, instanceFile }) {
  let instance = null;
  if (instanceFile && fs.existsSync(instanceFile)) {
    try {
      instance = JSON.parse(fs.readFileSync(instanceFile, 'utf8'));
    } catch {
      instance = null;
    }
  }
  let pidFromFile = null;
  if (pidFile && fs.existsSync(pidFile)) {
    try {
      const raw = fs.readFileSync(pidFile, 'utf8').trim();
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed > 0) pidFromFile = parsed;
    } catch {
      pidFromFile = null;
    }
  }
  const pid = Number(instance?.pid || pidFromFile || 0) || null;
  return {
    hasFiles: Boolean((pidFile && fs.existsSync(pidFile)) || (instanceFile && fs.existsSync(instanceFile))),
    pid,
    instance,
  };
}

export function writeLauncherState({ pidFile, instanceFile }, stateObj) {
  fs.mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(pidFile, `${stateObj.pid}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(instanceFile, `${JSON.stringify(stateObj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function removeLauncherState({ pidFile, instanceFile }) {
  for (const f of [pidFile, instanceFile]) {
    if (!f) continue;
    try {
      fs.rmSync(f, { force: true });
    } catch {
      // ignore
    }
  }
}

function readLogTail(filePaths, maxLines = 25) {
  const chunks = [];
  for (const fp of filePaths) {
    if (!fp || !fs.existsSync(fp)) continue;
    try {
      const raw = fs.readFileSync(fp, 'utf8').trim();
      if (!raw) continue;
      const lines = raw.split(/\r?\n/).slice(-maxLines);
      chunks.push(lines.join('\n'));
    } catch {
      // ignore
    }
  }
  return chunks.join('\n');
}

export async function terminateVerifiedProcess(
  pid,
  {
    platform = process.platform,
    pidAliveFn = isPidAlive,
    signalFn = (targetPid, sig) => process.kill(targetPid, sig),
    winTaskkillFn = (targetPid) =>
      execFileSync('taskkill.exe', ['/PID', String(targetPid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      }),
    gracefulPolls = 30,
    gracefulPollMs = 150,
    forcePolls = 15,
    forcePollMs = 100,
    winPolls = 30,
    winPollMs = 120,
  } = {},
) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) {
    return { terminated: true, forced: false, reason: 'invalid_pid' };
  }
  if (!pidAliveFn(numPid)) {
    return { terminated: true, forced: false, reason: 'already_exited' };
  }

  if (platform === 'win32') {
    try {
      winTaskkillFn(numPid);
    } catch {
      try {
        signalFn(numPid);
      } catch {
        // ignore
      }
    }
    for (let i = 0; i < winPolls; i += 1) {
      if (!pidAliveFn(numPid)) return { terminated: true, forced: false };
      await sleep(winPollMs);
    }
    const stillAlive = pidAliveFn(numPid);
    return {
      terminated: !stillAlive,
      forced: true,
      ...(stillAlive ? { reason: 'process_still_alive_after_taskkill' } : {}),
    };
  }

  try {
    signalFn(numPid, 'SIGTERM');
  } catch {
    // ignore
  }
  for (let i = 0; i < gracefulPolls; i += 1) {
    if (!pidAliveFn(numPid)) return { terminated: true, forced: false };
    await sleep(gracefulPollMs);
  }
  if (pidAliveFn(numPid)) {
    try {
      signalFn(numPid, 'SIGKILL');
    } catch {
      // ignore
    }
    for (let i = 0; i < forcePolls; i += 1) {
      if (!pidAliveFn(numPid)) return { terminated: true, forced: true };
      await sleep(forcePollMs);
    }
    const stillAlive = pidAliveFn(numPid);
    return {
      terminated: !stillAlive,
      forced: true,
      ...(stillAlive ? { reason: 'process_still_alive_after_sigkill' } : {}),
    };
  }
  return { terminated: true, forced: false };
}

export function resolveBrowserOpenCommand(url, { env = process.env, platform = process.platform } = {}) {
  if (String(env?.GOBLIN_NO_OPEN || '') === '1') return null;
  if (platform === 'darwin') {
    return { command: 'open', args: [url], options: { detached: true, stdio: 'ignore' } };
  }
  if (platform === 'win32') {
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `start "" "${url}"`],
      options: { detached: true, stdio: 'ignore', windowsHide: true },
    };
  }
  if (platform === 'linux') {
    // Only attempt desktop browser launch when a graphical session is present; remain silent on headless hosts
    if (!String(env?.DISPLAY || '').trim() && !String(env?.WAYLAND_DISPLAY || '').trim()) {
      return null;
    }
    return { command: 'xdg-open', args: [url], options: { detached: true, stdio: 'ignore' } };
  }
  return null;
}

function maybeOpenBrowser(url, { env = process.env, platform = process.platform } = {}) {
  const spec = resolveBrowserOpenCommand(url, { env, platform });
  if (!spec) return;
  try {
    const opener = spawn(spec.command, spec.args, spec.options);
    opener.on('error', () => {});
    opener.unref();
  } catch {
    // ignore browser-open errors on headless hosts
  }
}

export function verifyPackagedManifest(repoRoot = REPO_ROOT) {
  const manifestPath = path.join(repoRoot, 'MANIFEST.sha256');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, message: `MANIFEST.sha256 not found in ${repoRoot}` };
  }
  const lines = fs
    .readFileSync(manifestPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let checked = 0;
  for (const line of lines) {
    const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!m) {
      return { ok: false, message: `Malformed MANIFEST.sha256 entry: ${line}` };
    }
    const expected = m[1].toLowerCase();
    const relPath = m[2].trim();
    const fullPath = path.join(repoRoot, ...relPath.split('/'));
    if (!fs.existsSync(fullPath)) {
      return { ok: false, message: `Missing packaged file: ${relPath}` };
    }
    const actual = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
    if (actual !== expected) {
      return { ok: false, message: `SHA-256 mismatch on ${relPath}: expected ${expected}, got ${actual}` };
    }
    checked += 1;
  }
  return {
    ok: true,
    checked,
    message: `[OK] Verified SHA-256 integrity of ${checked} packaged files against MANIFEST.sha256.`,
  };
}

export function parseLauncherCliArgs(argv = []) {
  const positional = [];
  let port = null;
  let useOsAppData = null;
  let sawUseOsAppData = false;
  let sawPortable = false;
  let openBrowser = false;
  let startupTimeoutMs = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--use-os-appdata' || arg === '-UseOsAppData') {
      sawUseOsAppData = true;
      useOsAppData = true;
    } else if (arg === '--portable' || arg === '-Portable') {
      sawPortable = true;
      useOsAppData = false;
    } else if (arg === '--open-browser' || arg === '-OpenBrowser') {
      openBrowser = true;
    } else if ((arg === '--port' || arg === '-Port') && argv[i + 1] !== undefined) {
      const p = Number(argv[i + 1]);
      if (Number.isInteger(p) && p > 0 && p <= 65535) port = p;
      i += 1;
    } else if (arg.startsWith('--port=')) {
      const p = Number(arg.slice('--port='.length));
      if (Number.isInteger(p) && p > 0 && p <= 65535) port = p;
    } else if (arg === '--startup-timeout-ms' && argv[i + 1] !== undefined) {
      const t = Number(argv[i + 1]);
      if (Number.isFinite(t) && t >= 200) startupTimeoutMs = Math.floor(t);
      i += 1;
    } else {
      positional.push(arg);
    }
  }

  return {
    action: (positional[0] || 'status').toLowerCase(),
    outputPath: positional[1] || '',
    port,
    useOsAppData,
    storageModeConflict: sawUseOsAppData && sawPortable,
    openBrowser,
    startupTimeoutMs,
  };
}

/**
 * Builds child environment for `src/server.mjs` without injecting synthetic
 * `GOBLIN_PROFILE_DIR` / `GOBLIN_WORKSPACE_BASE` values when the caller did not set them,
 * preserving the single shared path resolution contract (`portable` vs `os_appdata` vs `custom_override`).
 *
 * Precedence:
 *   1. Explicit CLI storage-mode selection (`useOsAppData === true` or `useOsAppData === false`)
 *      ALWAYS overrides inherited `GOBLIN_USE_OS_APPDATA`.
 *   2. Otherwise, inherited `GOBLIN_USE_OS_APPDATA=1` selects OS AppData; unset/other selects portable.
 *   3. Explicit `GOBLIN_PROFILE_DIR` / `GOBLIN_WORKSPACE_BASE` in `baseEnv` are preserved untouched
 *      and always retain highest precedence inside `resolveRuntimeConfig`.
 */
export function buildServerChildEnv({ baseEnv = process.env, config, useOsAppData = null, launchInstanceId } = {}) {
  const childEnv = { ...baseEnv };
  childEnv.GOBLIN_PORT = String(config.port);
  childEnv.GOBLIN_OLLAMA_URL = config.ollamaUrl;
  childEnv.GOBLIN_LAUNCH_INSTANCE_ID = launchInstanceId;
  if (useOsAppData === true) {
    childEnv.GOBLIN_USE_OS_APPDATA = '1';
  } else if (useOsAppData === false) {
    delete childEnv.GOBLIN_USE_OS_APPDATA;
  } else if (String(baseEnv?.GOBLIN_USE_OS_APPDATA || '').trim() === '1') {
    childEnv.GOBLIN_USE_OS_APPDATA = '1';
  } else {
    delete childEnv.GOBLIN_USE_OS_APPDATA;
  }
  return childEnv;
}

export async function runLauncherCommand(
  rawArgv = process.argv.slice(2),
  {
    repoRoot = REPO_ROOT,
    env = process.env,
    platform = process.platform,
    stdout = (line) => console.log(line),
    stderr = (line) => console.error(line),
    ownershipVerifier = verifyOwnedGoblinProcess,
    terminator = terminateVerifiedProcess,
  } = {},
) {
  const parsed = parseLauncherCliArgs(rawArgv);
  if (parsed.storageModeConflict) {
    stderr(
      '[ERROR] Conflicting storage-mode flags: specify either --portable/-Portable or --use-os-appdata/-UseOsAppData, not both.',
    );
    return 2;
  }
  const config = resolveRuntimeConfig({
    repoRoot,
    env,
    platform,
    ...(parsed.port != null ? { port: parsed.port } : {}),
    ...(parsed.useOsAppData != null ? { useOsAppData: parsed.useOsAppData } : {}),
  });
  const statePaths = resolveLauncherStatePaths(config, { platform });
  const baseUrl = `http://${config.host}:${config.port}`;
  const logCandidates = platform === 'win32' ? [statePaths.stderrLog, statePaths.stdoutLog] : [statePaths.logFile];

  if (parsed.action === 'paths') {
    stdout(
      JSON.stringify(
        {
          version: APP_VERSION,
          mode: config.dataLocationMode,
          profile_mode: config.profileLocationMode,
          workspace_mode: config.workspaceLocationMode,
          repo_root: config.repoRoot,
          profile_dir: config.profileDir,
          workspace_base: config.workspaceBase,
          port: config.port,
          url: baseUrl,
          pid_file: statePaths.pidFile,
          instance_file: statePaths.instanceFile,
          log_file: platform === 'win32' ? statePaths.stdoutLog : statePaths.logFile,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (parsed.action === 'prereq') {
    const pre = await verifyRuntimePrerequisites();
    if (!pre.ok) {
      stderr(`[ERROR] ${pre.message}`);
      return 1;
    }
    stdout(`[OK] ${pre.message}`);
    return 0;
  }

  if (parsed.action === 'verify') {
    const ver = verifyPackagedManifest(repoRoot);
    if (!ver.ok) {
      stderr(`[ERROR] ${ver.message}`);
      return 1;
    }
    stdout(ver.message);
    return 0;
  }

  const doStop = async () => {
    const state = readLauncherState(statePaths);
    let candidatePid = state.pid;
    let candidateInstanceId = state.instance?.launch_instance_id || null;

    if (!candidatePid) {
      // Check if an owned instance for THIS exact (repoRoot, profileDir) is running on config.port even without pidFile
      const liveHealth = await inspectHealthzEndpoint({ host: config.host, port: config.port });
      const liveMatch = evaluateHealthzMatch(
        liveHealth,
        { expectedRepoRoot: config.repoRoot, expectedProfileDir: config.profileDir },
        { platform },
      );
      if (liveMatch.matched && liveMatch.actualPid > 0) {
        candidatePid = liveMatch.actualPid;
        candidateInstanceId = liveMatch.actualInstanceId;
      } else {
        removeLauncherState(statePaths);
        stdout(`${LABEL} is not running.`);
        return 0;
      }
    }

    const ownership = await ownershipVerifier({
      pid: candidatePid,
      repoRoot: config.repoRoot,
      profileDir: config.profileDir,
      port: state.instance?.port || config.port,
      expectedInstanceId: candidateInstanceId,
      platform,
    });

    if (!ownership.alive) {
      removeLauncherState(statePaths);
      stdout(`${LABEL} is not running (cleaned stale PID record ${candidatePid}).`);
      return 0;
    }

    if (!ownership.owned) {
      // CRITICAL SAFETY INVARIANT: Never signal an unowned, contradictory, or inconclusive PID!
      if (ownership.reason === 'unrelated_process_on_pid') {
        removeLauncherState(statePaths);
        stderr(
          `[WARN] Refusing to terminate PID ${candidatePid}: ownership verification failed (${ownership.reason}). Cleaned stale launcher state without signaling PID ${candidatePid}.`,
        );
        return 0;
      }
      stderr(
        `[ERROR] Refusing to terminate PID ${candidatePid}: ownership verification failed (${ownership.reason}${ownership.detail ? ` — ${ownership.detail}` : ''}). No signal was sent and launcher state was preserved.`,
      );
      return 1;
    }

    const termRes = await terminator(candidatePid, { platform });
    if (!termRes.terminated) {
      stderr(
        `[ERROR] Failed to confirm termination of PID ${candidatePid} (${termRes.reason || 'process_still_alive'}). Launcher state preserved.`,
      );
      return 1;
    }
    removeLauncherState(statePaths);

    // Wait briefly for kernel socket teardown so immediate `restart` does not race its own port release
    const stopPort = state.instance?.port || config.port;
    for (let i = 0; i < 15; i += 1) {
      const probe = await probeLoopbackPort({ host: config.host, port: stopPort, timeoutMs: 150 });
      if (!probe.occupied) break;
      await sleep(80);
    }

    stdout(`${LABEL} ${termRes.forced ? 'force-stopped' : 'stopped'} (PID ${candidatePid}).`);
    return 0;
  };

  const doStart = async () => {
    const pre = await verifyRuntimePrerequisites();
    if (!pre.ok) {
      stderr(`[ERROR] ${pre.message}`);
      return 1;
    }

    // 1. Inspect existing launcher state and live endpoint BEFORE spawning anything
    const state = readLauncherState(statePaths);
    if (state.pid) {
      const ownership = await ownershipVerifier({
        pid: state.pid,
        repoRoot: config.repoRoot,
        profileDir: config.profileDir,
        port: state.instance?.port || config.port,
        expectedInstanceId: state.instance?.launch_instance_id || null,
        platform,
      });
      const health = await inspectHealthzEndpoint({ host: config.host, port: config.port });
      const match = evaluateHealthzMatch(
        health,
        {
          expectedRepoRoot: config.repoRoot,
          expectedProfileDir: config.profileDir,
          expectedPid: state.pid,
          expectedInstanceId: state.instance?.launch_instance_id || null,
        },
        { platform },
      );
      if (ownership.alive && ownership.owned && match.matched) {
        stdout(`${LABEL} is already running (PID ${state.pid}) at ${baseUrl}`);
        if (parsed.openBrowser) maybeOpenBrowser(baseUrl, { env, platform });
        return 0;
      }
      if (!ownership.alive || ownership.reason === 'unrelated_process_on_pid') {
        // Stale or recycled PID file — clean our state record without signaling unowned processes
        removeLauncherState(statePaths);
      } else if (!ownership.owned) {
        stderr(
          `[ERROR] Cannot start VOOL GOBLIN: existing launcher state PID ${state.pid} failed ownership verification (${ownership.reason}${ownership.detail ? ` — ${ownership.detail}` : ''}).`,
        );
        return 1;
      } else if (ownership.alive && ownership.owned && !match.matched) {
        // Owned process from a previous port/wedged state — stop it cleanly before fresh start
        const termRes = await terminator(state.pid, { platform });
        if (!termRes.terminated) {
          stderr(
            `[ERROR] Failed to confirm termination of previous GOBLIN PID ${state.pid} (${termRes.reason || 'process_still_alive'}). Aborting start.`,
          );
          return 1;
        }
        removeLauncherState(statePaths);
      }
    }

    // 2. Check whether target loopback port is already occupied BEFORE spawning
    const preHealth = await inspectHealthzEndpoint({ host: config.host, port: config.port, timeoutMs: 900 });
    const preMatch = evaluateHealthzMatch(
      preHealth,
      { expectedRepoRoot: config.repoRoot, expectedProfileDir: config.profileDir },
      { platform },
    );
    if (preMatch.matched && preMatch.actualPid > 0) {
      const ownCheck = await ownershipVerifier({
        pid: preMatch.actualPid,
        repoRoot: config.repoRoot,
        profileDir: config.profileDir,
        port: config.port,
        expectedInstanceId: preMatch.actualInstanceId || null,
        platform,
      });
      if (ownCheck.alive && ownCheck.owned) {
        writeLauncherState(statePaths, {
          pid: preMatch.actualPid,
          launch_instance_id: preMatch.actualInstanceId || null,
          profile_identity_hash: computeProfileIdentityHash(config.profileDir, { platform }),
          port: config.port,
          url: baseUrl,
          data_location_mode: config.dataLocationMode,
          repo_root: config.repoRoot,
          profile_dir: config.profileDir,
          workspace_base: config.workspaceBase,
          started_at: preMatch.data?.started_at || new Date().toISOString(),
        });
        stdout(`${LABEL} is already running (PID ${preMatch.actualPid}) at ${baseUrl}`);
        if (parsed.openBrowser) maybeOpenBrowser(baseUrl, { env, platform });
        return 0;
      }
    }
    if (preHealth.reachable && !preMatch.matched) {
      stderr(
        `[ERROR] Cannot start VOOL GOBLIN on ${baseUrl}: port ${config.port} is already occupied (${preMatch.reason}). Choose a free GOBLIN_PORT.`,
      );
      return 1;
    }

    const portProbe = await probeLoopbackPort({ host: config.host, port: config.port });
    if (portProbe.occupied) {
      stderr(
        `[ERROR] Cannot start VOOL GOBLIN on ${baseUrl}: loopback port ${config.port} is already in use (${portProbe.method}). Choose a free GOBLIN_PORT.`,
      );
      return 1;
    }

    // 3. Spawn background server bound to a fresh cryptographic launch_instance_id & profile identity hash
    fs.mkdirSync(config.profileDir, { recursive: true, mode: 0o700 });
    const launchInstanceId = `inst_${crypto.randomUUID()}`;
    const profileIdentityHash = computeProfileIdentityHash(config.profileDir, { platform });
    const childEnv = buildServerChildEnv({
      baseEnv: env,
      config,
      useOsAppData: parsed.useOsAppData,
      launchInstanceId,
    });
    const serverArgs = buildServerChildArgs({
      repoRoot: config.repoRoot,
      profileDir: config.profileDir,
      launchInstanceId,
      platform,
    });
    const serverEntry = serverArgs[0];

    let outFd = null;
    let errFd = null;
    let child = null;
    try {
      if (platform === 'win32') {
        outFd = fs.openSync(statePaths.stdoutLog, 'a', 0o600);
        errFd = fs.openSync(statePaths.stderrLog, 'a', 0o600);
        child = spawn(process.execPath, serverArgs, {
          cwd: config.repoRoot,
          env: childEnv,
          detached: true,
          windowsHide: true,
          stdio: ['ignore', outFd, errFd],
        });
      } else {
        outFd = fs.openSync(statePaths.logFile, 'a', 0o600);
        child = spawn(process.execPath, serverArgs, {
          cwd: config.repoRoot,
          env: childEnv,
          detached: true,
          stdio: ['ignore', outFd, outFd],
        });
      }
    } finally {
      if (outFd !== null) {
        try {
          fs.closeSync(outFd);
        } catch {
          // ignore
        }
      }
      if (errFd !== null) {
        try {
          fs.closeSync(errFd);
        } catch {
          // ignore
        }
      }
    }

    if (!child || !child.pid) {
      removeLauncherState(statePaths);
      stderr(`[ERROR] Failed to spawn background Node.js server process for ${serverEntry}.`);
      return 1;
    }

    const spawnedPid = child.pid;
    let childExited = false;
    let childExitCode = null;
    let childExitSignal = null;
    let spawnErr = null;
    child.once('exit', (code, sig) => {
      childExited = true;
      childExitCode = code;
      childExitSignal = sig;
    });
    child.once('error', (err) => {
      spawnErr = err;
      childExited = true;
    });

    writeLauncherState(statePaths, {
      pid: spawnedPid,
      launch_instance_id: launchInstanceId,
      profile_identity_hash: profileIdentityHash,
      port: config.port,
      url: baseUrl,
      data_location_mode: config.dataLocationMode,
      repo_root: config.repoRoot,
      profile_dir: config.profileDir,
      workspace_base: config.workspaceBase,
      started_at: new Date().toISOString(),
    });

    const timeoutMs =
      parsed.startupTimeoutMs ||
      Math.max(500, Number(env?.GOBLIN_STARTUP_TIMEOUT_MS) || 8000);
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (childExited || !isPidAlive(spawnedPid)) {
        removeLauncherState(statePaths);
        const tail = readLogTail(logCandidates);
        const reason = spawnErr
          ? spawnErr.message
          : `Server process (PID ${spawnedPid}) exited during startup (code=${childExitCode ?? 'null'}, signal=${childExitSignal ?? 'null'})`;
        stderr(`[ERROR] ${reason}.${tail ? `\n--- Log tail ---\n${tail}` : ''}`);
        return 1;
      }

      const health = await inspectHealthzEndpoint({ host: config.host, port: config.port, timeoutMs: 1000 });
      if (health.reachable) {
        const match = evaluateHealthzMatch(
          health,
          {
            expectedRepoRoot: config.repoRoot,
            expectedProfileDir: config.profileDir,
            expectedPid: spawnedPid,
            expectedInstanceId: launchInstanceId,
          },
          { platform },
        );
        if (match.matched) {
          child.unref();
          stdout(`${LABEL} started (PID ${spawnedPid})`);
          stdout(`Instance:  ${launchInstanceId}`);
          stdout(`URL:       ${baseUrl}`);
          stdout(`Mode:      ${config.dataLocationMode}`);
          stdout(`Profile:   ${config.profileDir}`);
          stdout(`Workspace: ${config.workspaceBase}`);
          stdout(`Log:       ${platform === 'win32' ? statePaths.stdoutLog : statePaths.logFile}`);
          if (parsed.openBrowser) maybeOpenBrowser(baseUrl, { env, platform });
          return 0;
        }

        // Another service/process answered on our port during startup race!
        let cleanupConfirmed = true;
        if (!childExited && isPidAlive(spawnedPid)) {
          const termRes = await terminator(spawnedPid, { platform });
          cleanupConfirmed = termRes.terminated;
        }
        if (cleanupConfirmed) {
          removeLauncherState(statePaths);
        }
        stderr(
          `[ERROR] Startup aborted: ${baseUrl}/healthz answered from a different process/service (${match.reason}).${cleanupConfirmed ? '' : ` Warning: spawned PID ${spawnedPid} did not confirm exit.`}`,
        );
        return 1;
      }

      await sleep(100);
    }

    // Startup timed out without verified `/healthz` — terminate ONLY our spawned child & clean state if confirmed exited
    let timeoutCleanupConfirmed = true;
    if (!childExited && isPidAlive(spawnedPid)) {
      const termRes = await terminator(spawnedPid, { platform });
      timeoutCleanupConfirmed = termRes.terminated;
    }
    if (timeoutCleanupConfirmed) {
      removeLauncherState(statePaths);
    }
    const tail = readLogTail(logCandidates);
    stderr(
      `[ERROR] Timed out after ${timeoutMs}ms waiting for verified /healthz from PID ${spawnedPid} (${launchInstanceId}) at ${baseUrl}/healthz.${timeoutCleanupConfirmed ? '' : ` Warning: spawned PID ${spawnedPid} did not confirm exit.`}${tail ? `\n--- Log tail ---\n${tail}` : ''}`,
    );
    return 1;
  };

  if (parsed.action === 'start') {
    return doStart();
  }

  if (parsed.action === 'stop') {
    return doStop();
  }

  if (parsed.action === 'restart') {
    const stopCode = await doStop();
    if (stopCode !== 0) return stopCode;
    return doStart();
  }

  if (parsed.action === 'status') {
    const state = readLauncherState(statePaths);
    const health = await inspectHealthzEndpoint({ host: config.host, port: config.port, timeoutMs: 1200 });
    const match = evaluateHealthzMatch(
      health,
      {
        expectedRepoRoot: config.repoRoot,
        expectedProfileDir: config.profileDir,
        ...(state.pid ? { expectedPid: state.pid } : {}),
        ...(state.instance?.launch_instance_id ? { expectedInstanceId: state.instance.launch_instance_id } : {}),
      },
      { platform },
    );

    if (match.matched && match.actualPid > 0 && isPidAlive(match.actualPid)) {
      stdout(`${LABEL} is running (PID ${match.actualPid}) at ${baseUrl}`);
      stdout(JSON.stringify(match.data));
      return 0;
    }

    if (state.pid && !isPidAlive(state.pid)) {
      stdout(`${LABEL} is stopped (stale PID record ${state.pid} in ${statePaths.pidFile}).`);
    } else if (health.reachable && !match.matched) {
      stdout(`${LABEL} is stopped (port ${config.port} is occupied by another service: ${match.reason}).`);
    } else {
      stdout(`${LABEL} is stopped.`);
    }
    return 1;
  }

  if (parsed.action === 'export') {
    const state = readLauncherState(statePaths);
    const health = await inspectHealthzEndpoint({ host: config.host, port: config.port, timeoutMs: 1500 });
    const match = evaluateHealthzMatch(
      health,
      {
        expectedRepoRoot: config.repoRoot,
        expectedProfileDir: config.profileDir,
        ...(state.pid ? { expectedPid: state.pid } : {}),
      },
      { platform },
    );
    if (!match.matched) {
      stderr(
        `[ERROR] Verified VOOL GOBLIN instance for profile ${config.profileDir} is not running at ${baseUrl} (${match.reason}). Start it first.`,
      );
      return 1;
    }
    const outFile = parsed.outputPath
      ? path.resolve(parsed.outputPath)
      : path.join(config.repoRoot, 'outputs', 'diagnostic-bundle.json');
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const res = await fetch(`${baseUrl}/api/diagnostics/bundle`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      stderr(`[ERROR] Diagnostic bundle request failed with HTTP ${res.status}.`);
      return 1;
    }
    const bundle = await res.json();
    fs.writeFileSync(outFile, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
    stdout(`Exported privacy-safe diagnostic bundle to ${outFile}`);
    return 0;
  }

  if (parsed.action === 'foreground') {
    const pre = await verifyRuntimePrerequisites();
    if (!pre.ok) {
      stderr(`[ERROR] ${pre.message}`);
      return 1;
    }
    const portProbe = await probeLoopbackPort({ host: config.host, port: config.port });
    if (portProbe.occupied) {
      stderr(
        `[ERROR] Cannot start VOOL GOBLIN in foreground on ${baseUrl}: loopback port ${config.port} is already occupied.`,
      );
      return 1;
    }
    const launchInstanceId = `inst_${crypto.randomUUID()}`;
    const childEnv = buildServerChildEnv({
      baseEnv: env,
      config,
      useOsAppData: parsed.useOsAppData,
      launchInstanceId,
    });
    const serverArgs = buildServerChildArgs({
      repoRoot: config.repoRoot,
      profileDir: config.profileDir,
      launchInstanceId,
      platform,
    });
    const code = await new Promise((resolve) => {
      const fg = spawn(process.execPath, serverArgs, {
        cwd: config.repoRoot,
        env: childEnv,
        stdio: 'inherit',
      });
      const forwardSig = (sig) => {
        try {
          fg.kill(sig);
        } catch {
          // ignore
        }
      };
      process.on('SIGINT', () => forwardSig('SIGINT'));
      process.on('SIGTERM', () => forwardSig('SIGTERM'));
      fg.on('exit', (exitCode) => resolve(exitCode ?? 1));
      fg.on('error', () => resolve(1));
    });
    return code;
  }

  if (parsed.action === 'smoke') {
    const pre = await verifyRuntimePrerequisites();
    if (!pre.ok) {
      stderr(`[ERROR] ${pre.message}`);
      return 1;
    }
    const packedSmoke = path.join(config.repoRoot, 'scripts', 'windows_kas049_verify.mjs');
    const repoSmoke = path.join(config.repoRoot, 'scripts', 'foundation_018', 'windows_kas049_verify.mjs');
    const smokeScript = fs.existsSync(packedSmoke) ? packedSmoke : repoSmoke;
    if (!fs.existsSync(smokeScript)) {
      stderr(`[ERROR] Smoke verification script not found at ${smokeScript}`);
      return 1;
    }
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [smokeScript], {
        cwd: config.repoRoot,
        env,
        stdio: 'inherit',
      });
      child.on('exit', (exitCode) => resolve(exitCode ?? 1));
      child.on('error', () => resolve(1));
    });
    return code;
  }

  stderr(
    'Usage: goblin {start|stop|restart|status|foreground|verify|smoke|prereq|paths|export [output_path]} [--port <N>] [--portable | --use-os-appdata] [--open-browser]',
  );
  return 2;
}

const isDirectMain =
  process.argv[1] &&
  (() => {
    try {
      return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
    } catch {
      return path.resolve(process.argv[1]) === __filename;
    }
  })();

if (isDirectMain) {
  runLauncherCommand()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[ERROR] ${err?.message || String(err)}`);
      process.exitCode = 1;
    });
}
