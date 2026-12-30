import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  resolveApprovedHostDirectory,
  resolveConfinedPath,
  resolveWorkspaceRoot,
  WorkspaceError,
} from './workspace.mjs';
import {
  bothPaths,
  buildBlockedLoopbackPortRules,
  buildSensitiveReadDenyRules,
  escapeSbplPath,
  escapeSeatbeltString,
} from './plugin_confinement.mjs';

import {
  DEFAULT_SHELL,
  DEFAULT_SHELL_TIMEOUT_MS,
  DESTRUCTIVE_WARNING_PATTERNS,
  MAX_CAPTURE_BYTES,
  MAX_SHELL_TIMEOUT_MS,
  REMOTE_GIT_PATTERNS,
  SAFE_SHELL_ENV_ALLOWLIST,
  hasSandboxExec,
  resolvePlatformShell,
  rewritePowerShell51AndChain,
  wrapPowerShellUtf8AndExitCode,
  wrapWindowsCommandWithJobObject,
} from './tools/shell_ps51_and_platform.mjs';
import { commandTouchesProtectedGitOrShellConfig } from './tools/workspace_ntfs_guards.mjs';
export {
  DEFAULT_SHELL,
  DEFAULT_SHELL_TIMEOUT_MS,
  MAX_CAPTURE_BYTES,
  MAX_SHELL_TIMEOUT_MS,
  SAFE_SHELL_ENV_ALLOWLIST,
  hasSandboxExec,
  resolvePlatformShell,
  rewritePowerShell51AndChain,
  wrapWindowsCommandWithJobObject,
};

const SEATBELT_DEV_WRITE_LITERALS =
  '(literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/tty") (literal "/dev/dtracehelper")';

const SEATBELT_HOME_STARTUP_LITERALS = Object.freeze([
  '.bashrc', '.zshrc', '.profile', '.zprofile', '.bash_profile', '.bash_login',
  '.zshenv', '.zlogout', '.bash_logout', '.gitconfig', '.gitmodules',
]);
const SEATBELT_HOME_STARTUP_SUBPATHS = Object.freeze([
  '.git', '.vscode', '.config/fish', '.config/git', '.config/powershell',
]);

const sbplPosix = (p) => String(p ?? '').replace(/\\/g, '/');

function buildWorkspaceAndStartupWriteDenyRules({
  workspaceRoot = null,
  homeDir = os.homedir(),
  allowExplicitWorkspaceGitWrite = false,
  allowExplicitProtectedGitConfigWrite = false,
  allowExplicitGitHooksWrite = false,
} = {}) {
  const rules = [];
  const wsVariants = new Set();
  if (typeof workspaceRoot === 'string' && workspaceRoot) {
    wsVariants.add(sbplPosix(workspaceRoot));
    for (const p of bothPaths(workspaceRoot)) wsVariants.add(sbplPosix(p));
  }
  for (const ws of wsVariants) {
    if (!allowExplicitWorkspaceGitWrite) {
      rules.push(`(deny file-write* (subpath "${escapeSbplPath(path.posix.join(ws, '.git'))}"))`);
    } else {
      if (!allowExplicitProtectedGitConfigWrite) {
        rules.push(
          `(deny file-write* (subpath "${escapeSbplPath(path.posix.join(ws, '.git', 'config'))}"))`,
          `(deny file-write* (literal "${escapeSbplPath(path.posix.join(ws, '.git', 'config.lock'))}"))`,
        );
      }
      if (!allowExplicitGitHooksWrite) {
        rules.push(
          `(deny file-write* (subpath "${escapeSbplPath(path.posix.join(ws, '.git', 'hooks'))}"))`,
          `(deny file-write* (subpath "${escapeSbplPath(path.posix.join(ws, '.git', 'info'))}"))`,
        );
      }
    }
    rules.push(
      `(deny file-write* (literal "${escapeSbplPath(path.posix.join(ws, '.gitconfig'))}"))`,
      `(deny file-write* (literal "${escapeSbplPath(path.posix.join(ws, '.gitmodules'))}"))`,
      `(deny file-write* (subpath "${escapeSbplPath(path.posix.join(ws, '.vscode'))}"))`,
    );
  }
  const homeVariants = new Set();
  if (typeof homeDir === 'string' && homeDir) {
    homeVariants.add(sbplPosix(homeDir));
    for (const h of bothPaths(homeDir)) homeVariants.add(sbplPosix(h));
  }
  for (const h of homeVariants) {
    for (const rel of SEATBELT_HOME_STARTUP_LITERALS) {
      rules.push(`(deny file-write* (literal "${escapeSbplPath(path.posix.join(h, rel))}"))`);
    }
    for (const rel of SEATBELT_HOME_STARTUP_SUBPATHS) {
      rules.push(`(deny file-write* (subpath "${escapeSbplPath(path.posix.join(h, rel))}"))`);
    }
  }
  return rules;
}

export function buildSeatbeltProfile({
  workspaceRoot,
  allowNetwork = false,
  blockedLoopbackPorts = [],
  profileDir = null,
  homeDir = os.homedir(),
  allowExplicitWorkspaceGitWrite = false,
  allowExplicitProtectedGitConfigWrite = false,
  allowExplicitGitHooksWrite = false,
}) {
  const wsAllow = new Set([workspaceRoot, ...bothPaths(workspaceRoot)].filter((p) => typeof p === 'string' && p).map(sbplPosix));
  const wsAllowExpr = [...wsAllow].map((p) => `(subpath "${escapeSbplPath(p)}")`).join(' ');
  const lines = [
    '(version 1)', '(allow default)', '(deny file-write*)',
    `(allow file-write* ${wsAllowExpr} (subpath "/tmp") (subpath "/private/tmp") ${SEATBELT_DEV_WRITE_LITERALS})`,
    ...buildWorkspaceAndStartupWriteDenyRules({
      workspaceRoot,
      homeDir,
      allowExplicitWorkspaceGitWrite,
      allowExplicitProtectedGitConfigWrite,
      allowExplicitGitHooksWrite,
    }),
    ...buildSensitiveReadDenyRules({ homeDir, profileDir }),
    ...(!allowNetwork ? ['(deny network-outbound (remote ip))', '(allow network-outbound (remote ip "localhost:*"))'] : []),
    ...buildBlockedLoopbackPortRules(blockedLoopbackPorts),
  ];
  return lines.join('\n');
}

