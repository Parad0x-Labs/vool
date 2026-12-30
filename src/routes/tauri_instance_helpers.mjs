import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveWorkspaceRoot } from '../workspace.mjs';

function ensurePosixCliSymlink(targetBin, linkPath) {
  try {
    const dir = path.dirname(linkPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    try { fs.accessSync(dir, fs.constants.W_OK); } catch { return; }
    let st = null;
    try { st = fs.lstatSync(linkPath); } catch {}
    if (st) {
      if (!st.isSymbolicLink()) return;
      const cur = fs.readlinkSync(linkPath);
      if (cur === targetBin) return;
      if (!/vool/i.test(cur)) return;
      fs.unlinkSync(linkPath);
    }
    fs.symlinkSync(targetBin, linkPath);
  } catch {}
}

function normalizeWinPathEntry(entry, env = process.env) {
  return String(entry || '')
    .trim()
    .replace(/^"+|"+$/g, '')
    .replace(/%([^%]+)%/g, (m, k) => env[k] || env[k.toUpperCase()] || m)
    .replace(/[\\/]+$/, '')
    .toLowerCase();
}

export function computeWin32UserPathUpdate(rawUserPath, binDir, env = process.env) {
  const cleanBin = String(binDir || '').trim().replace(/^"+|"+$/g, '').replace(/[\\/]+$/, '');
  if (!cleanBin) return { changed: false, nextPath: String(rawUserPath || '') };
  const targetNorm = normalizeWinPathEntry(cleanBin, env);
  const parts = String(rawUserPath || '').split(';').map((s) => s.trim()).filter(Boolean);
  if (parts.some((p) => normalizeWinPathEntry(p, env) === targetNorm)) {
    return { changed: false, nextPath: parts.join(';') };
  }
  return { changed: true, nextPath: [...parts, cleanBin].join(';') };
}

function ensureWin32CliOnUserPathAsync(binDir) {
  try {
    execFile('reg.exe', ['query', 'HKCU\\Environment', '/v', 'Path'], { encoding: 'utf8', timeout: 2500, windowsHide: true }, (err, stdout) => {
      const m = !err && stdout ? String(stdout).match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s*(.*)$/im) : null;
      const cur = m ? m[1].trim() : '';
      if (!computeWin32UserPathUpdate(cur, binDir).changed) return;
      const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
      const ps = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const psCmd =
        "$b = ($env:VOOL_ADD_BIN_DIR -replace '[\\\\/]+$',''); if (-not $b) { exit 0 }; " +
        "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true); if (-not $k) { exit 0 }; " +
        "$p = [string]$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); " +
        "$arr = @(if ($p) { $p -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' } }); " +
        "$ hit = $arr | Where-Object { ([Environment]::ExpandEnvironmentVariables($_).Trim('\"').TrimEnd('\\','/')).ToLowerInvariant() -eq $b.ToLowerInvariant() }; " +
        "if (-not $hit) { $k.SetValue('Path', (($arr + $b) -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString) }; $k.Close()".replace('$ hit', '$hit');
      execFile(
        fs.existsSync(ps) ? ps : 'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psCmd],
        { timeout: 5000, windowsHide: true, env: { ...process.env, VOOL_ADD_BIN_DIR: binDir } },
        () => {},
      );
    });
  } catch {}
}

function maybeEnsureDesktopCliOnUserPath(repoRoot) {
  if (!repoRoot || process.env.NODE_TEST_CONTEXT) return;
  if (process.env.GOBLIN_DESKTOP_SHELL !== 'tauri-v2') return;
  if (process.platform === 'win32') {
    const winBinDir = path.join(repoRoot, 'bin');
    if (fs.existsSync(path.join(winBinDir, 'vool.cmd'))) ensureWin32CliOnUserPathAsync(winBinDir);
    return;
  }
  const targetBin = path.join(repoRoot, 'bin', 'vool');
  if (!fs.existsSync(targetBin)) return;
  const home = os.homedir();
  if (home) ensurePosixCliSymlink(targetBin, path.join(home, '.local', 'bin', 'vool'));
  if (process.platform === 'darwin' && fs.existsSync('/opt/homebrew/bin')) {
    ensurePosixCliSymlink(targetBin, '/opt/homebrew/bin/vool');
  }
}

