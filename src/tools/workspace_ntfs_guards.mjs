import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SENSITIVE_HOME_SUBPATHS } from '../plugin_confinement.mjs';

export const WIN32_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
export const NTFS_SHORTNAME_TILDE_RE = /~[0-9]+(?:\.|$)/;
export const FORBIDDEN_PATH_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/;

export const PROTECTED_SHELL_STARTUP_BASENAMES = new Set([
  '.bashrc',
  '.zshrc',
  '.profile',
  '.zprofile',
  '.bash_profile',
  '.bash_login',
  '.zshenv',
  '.zlogout',
  '.bash_logout',
  '.gitconfig',
  '.gitmodules',
  '.gitattributes',
  '.npmrc',
  '.envrc',
  'Microsoft.PowerShell_profile.ps1',
  'microsoft.powershell_profile.ps1',
  'profile.ps1',
  'config.fish',
  '.vscode/tasks.json',
  '.vscode/extensions.json',
]);

const PROTECTED_SHELL_STARTUP_BASENAMES_LOWER = new Set(
  [...PROTECTED_SHELL_STARTUP_BASENAMES].map((s) => s.toLowerCase()),
);

const PROTECTED_SHORTNAME_LEAF_RE =
  /^(?:gitcon|gitmod|gitatt|npmrc|envrc|bashrc|zshrc|profil|zprofi|bash_p|bash_l|zshenv|zlogou|config|micros)~[0-9]+(?:\.[a-z0-9]+)?$/i;

export function isContainedForPlatform(canonicalRoot, candidate, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const ci = platform === 'win32' || platform === 'darwin';
  const rootNorm = platform === 'win32' ? pathMod.resolve(canonicalRoot) : canonicalRoot;
  const candNorm = platform === 'win32' ? pathMod.resolve(candidate) : candidate;
  const rootCmp = ci ? rootNorm.toLowerCase() : rootNorm;
  const candCmp = ci ? candNorm.toLowerCase() : candNorm;
  const rel = pathMod.relative(rootCmp, candCmp);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${pathMod.sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    return false;
  }
  if (pathMod.isAbsolute(rel)) return false;
  return true;
}

export function isProtectedGitOrShellConfigPath(relativePath = '') {
  const parts = String(relativePath || '')
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((seg) => (seg !== '.' && seg !== '..' ? seg.replace(/\.+$/, '') || seg : seg));
  if (parts.length === 0) return false;
  if (parts.some((seg) => /^(?:\.git|git~[0-9]+)$/i.test(seg))) return true;
  const leafLower = parts[parts.length - 1].toLowerCase();
  if (PROTECTED_SHELL_STARTUP_BASENAMES_LOWER.has(leafLower) || PROTECTED_SHORTNAME_LEAF_RE.test(leafLower)) {
    return true;
  }
  if (parts.length >= 2) {
    const parentLower = parts[parts.length - 2].toLowerCase();
    const normParent = /^vscode~[0-9]+$/i.test(parentLower) ? '.vscode' : parentLower;
    const tailTwo = `${normParent}/${leafLower}`;
    if (
      PROTECTED_SHELL_STARTUP_BASENAMES_LOWER.has(tailTwo) ||
      tailTwo === '.vscode/settings.json' ||
      tailTwo === '.vscode/launch.json' ||
      tailTwo === '.vscode/extensions.json' ||
      (normParent === '.vscode' && /^(?:tasks|settin|launch|extens)~[0-9]+\.jso[n]?$/i.test(leafLower))
    ) {
      return true;
    }
  }
  return false;
}