export function buildSkillSeatbeltProfile({
  workspaceRoot = null,
  allowWorkspaceWrite = false,
  skillDir = null,
  skillDataDir = null,
  allowSkillDataWrite = false,
  cacheDir = null,
  allowNetwork = false,
  blockedLoopbackPorts = [],
  profileDir = null,
  homeDir = os.homedir(),
}) {
  const wsWritePaths = allowWorkspaceWrite === true && typeof workspaceRoot === 'string' && workspaceRoot
    ? [...new Set([workspaceRoot, ...bothPaths(workspaceRoot)].filter(Boolean).map(sbplPosix))]
    : [];
  const wDirs = [...wsWritePaths, cacheDir, '/tmp', '/private/tmp'].filter((p) => typeof p === 'string' && p);
  const lines = [
    '(version 1)', '(allow default)', '(deny file-write*)',
    `(allow file-write* ${wDirs.map((d) => `(subpath "${escapeSbplPath(d)}")`).join(' ')} ${SEATBELT_DEV_WRITE_LITERALS})`,
    ...buildSensitiveReadDenyRules({ homeDir, profileDir }),
  ];
  const allowPath = (p, perm) => {
    if (typeof p !== 'string' || !p) return;
    const resP = path.resolve(p), absP = fs.existsSync(p) ? fs.realpathSync.native(p) : resP;
    for (const v of new Set([absP, resP])) {
      lines.push(`(allow file-read-metadata (literal "${escapeSbplPath(path.dirname(v))}"))`, `(allow ${perm} (subpath "${escapeSbplPath(v)}"))`);
    }
  };
  if (!allowWorkspaceWrite && workspaceRoot) allowPath(workspaceRoot, 'file-read*');
  allowPath(skillDir, 'file-read*');
  allowPath(cacheDir, 'file-read* file-write*');
  allowPath(skillDataDir, allowSkillDataWrite === true ? 'file-read* file-write*' : 'file-read*');
  lines.push(...buildWorkspaceAndStartupWriteDenyRules({ workspaceRoot, homeDir }));
  if (!allowNetwork) lines.push('(deny network-outbound (remote ip))', '(allow network-outbound (remote ip "localhost:*"))');
  lines.push(...buildBlockedLoopbackPortRules(blockedLoopbackPorts));
  return lines.join('\n');
}

const NATIVE_GOBLIN_TOOL_NAMES = new Set([
  'system_info',
  'fs_list',
  'fs_mkdir',
  'fs_stat',
  'fs_read',
  'fs_write',
  'fs_edit',
  'fs_copy',
  'fs_compare',
  'fs_delete',
  'fs_restore',
  'fs_request_folder_access',
  'shell_run',
  'memory_remember',
  'memory_recall',
  'memory_forget',
  'web_search',
  'web_fetch',
]);

const READONLY_HOST_DIAG_BINS = new Set([
  'pwd', 'uname', 'sw_vers', 'uptime', 'hostname', 'arch', 'whoami', 'id', 'date', 'cal', 'which', 'where', 'where.exe', 'lsof',
  'df', 'vm_stat', 'memory_pressure', 'lscpu', 'free', 'lsblk', 'lspci', 'lsusb',
  'ps', 'top', 'sysctl', 'system_profiler', 'diskutil', 'ioreg',
  'systeminfo', 'nvidia-smi', 'nvidia-smi.exe', 'tasklist', 'tasklist.exe', 'ver',
  'get-ciminstance', 'get-psdrive', 'get-process', 'get-volume', 'get-computerinfo', 'get-pnpdevice', 'get-date', 'get-physicaldisk', 'get-partition', 'get-disk', 'get-nettcpconnection', 'get-service',
]);
const READONLY_DIAG_PIPE_FILTERS = new Set([
  'head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'sort', 'uniq', 'cut', 'tr', 'echo',
  'select-object', 'select', 'format-table', 'ft', 'format-list', 'fl', 'measure-object', 'out-string',
]);

export const READONLY_GIT_CONFIG_PARAMETERS =
  "'core.fsmonitor=false' 'core.hooksPath=/dev/null' 'core.pager=cat'";

