import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SEATBELT_BIN = '/usr/bin/sandbox-exec';
export const EXTRA_POSIX_PATH_DIRS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']);
export const SENSITIVE_HOME_SUBPATHS = Object.freeze([
  '.ssh', '.aws', '.gnupg', '.config/gcloud', '.config/solana', '.foundry', '.kube',
  '.npmrc', '.netrc', '.pypirc', '.git-credentials', '.docker', '.config/gh', '.password-store', 'Library/Keychains',
]);

export function escapeSeatbeltString(str) {
  const raw = String(str ?? '');
  if (/[\0\r\n]/.test(raw)) {
    throw new Error('Invalid control character (NUL/CR/LF) in Seatbelt SBPL path.');
  }
  return raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export const escapeSbplPath = escapeSeatbeltString;

export function resolvePosixExecutableInPath(rawCmd, envPath = process.env.PATH) {
  const cmd = String(rawCmd || '').trim();
  if (!cmd || cmd.includes('/') || cmd.includes('\\')) return cmd;
  if (cmd === 'node') return process.execPath;
  for (const dir of [...String(envPath || '').split(':'), ...EXTRA_POSIX_PATH_DIRS]) {
    if (!dir) continue;
    const cand = path.join(dir, cmd);
    try { fs.accessSync(cand, fs.constants.X_OK); if (fs.statSync(cand).isFile()) return cand; } catch {}
  }
  if (process.platform === 'win32') {
    if (cmd === 'python3' || cmd === 'python') return `/usr/bin/${cmd}`;
    if (cmd === 'npx' || cmd === 'npm') return `/usr/local/bin/${cmd}`;
    const nodeDir = path.dirname(process.execPath);
    for (const ext of ['.cmd', '.exe', '']) {
      if (fs.existsSync(path.join(nodeDir, `${cmd}${ext}`))) return `/usr/local/bin/${cmd}`;
    }
  }
  return cmd;
}

export function bothPaths(p) {
  const out = new Set();
  if (!p) return out;
  const abs = path.resolve(p);
  out.add(abs);
  try { if (fs.existsSync(abs)) out.add(fs.realpathSync.native(abs)); } catch {}
  return out;
}

export function buildBlockedLoopbackPortRules(ports = []) {
  const lines = [];
  for (const raw of Array.isArray(ports) ? ports : []) {
    const p = Math.floor(Number(raw));
    if (Number.isInteger(p) && p > 0 && p <= 65535) {
      // macOS Seatbelt SBPL only allows `*` or `localhost` as host in `(remote ip "...")`;
      // `localhost:<port>` blocks BOTH IPv4 127.0.0.1:<port> and IPv6 [::1]:<port>.
      lines.push(`(deny network-outbound (remote ip "localhost:${p}"))`);
    }
  }
  return lines;
}

export function buildSensitiveReadDenyRules({ homeDir = os.homedir(), profileDir = null } = {}) {
  const lines = ['(deny file-read* file-write* (subpath "/Applications/VOOL.app/Contents/Resources/runtime"))'];
  for (const rawH of bothPaths(homeDir)) {
    const h = String(rawH).replace(/\\/g, '/');
    for (const rel of SENSITIVE_HOME_SUBPATHS) {
      lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(path.posix.join(h, rel))}"))`);
    }
  }
  for (const rawP of bothPaths(profileDir)) {
    const p = String(rawP).replace(/\\/g, '/');
    for (const f of ['goblin.sqlite', 'goblin.sqlite-wal', 'goblin.sqlite-shm', '.secrets.json']) {
      lines.push(`(deny file-read* file-write* (literal "${escapeSeatbeltString(path.posix.join(p, f))}"))`);
    }
    const rxBase = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/"/g, '\\"');
    lines.push(
      `(deny file-read* file-write* (regex #"^${rxBase}/(goblin\\.sqlite.*|\\.secrets\\.json.*)$"))`,
      ...['vault', 'skill-data', 'attachments', 'skills', 'runtime_overlay', 'updates'].map((sub) => `(deny file-read* file-write* (subpath "${escapeSeatbeltString(path.posix.join(p, sub))}"))`),
    );
  }
  return lines;
}