function stripShellQuotesAndBackticks(rawCommand = '') {
  return String(rawCommand || '').replace(/['"`]/g, '');
}

const PROTECTED_GIT_CONFIG_VALUE_RE =
  /\b(?:core\.(?:hooksPath|fsmonitor|sshCommand|editor|pager|gitProxy|askPass|attributesFile)|init\.templateDir|alias\.[A-Za-z0-9_-]+|(?:diff|merge)\.[A-Za-z0-9_.-]+\.(?:command|driver|textconv)|filter\.[A-Za-z0-9_.-]+\.(?:clean|smudge|process)|credential\.helper|gpg(?:\.[A-Za-z0-9_.-]+)?\.program|protocol\.[A-Za-z0-9_.-]+\.allow)(?:\s*=|\s+\S)/i;

const TRUSTED_GIT_BIN_RE = /^(?:(?:\/usr\/bin|\/usr\/local\/bin|\/opt\/homebrew\/bin)\/)?git(?:\.exe)?$/i;
const DANGEROUS_GIT_FLAG_RE =
  /^--(?:exec-path|upload-pack|receive-pack|config-env|ext-diff|textconv|separate-git-dir|template|git-dir|work-tree)(?:=|$)/i;
const SAFE_GIT_INIT_TOP_FLAGS = new Set(['--no-pager', '--no-optional-locks']);
const SAFE_GIT_INIT_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const SAFE_GIT_INIT_DIR_RE = /^(?:\.|[A-Za-z0-9_][A-Za-z0-9._/-]*)$/;

export function commandTouchesGitHooksOrShellStartup(rawCommand = '') {
  const raw = String(rawCommand || '');
  const deq = stripShellQuotesAndBackticks(raw);
  for (const s of [raw, deq]) {
    if (
      /(?:^|[\s"'=(/\\])(?:(?:\.git\.*|git~[0-9]+)[\\/]+(?:hooks|info|config)\b|\.gitconfig\b|gitcon~[0-9]+\b|\.gitmodules\b|gitmod~[0-9]+\b|\.bashrc\b|\.zshrc\b|\.profile\b|\.zprofile\b|\.bash_profile\b|\.bash_login\b|\.zshenv\b|\.zlogout\b|\.bash_logout\b|config\.fish\b|Microsoft\.PowerShell_profile\.ps1\b|micros~[0-9]+(?:\.ps1)?\b|profile\.ps1\b|profil~[0-9]+(?:\.ps1)?\b|(?:(?:\.vscode\.*|vscode~[0-9]+)[\\/]+(?:tasks|settings|launch)\.json\b))|\$PROFILE\b/i.test(
        s,
      ) ||
      /\bgit(?:\.exe)?\b[^\r\n;|&]*\s--(?:template|separate-git-dir)(?:=|\s|$)/i.test(s) ||
      PROTECTED_GIT_CONFIG_VALUE_RE.test(s)
    ) {
      return true;
    }
  }
  return false;
}

export function commandRunsSafeGitInit(rawCommand = '') {
  if (typeof rawCommand !== 'string') return false;
  const raw = rawCommand.trim();
  if (!raw || /[;&|`<>\r\n()\x00]|\$/.test(raw) || FORBIDDEN_PATH_CONTROL_RE.test(raw)) return false;
  if (commandTouchesGitHooksOrShellStartup(raw)) return false;

  const tokens = [];
  let cur = '';
  let hasTok = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      cur += ch;
      hasTok = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      hasTok = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasTok = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasTok = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasTok) {
        tokens.push(cur);
        cur = '';
        hasTok = false;
      }
      continue;
    }
    cur += ch;
    hasTok = true;
  }
  if (inSingle || inDouble || escaped) return false;
  if (hasTok) tokens.push(cur);
  if (tokens.length < 2 || !TRUSTED_GIT_BIN_RE.test(tokens[0])) return false;

  let idx = 1;
  while (idx < tokens.length && SAFE_GIT_INIT_TOP_FLAGS.has(tokens[idx])) idx++;
  if (tokens[idx] !== 'init') return false;
  idx++;

  let sawDir = false;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (t === '-q' || t === '--quiet' || t === '--bare') {
      idx++;
    } else if (t === '-b' || t === '--initial-branch') {
      const br = tokens[idx + 1] || '';
      if (!br || br.startsWith('-') || !SAFE_GIT_INIT_BRANCH_RE.test(br)) return false;
      idx += 2;
    } else if (t.startsWith('--initial-branch=')) {
      const br = t.slice('--initial-branch='.length);
      if (!br || br.startsWith('-') || !SAFE_GIT_INIT_BRANCH_RE.test(br)) return false;
      idx++;
    } else if (!t.startsWith('-') && !sawDir && SAFE_GIT_INIT_DIR_RE.test(t) && !/(?:^|\/)\.\.(?:\/|$)/.test(t)) {
      sawDir = true;
      idx++;
    } else {
      return false;
    }
  }
  return true;
}

export function isPureLocalGitChain(rawCommand = '') {
  if (typeof rawCommand !== 'string') return false;
  const src = rawCommand.trim();
  if (!src || /[\x00\r\n]/.test(src) || FORBIDDEN_PATH_CONTROL_RE.test(src)) return false;
  if (commandTouchesGitHooksOrShellStartup(src)) return false;

  const segments = [];
  let curTokens = [];
  let curTok = '';
  let hasTok = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1] || '';
    if (escaped) {
      curTok += ch;
      hasTok = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      hasTok = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasTok = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasTok = true;
      continue;
    }
    if (!inSingle) {
      if (ch === '`' || (ch === '$' && (next === '(' || next === '{' || !inDouble))) {
        return false;
      }
    }
    if (!inSingle && !inDouble) {
      if (ch === '|' || ch === '>' || ch === '<' || ch === '(' || ch === ')') {
        return false;
      }
      if (ch === '&') {
        if (next !== '&') return false;
        if (hasTok) {
          curTokens.push(curTok);
          curTok = '';
          hasTok = false;
        }
        if (curTokens.length === 0) return false;
        segments.push(curTokens);
        curTokens = [];
        i++;
        continue;
      }
      if (ch === ';') {
        if (hasTok) {
          curTokens.push(curTok);
          curTok = '';
          hasTok = false;
        }
        if (curTokens.length === 0) return false;
        segments.push(curTokens);
        curTokens = [];
        continue;
      }
      if (/\s/.test(ch)) {
        if (hasTok) {
          curTokens.push(curTok);
          curTok = '';
          hasTok = false;
        }
        continue;
      }
    }
    curTok += ch;
    hasTok = true;
  }
  if (inSingle || inDouble || escaped) return false;
  if (hasTok) curTokens.push(curTok);
  if (curTokens.length > 0) {
    segments.push(curTokens);
  } else if (src.endsWith('&')) {
    return false;
  }
  if (segments.length === 0) return false;

  for (const seg of segments) {
    if (!TRUSTED_GIT_BIN_RE.test(seg[0])) return false;
    for (let j = 1; j < seg.length; j++) {
      if (DANGEROUS_GIT_FLAG_RE.test(seg[j])) return false;
    }
  }
  return true;
}

export function commandTouchesProtectedGitOrShellConfig(rawCommand = '') {
  if (commandTouchesGitHooksOrShellStartup(rawCommand)) return true;
  const raw = String(rawCommand || '');
  const deq = stripShellQuotesAndBackticks(raw);
  for (const s of [raw, deq]) {
    if (
      /(?:^|[\s"'=(/\\])(?:\.git\.*|git~[0-9]+)(?:[\\/]|["'\s;|&)]|$)/i.test(s) ||
      /(?:^|[;&|(\s])(?:[^\s;|&(]*[\\/])?git(?:\.exe)?(?:\s+(?:-[Cc]\s*\S+|--[a-z-]+(?:=\S+)?|-\w+))*\s+config\b(?![^\r\n;|&]*(?:^|\s)(?:--list|-l|--get(?:-all|-regexp|-urlmatch)?)\b)/i.test(
        s,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function buildSensitiveBlockedHostDirs({
  homeDir = os.homedir(),
  profileDir = null,
  platform = process.platform,
  env = process.env,
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path;
  const blocked = [];
  if (platform === 'win32') {
    blocked.push(env?.SystemRoot || env?.WINDIR || 'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)');
  } else {
    blocked.push('/System', '/etc', '/private/etc', '/var/db', '/private/var/db', '/proc', '/sys', '/dev');
    if (platform === 'darwin') blocked.push('/Library/Keychains');
  }
  let canonHome = '';
  if (homeDir) {
    try {
      canonHome = fs.existsSync(homeDir) ? fs.realpathSync.native(homeDir) : pathMod.resolve(homeDir);
    } catch {
      canonHome = pathMod.resolve(homeDir);
    }
  }
  for (const h of new Set([homeDir ? pathMod.resolve(homeDir) : '', canonHome].filter(Boolean))) {
    for (const rel of SENSITIVE_HOME_SUBPATHS) blocked.push(pathMod.join(h, ...rel.split('/')));
    blocked.push(
      pathMod.join(h, '.password-store'),
      pathMod.join(h, '.vool-goblin'),
      pathMod.join(h, 'Library', 'Application Support', 'VOOL-Goblin', 'profile'),
      pathMod.join(h, '.local', 'share', 'vool-goblin', 'profile'),
      pathMod.join(h, 'AppData', 'Local', 'VOOL-Goblin', 'profile'),
      pathMod.join(h, 'AppData', 'Roaming', 'VOOL-Goblin', 'profile'),
    );
    if (platform === 'win32') {
      blocked.push(
        pathMod.join(h, 'AppData', 'Roaming', 'Microsoft', 'Credentials'),
        pathMod.join(h, 'AppData', 'Roaming', 'Microsoft', 'Protect'),
        pathMod.join(h, 'AppData', 'Local', 'Microsoft', 'Credentials'),
        pathMod.join(h, 'AppData', 'Local', 'Microsoft', 'Vault'),
      );
    }
  }
  if (env?.LOCALAPPDATA) blocked.push(pathMod.join(env.LOCALAPPDATA, 'VOOL-Goblin', 'profile'));
  if (env?.APPDATA) blocked.push(pathMod.join(env.APPDATA, 'VOOL-Goblin', 'profile'));
  if (env?.XDG_DATA_HOME) blocked.push(pathMod.join(env.XDG_DATA_HOME, 'vool-goblin', 'profile'));
  const effProfile = profileDir || env?.GOBLIN_PROFILE_DIR || null;
  if (effProfile) {
    try {
      blocked.push(fs.existsSync(effProfile) ? fs.realpathSync.native(effProfile) : pathMod.resolve(effProfile));
    } catch {
      blocked.push(pathMod.resolve(effProfile));
    }
  }
  return { blocked, canonHome };
}

export function assertNotInsideSensitiveBlockedDirs(targetPath, opts = {}, ErrorClass = Error) {
  const platform = opts.platform || process.platform;
  const { blocked } = buildSensitiveBlockedHostDirs(opts);
  for (const rawBlocked of blocked) {
    let blockedCanon = rawBlocked;
    try {
      if (fs.existsSync(rawBlocked)) blockedCanon = fs.realpathSync.native(rawBlocked);
    } catch {}
    if (
      isContainedForPlatform(blockedCanon, targetPath, platform) ||
      isContainedForPlatform(rawBlocked, targetPath, platform)
    ) {
      throw new ErrorClass(
        'blocked_sensitive_path',
        `Access to protected system or credential path "${targetPath}" is blocked by GOBLIN safety policy.`,
      );
    }
  }
}
