/**
 * VOOL CLI v1.2 — Attach-or-Spawn Loopback Daemon Bridge (`X-Goblin-Session` + WAL Checkpoint Shutdown, `< 400` LOC)
 *
 * Architectural invariant: NEVER duplicates prompt assembly, tool execution, or sandbox logic.
 * Connects to a running verified VOOL daemon via `launcher_ctl.mjs` + `X-Goblin-Session`, OR boots
 * an ephemeral in-process `createGoblinServer({ host: '127.0.0.1', port: 0, requireSessionAuth: true })`.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { APP_CODENAME, REPO_ROOT, resolveDefaultUserDataPaths, resolveLauncherStatePaths, resolveRuntimeConfig, verifyRuntimePrerequisites } from '../config.mjs';
import { canonicalizeComparablePath, evaluateHealthzMatch, readLauncherState } from '../launcher_ctl.mjs';

const STRICT_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateStrictLoopbackAttachUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Invalid GOBLIN_CLI_ATTACH_URL: expected an http://127.0.0.1:<port> loopback URL.');
  }
  const hostLower = u.hostname.toLowerCase();
  if (u.protocol !== 'http:' || u.username || u.password || !STRICT_LOOPBACK_HOSTS.has(hostLower) || (u.pathname && u.pathname !== '/') || u.search || u.hash) {
    throw new Error(`Refusing non-loopback GOBLIN_CLI_ATTACH_URL (${u.protocol}//${u.hostname}): only http:// on 127.0.0.1, localhost, or [::1] is permitted.`);
  }
  const port = Number(u.port || 80);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('Invalid GOBLIN_CLI_ATTACH_URL port.');
  }
  const connectHost = hostLower.startsWith('[') && hostLower.endsWith(']') ? hostLower.slice(1, -1) : hostLower;
  const hostHeaderHost = connectHost === '::1' ? '[::1]' : connectHost;
  return { connectHost, hostHeaderHost, port, baseUrl: `http://${hostHeaderHost}:${port}` };
}

function isDirWritable(dirPath) {
  if (!dirPath) return false;
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isPackagedDesktopRuntimeRoot(repoRoot) {
  const s = String(repoRoot || '');
  if (/[/\\][^/\\]+\.app[/\\]Contents[/\\]Resources(?:[/\\]|$)/i.test(s) || /[/\\]resources[/\\]runtime(?:[/\\]|$)/i.test(s)) return true;
  if (/[/\\](?:node_modules|_npx|Cellar|homebrew)[/\\]/i.test(s)) return true;
  try {
    const provPath = path.join(s, 'BUILD-PROVENANCE.json');
    if (fs.existsSync(provPath)) {
      const prov = JSON.parse(fs.readFileSync(provPath, 'utf8'));
      if (prov?.package_target === 'tauri-v2-desktop') return true;
    }
  } catch {}
  return false;
}

async function hasVerifiedLiveDaemon(profileDir, platform) {
  const st = readLauncherState(resolveLauncherStatePaths({ profileDir }, { platform }));
  const port = Number(st.instance?.port || 0);
  const tok = typeof st.instance?.session_token === 'string' ? st.instance.session_token.trim() : '';
  const instId = typeof st.instance?.launch_instance_id === 'string' ? st.instance.launch_instance_id.trim() : '';
  if (!port || !tok || !instId) return false;
  const h = await httpJsonRequest({ host: '127.0.0.1', port, method: 'GET', pathname: '/healthz', sessionToken: tok, timeoutMs: 650 }).catch(() => null);
  if (!h?.ok || h.json?.auth_required === true || h.json?.provenance?.codename !== APP_CODENAME) return false;
  return h.json?.instance?.launch_instance_id === instId &&
    evaluateHealthzMatch({ reachable: true, statusCode: h.status, json: h.json }, { expectedRepoRoot: null, expectedProfileDir: profileDir, expectedPid: st.pid || null, expectedInstanceId: instId }, { platform }).matched;
}

export async function detectPreferredUseOsAppData({ env = process.env, platform = process.platform, repoRoot = REPO_ROOT, explicitUseOsAppData = null, explicitProfileDir = null } = {}) {
  if (explicitProfileDir || env?.GOBLIN_PROFILE_DIR) return explicitUseOsAppData;
  if (typeof explicitUseOsAppData === 'boolean') return explicitUseOsAppData;
  const rawEnv = String(env?.GOBLIN_USE_OS_APPDATA || '').trim();
  if (rawEnv === '1') return true;
  if (rawEnv === '0') return false;
  if (isPackagedDesktopRuntimeRoot(repoRoot) || !isDirWritable(repoRoot)) return true;

  const portablePaths = resolveDefaultUserDataPaths({ platform, env, repoRoot, useOsAppData: false });
  const appDataPaths = resolveDefaultUserDataPaths({ platform, env, repoRoot, useOsAppData: true });
  const [livePortable, liveAppData] = await Promise.all([
    hasVerifiedLiveDaemon(portablePaths.profileDir, platform),
    hasVerifiedLiveDaemon(appDataPaths.profileDir, platform),
  ]);
  if (liveAppData && !livePortable) return true;
  if (livePortable) return false;

  const hasPortableDb =
    fs.existsSync(path.join(portablePaths.profileDir, 'goblin.instance.json')) ||
    fs.existsSync(path.join(portablePaths.profileDir, 'goblin.sqlite'));
  const hasAppDataDb =
    fs.existsSync(path.join(appDataPaths.profileDir, 'goblin.instance.json')) ||
    fs.existsSync(path.join(appDataPaths.profileDir, 'goblin.sqlite'));
  if (hasAppDataDb && !hasPortableDb) return true;
  return null;
}

function httpJsonRequest({ host = '127.0.0.1', hostHeader = null, port, method = 'GET', pathname, sessionToken, body = undefined, timeoutMs = 30_000 }) {
  return new Promise((resolve, reject) => {
    const payloadStr = body !== undefined ? JSON.stringify(body) : null;
    const fmtHost = hostHeader || (host === '::1' ? '[::1]' : host);
    const headers = {
      Host: `${fmtHost}:${port}`, Accept: 'application/json', Connection: 'close',
      ...(sessionToken ? { 'X-Goblin-Session': sessionToken } : {}),
      ...(payloadStr !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payloadStr, 'utf8') } : {}),
    };
    const req = http.request({ host, port: Number(port), path: pathname, method, headers, agent: false, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : {}; } catch { json = { raw }; }
        resolve({ ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300, status: res.statusCode || 0, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Loopback request ${method} ${pathname} timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    if (payloadStr !== null) req.write(payloadStr);
    req.end();
  });
}

function httpSseStream({ host = '127.0.0.1', hostHeader = null, port, method = 'POST', pathname, sessionToken, body = {}, onEvent, signal = null }) {
  return new Promise((resolve, reject) => {
    const payloadStr = JSON.stringify(body ?? {});
    const fmtHost = hostHeader || (host === '::1' ? '[::1]' : host);
    const headers = {
      Host: `${fmtHost}:${port}`,
      Accept: 'text/event-stream, application/json',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payloadStr, 'utf8'),
      Connection: 'close',
      ...(sessionToken ? { 'X-Goblin-Session': sessionToken } : {}),
    };
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    const req = http.request({ host, port: Number(port), path: pathname, method, headers, agent: false }, (res) => {
      const ct = String(res.headers['content-type'] || '').toLowerCase();
      if (!ct.includes('text/event-stream')) {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = {};
          try { json = raw ? JSON.parse(raw) : {}; } catch { json = { error: raw }; }
          if ((res.statusCode || 0) >= 400) {
            const err = new Error(json?.error || json?.message || `HTTP ${res.statusCode}`);
            err.status = res.statusCode;
            err.payload = json;
            finish(err);
          } else {
            finish(null, { nonSseJson: json, status: res.statusCode || 200 });
          }
        });
        return;
      }

      let buffer = '';
      let curEvent = 'message';
      let dataLines = [];
      const dispatchFrame = async (evName, rawData) => {
        let parsed = rawData;
        try { parsed = JSON.parse(rawData); } catch {}
        if (typeof onEvent === 'function') await onEvent(evName, parsed);
      };

      let chain = Promise.resolve();
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          if (line === '') {
            if (dataLines.length > 0) {
              const evSnap = curEvent || 'message';
              const dataSnap = dataLines.join('\n');
              curEvent = 'message';
              dataLines = [];
              chain = chain.then(() => dispatchFrame(evSnap, dataSnap));
            } else {
              curEvent = 'message';
            }
          } else if (line.startsWith('event:')) {
            curEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
          idx = buffer.indexOf('\n');
        }
      });
      res.on('end', () => {
        if (dataLines.length > 0) {
          const evSnap = curEvent || 'message';
          const dataSnap = dataLines.join('\n');
          curEvent = 'message';
          dataLines = [];
          chain = chain.then(() => dispatchFrame(evSnap, dataSnap));
        }
        chain
          .then(() => finish(null, { ok: true, status: res.statusCode || 200 }))
          .catch((e) => finish(e));
      });
      res.on('error', (e) => {
        if (signal?.aborted) finish(null, { aborted: true });
        else finish(e);
      });
    });

    const onAbort = () => {
      try { req.destroy(); } catch {}
      finish(null, { aborted: true });
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (e) => {
      if (signal?.aborted) finish(null, { aborted: true });
      else finish(e);
    });
    req.write(payloadStr);
    req.end();
  });
}

async function tryAttachRunningDaemon({ config, env = process.env, platform = process.platform }) {
  const statePaths = resolveLauncherStatePaths(config, { platform });
  const state = readLauncherState(statePaths);

  const rawAttachUrl = String(env?.GOBLIN_CLI_ATTACH_URL || '').trim();
  if (rawAttachUrl) {
    const parsedAttach = validateStrictLoopbackAttachUrl(rawAttachUrl);
    const fallbackTok = Number(state.instance?.port || 0) === parsedAttach.port ? String(state.instance?.session_token || '').trim() : '';
    const tok = String(env?.GOBLIN_CLI_SESSION_TOKEN || fallbackTok).trim();
    if (!tok) {
      throw new Error('GOBLIN_CLI_SESSION_TOKEN is required when GOBLIN_CLI_ATTACH_URL is set.');
    }
    const h = await httpJsonRequest({
      host: parsedAttach.connectHost,
      hostHeader: parsedAttach.hostHeaderHost,
      port: parsedAttach.port,
      method: 'GET',
      pathname: '/healthz',
      sessionToken: tok,
      timeoutMs: 1500,
    });
    if (!h.ok || h.json?.ok !== true || h.json?.auth_required === true || h.json?.provenance?.codename !== APP_CODENAME) {
      throw new Error(
        `Refusing GOBLIN_CLI_ATTACH_URL (${parsedAttach.baseUrl}): endpoint failed authenticated ${APP_CODENAME} /healthz verification.`,
      );
    }
    return {
      mode: 'attached',
      host: parsedAttach.connectHost,
      hostHeader: parsedAttach.hostHeaderHost,
      port: parsedAttach.port,
      baseUrl: parsedAttach.baseUrl,
      sessionToken: tok,
      health: h.json,
    };
  }

  const candidatePort = Number(state.instance?.port || config.port || 0);
  const candidateToken = typeof state.instance?.session_token === 'string' ? state.instance.session_token.trim() : '';
  const expectedInstanceId = typeof state.instance?.launch_instance_id === 'string' ? state.instance.launch_instance_id.trim() : '';
  if (!candidatePort || !candidateToken || !expectedInstanceId) return null;

  const expectedProfile = canonicalizeComparablePath(config.profileDir, { platform });
  if (state.instance?.profile_dir) {
    const stateProfile = canonicalizeComparablePath(state.instance.profile_dir, { platform });
    if (stateProfile && expectedProfile && stateProfile !== expectedProfile) return null;
  }

  const authed = await httpJsonRequest({
    host: config.host,
    port: candidatePort,
    method: 'GET',
    pathname: '/healthz',
    sessionToken: candidateToken,
    timeoutMs: 1200,
  }).catch(() => null);

  if (!authed?.ok || authed.json?.auth_required === true || authed.json?.provenance?.codename !== APP_CODENAME || authed.json?.instance?.launch_instance_id !== expectedInstanceId) {
    return null;
  }
  const match = evaluateHealthzMatch(
    { reachable: true, statusCode: authed.status, json: authed.json },
    {
      expectedRepoRoot: null,
      expectedProfileDir: config.profileDir,
      expectedPid: state.pid || null,
      expectedInstanceId,
    },
    { platform },
  );
  if (!match.matched) return null;

  return {
    mode: 'attached',
    host: config.host,
    hostHeader: config.host,
    port: candidatePort,
    baseUrl: `http://${config.host}:${candidatePort}`,
    sessionToken: candidateToken,
    health: authed.json,
  };
}

export async function connectOrSpawnGoblinDaemon({
  args = {},
  env = process.env,
  platform = process.platform,
  repoRoot = REPO_ROOT,
  serverOverrides = null,
} = {}) {
  const pre = await verifyRuntimePrerequisites();
  if (!pre.ok) {
    const err = new Error(pre.message);
    err.code = pre.error_code || 'prereq_failed';
    throw err;
  }

  const useOsAppData = await detectPreferredUseOsAppData({ env, platform, repoRoot, explicitUseOsAppData: args.useOsAppData ?? null, explicitProfileDir: args.profileDir || null });
  const config = resolveRuntimeConfig({
    repoRoot, env, platform,
    ...(args.profileDir ? { profileDir: args.profileDir } : {}),
    ...(useOsAppData !== null ? { useOsAppData } : {}),
    ...(args.port !== null && args.port !== undefined ? { port: args.port } : {}),
  });

  const attached = serverOverrides ? null : await tryAttachRunningDaemon({ config, env, platform });
  if (attached) {
    return {
      mode: 'attached',
      host: attached.host,
      port: attached.port,
      baseUrl: attached.baseUrl,
      sessionToken: attached.sessionToken,
      profileDir: config.profileDir,
      workspaceBase: config.workspaceBase,
      config,
      request: (method, pathname, body, opts = {}) =>
        httpJsonRequest({ host: attached.host, hostHeader: attached.hostHeader, port: attached.port, method, pathname, sessionToken: attached.sessionToken, body, ...opts }),
      streamSse: (pathname, body, onEvent, opts = {}) =>
        httpSseStream({ host: attached.host, hostHeader: attached.hostHeader, port: attached.port, method: 'POST', pathname, sessionToken: attached.sessionToken, body, onEvent, ...opts }),
      close: async () => {},
    };
  }

  const { createGoblinServer } = await import('../server.mjs');
  const app = createGoblinServer({
    repoRoot,
    env,
    platform,
    profileDir: config.profileDir,
    workspaceBase: config.workspaceBase,
    host: '127.0.0.1',
    port: 0,
    requireSessionAuth: true,
    openUrlDryRun: true,
    allowScanAutoStart: !process.env.NODE_TEST_CONTEXT,
    ...(serverOverrides || {}),
  });

  const started = await app.start();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.stop();
  };

  return {
    mode: 'ephemeral',
    host: started.host,
    port: started.port,
    baseUrl: started.url,
    sessionToken: started.sessionToken,
    profileDir: app.config.profileDir,
    workspaceBase: app.config.workspaceBase,
    config: app.config,
    request: (method, pathname, body, opts = {}) =>
      httpJsonRequest({ host: started.host, port: started.port, method, pathname, sessionToken: started.sessionToken, body, ...opts }),
    streamSse: (pathname, body, onEvent, opts = {}) =>
      httpSseStream({ host: started.host, port: started.port, method: 'POST', pathname, sessionToken: started.sessionToken, body, onEvent, ...opts }),
    close,
  };
}