export function isReadOnlyHostDiagnosticCommand(rawCommand = '') {
  const cleaned = String(rawCommand || '')
    .trim()
    .replace(/(?:^|\s)2>\s*\/dev\/null(?=\s|[;|&]|$)/g, ' ')
    .trim();
  if (!cleaned || cleaned.length > 1000) return false;
  if (/[`<>()\\\r\n${}*?[\]@]/.test(cleaned)) return false;
  if (
    /\.(?:ssh|aws|gnupg|kube|npmrc|netrc|pypirc|git-credentials|docker|env)\b|Keychains|VOOL-Goblin|goblin\.sqlite|\.secrets\.json|id_rsa|id_ed25519/i.test(
      cleaned,
    )
  ) {
    return false;
  }
  const stages = [];
  let cur = '';
  let prevSep = null;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1] || '';
    if (ch === "'" && !inDouble) { inSingle = !inSingle; cur += ch; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; cur += ch; continue; }
    if (!inSingle && !inDouble) {
      if (ch === '|' && next === '|') return false;
      if (ch === '&') {
        if (next !== '&') return false;
        stages.push({ text: cur.trim(), sep: prevSep });
        cur = '';
        prevSep = '&&';
        i++;
        continue;
      }
      if (ch === ';' || ch === '|') {
        stages.push({ text: cur.trim(), sep: prevSep });
        cur = '';
        prevSep = ch;
        continue;
      }
    }
    cur += ch;
  }
  if (inSingle || inDouble) return false;
  if (cur.trim()) stages.push({ text: cur.trim(), sep: prevSep });
  if (stages.length === 0 || stages.length > 8) return false;

  let diagCount = 0;
  for (const stageObj of stages) {
    const stage = stageObj.text;
    if (!stage) return false;
    const rawTokens = stage.match(/'[^']*'|"[^"]*"|\S+/g) || [];
    for (const rt of rawTokens) {
      const wrapped =
        (rt.length >= 2 && rt[0] === "'" && rt.at(-1) === "'") ||
        (rt.length >= 2 && rt[0] === '"' && rt.at(-1) === '"');
      if (/['"]/.test(wrapped ? rt.slice(1, -1) : rt)) return false;
    }
    const tokens = rawTokens.map((tok) => tok.replace(/^['"]|['"]$/g, ''));
    if (tokens.length === 0 || !tokens[0]) return false;
    if (tokens[0].includes('/') || tokens[0].includes('\\') || tokens[0].startsWith('.')) return false;
    if (tokens.some((tok) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok))) return false;
    const bin = path.basename(tokens[0]).toLowerCase();
    const rest = tokens.slice(1);
    if (READONLY_HOST_DIAG_BINS.has(bin)) {
      if (bin === 'sysctl' && rest.some((a) => a === '-w' || a.startsWith('-w') || a.includes('='))) return false;
      if (bin === 'lsof' && rest.some((a) => /^-\w*r/.test(a))) return false;
      if (bin === 'top' && !rest.some((a) => /^-(?:l|b|n)/.test(a))) return false;
      if (bin === 'diskutil' && !['list', 'info'].includes(String(rest[0] || '').toLowerCase())) return false;
      if ((bin === 'nvidia-smi' || bin === 'nvidia-smi.exe') && rest.some((a) => /^-(?:l|lms|f|pm|pl|ac|rgc|lgc|c|e|r)\b|^--(?:loop|loop-ms|filename)\b/i.test(a))) return false;
      if ((bin === 'systeminfo' || bin === 'tasklist' || bin === 'tasklist.exe') && rest.some((a) => /^\/(?:s|u|p)\b/i.test(a))) return false;
      if (bin.startsWith('get-') && rest.some((a) => /^-(?:c|s)/i.test(a))) return false;
      if (bin === 'system_profiler') {
        for (const a of rest) {
          if (a === '-json' || a === '-detailLevel' || /^(?:mini|basic|full)$/i.test(a)) continue;
          if (!/^SP[A-Za-z0-9]+DataType$/.test(a) || /ConfigurationProfile|ManagedClient|Firewall/i.test(a)) return false;
        }
      }
      diagCount++;
    } else if (bin === 'echo') {
      if (rest.some((a) => a.includes('/') || a.includes('\\') || a.startsWith('~'))) return false;
    } else if (READONLY_DIAG_PIPE_FILTERS.has(bin)) {
      if (stageObj.sep !== '|') return false;
      if (rest.some((a) => /^-(?:o|f)\b|^-(?:o|f).+|^--(?:output|file)(?:=|$)/i.test(a))) return false;
      if (rest.some((a) => a.includes('/') || a.includes('\\') || a.startsWith('~') || /^[A-Za-z]:/.test(a))) return false;
      if (bin === 'sort') {
        for (let ai = 0; ai < rest.length; ai++) {
          const arg = rest[ai];
          if (!/^-[rnukbMdfi]+$/.test(arg)) return false;
          if (arg === '-k' && ai + 1 < rest.length && /^[0-9,+.-]+$/.test(rest[ai + 1])) ai++;
        }
      } else if (['head', 'tail', 'wc', 'uniq'].includes(bin)) {
        for (let ai = 0; ai < rest.length; ai++) {
          const arg = rest[ai];
          if (arg.startsWith('-')) {
            if (/^-(?:n|c|k|t)$/.test(arg) && ai + 1 < rest.length && /^[0-9,+.-]+$/.test(rest[ai + 1])) ai++;
            continue;
          }
          return false;
        }
      } else if (['grep', 'egrep', 'fgrep'].includes(bin)) {
        let posCount = 0;
        let hasExplicitPattern = false;
        for (let ai = 0; ai < rest.length; ai++) {
          const arg = rest[ai];
          if (arg === '--') return false;
          if (arg.startsWith('-')) {
            if (/^-[A-Za-z0-9]*[rRfd]/.test(arg) || /^--(?:recursive|dereference-recursive|file|directories|include|exclude-from)(?:=|$)/i.test(arg)) return false;
            if (arg === '-e') {
              if (ai + 1 >= rest.length) return false;
              hasExplicitPattern = true;
              ai++;
              continue;
            }
            if (arg.startsWith('-e') || /^--regexp=/i.test(arg)) {
              hasExplicitPattern = true;
              continue;
            }
            if (/^-(?:m|A|B|C)$/.test(arg)) {
              if (ai + 1 >= rest.length || !/^\d+$/.test(rest[ai + 1])) return false;
              ai++;
              continue;
            }
            continue;
          }
          posCount++;
          if (posCount > (hasExplicitPattern ? 0 : 1)) return false;
        }
      }
    } else {
      return false;
    }
  }
  return diagCount >= 1;
}

/**
 * Validates and classifies a proposed terminal/Git command BEFORE plan creation.
 */
export function inspectShellCommand({
  command,
  cwd = '.',
  workspaceRoot,
  profileDir = null,
  requestedScope = 'workspace_sandbox',
  timeoutMs = DEFAULT_SHELL_TIMEOUT_MS,
  allowNetwork = false,
  platform = process.platform,
  env = process.env,
  sandboxDetector = hasSandboxExec,
  unconfinedPolicy = null,
}) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new WorkspaceError('empty_command', 'Shell command must be a non-empty string.');
  }
  const trimmed = command.trim();
  if (trimmed.length > 4000) {
    throw new WorkspaceError('command_too_long', 'Shell command exceeds 4,000 character limit.');
  }
  if (trimmed.includes('\0')) {
    throw new WorkspaceError('invalid_command', 'Shell command contains NUL byte.');
  }

  // Deterministic guard: native GOBLIN tools are function calls, not shell binaries!
  const firstToken = trimmed.split(/\s+/)[0].replace(/^['"]|['"]$/g, '');
  if (NATIVE_GOBLIN_TOOL_NAMES.has(firstToken)) {
    throw new WorkspaceError(
      'native_tool_not_shell_command',
      `"${firstToken}" is a native GOBLIN tool, not a zsh shell command. Call the native ${firstToken} tool directly instead of shell_run.`,
    );
  }

  // Deterministic Foundation 002 guard against remote Git/GitHub mutations
  for (const rule of REMOTE_GIT_PATTERNS) {
    if (rule.re.test(trimmed)) {
      throw new WorkspaceError(rule.code, rule.reason);
    }
  }

  const shellSpec = resolvePlatformShell({ platform, env });
  const sandboxAvailable = Boolean(sandboxDetector({ platform }));
  const normalizedRequestedScope = requestedScope === 'host_unconfined' ? 'host_unconfined' : 'workspace_sandbox';

function isCanonicalPathWithin(rootCanonical, candidateCanonical) {
  if (!rootCanonical || !candidateCanonical) return false;
  const win = /^[A-Za-z]:[\\/]/.test(rootCanonical) || process.platform === 'win32';
  const r = win ? rootCanonical.toLowerCase() : rootCanonical;
  const c = win ? candidateCanonical.toLowerCase() : candidateCanonical;
  if (c === r) return true;
  const sep = win && r.includes('\\') ? '\\' : path.sep;
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`;
  return c.startsWith(prefix);
}

function tryResolveCanonicalWithinWorkspace(rawTarget, canonicalWsRoot, env = process.env) {
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) return null;
  let expanded = rawTarget.trim();
  if (/^(?:\\\\|\/\/)/.test(expanded) || /^\\\\[?.]\\/.test(expanded)) return null;
  if (expanded === '~' || expanded.startsWith('~/')) {
    const home = (env && env.HOME) || os.homedir();
    if (!home) return null;
    expanded = expanded === '~' ? home : path.join(home, expanded.slice(2));
  }
  if (/^(?:\\\\|\/\/)/.test(expanded) || /^\\\\[?.]\\/.test(expanded)) return null;
  if (/^[A-Za-z]:/.test(expanded)) {
    if (!/^[A-Za-z]:[\\/]/.test(expanded)) return null;
    if (!/^[A-Za-z]:/.test(canonicalWsRoot) || expanded[0].toLowerCase() !== canonicalWsRoot[0].toLowerCase()) {
      return null;
    }
  }
  if (!path.isAbsolute(expanded) && !/^[A-Za-z]:[\\/]/.test(expanded)) return null;
  const normalized = path.resolve(expanded);
  let canonical = normalized;
  try { canonical = fs.realpathSync.native(normalized); }
  catch {
    try { canonical = path.join(fs.realpathSync.native(path.dirname(normalized)), path.basename(normalized)); }
    catch { canonical = normalized; }
  }
  if (!isCanonicalPathWithin(canonicalWsRoot, canonical)) return null;
  let isDir = false;
  try { isDir = fs.statSync(canonical).isDirectory(); } catch {}
  const rel = path.relative(canonicalWsRoot, canonical);
  return { relative_path: rel ? rel.split(path.sep).join('/') : '.', canonical_path: canonical, workspace_root: canonicalWsRoot, is_dir: isDir };
}

function commandReferencesPathOutsideWorkspace(command, canonicalWsRoot, env = process.env) {
  if (/(?:^|[\s"'=(])(?:\/etc(?:\/|\b)|\/System(?:\/|\b)|\/Library(?:\/|\b)|~(?=\s|["';|&)]|$)|~[\\/]\.ssh(?:[\\/]|\b)|\.\.[\\/]|\\\\[^\s"'`;|&)]+|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|WINDIR|SYSTEMROOT)%|\$env:(?:USERPROFILE|APPDATA|LOCALAPPDATA|WINDIR|SYSTEMROOT)\b|\$\{?HOME\}?(?:[\\/]|\b|$))/i.test(command)) {
    return true;
  }
  if (/(?:^|[;&|(\s])(?:osascript\b|open\s+(?:-[a-zA-Z]+\s+)*(?:['"]?(?:https?|file|mailto|ssh|smb|afp|vnc):\/\/))/i.test(command)) {
    return true;
  }
  const re = /"(~[\\/][^"`$;&|\r\n]+|\/(?:Users|home|Volumes|root|private|var|Library)\/[^"`$;&|\r\n]+|[A-Za-z]:(?:[\\/][^"`$;&|\r\n]*)?)"|'(~[\\/][^';&|\r\n]+|\/(?:Users|home|Volumes|root|private|var|Library)\/[^';&|\r\n]+|[A-Za-z]:(?:[\\/][^';&|\r\n]*)?)'|(?:^|[\s=(])(~[\\/][^\s"'`;|&)]+|\/(?:Users|home|Volumes|root|private|var|Library)\/[^\s"'`;|&)]+|[A-Za-z]:(?:[\\/][^\s"'`;|&)]*)?)/g;
  let m;
  while ((m = re.exec(command)) !== null) {
    let token = m[1] ?? m[2] ?? m[3];
    if (/^[A-Za-z]:[\\/]?$/.test(token)) return true;
    const globIdx = token.search(/[*?[\]]/);
    if (globIdx !== -1) token = token.slice(0, globIdx).replace(/[\\/]+$/, '') || '/';
    if (!tryResolveCanonicalWithinWorkspace(token, canonicalWsRoot, env)) return true;
  }
  return false;
}

  const rawCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '.';
  const canonicalWsRoot = resolveWorkspaceRoot(workspaceRoot, { createIfMissing: false });
  let cwdInfo = null;
  let cwdOutsideWorkspace = false;
  const absoluteInsideWs =
    rawCwd.startsWith('~') || path.isAbsolute(rawCwd) || /^[A-Za-z]:[\\/]/.test(rawCwd)
      ? tryResolveCanonicalWithinWorkspace(rawCwd, canonicalWsRoot, env)
      : null;

  if (absoluteInsideWs) {
    if (!absoluteInsideWs.is_dir) {
      throw new WorkspaceError('cwd_not_directory', `Working directory "${absoluteInsideWs.relative_path}" is not a directory.`);
    }
    cwdInfo = absoluteInsideWs;
    cwdOutsideWorkspace = false;
  } else if (normalizedRequestedScope === 'workspace_sandbox') {
    cwdInfo = resolveConfinedPath(workspaceRoot, rawCwd, { allowMissingLeaf: false, profileDir });
    if (!cwdInfo.is_dir) {
      throw new WorkspaceError('cwd_not_directory', `Working directory "${cwdInfo.relative_path}" is not a directory.`);
    }
  } else {
    let resolvedInside = null;
    if (!rawCwd.startsWith('~') && !path.isAbsolute(rawCwd) && !/^[A-Za-z]:[\\/]/.test(rawCwd)) {
      try {
        const inside = resolveConfinedPath(canonicalWsRoot, rawCwd, { allowMissingLeaf: false, profileDir });
        if (!inside.is_dir) {
          throw new WorkspaceError('cwd_not_directory', `Working directory "${inside.relative_path}" is not a directory.`);
        }
        resolvedInside = inside;
      } catch (err) {
        if (!(err instanceof WorkspaceError && err.code === 'path_outside_workspace')) {
          throw err;
        }
      }
    }
    if (resolvedInside) {
      cwdInfo = resolvedInside;
    } else {
      const hostDir = resolveApprovedHostDirectory(rawCwd, { profileDir, platform, env });
      if (isCanonicalPathWithin(canonicalWsRoot, hostDir.canonical_path)) {
        const rel = path.relative(canonicalWsRoot, hostDir.canonical_path);
        cwdOutsideWorkspace = false;
        cwdInfo = {
          relative_path: rel ? rel.split(path.sep).join('/') : '.',
          canonical_path: hostDir.canonical_path,
          workspace_root: canonicalWsRoot,
          is_dir: true,
        };
      } else {
        cwdOutsideWorkspace = true;
        cwdInfo = {
          relative_path: hostDir.canonical_path,
          canonical_path: hostDir.canonical_path,
          workspace_root: canonicalWsRoot,
          is_dir: true,
        };
      }
    }
  }

  const isolationUnavailable = normalizedRequestedScope === 'workspace_sandbox' && !sandboxAvailable;
  const effectivePolicy = String(
    unconfinedPolicy ?? env?.GOBLIN_UNCONFINED_SHELL_POLICY ?? 'require_distinct_approval',
  )
    .trim()
    .toLowerCase();

  if (isolationUnavailable && effectivePolicy === 'block') {
    const err = new WorkspaceError(
      'sandbox_isolation_unavailable',
      `Requested workspace write isolation (workspace_sandbox) is unavailable on ${platform} and unconfined host execution is blocked by policy (GOBLIN_UNCONFINED_SHELL_POLICY=block).`,
    );
    err.statusCode = 409;
    throw err;
  }
  if (normalizedRequestedScope === 'host_unconfined' && effectivePolicy === 'block') {
    const err = new WorkspaceError(
      'unconfined_shell_blocked',
      'Unconfined host shell execution (host_unconfined) is blocked by policy (GOBLIN_UNCONFINED_SHELL_POLICY=block).',
    );
    err.statusCode = 409;
    throw err;
  }

  let scope = normalizedRequestedScope;
  const warnings = [];
  if (cwdOutsideWorkspace) {
    warnings.push(
      `Working directory "${cwdInfo.canonical_path}" is outside the chat workspace root (requires distinct allow_unconfined_once approval).`,
    );
  }
  if (isolationUnavailable) {
    scope = 'host_unconfined';
    if (platform === 'win32') {
      warnings.push(
        'Windows host has no OS write sandbox; workspace_sandbox isolation is unavailable and execution requires distinct unconfined host approval (allow_unconfined_once).',
      );
    } else if (platform === 'darwin') {
      warnings.push(
        'macOS sandbox-exec is unavailable on this host; workspace_sandbox isolation is unavailable and execution requires distinct unconfined host approval (allow_unconfined_once).',
      );
    } else {
      warnings.push(
        'OS write sandbox (macOS sandbox-exec) is unavailable on this platform; workspace_sandbox isolation is unavailable and execution requires distinct unconfined host approval (allow_unconfined_once).',
      );
    }
  }

  let hasDestructivePattern = false;
  const destructiveScanText = /\b(?:sh|bash|zsh|dash|ksh|fish|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?|eval|xargs|find)\b/i.test(trimmed)
    ? trimmed
    : trimmed.replace(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'/g, '""');
  for (const p of DESTRUCTIVE_WARNING_PATTERNS) {
    if (p.re.test(destructiveScanText)) {
      warnings.push(p.label);
      hasDestructivePattern = true;
    }
  }
  const refsOutside = commandReferencesPathOutsideWorkspace(trimmed, canonicalWsRoot, env);
  if (refsOutside) {
    warnings.push('References path outside workspace root');
    if (/(?:^|[\s"'])(?:[A-Za-z]:\\(?:Windows|Users)\\|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|WINDIR|SYSTEMROOT)%)/i.test(trimmed)) {
      warnings.push('References Windows system or profile path outside workspace root');
    }
  }
  if (scope === 'host_unconfined') {
    warnings.push('BROADER HOST SCOPE: runs directly with your user account permissions (no write sandbox).');
  }

  const touchesProtectedGitOrShellConfig = commandTouchesProtectedGitOrShellConfig(trimmed);
  if (touchesProtectedGitOrShellConfig) {
    warnings.push(
      'Touches protected Git hook/config, editor task, or shell startup profile (requires explicit approval)',
    );
  }
  const requiresExplicitApproval = Boolean(scope === 'host_unconfined' || touchesProtectedGitOrShellConfig);

  const isLocalGit = /(?:^|[;&|(\s])git\b/i.test(trimmed);
  const readonlyGitSubMatch = /^git(?:\s+--no-(?:pager|optional-locks))*\s+(status|diff|log|show|rev-parse|branch)(?:\s+(.*))?$/.exec(trimmed);
  const isReadOnlyLocalGit = Boolean(
    !cwdOutsideWorkspace && !allowNetwork && !hasDestructivePattern && !refsOutside && !/[;&|><`$()\r\n]/.test(trimmed) && readonlyGitSubMatch &&
      !/(?:^|\s)(?:--output(?:=|\s|$)|--ext-diff\b|--textconv\b|--exec(?:=|\s|$)|--git-dir(?:=|\s|$)|--work-tree(?:=|\s|$)|--config-env(?:=|\s|$)|-c\b|-D\b|-d\b|-m\b|-M\b|-f\b|--force\b|--delete\b|--unset\b)/.test(trimmed) &&
      (readonlyGitSubMatch[1] !== 'branch' || /^(?:(?:--show-current|-a|-r|-v|-vv|--list)(?:\s+|$))*$/.test(readonlyGitSubMatch[2] || '')),
  );
  const isReadOnlyHostDiag = Boolean(
    !cwdOutsideWorkspace && !allowNetwork && !hasDestructivePattern && !refsOutside && isReadOnlyHostDiagnosticCommand(trimmed),
  );
  const clampedTimeout = Math.max(
    1000,
    Math.min(MAX_SHELL_TIMEOUT_MS, Math.floor(Number(timeoutMs) || DEFAULT_SHELL_TIMEOUT_MS)),
  );

  const scopeDisclosure =
    scope === 'workspace_sandbox'
      ? `Best-effort macOS Seatbelt sandbox restricts writes to workspace (${cwdInfo.workspace_root}) and /tmp${allowNetwork ? '' : ', blocks external outbound IP network (local loopback test servers allowed, VOOL control port blocked)'}; standard system binaries and readable files remain visible. Not a VM.`
      : 'Unconfined local shell execution with your OS user permissions. Setting cwd does NOT confine commands from accessing other paths.';

  return {
    shell: shellSpec.shell,
    command: trimmed,
    cwd_relative: cwdInfo.relative_path,
    cwd_canonical: cwdInfo.canonical_path,
    cwd_outside_workspace: cwdOutsideWorkspace,
    workspace_root: cwdInfo.workspace_root,
    requested_scope: normalizedRequestedScope,
    execution_scope: scope,
    isolation_unavailable: isolationUnavailable,
    requires_unconfined_approval: scope === 'host_unconfined',
    touches_protected_git_or_shell_config: touchesProtectedGitOrShellConfig,
    requires_explicit_approval: requiresExplicitApproval,
    requiresExplicitApproval,
    sandbox_available: sandboxAvailable,
    allow_network: Boolean(allowNetwork),
    is_local_git: isLocalGit,
    is_readonly_local_git: isReadOnlyLocalGit,
    is_readonly_host_diagnostic: isReadOnlyHostDiag,
    has_destructive_pattern: hasDestructivePattern,
    refs_outside_workspace: Boolean(refsOutside),
    timeout_ms: clampedTimeout,
    warnings,
    destructive_warning: warnings.length > 0,
    scope_disclosure: scopeDisclosure,
  };
}

export function buildSanitizedEnv(workspaceRoot, extraEnv = null, { readonlyGit = false } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (!SAFE_SHELL_ENV_ALLOWLIST.has(upper)) continue;
    if (upper === 'PATH') env.PATH = env.PATH ? `${env.PATH}${path.delimiter}${v}` : v;
    else env[k] = v;
  }
  if (env.PATH === undefined) env.PATH = '';
  if (workspaceRoot) env.GOBLIN_WORKSPACE_ROOT = workspaceRoot;
  env.GIT_TERMINAL_PROMPT = '0'; // Prevent hanging on interactive git prompts
  env.COPYFILE_DISABLE = '1'; // Prevent macOS BSD tar AppleDouble xattr EPERM inside Seatbelt
  env.PAGER = 'cat';
  env.GIT_PAGER = 'cat';
  if (readonlyGit) {
    env.GIT_CONFIG_PARAMETERS = READONLY_GIT_CONFIG_PARAMETERS;
  }
  if (process.platform === 'win32') {
    env.POWERSHELL_TELEMETRY_OPTOUT = '1';
    env.POWERSHELL_UPDATECHECK = 'Off';
    const sysMods = path.win32.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
    const psmKey = Object.keys(env).find((k) => k.toUpperCase() === 'PSMODULEPATH') || 'PSModulePath';
    const psmParts = [sysMods, ...String(env[psmKey] || '').split(';').filter(Boolean)];
    const seenPsm = new Set();
    env[psmKey] = psmParts.filter((p) => { const k = p.toLowerCase(); if (seenPsm.has(k)) return false; seenPsm.add(k); return true; }).join(';');
    const extraDirs = [];
    const pyRoot = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python');
    if (pyRoot && fs.existsSync(pyRoot)) {
      for (const d of fs.readdirSync(pyRoot).sort().reverse()) {
        const full = path.join(pyRoot, d);
        if (/^Python3\d+$/i.test(d) && fs.existsSync(path.join(full, 'python.exe'))) extraDirs.push(full, path.join(full, 'Scripts'));
        else if (/^Launcher$/i.test(d) && fs.existsSync(path.join(full, 'py.exe'))) extraDirs.push(full);
      }
    }
    for (const vendor of ['Eclipse Adoptium', 'Java', 'Microsoft']) {
      const vRoot = path.join(process.env.ProgramFiles || 'C:\\Program Files', vendor);
      if (fs.existsSync(vRoot)) {
        for (const d of fs.readdirSync(vRoot).sort().reverse()) {
          const binDir = path.join(vRoot, d, 'bin');
          if (/^jdk/i.test(d) && fs.existsSync(path.join(binDir, 'javac.exe'))) extraDirs.push(binDir);
        }
      }
    }
    if (extraDirs.length > 0) {
      env.PATH = [...extraDirs, env.PATH || ''].filter(Boolean).join(path.delimiter);
    }
  }
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined || v === null) continue;
      if (k.toUpperCase() === 'PATH') env.PATH = String(v);
      else env[k] = String(v);
    }
  }
  return env;
}

/**
 * Executes an already-approved shell command with bounded capture, timeout,
 * process-group/tree cancellation, and optional macOS Seatbelt write isolation.
 */
export function executeApprovedShellCommand({
  command,
  cwdCanonical,
  workspaceRoot,
  executionScope = 'workspace_sandbox',
  allowNetwork = false,
  blockedLoopbackPorts = [],
  profileDir = null,
  timeoutMs = DEFAULT_SHELL_TIMEOUT_MS,
  signal = null,
  secretStore = null,
  onOutput = null,
  platform = process.platform,
  sandboxDetector = hasSandboxExec,
  isReadOnlyLocalGit = false,
  allowExplicitWorkspaceGitWrite = false,
  allowExplicitProtectedGitConfigWrite = false,
  allowExplicitGitHooksWrite = false,
  env = process.env,
  spawnImpl = spawn,
}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const isWin = platform === 'win32';
    const shellSpec = resolvePlatformShell({ platform, env });
    const sandboxAvailable = !isWin && Boolean(sandboxDetector({ platform }));

    // HARD ISOLATION INVARIANT: Never silently weaken `workspace_sandbox` to `host_unconfined` at execution time!
    if (executionScope === 'workspace_sandbox' && !sandboxAvailable) {
      return resolve({
        ok: false,
        shell: shellSpec.shell,
        command,
        cwd: cwdCanonical,
        workspace_root: workspaceRoot,
        execution_scope: 'workspace_sandbox',
        sandbox_applied: false,
        command_executed: false,
        error_code: 'sandbox_isolation_unavailable',
        error:
          'Refusing to execute workspace_sandbox command without OS write isolation: sandbox-exec is unavailable at execution boundary.',
        exit_code: null,
        signal: null,
        timed_out: false,
        cancelled: false,
        duration_ms: 0,
        stdout: '',
        stderr: '',
        stdout_truncated: false,
        stderr_truncated: false,
        spawn_error: 'sandbox_isolation_unavailable',
      });
    }

    const useSandbox = executionScope === 'workspace_sandbox' && sandboxAvailable;
    const safeExecCommand =
      isReadOnlyLocalGit && /^\s*git(?:\s+--no-(?:pager|optional-locks))*\s+(?:diff|log|show)\b/.test(command)
        ? command.replace(/^(\s*git(?:\s+--no-(?:pager|optional-locks))*\s+(?:diff|log|show))\b/, (_, pfx) => {
            const addExt = /\s--no-ext-diff\b/.test(command) ? '' : ' --no-ext-diff';
            const addTc = /\s--no-textconv\b/.test(command) ? '' : ' --no-textconv';
            return `${pfx}${addExt}${addTc}`;
          })
        : command;
    const rawShellArgs = shellSpec.buildArgs(safeExecCommand);
    const isWinPsCommand = Boolean(
      isWin &&
        !useSandbox &&
        shellSpec.kind === 'powershell' &&
        rawShellArgs.length >= 2 &&
        rawShellArgs[rawShellArgs.length - 2] === '-Command',
    );
    const useWinJobObject = Boolean(
      isWinPsCommand &&
        spawnImpl === spawn &&
        String(env?.GOBLIN_DISABLE_WIN32_JOB_OBJECT || '') !== '1',
    );
    const shellArgs = useWinJobObject
      ? [...rawShellArgs.slice(0, -1), wrapWindowsCommandWithJobObject(rawShellArgs[rawShellArgs.length - 1])]
      : isWinPsCommand
        ? [...rawShellArgs.slice(0, -1), wrapPowerShellUtf8AndExitCode(rawShellArgs[rawShellArgs.length - 1])]
        : rawShellArgs;
    const bin = useSandbox ? '/usr/bin/sandbox-exec' : shellSpec.shell;
    const args = useSandbox
      ? [
          '-p',
          buildSeatbeltProfile({
            workspaceRoot,
            allowNetwork,
            blockedLoopbackPorts,
            profileDir,
            allowExplicitWorkspaceGitWrite,
            allowExplicitProtectedGitConfigWrite,
            allowExplicitGitHooksWrite,
          }),
          shellSpec.shell,
          ...shellArgs,
        ]
      : shellArgs;

    const child = spawnImpl(bin, args, {
      cwd: cwdCanonical,
      env: buildSanitizedEnv(workspaceRoot, null, { readonlyGit: Boolean(isReadOnlyLocalGit) }),
      detached: !isWin,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(isWin && !useSandbox && shellSpec.windowsVerbatimArguments),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try { child.stdin?.end(); } catch {}

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let killTimer = null;
    let exitDrainTimer = null;
    let winTreeKillPromise = null;

    const destroyChildStreams = () => {
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
    };

    const terminateGroup = () => {
      if (!child.pid) return;
      if (isWin) {
        if (!winTreeKillPromise) {
          winTreeKillPromise = new Promise((doneKill) => {
            let done = false;
            const completeWinKill = (fallbackDirectKill = false) => {
              if (done) return;
              done = true;
              if (killTimer) { clearTimeout(killTimer); killTimer = null; }
              if (fallbackDirectKill) {
                try { child.kill(); } catch {}
              }
              destroyChildStreams();
              doneKill();
            };
            killTimer = setTimeout(() => completeWinKill(true), 1500);
            killTimer.unref?.();
            try {
              const killer = spawnImpl('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore',
              });
              killer.on('error', () => completeWinKill(true));
              killer.on('close', () => completeWinKill(false));
            } catch {
              completeWinKill(true);
            }
          });
        }
        return;
      }
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      killTimer = setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 1500);
      killTimer.unref?.();
    };

    const onAbort = () => {
      cancelled = true;
      terminateGroup();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateGroup();
    }, timeoutMs);
    timeoutTimer.unref?.();

    const append = (chunks, chunk, isErr) => {
      const current = isErr ? stderrBytes : stdoutBytes;
      const remaining = MAX_CAPTURE_BYTES - current;
      if (remaining > 0) {
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        chunks.push(slice);
        if (isErr) stderrBytes += slice.length;
        else stdoutBytes += slice.length;
        if (chunk.length > remaining) {
          if (isErr) stderrTruncated = true;
          else stdoutTruncated = true;
        }
        if (onOutput) {
          const text = slice.toString('utf8');
          onOutput({ stream: isErr ? 'stderr' : 'stdout', text: secretStore ? secretStore.redactText(text) : text });
        }
      } else {
        if (isErr) stderrTruncated = true;
        else stdoutTruncated = true;
      }
    };

    child.stdout?.on('data', (chunk) => append(stdoutChunks, chunk, false));
    child.stderr?.on('data', (chunk) => append(stderrChunks, chunk, true));

    const finish = async (exitCode, termSignal, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (exitDrainTimer) {
        clearTimeout(exitDrainTimer);
        exitDrainTimer = null;
      }
      if (winTreeKillPromise) {
        await winTreeKillPromise.catch(() => {});
      }
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);

      const durationMs = Math.round(performance.now() - started);
      const rawOut = Buffer.concat(stdoutChunks).toString('utf8');
      const rawErr = Buffer.concat(stderrChunks).toString('utf8');
      const stdout = secretStore ? secretStore.redactText(rawOut) : rawOut;
      const stderr = secretStore ? secretStore.redactText(rawErr) : rawErr;

      resolve({
        ok: !spawnError && !timedOut && !cancelled && exitCode === 0,
        shell: shellSpec.shell,
        command,
        cwd: cwdCanonical,
        workspace_root: workspaceRoot,
        execution_scope: useSandbox ? 'workspace_sandbox' : 'host_unconfined',
        sandbox_applied: useSandbox,
        exit_code: exitCode,
        signal: termSignal || null,
        timed_out: timedOut,
        ...(timedOut
          ? {
              timeout_hint:
                'Command exceeded timeout and was terminated. Do NOT re-run the exact same slow directory scan (e.g. broad du/find across ~ or /); narrow the target path or use fast indexed search (mdfind -onlyin <dir> on macOS).',
            }
          : {}),
        cancelled,
        duration_ms: durationMs,
        stdout,
        stderr,
        stdout_truncated: stdoutTruncated,
        stderr_truncated: stderrTruncated,
        spawn_error: spawnError ? spawnError.message : null,
      });
    };

    child.on('error', (err) => finish(null, null, err));
    child.on('exit', (code, sig) => {
      if (settled) return;
      exitDrainTimer = setTimeout(() => {
        destroyChildStreams();
        finish(code, sig, null);
      }, 250);
    });
    child.on('close', (code, sig) => finish(code, sig, null));
  });
}
