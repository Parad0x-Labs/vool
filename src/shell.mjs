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
  buildBlockedLoopbackPortRules,
  buildSensitiveReadDenyRules,
  escapeSeatbeltString,
} from './plugin_confinement.mjs';

export const DEFAULT_SHELL = '/bin/zsh';
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MAX_SHELL_TIMEOUT_MS = 120_000;
export const MAX_CAPTURE_BYTES = 64 * 1024;

export const SAFE_SHELL_ENV_ALLOWLIST = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM',
  'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_TIME', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMDRIVE', 'OS', 'PUBLIC',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'DRIVERDATA',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'HOMEDRIVE', 'HOMEPATH',
  'USERNAME', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'COMPUTERNAME', 'LOGONSERVER', 'SESSIONNAME',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION',
  'PATHEXT', 'PSMODULEPATH', 'POWERSHELL_TELEMETRY_OPTOUT', 'POWERSHELL_UPDATECHECK',
  'DOTNET_CLI_TELEMETRY_OPTOUT', 'DOTNET_NOLOGO', 'DOTNET_SKIP_FIRST_TIME_EXPERIENCE', 'NODE_NO_WARNINGS',
  'VIRTUAL_ENV', 'PYTHONPATH', 'PYTHONDONTWRITEBYTECODE',
]);

/**
 * Resolves the platform-appropriate command shell and non-interactive argument vector.
 * Pure and exported so deterministic unit tests on macOS can test `win32` and POSIX resolution.
 */
export function resolvePlatformShell({
  platform = process.platform,
  env = process.env,
  pathExists = fs.existsSync,
} = {}) {
  if (platform === 'win32') {
    const preferCmd = String(env?.GOBLIN_WINDOWS_SHELL || '').trim().toLowerCase() === 'cmd';
    if (preferCmd) {
      const cmdBin = env?.ComSpec || env?.COMSPEC || 'C:\\Windows\\System32\\cmd.exe';
      return {
        shell: cmdBin,
        kind: 'cmd',
        buildArgs: (command) => ['/d', '/s', '/c', command],
      };
    }
    const sysRoot = env?.SystemRoot || env?.WINDIR || 'C:\\Windows';
    const psFull = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const psBin = pathExists === fs.existsSync && process.platform !== 'win32' ? psFull : pathExists(psFull) ? psFull : 'powershell.exe';
    return {
      shell: psBin,
      kind: 'powershell',
      buildArgs: (command) => {
        const norm = /^\s*"[A-Za-z]:\\[^"]+\.(?:exe|cmd|bat|ps1)"(?=\s|$)/i.test(String(command || '')) ? `& ${String(command).trimStart()}` : command;
        return ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', norm];
      },
    };
  }
  if (pathExists(DEFAULT_SHELL)) {
    return {
      shell: DEFAULT_SHELL,
      kind: 'zsh',
      buildArgs: (command) => ['-lc', command],
    };
  }
  return {
    shell: '/bin/sh',
    kind: 'sh',
    buildArgs: (command) => ['-lc', command],
  };
}