export function buildMacOsPluginSeatbeltProfile({
  packageDir, scratchDir, runtimeBinaryPath = process.execPath,
  homeDir = os.homedir(), voolProfileDir = '', networkHosts = [], blockedLoopbackPorts = [],
}) {
  const realPkg = packageDir && fs.existsSync(packageDir) ? fs.realpathSync.native(packageDir) : path.resolve(packageDir || '.');
  const realScratch = scratchDir && fs.existsSync(scratchDir) ? fs.realpathSync.native(scratchDir) : path.resolve(scratchDir || os.tmpdir());
  const homeBoth = bothPaths(homeDir);
  const forbiddenBroad = new Set(['/', '/Users', '/Volumes', '/private', '/var', '/private/var', ...homeBoth]);
  for (const h of homeBoth) for (const sub of ['Desktop', 'Documents', 'Downloads', 'Library']) forbiddenBroad.add(path.join(h, sub));
  const resolvedBin = resolvePosixExecutableInPath(runtimeBinaryPath);
  const rdirs = new Set();
  if (resolvedBin && (resolvedBin.includes('/') || resolvedBin.includes('\\'))) {
    for (const b of bothPaths(resolvedBin)) {
      rdirs.add(path.dirname(b));
      rdirs.add(path.dirname(path.dirname(b)));
    }
  }
  const tmpPaths = bothPaths(os.tmpdir());
  const xcodePaths = new Set(['/Applications/Xcode.app']);
  for (const xp of ['/private/var/db/xcode_select_link', '/Applications/Xcode.app']) {
    try {
      const rp = fs.realpathSync.native(xp);
      xcodePaths.add(rp);
      const m = rp.match(/^(\/Applications\/[^/]+\.app)(?:\/|$)/);
      if (m) xcodePaths.add(m[1]);
    } catch {}
  }
  const lines = [
    '(version 1)', '(deny default)', '(import "bsd.sb")', '(allow process-exec)', '(allow process-fork)', '(deny file-write*)',
    '(deny file-read* (subpath "/Users") (subpath "/Volumes"))',
    `(allow file-read* (subpath "/Library/Developer") ${[...xcodePaths].map((p) => `(subpath "${escapeSeatbeltString(p)}")`).join(' ')} (subpath "/Library/Frameworks") (subpath "/Library/Preferences") (subpath "/opt/homebrew") (subpath "/usr/local") (subpath "/private/etc") (subpath "/private/var/db/xcode_select_link"))`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (subpath "/tmp") (subpath "/private/tmp"))',
    ...[...tmpPaths].map((t) => `(allow file-read* file-write* (subpath "${escapeSeatbeltString(t)}"))`),
    ...[...rdirs].filter((d) => d && !forbiddenBroad.has(d)).map((d) => `(allow file-read* (subpath "${escapeSeatbeltString(d)}"))`),
    `(allow file-read* (subpath "${escapeSeatbeltString(realPkg)}"))`,
    `(allow file-read* file-write* (subpath "${escapeSeatbeltString(realScratch)}"))`,
    ...buildSensitiveReadDenyRules({ homeDir, profileDir: voolProfileDir || null }),
    '(deny network*)',
    ...(Array.isArray(networkHosts) && networkHosts.length > 0
      ? ['(allow network-outbound (remote tcp "*:443"))', '(allow network-outbound (remote udp "*:53"))', '(allow network-outbound (remote tcp "*:53"))']
      : []),
    ...buildBlockedLoopbackPortRules(blockedLoopbackPorts),
  ];
  return `${lines.join('\n')}\n`;
}

export function resolveConfinedPluginSpawn({
  command, args = [], packageDir, scratchDir, networkHosts = [], voolProfileDir = '',
  blockedLoopbackPorts = [], platform = process.platform,
  seatbeltAvailable = platform === 'darwin' && fs.existsSync(SEATBELT_BIN),
  allowUnconfinedExplicit = false,
}) {
  const seatbelt_network_granularity = Array.isArray(networkHosts) && networkHosts.length > 0 ? 'tcp_443_and_dns_53_any_host' : 'offline';
  if (platform === 'darwin') {
    if (!seatbeltAvailable) return { ok: false, error_code: 'sandbox_isolation_unavailable', error: 'macOS Seatbelt unavailable.' };
    const profile = buildMacOsPluginSeatbeltProfile({
      packageDir, scratchDir, runtimeBinaryPath: command, voolProfileDir, networkHosts, blockedLoopbackPorts,
    });
    return { ok: true, confinement_mode: 'macos_seatbelt', seatbelt_network_granularity, command: SEATBELT_BIN, args: ['-p', profile, command, ...args], profile };
  }
  if (!allowUnconfinedExplicit) {
    return { ok: false, error_code: 'unconfined_plugin_approval_required', error: `Platform "${platform}" lacks Seatbelt confinement.` };
  }
  return { ok: true, confinement_mode: 'host_process_unconfined', seatbelt_network_granularity: 'unconfined', command, args };
}
