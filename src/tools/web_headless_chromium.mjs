import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const HEADLESS_BROWSER_TIMEOUT_MS = 15_000;
const DEFAULT_HEADLESS_MAX_BYTES = 2 * 1024 * 1024;
const BLOCKED_REDIRECT_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);
const HEADLESS_BROWSER_CANDIDATES = Object.freeze([
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
]);

export function findLocalChromiumBinary({ env = process.env, platform = process.platform, pathExists = fs.existsSync } = {}) {
  const override = typeof env?.GOBLIN_HEADLESS_BROWSER_BIN === 'string' ? env.GOBLIN_HEADLESS_BROWSER_BIN.trim() : '';
  if (override) {
    if (override === 'none' || override === 'off' || override === 'disabled') return null;
    return pathExists(override) ? override : null;
  }
  if (platform === 'win32') {
    const roots = [...new Set([
      env?.ProgramW6432, env?.ProgramFiles || 'C:\\Program Files',
      env?.['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', env?.LOCALAPPDATA,
    ].filter(Boolean))];
    for (const rel of [
      'Google\\Chrome\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    ]) {
      for (const root of roots) {
        const cand = path.win32.join(root, rel);
        if (pathExists(cand)) return cand;
      }
    }
  }
  for (const cand of HEADLESS_BROWSER_CANDIDATES) {
    if (pathExists(cand)) return cand;
  }
  return null;
}

async function startSsrfValidatingProxy({ allowedTestOrigins = new Set(), validatePublicUrlFn, isPrivateOrReservedIpFn } = {}) {
  if (typeof validatePublicUrlFn !== 'function' || typeof isPrivateOrReservedIpFn !== 'function') {
    throw new Error('SSRF validators (validatePublicUrlFn, isPrivateOrReservedIpFn) are required for headless browser proxy.');
  }
  const state = { blockedTarget: null };
  const sockets = new Set();
  const validateTarget = async (rawHref) => {
    const u = new URL(rawHref);
    const allowOrigin = allowedTestOrigins.has(u.origin);
    if (!allowOrigin) await validatePublicUrlFn(u.href, { allowLoopbackForTest: false });
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    let connectHost = host;
    if (!net.isIP(host)) {
      const resolved = await dns.lookup(host, { all: true, verbatim: true });
      const first = resolved.find((r) => r?.address && (allowOrigin || !isPrivateOrReservedIpFn(r.address)));
      if (!first) throw new Error(`Private DNS target: ${host}`);
      connectHost = first.address;
    } else if (!allowOrigin && isPrivateOrReservedIpFn(host)) {
      throw new Error(`Private IP target: ${host}`);
    }
    return { url: u, connectHost, port };
  };
  const proxy = http.createServer(async (req, res) => {
    try {
      const href = /^https?:\/\//i.test(req.url || '') ? req.url : `http://${req.headers.host || ''}${req.url || '/'}`;
      const target = await validateTarget(href);
      const headers = { ...req.headers, host: target.url.host, connection: 'close' };
      delete headers['proxy-connection'];
      const up = http.request({ host: target.connectHost, port: target.port, method: req.method, path: `${target.url.pathname}${target.url.search}`, headers, timeout: 8000 }, (upRes) => {
        const loc = upRes.headers?.location;
        if (loc && upRes.statusCode >= 300 && upRes.statusCode < 400) {
          try {
            const next = new URL(loc, target.url);
            const h = next.hostname.toLowerCase().replace(/^\[|\]$/g, '');
            if (!allowedTestOrigins.has(next.origin) && (BLOCKED_REDIRECT_HOSTS.has(h) || (net.isIP(h) && isPrivateOrReservedIpFn(h)))) {
              state.blockedTarget = next.href;
              upRes.resume();
              res.writeHead(403, { Connection: 'close' });
              res.end('SSRF redirect blocked');
              return;
            }
          } catch {}
        }
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      });
      up.on('error', () => { if (!res.headersSent) res.writeHead(502, { Connection: 'close' }); res.end(); });
      req.pipe(up);
    } catch {
      state.blockedTarget = state.blockedTarget || req.url || 'private_target';
      res.writeHead(403, { Connection: 'close' });
      res.end('SSRF blocked');
    }
  });
  proxy.on('connect', async (req, sock, head) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    try {
      const m = String(req.url || '').match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
      if (!m) throw new Error('bad connect');
      const target = await validateTarget(`https://${m[1]}:${m[2]}/`);
      const up = net.connect(target.port, target.connectHost, () => {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) up.write(head);
        up.pipe(sock);
        sock.pipe(up);
      });
      sockets.add(up);
      up.on('close', () => sockets.delete(up));
      up.on('error', () => sock.destroy());
      sock.on('error', () => up.destroy());
    } catch {
      state.blockedTarget = state.blockedTarget || req.url || 'private_target';
      try { sock.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch {}
      sock.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', () => { proxy.off('error', reject); resolve(); });
  });
  return {
    port: proxy.address().port,
    state,
    close: () => new Promise((r) => { for (const s of sockets) try { s.destroy(); } catch {} proxy.closeAllConnections?.(); proxy.close(() => r()); }),
  };
}

export async function runUrlViaHeadlessBrowser(
  validatedUrl,
  {
    timeoutMs = HEADLESS_BROWSER_TIMEOUT_MS,
    maxBytes = DEFAULT_HEADLESS_MAX_BYTES,
    signal = null,
    browserBin = null,
    allowLoopbackForTest = false,
    validatePublicUrlFn,
    isPrivateOrReservedIpFn,
  } = {},
) {
  if (typeof validatePublicUrlFn !== 'function' || typeof isPrivateOrReservedIpFn !== 'function') {
    throw new Error('SSRF validators (validatePublicUrlFn, isPrivateOrReservedIpFn) are required for runUrlViaHeadlessBrowser.');
  }
  const bin = browserBin || findLocalChromiumBinary();
  if (!bin) {
    return { ok: false, error_code: 'headless_browser_unavailable', message: 'No local Chrome/Chromium binary available for JS rendering.' };
  }
  const allowedTestOrigins = allowLoopbackForTest ? new Set([validatedUrl.origin]) : new Set();
  const proxyHandle = await startSsrfValidatingProxy({
    allowedTestOrigins,
    validatePublicUrlFn,
    isPrivateOrReservedIpFn,
  });
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-headless-'));
  const boundedTimeout = Math.max(3000, Math.min(Number(timeoutMs) || HEADLESS_BROWSER_TIMEOUT_MS, 25_000));
  const args = [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-sync', '--use-mock-keychain', '--password-store=basic',
    '--disable-crash-reporter', '--disable-background-networking', '--disable-component-update',
      '--mute-audio',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--enforce-webrtc-ip-permission-check',
      `--proxy-server=http://127.0.0.1:${proxyHandle.port}`,
      '--proxy-bypass-list=<-loopback>',
    `--user-data-dir=${tmpProfile}`, '--window-size=1280,900', '--virtual-time-budget=4000', '--dump-dom',
    validatedUrl.href,
  ];
  return new Promise((resolve) => {
    const winSysEnv =
      process.platform === 'win32'
        ? {
            SystemRoot: process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
            WINDIR: process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows',
            SystemDrive: process.env.SystemDrive || 'C:',
            COMSPEC: process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe',
            TEMP: tmpProfile, TMP: tmpProfile, USERPROFILE: tmpProfile, LOCALAPPDATA: tmpProfile, APPDATA: tmpProfile,
          }
        : {};
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: tmpProfile, TMPDIR: tmpProfile, LANG: process.env.LANG || 'en_US.UTF-8', ...winSysEnv },
    });
    const chunks = [];
    let bytesRead = 0, bytesTruncated = false, timedOut = false, cancelled = false, settled = false;
    const cleanup = () => {
      proxyHandle.close().catch(() => {});
      try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
    };
    const killChild = () => {
      try { child.kill('SIGTERM'); } catch {}
      const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000);
      hard.unref?.();
    };
    const finish = (resObj) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      cleanup();
      resolve(resObj);
    };
    const onAbort = () => { cancelled = true; killChild(); };
    if (signal) {
      if (signal.aborted) { cancelled = true; killChild(); }
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => { timedOut = true; killChild(); }, boundedTimeout);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      const rem = maxBytes - bytesRead;
      if (chunk.byteLength <= rem) { chunks.push(Buffer.from(chunk)); bytesRead += chunk.byteLength; }
      else { if (rem > 0) { chunks.push(Buffer.from(chunk.subarray(0, rem))); bytesRead += rem; } bytesTruncated = true; }
    });
    child.stderr.resume();
    child.on('error', (err) => finish({ ok: false, error_code: 'headless_browser_error', message: err?.message || String(err) }));
    child.on('close', (code) => {
      if (cancelled) return finish({ ok: false, error_code: 'cancelled', message: 'Headless browser fetch cancelled.' });
      if (proxyHandle.state.blockedTarget) {
        return finish({ ok: false, error_code: 'ssrf_blocked', message: `Headless browser navigation to private/loopback address (${proxyHandle.state.blockedTarget}) was blocked by SSRF guard.` });
      }
      const html = Buffer.concat(chunks).toString('utf8');
      if (html.trim().length > 0 && (code === 0 || (timedOut && html.length > 500))) {
        return finish({ ok: true, html, bytesRead, bytesTruncated, browserBin: path.basename(bin) });
      }
      return finish({
        ok: false,
        error_code: timedOut ? 'headless_timeout' : 'headless_browser_error',
        message: timedOut ? `Headless render timed out after ${boundedTimeout}ms.` : `Headless browser exited with code ${code}.`,
      });
    });
  });
}