const REMOTE_GIT_PATTERNS = [
  {
    code: 'remote_git_disabled',
    re: /(?:^|[;&|(\s])git(?:\s+(?:-[Cc]\s+\S+|-\w))*?\s+push\b/i,
    reason: 'Remote Git push is disabled in Foundation 002. Local Git operations only.',
  },
  {
    code: 'remote_git_disabled',
    re: /(?:^|[;&|(\s])git(?:\s+(?:-[Cc]\s+\S+|-\w))*?\s+remote\s+(?:add|set-url|remove|rm|rename)\b/i,
    reason: 'Modifying Git remotes is disabled in Foundation 002. Local Git operations only.',
  },
  {
    code: 'remote_git_disabled',
    re: /(?:^|[;&|(\s])git(?:\s+(?:-[Cc]\s+\S+|-\w))*?\s+send-email\b/i,
    reason: 'Git send-email is disabled in Foundation 002.',
  },
  {
    code: 'remote_git_disabled',
    re: /(?:^|[;&|(\s])gh\s+(?:pr|issue|repo|release|api|gist|auth|workflow)\b/i,
    reason: 'GitHub CLI remote operations are disabled in Foundation 002.',
  },
];

const DESTRUCTIVE_WARNING_PATTERNS = [
  { re: /\brm\s+-[a-zA-Z]*[rRf]/, label: 'Recursive or forced file removal (rm)' },
  { re: /\bsudo\b/, label: 'Privilege escalation (sudo)' },
  { re: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)/, label: 'Destructive local Git reset/clean' },
  { re: /\b(?:chmod\s+-R|chown|mkfs|dd\s+if=|diskutil\s+(?!list\b|info\b|activity\b)\w+|launchctl|killall|pkill)\b/, label: 'System or recursive permission/process change' },
  { re: /\b(?:rmdir|rd)\s+\/[a-zA-Z]*s\b/i, label: 'Recursive directory removal (rmdir /s)' },
  { re: /\bdel\s+\/[a-zA-Z]*[fsq]/i, label: 'Forced or recursive file deletion (del)' },
  { re: /\bRemove-Item\b[^\r\n]*-Recurse/i, label: 'Recursive PowerShell item removal (Remove-Item -Recurse)' },
  { re: /\b(?:Format-Volume|Clear-Disk|reg\s+delete|taskkill\s+\/f|Stop-Process\s+-Force)\b/i, label: 'System volume, registry, or forced process operation' },
];

export function hasSandboxExec({ platform = process.platform, pathExists = fs.existsSync } = {}) {
  return platform === 'darwin' && pathExists('/usr/bin/sandbox-exec');
}

export function buildSeatbeltProfile({ workspaceRoot, allowNetwork = false, blockedLoopbackPorts = [], profileDir = null, homeDir = os.homedir() }) {
  const lines = [
    '(version 1)', '(allow default)', '(deny file-write*)',
    `(allow file-write* (subpath "${escapeSeatbeltString(workspaceRoot)}") (subpath "/tmp") (subpath "/private/tmp") (subpath "/dev"))`,
    ...buildSensitiveReadDenyRules({ homeDir, profileDir }),
    ...(!allowNetwork ? ['(deny network-outbound (remote ip))', '(allow network-outbound (remote ip "localhost:*"))'] : []),
    ...buildBlockedLoopbackPortRules(blockedLoopbackPorts),
  ];
  return lines.join('\n');
}

export function buildSkillSeatbeltProfile({
  workspaceRoot = null,
  skillDir = null,
  skillDataDir = null,
  allowSkillDataWrite = false,
  cacheDir = null,
  allowNetwork = false,
  blockedLoopbackPorts = [],
  profileDir = null,
  homeDir = os.homedir(),
}) {
  const wDirs = [workspaceRoot, cacheDir, '/tmp', '/private/tmp', '/dev'].filter((p) => typeof p === 'string' && p);
  const lines = [
    '(version 1)', '(allow default)', '(deny file-write*)',
    `(allow file-write* ${wDirs.map((d) => `(subpath "${escapeSeatbeltString(d)}")`).join(' ')})`,
    ...buildSensitiveReadDenyRules({ homeDir, profileDir }),
  ];
  const allowPath = (p, perm) => {
    if (typeof p !== 'string' || !p) return;
    const resP = path.resolve(p), absP = fs.existsSync(p) ? fs.realpathSync.native(p) : resP;
    for (const v of new Set([absP, resP])) {
      lines.push(`(allow file-read-metadata (literal "${escapeSeatbeltString(path.dirname(v))}"))`, `(allow ${perm} (subpath "${escapeSeatbeltString(v)}"))`);
    }
  };
  allowPath(skillDir, 'file-read*');
  allowPath(cacheDir, 'file-read* file-write*');
  allowPath(skillDataDir, allowSkillDataWrite === true ? 'file-read* file-write*' : 'file-read*');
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
  'pwd', 'uname', 'sw_vers', 'uptime', 'hostname', 'arch', 'whoami', 'id', 'date', 'cal',
  'df', 'vm_stat', 'memory_pressure', 'lscpu', 'free', 'lsblk', 'lspci', 'lsusb',
  'ps', 'top', 'sysctl', 'system_profiler', 'diskutil', 'ioreg',
  'systeminfo', 'nvidia-smi', 'nvidia-smi.exe', 'tasklist', 'tasklist.exe', 'ver',
  'get-ciminstance', 'get-psdrive', 'get-process', 'get-volume', 'get-computerinfo', 'get-pnpdevice', 'get-date',
]);
const READONLY_DIAG_PIPE_FILTERS = new Set([
  'head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'sort', 'uniq', 'cut', 'tr', 'echo',
  'select-object', 'select', 'format-table', 'ft', 'format-list', 'fl', 'measure-object', 'out-string',
]);

export function isReadOnlyHostDiagnosticCommand(rawCommand = '') {
  const cleaned = String(rawCommand || '')
    .trim()
    .replace(/(?:^|\s)2>\s*\/dev\/null(?=\s|[;|&]|$)/g, ' ')
    .trim();
  if (!cleaned || cleaned.length > 1000) return false;
  if (/[`<>()\\\r\n$]/.test(cleaned)) return false;
  if (
    /\.(?:ssh|aws|gnupg|kube|npmrc|netrc|env)\b|Keychains|VOOL-Goblin|goblin\.sqlite|\.secrets\.json|id_rsa|id_ed25519/i.test(
      cleaned,
    )
  ) {
    return false;
  }
  const stages = [];
  let cur = '';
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
        stages.push(cur.trim());
        cur = '';
        i++;
        continue;
      }
      if (ch === ';' || ch === '|') {
        stages.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (inSingle || inDouble) return false;
  if (cur.trim()) stages.push(cur.trim());
  if (stages.length === 0 || stages.length > 8) return false;

  let diagCount = 0;
  for (const stage of stages) {
    if (!stage) return false;
    const tokens = (stage.match(/'[^']*'|"[^"]*"|\S+/g) || []).map((tok) =>
      tok.replace(/^['"]|['"]$/g, ''),
    );
    if (tokens.length === 0) return false;
    if (tokens.some((tok) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok))) return false;
    const bin = path.basename(tokens[0]).toLowerCase();
    const rest = tokens.slice(1);
    if (READONLY_HOST_DIAG_BINS.has(bin)) {
      if (bin === 'sysctl' && rest.some((a) => a === '-w' || a.startsWith('-w') || a.includes('='))) return false;
      if (bin === 'top' && !rest.some((a) => /^-(?:l|b|n)/.test(a))) return false;
      if (bin === 'diskutil' && !['list', 'info'].includes(String(rest[0] || '').toLowerCase())) return false;
      if ((bin === 'nvidia-smi' || bin === 'nvidia-smi.exe') && rest.some((a) => /^-(?:l|lms|f|pm|pl|ac|rgc|lgc|c|e|r)\b|^--(?:loop|loop-ms|filename)\b/i.test(a))) return false;
      if ((bin === 'systeminfo' || bin === 'tasklist' || bin === 'tasklist.exe') && rest.some((a) => /^\/(?:s|u|p)\b/i.test(a))) return false;
      if (bin.startsWith('get-') && rest.some((a) => /^-(?:computername|cimsession|session|credential)\b/i.test(a))) return false;
      if (bin === 'system_profiler') {
        for (const a of rest) {
          if (a === '-json' || a === '-detailLevel' || /^(?:mini|basic|full)$/i.test(a)) continue;
          if (!/^SP[A-Za-z0-9]+DataType$/.test(a) || /ConfigurationProfile|ManagedClient|Firewall/i.test(a)) return false;
        }
      }
      diagCount++;
    } else if (READONLY_DIAG_PIPE_FILTERS.has(bin)) {
      if ((bin === 'sort' || bin === 'grep' || bin === 'egrep' || bin === 'fgrep') && rest.some((a) => a === '-o' && bin === 'sort')) {
        return false;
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
  if (expanded === '~' || expanded.startsWith('~/')) {
    const home = (env && env.HOME) || os.homedir();
    if (!home) return null;
    expanded = expanded === '~' ? home : path.join(home, expanded.slice(2));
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
  if (/(?:^|[\s"'=(])(?:\/etc(?:\/|\b)|\/System(?:\/|\b)|~\/\.ssh(?:\/|\b)|\.\.[\\/]|\\\\[^\s"'`;|&)]+|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|WINDIR|SYSTEMROOT)%|\$env:(?:USERPROFILE|APPDATA|LOCALAPPDATA|WINDIR|SYSTEMROOT)\b)/i.test(command)) {
    return true;
  }
  const re = /(?:^|[\s"'=(])((?:~\/[^\s"'`;|&)]+|\/Users\/[^\s"'`;|&)]+|[A-Za-z]:(?:[\\/][^\s"'`;|&)]*)?))/g;
  let m;
  while ((m = re.exec(command)) !== null) {
    let token = m[1];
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
    cwdInfo = resolveConfinedPath(workspaceRoot, rawCwd, { allowMissingLeaf: false });
    if (!cwdInfo.is_dir) {
      throw new WorkspaceError('cwd_not_directory', `Working directory "${cwdInfo.relative_path}" is not a directory.`);
    }
  } else {
    let resolvedInside = null;
    if (!rawCwd.startsWith('~') && !path.isAbsolute(rawCwd) && !/^[A-Za-z]:[\\/]/.test(rawCwd)) {
      try {
        const inside = resolveConfinedPath(canonicalWsRoot, rawCwd, { allowMissingLeaf: false });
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
  for (const p of DESTRUCTIVE_WARNING_PATTERNS) {
    if (p.re.test(trimmed)) {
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

  const isLocalGit = /(?:^|[;&|(\s])git\b/i.test(trimmed);
  const readonlyGitSubMatch = /^git(?:\s+--no-(?:pager|optional-locks))*\s+(status|diff|log|show|rev-parse|branch)(?:\s+(.*))?$/.exec(trimmed);
  const isReadOnlyLocalGit = Boolean(
    !cwdOutsideWorkspace && !allowNetwork && !hasDestructivePattern && !refsOutside && !/[;&|><`$()\r\n]/.test(trimmed) && readonlyGitSubMatch &&
      !/(?:^|\s)(?:--output(?:=|\s|$)|--ext-diff\b|--textconv\b|--exec(?:=|\s|$)|--git-dir(?:=|\s|$)|--work-tree(?:=|\s|$)|--config-env(?:=|\s|$)|-c\b|-D\b|-d\b|-m\b|-M\b|-f\b|--force\b|--delete\b|--unset\b)/.test(trimmed) &&
      (readonlyGitSubMatch[1] !== 'branch' || /^(?:(?:--show-current|-a|-r|-v|-vv|--list)(?:\s+|$))*$/.test(readonlyGitSubMatch[2] || '')),
  );
  const isReadOnlyHostDiag = Boolean(
    !cwdOutsideWorkspace && !allowNetwork && !hasDestructivePattern && isReadOnlyHostDiagnosticCommand(trimmed),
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

export function buildSanitizedEnv(workspaceRoot, extraEnv = null) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (!SAFE_SHELL_ENV_ALLOWLIST.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  if (workspaceRoot) env.GOBLIN_WORKSPACE_ROOT = workspaceRoot;
  env.GIT_TERMINAL_PROMPT = '0'; // Prevent hanging on interactive git prompts
  env.COPYFILE_DISABLE = '1'; // Prevent macOS BSD tar AppleDouble xattr EPERM inside Seatbelt
  env.PAGER = 'cat';
  env.GIT_PAGER = 'cat';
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
      const pKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
      env[pKey] = [...extraDirs, env[pKey] || ''].filter(Boolean).join(path.delimiter);
    }
  }
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined && v !== null) env[k] = String(v);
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
}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const isWin = platform === 'win32';
    const shellSpec = resolvePlatformShell({ platform });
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
    const shellArgs = shellSpec.buildArgs(command);
    const bin = useSandbox ? '/usr/bin/sandbox-exec' : shellSpec.shell;
    const args = useSandbox
      ? ['-p', buildSeatbeltProfile({ workspaceRoot, allowNetwork, blockedLoopbackPorts, profileDir }), shellSpec.shell, ...shellArgs]
      : shellArgs;

    const child = spawn(bin, args, {
      cwd: cwdCanonical,
      env: buildSanitizedEnv(workspaceRoot),
      detached: !isWin,
      windowsHide: true,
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

    const terminateGroup = () => {
      if (!child.pid) return;
      if (isWin) {
        try {
          const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => {});
          killer.unref?.();
        } catch {
          // ignore
        }
        try {
          child.kill();
        } catch {
          // ignore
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

    const finish = (exitCode, termSignal, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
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
    child.on('close', (code, sig) => finish(code, sig, null));
  });
}