export function readWorkspaceGitStatus(wsRoot) {
  if (!wsRoot || !fs.existsSync(wsRoot)) return null;
  try {
    const canonicalWs = resolveWorkspaceRoot(wsRoot, { createIfMissing: false });
    if (!fs.existsSync(path.join(canonicalWs, '.git'))) return null;
    const gitArgs = [
      '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.attributesFile=/dev/null',
      'status', '--porcelain', '-b',
    ];
    const useSb = process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec');
    const out = execFileSync(
      useSb ? '/usr/bin/sandbox-exec' : 'git',
      useSb ? ['-p', '(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* (literal "/dev/null") (literal "/dev/zero"))\n(deny network*)', 'git', ...gitArgs] : gitArgs,
      {
        cwd: canonicalWs,
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_ATTR_NOSYSTEM: '1' },
      },
    );
    const lines = out.split(/\r?\n/).filter(Boolean);
    const head = (lines[0] || '').replace(/^##\s*/, '');
    const noCommits = /^(?:No commits yet|Initial commit) on (.+)$/.exec(head);
    const branch = noCommits
      ? noCommits[1].trim()
      : /^HEAD\b/.test(head)
        ? 'HEAD'
        : head.split('...')[0].split(/\s+/)[0] || 'HEAD';
    return { branch, dirty_count: Math.max(0, lines.length - 1) };
  } catch {
    return null;
  }
}

export function writeTauriDesktopInstanceFile({
  tauriInstanceFile,
  launchInstanceId,
  actualPort,
  config,
  sessionToken,
  startedAt,
}) {
  try {
    let foreignLive = false;
    if (fs.existsSync(tauriInstanceFile)) {
      let prev = null;
      try {
        prev = JSON.parse(fs.readFileSync(tauriInstanceFile, 'utf8'));
      } catch {
        prev = null;
      }
      const prevPid = Number(prev?.pid || 0);
      if (
        prev?.launch_instance_id &&
        prev.launch_instance_id !== launchInstanceId &&
        Number.isInteger(prevPid) &&
        prevPid > 0 &&
        prevPid !== process.pid
      ) {
        try {
          process.kill(prevPid, 0);
          foreignLive = true;
        } catch (err) {
          foreignLive = Boolean(err && err.code === 'EPERM');
        }
      }
    }
    if (!foreignLive) {
      const instPayload = {
        pid: process.pid,
        launch_instance_id: launchInstanceId,
        port: actualPort,
        url: `http://${config.host}:${actualPort}`,
        ...(sessionToken ? { session_token: sessionToken } : {}),
        desktop_shell: 'tauri-v2',
        data_location_mode: config.dataLocationMode,
        repo_root: config.repoRoot,
        profile_dir: config.profileDir,
        workspace_base: config.workspaceBase,
        started_at: startedAt,
      };
      const tmpInstFile = `${tauriInstanceFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmpInstFile, `${JSON.stringify(instPayload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') {
          try { fs.chmodSync(tmpInstFile, 0o600); } catch {}
        }
        fs.renameSync(tmpInstFile, tauriInstanceFile);
        maybeEnsureDesktopCliOnUserPath(config.repoRoot);
      } catch (e) {
        try { fs.rmSync(tmpInstFile, { force: true }); } catch {}
        throw e;
      }
    }
  } catch {}
}

export function removeOwnTauriDesktopInstanceFile(tauriInstanceFile, launchInstanceId) {
  try {
    if (fs.existsSync(tauriInstanceFile)) {
      const cur = JSON.parse(fs.readFileSync(tauriInstanceFile, 'utf8'));
      if (cur?.launch_instance_id === launchInstanceId) fs.rmSync(tauriInstanceFile, { force: true });
    }
  } catch {}
}

export function readStdinHandshake() {
  if (process.env.GOBLIN_IPC_HANDSHAKE !== 'stdin') return Promise.resolve({});
  return new Promise((resolve, reject) => {
    let buf = '';
    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.pause();
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for GOBLIN_IPC_HANDSHAKE on stdin'));
    }, 3000);
    const onEnd = () => {
      cleanup();
      reject(new Error('stdin closed before GOBLIN_IPC_HANDSHAKE completed'));
    };
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        cleanup();
        try { resolve(JSON.parse(buf.slice(0, nl).trim() || '{}')); } catch (e) { reject(e); }
      }
    };
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.resume();
  });
}
