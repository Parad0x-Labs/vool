/**
 * VOOL CLI v1.2 - Local Web Workbench Daemon Launcher (`vool web` / `npx vool web`, `< 400` LOC)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  APP_CODENAME,
  APP_VERSION,
  REPO_ROOT,
  resolveLauncherStatePaths,
  resolveRuntimeConfig,
  verifyRuntimePrerequisites,
} from '../config.mjs';
import {
  buildServerChildArgs,
  buildServerChildEnv,
  computeProfileIdentityHash,
  evaluateHealthzMatch,
  isPidAlive,
  probeLoopbackPort,
  readLauncherState,
  removeLauncherState,
  terminateVerifiedProcess,
  verifyOwnedGoblinProcess,
  writeLauncherState,
} from '../launcher_ctl.mjs';
import { sanitizeTerminalText } from './cli_ansi_ui.mjs';
import { detectPreferredUseOsAppData } from './cli_daemon_bridge.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function allocateEphemeralLoopbackPort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function loopbackReqJson({ host = '127.0.0.1', port, pathname, method = 'GET', sessionToken = '', timeoutMs = 1500 }) {
  return new Promise((resolve) => {
    const headers = {
      Host: `${host}:${port}`,
      Accept: 'application/json',
      Connection: 'close',
      ...(method === 'POST' ? { 'Content-Length': '0', Origin: `http://${host}:${port}` } : {}),
      ...(sessionToken ? { 'X-Goblin-Session': sessionToken } : {}),
    };
    const req = http.request({ host, port: Number(port), path: pathname, method, headers, agent: false, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
        resolve({ reachable: true, ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300, statusCode: res.statusCode || 0, json });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ reachable: false, ok: false, statusCode: 0, json: null }); });
    req.on('error', () => resolve({ reachable: false, ok: false, statusCode: 0, json: null }));
    req.end();
  });
}

function hasActiveRuntimeTurns(schedJson) {
  if (!schedJson || typeof schedJson !== 'object') return false;
  const pools = Array.isArray(schedJson.pools) ? schedJson.pools : Object.values(schedJson.pools || {});
  if (pools.some((p) => Number(p?.active_count || p?.active?.length || 0) > 0 || Number(p?.waiting_count || p?.waiting?.length || 0) > 0)) {
    return true;
  }
  return Object.values(schedJson.chats_runtime || {}).some((c) => Boolean(c && (c.running || c.status === 'running' || c.active_turn_id)));
}

function shouldOpenWebBrowser({ args, ui, env, platform }) {
  if (args.printUrl || args.noOpen || args.json) return false;
  if (String(env?.GOBLIN_NO_OPEN || '') === '1' || env?.SSH_CONNECTION || env?.SSH_TTY) return false;
  if (!(ui?.stdin?.isTTY || ui?.stdout?.isTTY)) return false;
  if (platform === 'linux') return Boolean(String(env?.DISPLAY || '').trim() || String(env?.WAYLAND_DISPLAY || '').trim());
  return platform === 'darwin' || platform === 'win32';
}

function launchLocalWebBrowser(url, { platform = process.platform, env = process.env } = {}) {
  const [cmd, cmdArgs] =
    platform === 'darwin'
      ? ['/usr/bin/open', [url]]
      : platform === 'win32'
        ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore', windowsHide: true, env });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function inspectVerifiedProfileDaemon(config, statePaths, platform) {
  const state = readLauncherState(statePaths);
  const pid = Number(state.pid || 0);
  const port = Number(state.instance?.port || 0);
  const tok = typeof state.instance?.session_token === 'string' ? state.instance.session_token.trim() : '';
  const instId = typeof state.instance?.launch_instance_id === 'string' ? state.instance.launch_instance_id.trim() : '';
  if (!pid || !port || !tok || !instId || !isPidAlive(pid)) return null;
  const h = await loopbackReqJson({ host: config.host, port, pathname: '/healthz', sessionToken: tok, timeoutMs: 1200 });
  if (!h.ok || h.json?.auth_required === true || h.json?.provenance?.codename !== APP_CODENAME || h.json?.instance?.launch_instance_id !== instId) {
    return null;
  }
  const match = evaluateHealthzMatch(h, { expectedRepoRoot: null, expectedProfileDir: config.profileDir, expectedPid: pid, expectedInstanceId: instId }, { platform });
  if (!match.matched) return null;
  return { pid, port, sessionToken: tok, launchInstanceId: instId, baseUrl: `http://${config.host}:${port}`, health: h.json };
}

async function spawnDetachedWorkbenchDaemon({ config, useOsAppData, env, platform }) {
  fs.mkdirSync(config.profileDir, { recursive: true, mode: 0o700 });
  const statePaths = resolveLauncherStatePaths(config, { platform });
  const launchInstanceId = `inst_${crypto.randomUUID()}`;
  const profileIdentityHash = computeProfileIdentityHash(config.profileDir, { platform });
  const sessionToken = crypto.randomBytes(32).toString('hex');
  const bootNonce = crypto.randomBytes(32).toString('hex');
  const childEnv = buildServerChildEnv({ baseEnv: env, config, useOsAppData, launchInstanceId });
  childEnv.GOBLIN_PROFILE_DIR = config.profileDir;
  childEnv.GOBLIN_WORKSPACE_BASE = config.workspaceBase;
  childEnv.GOBLIN_IPC_HANDSHAKE = 'stdin';
  delete childEnv.GOBLIN_SESSION_TOKEN;
  delete childEnv.GOBLIN_BOOT_NONCE;
  delete childEnv.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;

  const serverArgs = buildServerChildArgs({ repoRoot: config.repoRoot, profileDir: config.profileDir, launchInstanceId, platform });
  let outFd = null, errFd = null, child = null;
  try {
    if (platform === 'win32') {
      outFd = fs.openSync(statePaths.stdoutLog, 'a', 0o600);
      errFd = fs.openSync(statePaths.stderrLog, 'a', 0o600);
      child = spawn(process.execPath, serverArgs, { cwd: config.repoRoot, env: childEnv, detached: true, windowsHide: true, stdio: ['pipe', outFd, errFd] });
    } else {
      outFd = fs.openSync(statePaths.logFile, 'a', 0o600);
      child = spawn(process.execPath, serverArgs, { cwd: config.repoRoot, env: childEnv, detached: true, windowsHide: true, stdio: ['pipe', outFd, outFd] });
    }
    child?.stdin?.end(`${JSON.stringify({ session_token: sessionToken, boot_nonce: bootNonce })}\n`);
  } finally {
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} }
    if (errFd !== null) { try { fs.closeSync(errFd); } catch {} }
  }
  if (!child || !child.pid) throw new Error('Failed to spawn VOOL Web Workbench background daemon.');

  const spawnedPid = child.pid;
  const baseUrl = `http://${config.host}:${config.port}`;
  let exited = false;
  child.once('exit', () => { exited = true; });
  child.once('error', () => { exited = true; });

  writeLauncherState(statePaths, {
    pid: spawnedPid, launch_instance_id: launchInstanceId, profile_identity_hash: profileIdentityHash,
    port: config.port, url: baseUrl, session_token: sessionToken, data_location_mode: config.dataLocationMode,
    repo_root: config.repoRoot, profile_dir: config.profileDir, workspace_base: config.workspaceBase, started_at: new Date().toISOString(),
  });

  const timeoutMs = Math.max(500, Number(env?.GOBLIN_STARTUP_TIMEOUT_MS) || 8000);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited || !isPidAlive(spawnedPid)) {
      removeLauncherState(statePaths);
      throw new Error(`VOOL Web Workbench daemon (PID ${spawnedPid}) exited during startup.`);
    }
    const h = await loopbackReqJson({ host: config.host, port: config.port, pathname: '/healthz', sessionToken, timeoutMs: 900 });
    if (h.ok && h.json?.instance?.launch_instance_id === launchInstanceId) {
      child.unref();
      return { pid: spawnedPid, port: config.port, baseUrl, authUrl: `${baseUrl}/?boot=${bootNonce}` };
    }
    await sleep(60);
  }
  await terminateVerifiedProcess(spawnedPid, { platform }).catch(() => {});
  removeLauncherState(statePaths);
  throw new Error(`Timed out after ${timeoutMs}ms waiting for VOOL Web Workbench daemon on ${baseUrl}.`);
}

export async function runVoolWebCommand({ args = {}, env = process.env, platform = process.platform, repoRoot = REPO_ROOT, ui }) {
  const pre = await verifyRuntimePrerequisites();
  if (!pre.ok) throw new Error(pre.message);

  const action = String(args.subArgs?.[0] || 'open').trim().toLowerCase();
  if (!['open', 'start', 'restart', 'status', 'stop'].includes(action)) {
    ui.stderr.write(`${ui.errStyle.red('[ERROR]')} Unknown 'vool web' action "${sanitizeTerminalText(action, { singleLine: true })}". Expected: open, start, restart, status, or stop.\n`);
    return 2;
  }

  const useOsAppData = await detectPreferredUseOsAppData({
    env, platform, repoRoot, explicitUseOsAppData: args.useOsAppData ?? null, explicitProfileDir: args.profileDir || null,
  });
  const baseConfig = resolveRuntimeConfig({
    repoRoot, env, platform,
    ...(args.profileDir ? { profileDir: args.profileDir } : {}),
    ...(useOsAppData !== null ? { useOsAppData } : {}),
    ...(args.port !== null && args.port !== undefined && args.port > 0 ? { port: args.port } : {}),
  });
  const statePaths = resolveLauncherStatePaths(baseConfig, { platform });
  const live = await inspectVerifiedProfileDaemon(baseConfig, statePaths, platform);

  if (action === 'status') {
    if (args.json) {
      ui.emitJsonl({ type: 'web_workbench', action: 'status', ok: Boolean(live), running: Boolean(live), pid: live?.pid || null, port: live?.port || null, base_url: live?.baseUrl || null, profile_dir: baseConfig.profileDir });
      return live ? 0 : 1;
    }
    if (live) ui.stdout.write(`${ui.style.green('✓')} VOOL Web Workbench is running (PID ${live.pid}) at ${live.baseUrl}\n`);
    else ui.stdout.write(`VOOL Web Workbench is stopped (profile: ${sanitizeTerminalText(baseConfig.profileDir, { singleLine: true })}).\n`);
    return live ? 0 : 1;
  }

  if (action === 'stop') {
    const state = readLauncherState(statePaths);
    const targetPid = live?.pid || state.pid;
    if (!targetPid) {
      removeLauncherState(statePaths);
      if (args.json) ui.emitJsonl({ type: 'web_workbench', action: 'stop', ok: true, stopped: false, already_stopped: true, profile_dir: baseConfig.profileDir });
      else ui.stdout.write('VOOL Web Workbench is already stopped.\n');
      return 0;
    }
    const own = live
      ? { alive: true, owned: true }
      : await verifyOwnedGoblinProcess({ pid: targetPid, repoRoot: baseConfig.repoRoot, profileDir: baseConfig.profileDir, port: state.instance?.port || baseConfig.port, expectedInstanceId: state.instance?.launch_instance_id || null, platform });
    if (!own.alive) {
      removeLauncherState(statePaths);
      if (args.json) ui.emitJsonl({ type: 'web_workbench', action: 'stop', ok: true, stopped: false, already_stopped: true, profile_dir: baseConfig.profileDir });
      else ui.stdout.write('VOOL Web Workbench is already stopped.\n');
      return 0;
    }
    if (!own.owned) throw new Error(`Refusing to stop PID ${targetPid}: process ownership verification failed (${own.reason || 'unverified'}).`);
    const term = await terminateVerifiedProcess(targetPid, { platform });
    if (!term.terminated) throw new Error(`Failed to terminate VOOL Web Workbench daemon PID ${targetPid}.`);
    removeLauncherState(statePaths);
    if (args.json) ui.emitJsonl({ type: 'web_workbench', action: 'stop', ok: true, stopped: true, pid: targetPid, profile_dir: baseConfig.profileDir });
    else ui.stdout.write(`${ui.style.green('✓')} Stopped VOOL Web Workbench daemon (PID ${targetPid}).\n`);
    return 0;
  }

  let targetPort = live?.port || (args.port === 0 ? 0 : baseConfig.port);
  let result = null;
  let mode = 'started';

  if (live) {
    if (action !== 'restart') {
      const minted = await loopbackReqJson({ host: baseConfig.host, port: live.port, pathname: '/api/session/boot-nonce', method: 'POST', sessionToken: live.sessionToken, timeoutMs: 1200 });
      if (minted.ok && typeof minted.json?.boot_nonce === 'string' && minted.json.boot_nonce.length === 64) {
        mode = 'attached';
        result = { pid: live.pid, port: live.port, baseUrl: live.baseUrl, authUrl: `${live.baseUrl}/?boot=${minted.json.boot_nonce}`, hasBootToken: true };
      }
    }
    if (!result) {
      const isDesktopShell = live.health?.host_summary?.desktop_shell === 'tauri-v2';
      const sched = await loopbackReqJson({ host: baseConfig.host, port: live.port, pathname: '/api/scheduler', sessionToken: live.sessionToken, timeoutMs: 900 });
      const busy = isDesktopShell || hasActiveRuntimeTurns(sched.json);
      if (busy && action !== 'restart') {
        mode = 'attached';
        result = { pid: live.pid, port: live.port, baseUrl: live.baseUrl, authUrl: live.baseUrl, hasBootToken: false };
      } else {
        await terminateVerifiedProcess(live.pid, { platform });
        removeLauncherState(statePaths);
        for (let i = 0; i < 15; i += 1) {
          if (!(await probeLoopbackPort({ host: baseConfig.host, port: live.port, timeoutMs: 120 })).occupied) break;
          await sleep(60);
        }
        if (args.port !== null && args.port !== undefined && args.port > 0) targetPort = args.port;
        else if (args.port === 0 || (await probeLoopbackPort({ host: baseConfig.host, port: live.port, timeoutMs: 150 })).occupied) {
          targetPort = await allocateEphemeralLoopbackPort(baseConfig.host);
        } else {
          targetPort = live.port;
        }
        mode = 'refreshed';
      }
    }
  }

  if (!result) {
    if (targetPort === 0) {
      targetPort = await allocateEphemeralLoopbackPort(baseConfig.host);
    } else {
      const probe = await probeLoopbackPort({ host: baseConfig.host, port: targetPort });
      if (probe.occupied) {
        if (args.port !== null && args.port !== undefined) {
          throw new Error(`Loopback port ${targetPort} is already in use. Pass --port 0 or another free port.`);
        }
        targetPort = await allocateEphemeralLoopbackPort(baseConfig.host);
      }
    }
    const spawnCfg = { ...baseConfig, port: targetPort };
    const started = await spawnDetachedWorkbenchDaemon({ config: spawnCfg, useOsAppData, env, platform });
    result = { ...started, hasBootToken: true };
  }

  const opened = shouldOpenWebBrowser({ args, ui, env, platform }) ? launchLocalWebBrowser(result.authUrl, { platform, env }) : false;
  if (args.json) {
    ui.emitJsonl({
      type: 'web_workbench', ok: true, mode, pid: result.pid, port: result.port,
      base_url: result.baseUrl, url: result.authUrl, auth_boot_token: result.hasBootToken,
      browser_opened: opened, profile_dir: baseConfig.profileDir,
    });
  } else if (args.printUrl) {
    ui.stdout.write(`${result.authUrl}\n`);
  } else {
    const s = ui.style;
    ui.stdout.write(`${s.bold(`VOOL Web Workbench v${APP_VERSION}`)} (${mode} on loopback PID ${result.pid})\n`);
    ui.stdout.write(`  Workbench URL: ${s.cyan(result.authUrl)}\n`);
    ui.stdout.write(`  Profile:       ${sanitizeTerminalText(baseConfig.profileDir, { singleLine: true })}\n`);
    ui.stdout.write(`  Stop Daemon:   vool web stop\n`);
  }
  return 0;
}
