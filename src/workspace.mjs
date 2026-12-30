import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VOOL_RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
import {
  FORBIDDEN_PATH_CONTROL_RE,
  NTFS_SHORTNAME_TILDE_RE,
  PROTECTED_SHELL_STARTUP_BASENAMES,
  WIN32_RESERVED_DEVICE_RE,
  assertNotInsideSensitiveBlockedDirs as assertNotInsideSensitiveDirsImpl,
  isContainedForPlatform,
  isProtectedGitOrShellConfigPath,
} from './tools/workspace_ntfs_guards.mjs';
export {
  PROTECTED_SHELL_STARTUP_BASENAMES,
  isContainedForPlatform,
  isProtectedGitOrShellConfigPath,
};

export const MAX_READ_BYTES = 2 * 1024 * 1024; // 2 MiB safety bound for text reads

export class WorkspaceError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
    this.details = details;
  }
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Ensures a workspace root exists as a real, non-symlink directory and returns
 * its canonical realpath.
 */
export function resolveWorkspaceRoot(workspaceRoot, { createIfMissing = false } = {}) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    throw new WorkspaceError('no_workspace', 'No workspace folder is selected for this chat.');
  }
  const abs = path.resolve(workspaceRoot);
  if (createIfMissing && !fs.existsSync(abs)) {
    fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
  }
  if (!fs.existsSync(abs)) {
    throw new WorkspaceError('workspace_missing', `Workspace folder does not exist: ${abs}`);
  }
  const lstat = fs.lstatSync(abs);
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new WorkspaceError('invalid_workspace', 'Workspace root must be a real directory, not a symlink or file.');
  }
  return fs.realpathSync.native(abs);
}

function assertNotInsideSensitiveBlockedDirs(targetPath, opts = {}) {
  return assertNotInsideSensitiveDirsImpl(targetPath, opts, WorkspaceError);
}

function isContained(canonicalRoot, candidate) {
  return isContainedForPlatform(canonicalRoot, candidate, process.platform);
}

/**
 * Expands leading `~` / `~/` (POSIX) or `%USERPROFILE%` (Windows) and validates that
 * an assistant- or user-proposed host directory exists, is a real directory, and is NOT
 * a high-sensitivity credential store, OS system root, filesystem root, or GOBLIN's own
 * profile directory. Never lists directory contents before approval.
 */
export function isManagedScratchWorkspace(workspaceRoot, workspaceBase, platform = process.platform) {
  if (!workspaceRoot || !workspaceBase || typeof workspaceRoot !== 'string' || typeof workspaceBase !== 'string') {
    return false;
  }
  const absBase = path.resolve(workspaceBase);
  const absWs = path.resolve(workspaceRoot);
  const canonicalBase = fs.existsSync(absBase) ? fs.realpathSync.native(absBase) : absBase;
  let canonicalWs = absWs;
  if (fs.existsSync(absWs)) {
    try {
      canonicalWs = fs.realpathSync.native(absWs);
    } catch {
      canonicalWs = absWs;
    }
  } else {
    const parent = path.dirname(absWs);
    if (fs.existsSync(parent)) {
      try {
        canonicalWs = path.join(fs.realpathSync.native(parent), path.basename(absWs));
      } catch {
        canonicalWs = absWs;
      }
    }
  }
  const baseCmp = platform === 'win32' ? canonicalBase.toLowerCase() : canonicalBase;
  const parentCmp = platform === 'win32' ? path.dirname(canonicalWs).toLowerCase() : path.dirname(canonicalWs);
  if (parentCmp !== baseCmp) return false;
  return /^chat-[0-9a-f]{8,}$/i.test(path.basename(canonicalWs));
}

export function resolveApprovedHostDirectory(
  rawInput,
  {
    profileDir = null,
    platform = process.platform,
    env = process.env,
    allowCreateNewLeaf = false,
    allowCreateMissing = false,
    rejectRelative = false,
  } = {},
) {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    throw new WorkspaceError('invalid_path', 'Folder path must be a non-empty string.');
  }
  const trimmed = rawInput.trim();
  if (FORBIDDEN_PATH_CONTROL_RE.test(trimmed)) {
    throw new WorkspaceError('invalid_path', 'Folder path contains forbidden control characters.');
  }
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    throw new WorkspaceError(
      'blocked_sensitive_path',
      `UNC network share paths ("${trimmed}") are blocked by GOBLIN safety policy.`,
    );
  }
  if (/^file:/i.test(trimmed)) {
    throw new WorkspaceError('invalid_path', 'file:// URIs are not allowed.');
  }
  if (/%2f|%5c/i.test(trimmed)) {
    throw new WorkspaceError('invalid_path', 'Encoded path separators are not allowed.');
  }
  if (platform === 'win32' && /^\/(?:etc|System|Volumes|proc|sys|dev|var\/db)(?:\/|$)/.test(trimmed)) {
    throw new WorkspaceError(
      'blocked_sensitive_path',
      `Access to protected system path "${trimmed}" is blocked by GOBLIN safety policy.`,
    );
  }

  const homeDir =
    (platform === 'win32' ? env?.USERPROFILE || env?.HOME : env?.HOME || env?.USERPROFILE) || os.homedir();
  let expanded = trimmed;
  let homeSubRel = null;
  if (expanded === '~') {
    expanded = homeDir;
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    homeSubRel = expanded.slice(2);
    expanded = path.join(homeDir, homeSubRel);
  } else if (platform === 'win32' && /^%USERPROFILE%(?:[\\/]|$)/i.test(expanded)) {
    homeSubRel = expanded.replace(/^%USERPROFILE%[\\/]?/i, '');
    expanded = path.join(homeDir, homeSubRel);
  }
  if (platform === 'win32' && homeSubRel && !fs.existsSync(expanded)) {
    const mKnown = homeSubRel.match(/^(Desktop|Documents|Pictures)(?:[\\/](.*))?$/i);
    if (mKnown) {
      const oneDriveRoot = env?.OneDrive || env?.OneDriveConsumer || env?.OneDriveCommercial || '';
      if (oneDriveRoot) {
        const odKnownBase = path.join(oneDriveRoot, mKnown[1]);
        if (fs.existsSync(odKnownBase)) {
          expanded = mKnown[2] ? path.join(odKnownBase, mKnown[2]) : odKnownBase;
        }
      }
    }
  }

  const pathModForInput = platform === 'win32' ? path.win32 : path.posix;
  if (rejectRelative && !pathModForInput.isAbsolute(expanded)) {
    const cleanRel = trimmed.replace(/^[.\\/]+/, '') || 'project';
    throw new WorkspaceError(
      'invalid_path',
      `Folder path "${trimmed}" must be an absolute path or start with "~/" (for example "~/Desktop/${cleanRel}"), not a relative path.`,
    );
  }

  const abs = path.resolve(expanded);
  let canonicalPath = null;
  let willCreateDirectory = false;
  let canonicalAnc = null;
  let missingSegments = [];
  if (!fs.existsSync(abs)) {
    if (!allowCreateNewLeaf && !allowCreateMissing) {
      throw new WorkspaceError('path_not_found', `Directory does not exist: "${trimmed}".`);
    }
    let cur = abs;
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) throw new WorkspaceError('path_not_found', `Parent directory does not exist for "${trimmed}".`);
      missingSegments.unshift(path.basename(cur));
      cur = parent;
    }
    if (missingSegments.length > 6) throw new WorkspaceError('invalid_path', `Refusing to create more than 6 nested folders for "${trimmed}".`);
    for (const seg of missingSegments) {
      if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || seg.trim() !== seg || /[<>:"|?*\x00-\x1f]/.test(seg)) {
        throw new WorkspaceError('invalid_path', `Invalid new folder name "${seg}".`);
      }
    }
    if (!fs.statSync(cur).isDirectory()) throw new WorkspaceError('not_a_directory', `Parent path for "${trimmed}" is not a directory.`);
    canonicalAnc = fs.realpathSync.native(cur);
    canonicalPath = path.join(canonicalAnc, ...missingSegments);
    willCreateDirectory = true;
  } else {
    const stat = fs.statSync(abs);
    if (!stat.isDirectory()) {
      throw new WorkspaceError('not_a_directory', `Path "${trimmed}" is not a directory.`);
    }
    canonicalPath = fs.realpathSync.native(abs);
  }
  const canonicalHome = homeDir && fs.existsSync(homeDir) ? fs.realpathSync.native(homeDir) : path.resolve(homeDir || '');

  // Block bare filesystem roots and bare `/Volumes` container (specific mounted volumes like `/Volumes/ExternalSSD` are allowed)
  const parsedRoot = path.parse(canonicalPath).root;
  const cmpPath = platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath;
  const cmpRoot = platform === 'win32' ? parsedRoot.toLowerCase() : parsedRoot;
  const cmpAnc = canonicalAnc ? (platform === 'win32' ? canonicalAnc.toLowerCase() : canonicalAnc) : null;
  if (cmpPath === cmpRoot || (platform === 'darwin' && canonicalPath === '/Volumes') || (willCreateDirectory && (cmpAnc === cmpRoot || (platform === 'darwin' && (canonicalAnc === '/Volumes' || canonicalAnc === '/Users'))))) {
    throw new WorkspaceError(
      'blocked_sensitive_path',
      `Refusing folder access to root mount "${canonicalPath}". Specify a concrete folder or mounted volume instead.`,
    );
  }

  assertNotInsideSensitiveBlockedDirs(canonicalPath, { homeDir, profileDir, platform, env });

  const ciCmp = (a, b) => (platform === 'win32' || platform === 'darwin' ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);
  const pathModForRoots = platform === 'win32' ? path.win32 : path;
  const voolAppDataContainers = [
    ...(canonicalHome
      ? [
          pathModForRoots.join(canonicalHome, 'Library', 'Application Support', 'VOOL-Goblin'),
          pathModForRoots.join(canonicalHome, '.local', 'share', 'vool-goblin'),
          pathModForRoots.join(canonicalHome, 'AppData', 'Local', 'VOOL-Goblin'),
          pathModForRoots.join(canonicalHome, 'AppData', 'Roaming', 'VOOL-Goblin'),
        ]
      : []),
    ...(env?.LOCALAPPDATA ? [pathModForRoots.join(env.LOCALAPPDATA, 'VOOL-Goblin')] : []),
    ...(env?.APPDATA ? [pathModForRoots.join(env.APPDATA, 'VOOL-Goblin')] : []),
    ...(env?.XDG_DATA_HOME ? [pathModForRoots.join(env.XDG_DATA_HOME, 'vool-goblin')] : []),
  ];
  if (voolAppDataContainers.some((c) => c && ciCmp(canonicalPath, c))) {
    throw new WorkspaceError(
      'blocked_sensitive_path',
      `Access to protected VOOL application data container "${canonicalPath}" is blocked by GOBLIN safety policy.`,
    );
  }

  const voolInstallDirs = [
    ...(platform === process.platform ? [VOOL_RUNTIME_ROOT] : []),
    ...(platform === 'win32' && env?.LOCALAPPDATA ? [pathModForRoots.join(env.LOCALAPPDATA, 'VOOL')] : []),
    ...(platform === 'darwin' ? ['/Applications/VOOL.app'] : []),
    ...(platform === process.platform && /^vool[-_]goblin/i.test(path.basename(process.execPath || ''))
      ? [path.dirname(process.execPath)]
      : []),
  ].filter(Boolean);
  if (
    voolInstallDirs.some((instDir) => {
      let canonInst = instDir;
      if (platform === process.platform && fs.existsSync(instDir)) {
        try { canonInst = fs.realpathSync.native(instDir); } catch {}
      }
      return isContainedForPlatform(canonInst, canonicalPath, platform);
    })
  ) {
    throw new WorkspaceError(
      'blocked_sensitive_path',
      `Access to VOOL's application installation directory ("${canonicalPath}") is blocked by GOBLIN safety policy. Choose a user project folder such as "~/Desktop/<project-name>" instead.`,
    );
  }

  const isExternalVolume =
    (platform === 'darwin' && canonicalPath.startsWith('/Volumes/')) ||
    (platform === 'linux' && (canonicalPath.startsWith('/media/') || canonicalPath.startsWith('/mnt/') || canonicalPath.startsWith('/run/media/')));
  const isHomeRoot = Boolean(canonicalHome && ciCmp(canonicalPath, canonicalHome));
  const broadAncestors = [
    '/private', '/private/var', '/var', '/Users', '/home', 'C:\\Users',
    ...(canonicalHome ? [canonicalHome, path.dirname(canonicalHome), path.join(canonicalHome, 'Library'), path.join(canonicalHome, 'AppData'), path.join(canonicalHome, 'AppData', 'Local'), path.join(canonicalHome, 'AppData', 'Roaming')] : []),
  ];
  const isBroadAncestor = isHomeRoot || broadAncestors.some((anc) => anc && ciCmp(canonicalPath, anc));

  return {
    canonical_path: canonicalPath,
    display_path: trimmed,
    is_external_volume: isExternalVolume,
    is_home_root: isHomeRoot,
    is_broad_ancestor: isBroadAncestor,
    will_create_directory: willCreateDirectory,
  };
}

/**
 * Resolves a user/model-supplied path strictly within workspaceRoot.
 * Rejects:
 * - NUL bytes, ASCII control chars, file:// URIs, encoded slash escapes (%2f/%5c)
 * - Leading/trailing ASCII spaces on path segments (prevents " Harbor010" drift)
 * - Parent traversal (..), sibling prefix collisions (<root>-other), outside absolute paths
 * - Any symlink component anywhere along the path (both existing ancestors and leaf)
 */
export function resolveConfinedPath(
  workspaceRoot,
  rawInput,
  { allowMissingLeaf = true, profileDir = null, homeDir = os.homedir(), platform = process.platform } = {},
) {
  const canonicalRoot = resolveWorkspaceRoot(workspaceRoot, { createIfMissing: false });

  if (typeof rawInput !== 'string') {
    throw new WorkspaceError('invalid_path', 'Path must be a string.');
  }
  if (rawInput.length === 0) {
    throw new WorkspaceError('invalid_path', 'Path cannot be empty.');
  }
  if (FORBIDDEN_PATH_CONTROL_RE.test(rawInput)) {
    throw new WorkspaceError('invalid_path', 'Path contains forbidden control characters.');
  }
  if (/^file:/i.test(rawInput.trim())) {
    throw new WorkspaceError('invalid_path', 'file:// URIs are not allowed.');
  }
  if (/%2f|%5c/i.test(rawInput)) {
    throw new WorkspaceError('invalid_path', 'Encoded path separators are not allowed.');
  }
  if (/^(?:\\\\|\/\/)/.test(rawInput) || /^\\\\[?.]\\/.test(rawInput)) {
    throw new WorkspaceError(
      'path_outside_workspace',
      `UNC or Win32 device path "${rawInput}" is blocked inside a workspace.`,
    );
  }
  const rootHasDrive = /^[A-Za-z]:/.test(canonicalRoot);
  if (/^[A-Za-z]:/.test(rawInput)) {
    if (!/^[A-Za-z]:(?:[\\/]|$)/.test(rawInput)) {
      throw new WorkspaceError(
        'invalid_path_segment',
        `Drive-relative path "${rawInput}" is not allowed.`,
      );
    }
    if (!rootHasDrive || rawInput[0].toLowerCase() !== canonicalRoot[0].toLowerCase()) {
      throw new WorkspaceError(
        'path_outside_workspace',
        `Path "${rawInput}" resolves to a different drive root than workspace "${canonicalRoot}".`,
      );
    }
  }

  // Reject raw leading/trailing spaces, trailing dots, NTFS ADS colons, and Win32 reserved device names on relative segments
  const isDriveAbs = rootHasDrive && /^[A-Za-z]:(?:[\\/]|$)/.test(rawInput);
  const rawSegments = rawInput.split(/[\\/]+/);
  for (let si = 0; si < rawSegments.length; si++) {
    const seg = rawSegments[si];
    if (seg === '') continue;
    if (seg !== seg.trim()) {
      throw new WorkspaceError(
        'invalid_path_segment',
        `Path segment "${seg}" has leading or trailing whitespace.`,
      );
    }
    if (seg !== '.' && seg !== '..' && seg.endsWith('.')) {
      throw new WorkspaceError(
        'invalid_path_segment',
        `Path segment "${seg}" has a trailing dot (ambiguous under Win32 path normalization).`,
      );
    }
    if (!(si === 0 && isDriveAbs && /^[A-Za-z]:$/.test(seg)) && seg.includes(':')) {
      throw new WorkspaceError(
        'invalid_path_segment',
        `Path segment "${seg}" contains forbidden ":" (NTFS Alternate Data Stream / drive syntax).`,
      );
    }
    if (seg !== '.' && seg !== '..' && WIN32_RESERVED_DEVICE_RE.test(seg)) {
      throw new WorkspaceError(
        'invalid_path_segment',
        `Path segment "${seg}" is a reserved Windows device name.`,
      );
    }
  }

  const normalizedInput = rawInput === '.' ? '' : rawInput;
  const candidate = path.isAbsolute(normalizedInput)
    ? path.resolve(normalizedInput)
    : path.resolve(canonicalRoot, normalizedInput);

  if (!isContained(canonicalRoot, candidate)) {
    throw new WorkspaceError(
      'path_outside_workspace',
      `Path "${rawInput}" resolves outside the chat workspace root (access denied; does not establish whether workspace files exist).`,
      {
        workspace_root: canonicalRoot,
        workspace_root_exists: true,
        attempted: rawInput,
        target_checked: false,
        verification_status: 'inaccessible_outside_workspace',
        hint: 'Use relative paths inside workspace_root (for example "." for the workspace root or an exact relative filename).',
      },
    );
  }

  const rel = path.relative(canonicalRoot, candidate);
  assertNotInsideSensitiveBlockedDirs(candidate, { homeDir, profileDir, platform });
  if (rel === '') {
    return {
      workspace_root: canonicalRoot,
      canonical_path: canonicalRoot,
      relative_path: '.',
      exists: true,
      is_dir: true,
      is_file: false,
    };
  }

  const parts = rel.split(path.sep);
  let cur = canonicalRoot;
  let lastRealCur = canonicalRoot;
  const missingTail = [];
  let missingStarted = false;
  let finalStat = null;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part === '.' || part === '..') {
      throw new WorkspaceError('path_outside_workspace', `Forbidden path component "${part}".`);
    }
    if (NTFS_SHORTNAME_TILDE_RE.test(part)) {
      throw new WorkspaceError(
        'invalid_path_segment',
        `Path segment "${part}" uses ambiguous NTFS 8.3 shortname tilde syntax; pass the full filename instead.`,
      );
    }
    cur = path.join(cur, part);
    if (missingStarted) {
      missingTail.push(part);
      continue;
    }
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        missingStarted = true;
        if (!allowMissingLeaf) {
          throw new WorkspaceError(
            'not_found',
            `Relative path "${rel}" does not exist inside the bound workspace root (workspace root itself exists; use "." to list workspace root).`,
            {
              relative_path: rel,
              workspace_root: canonicalRoot,
              workspace_root_exists: true,
              verification_status: 'subpath_not_found',
              hint: 'Paths are relative to workspace_root. Use "." to list the workspace root or fs_stat on the exact relative filename.',
            },
          );
        }
        missingTail.push(part);
        continue;
      }
      throw new WorkspaceError('fs_error', `Cannot inspect path "${rel}": ${err.message}`);
    }

    if (st.isSymbolicLink()) {
      throw new WorkspaceError(
        'symlink_not_allowed',
        `Symlinks are blocked inside the workspace boundary ("${path.relative(canonicalRoot, cur)}").`,
      );
    }
    // Verify kernel realpath still stays strictly inside canonicalRoot and outside sensitive credential stores
    const realCur = fs.realpathSync.native(cur);
    if (!isContained(canonicalRoot, realCur)) {
      throw new WorkspaceError(
        'path_outside_workspace',
        `Canonical path escaped workspace root at "${path.relative(canonicalRoot, cur)}".`,
      );
    }
    assertNotInsideSensitiveBlockedDirs(realCur, { homeDir, profileDir, platform });
    lastRealCur = realCur;
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw new WorkspaceError(
        'not_a_directory',
        `Parent component "${path.relative(canonicalRoot, cur)}" is not a directory.`,
      );
    }
    if (i === parts.length - 1) {
      finalStat = st;
    }
  }

  const resolvedCanonical = missingTail.length > 0 ? path.join(lastRealCur, ...missingTail) : lastRealCur;
  const resolvedRel = path.relative(canonicalRoot, resolvedCanonical).split(path.sep).join('/') || '.';

  return {
    workspace_root: canonicalRoot,
    canonical_path: resolvedCanonical,
    relative_path: resolvedRel,
    exists: !missingStarted && finalStat !== null,
    is_dir: Boolean(finalStat?.isDirectory()),
    is_file: Boolean(finalStat?.isFile()),
    size_bytes: finalStat?.isFile() ? finalStat.size : null,
    mode: finalStat ? finalStat.mode : null,
    mtime_iso: finalStat ? finalStat.mtime.toISOString() : null,
  };
}

function openNoFollowFlags(baseFlags) {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  return baseFlags | noFollow;
}

function atomicReplaceFileSync(tmpPath, destPath) {
  if (process.platform !== 'win32') {
    fs.renameSync(tmpPath, destPath);
    return;
  }
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(tmpPath, destPath);
      return;
    } catch (err) {
      const retryable = err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
      if (!retryable || attempt === maxAttempts) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        throw err;
      }
      try {
        fs.chmodSync(destPath, 0o666);
      } catch {
        // ignore
      }
    }
  }
}

export function safeReadBytes(workspaceRoot, rawPath, { maxBytes = MAX_READ_BYTES, profileDir = null } = {}) {
  const info = resolveConfinedPath(workspaceRoot, rawPath, { allowMissingLeaf: false, profileDir });
  if (!info.is_file) {
    throw new WorkspaceError('not_a_file', `"${info.relative_path}" is not a regular file.`);
  }
  const fd = fs.openSync(info.canonical_path, openNoFollowFlags(fs.constants.O_RDONLY));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new WorkspaceError('not_a_file', `"${info.relative_path}" is not a regular file.`);
    }
    if (st.size > maxBytes) {
      throw new WorkspaceError(
        'file_too_large',
        `File "${info.relative_path}" (${st.size} bytes) exceeds read limit (${maxBytes} bytes).`,
      );
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const exact = offset === st.size ? buf : buf.subarray(0, offset);
    return {
      ...info,
      size_bytes: exact.length,
      sha256: sha256Buffer(exact),
      buffer: exact,
      mtime_iso: st.mtime.toISOString(),
      mode: st.mode,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function safeStatPath(workspaceRoot, rawPath, { profileDir = null } = {}) {
  const info = resolveConfinedPath(workspaceRoot, rawPath, { allowMissingLeaf: true, profileDir });
  if (!info.exists) {
    return {
      exists: false,
      is_file: false,
      is_dir: false,
      relative_path: info.relative_path,
      canonical_path: info.canonical_path,
      workspace_root: info.workspace_root,
      size_bytes: null,
      sha256: null,
      mtime_iso: null,
    };
  }
  if (info.is_file) {
    const read = safeReadBytes(workspaceRoot, rawPath, { maxBytes: 50 * 1024 * 1024, profileDir });
    return {
      exists: true,
      is_file: true,
      is_dir: false,
      relative_path: read.relative_path,
      canonical_path: read.canonical_path,
      workspace_root: read.workspace_root,
      size_bytes: read.size_bytes,
      sha256: read.sha256,
      mtime_iso: read.mtime_iso,
      mode: read.mode,
    };
  }
  return {
    exists: true,
    is_file: false,
    is_dir: info.is_dir,
    relative_path: info.relative_path,
    canonical_path: info.canonical_path,
    workspace_root: info.workspace_root,
    size_bytes: null,
    sha256: null,
    mtime_iso: info.mtime_iso,
  };
}

export function safeListDirectory(workspaceRoot, rawPath = '.', opts = {}) {
  const info = resolveConfinedPath(workspaceRoot, rawPath || '.', { allowMissingLeaf: false, profileDir: opts?.profileDir || null });
  if (!info.is_dir) {
    throw new WorkspaceError('not_a_directory', `"${info.relative_path}" is not a directory.`);
  }
  const dirents = fs.readdirSync(info.canonical_path, { withFileTypes: true });
  const allEntries = [];
  let totalFiles = 0;
  let totalDirs = 0;
  let totalSizeBytes = 0;

  for (const d of dirents) {
    if (d.name.startsWith('.goblin-tmp-')) continue;
    const childAbs = path.join(info.canonical_path, d.name);
    const rel = path.relative(info.workspace_root, childAbs).split(path.sep).join('/');
    if (d.isSymbolicLink()) {
      allEntries.push({ name: d.name, relative_path: rel, type: 'symlink_blocked', size_bytes: null, mtime_ms: 0 });
      continue;
    }
    if (d.isDirectory()) {
      totalDirs += 1;
      let mtimeMs = 0;
      try {
        mtimeMs = fs.lstatSync(childAbs).mtimeMs || 0;
      } catch {
        mtimeMs = 0;
      }
      allEntries.push({ name: d.name, relative_path: rel, type: 'directory', size_bytes: null, mtime_ms: mtimeMs });
    } else if (d.isFile()) {
      totalFiles += 1;
      let sz = null;
      let mtimeMs = 0;
      try {
        const st = fs.lstatSync(childAbs);
        sz = st.size;
        mtimeMs = st.mtimeMs || 0;
        if (Number.isFinite(sz)) totalSizeBytes += sz;
      } catch {
        sz = null;
      }
      allEntries.push({ name: d.name, relative_path: rel, type: 'file', size_bytes: sz, mtime_ms: mtimeMs });
    }
  }

  const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const filtered = query
    ? allEntries.filter((e) => e.name.toLowerCase().includes(query))
    : allEntries;

  const sortMode = ['name', 'size_desc', 'mtime_desc'].includes(opts.sort) ? opts.sort : 'name';
  if (sortMode === 'size_desc') {
    filtered.sort((a, b) => {
      const sa = a.type === 'file' ? (a.size_bytes ?? -1) : -2;
      const sb = b.type === 'file' ? (b.size_bytes ?? -1) : -2;
      if (sb !== sa) return sb - sa;
      return a.name.localeCompare(b.name);
    });
  } else if (sortMode === 'mtime_desc') {
    filtered.sort((a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0) || a.name.localeCompare(b.name));
  } else {
    filtered.sort((a, b) => a.name.localeCompare(b.name));
  }

  const totalEntries = allEntries.length;
  const matchedEntries = filtered.length;
  const rawOffset = Number.isInteger(opts.offset) && opts.offset > 0 ? opts.offset : 0;
  const defaultCap = 200;
  const requestedLimit =
    Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(200, opts.limit) : defaultCap;
  const sliced = filtered.slice(rawOffset, rawOffset + requestedLimit).map(({ mtime_ms, ...rest }) => rest);
  const truncated = rawOffset + sliced.length < matchedEntries;

  // Include compact deterministic folder summaries when directory has >10 entries or is truncated
  // so models can analyze large folders (Downloads, projects) in 1 read-only call without shell loops.
  let largestFiles;
  let byExtension;
  let duplicateNameGroups;
  if (truncated || totalEntries > 10) {
    const fileEntries = allEntries.filter((e) => e.type === 'file');
    largestFiles = fileEntries
      .filter((e) => typeof e.size_bytes === 'number')
      .sort((a, b) => b.size_bytes - a.size_bytes || a.name.localeCompare(b.name))
      .slice(0, 10)
      .map((e) => ({ name: e.name, size_bytes: e.size_bytes }));

    const extCounts = new Map();
    const stemGroups = new Map();
    for (const f of fileEntries) {
      const extRaw = path.extname(f.name).toLowerCase();
      const extKey = extRaw || '(no_ext)';
      extCounts.set(extKey, (extCounts.get(extKey) || 0) + 1);

      const baseNoExt = extRaw ? f.name.slice(0, -extRaw.length) : f.name;
      // Group duplicate copy/version stems (e.g. "report", "report (1)", "report (2)", "app_v1", "app_v2")
      const normalizedStem = baseNoExt
        .replace(/\s*\(\d+\)\s*$/g, '')
        .replace(/(?:[\s_-]+copy(?:\s*\d*)?|[\s_-]+v\d+(?:\.\d+)*)$/gi, '')
        .trim()
        .toLowerCase();
      if (normalizedStem.length >= 3) {
        if (!stemGroups.has(normalizedStem)) stemGroups.set(normalizedStem, []);
        stemGroups.get(normalizedStem).push(f.name);
      }
    }
    if (extCounts.size > 0) {
      byExtension = Object.fromEntries(
        [...extCounts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 20),
      );
    }
    const dups = [...stemGroups.entries()]
      .filter(([, names]) => names.length >= 2)
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .slice(0, 15)
      .map(([stem, names]) => ({
        stem,
        count: names.length,
        sample_files: names.slice(0, 4),
      }));
    if (dups.length > 0) {
      duplicateNameGroups = dups;
    }
  }

  return {
    workspace_root: info.workspace_root,
    relative_path: info.relative_path,
    canonical_path: info.canonical_path,
    sort: sortMode,
    total_entries: totalEntries,
    matched_entries: matchedEntries,
    total_files: totalFiles,
    total_dirs: totalDirs,
    total_size_bytes: totalSizeBytes,
    offset: rawOffset,
    returned_count: sliced.length,
    truncated,
    ...(byExtension ? { by_extension: byExtension } : {}),
    ...(largestFiles && largestFiles.length > 0 ? { largest_files: largestFiles } : {}),
    ...(duplicateNameGroups ? { duplicate_name_groups: duplicateNameGroups } : {}),
    entries: sliced,
  };
}

function ensureConfinedParentDirs(canonicalRoot, targetCanonicalPath) {
  const parentDir = path.dirname(targetCanonicalPath);
  const relParent = path.relative(canonicalRoot, parentDir);
  if (!relParent || relParent === '.') return;
  const parts = relParent.split(path.sep);
  let cur = canonicalRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) {
      fs.mkdirSync(cur, { mode: 0o755 });
    } else {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new WorkspaceError('symlink_not_allowed', `Unsafe parent directory component at "${cur}".`);
      }
    }
  }
}

/**
 * Atomic, byte-verified write with O_NOFOLLOW + O_EXCL for creates and
 * preimage SHA-256 verification + atomic temp-rename for overwrites.
 */
export function safeWriteBytes(
  workspaceRoot,
  rawPath,
  contentBuffer,
  { mode = 'create_only', expectedSha256 = null, profileDir = null } = {},
) {
  const buf = Buffer.isBuffer(contentBuffer) ? contentBuffer : Buffer.from(String(contentBuffer), 'utf8');
  const expectedNewSha = sha256Buffer(buf);
  const info = resolveConfinedPath(workspaceRoot, rawPath, { allowMissingLeaf: true, profileDir });
  if (info.is_dir) {
    throw new WorkspaceError('is_a_directory', `Cannot write file over directory "${info.relative_path}".`);
  }

  ensureConfinedParentDirs(info.workspace_root, info.canonical_path);

  if (mode === 'create_only') {
    if (info.exists) {
      throw new WorkspaceError('already_exists', `File "${info.relative_path}" already exists.`);
    }
    const fd = fs.openSync(
      info.canonical_path,
      openNoFollowFlags(fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL),
      0o644,
    );
    try {
      fs.writeFileSync(fd, buf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } else if (mode === 'overwrite') {
    if (!info.exists) {
      throw new WorkspaceError('not_found', `Expected existing file "${info.relative_path}" is missing.`);
    }
    const current = safeReadBytes(workspaceRoot, rawPath, { maxBytes: 50 * 1024 * 1024, profileDir });
    if (!expectedSha256 || current.sha256 !== expectedSha256) {
      throw new WorkspaceError(
        'preimage_mismatch',
        `File "${info.relative_path}" changed on disk before commit (expected sha256 ${expectedSha256 || 'none'}, observed ${current.sha256}).`,
        { expected_sha256: expectedSha256, observed_sha256: current.sha256 },
      );
    }
    const tmpName = `.goblin-tmp-${crypto.randomUUID().slice(0, 12)}`;
    const tmpPath = path.join(path.dirname(info.canonical_path), tmpName);
    const fd = fs.openSync(
      tmpPath,
      openNoFollowFlags(fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL),
      current.mode ? current.mode & 0o777 : 0o644,
    );
    try {
      fs.writeFileSync(fd, buf);
      fs.fsyncSync(fd);
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    } finally {
      fs.closeSync(fd);
    }
    // Re-check target right before atomic rename
    const recheck = resolveConfinedPath(workspaceRoot, rawPath, { allowMissingLeaf: false, profileDir });
    if (!recheck.is_file) {
      fs.unlinkSync(tmpPath);
      throw new WorkspaceError('not_a_file', `Target "${info.relative_path}" is no longer a regular file.`);
    }
    atomicReplaceFileSync(tmpPath, recheck.canonical_path);
  } else {
    throw new WorkspaceError('invalid_mode', `Unsupported write mode: ${mode}`);
  }

  // Independent post-write byte verification from disk
  const verified = safeReadBytes(workspaceRoot, rawPath, { maxBytes: 50 * 1024 * 1024, profileDir });
  if (verified.sha256 !== expectedNewSha || verified.size_bytes !== buf.length) {
    throw new WorkspaceError(
      'post_write_verification_failed',
      `Post-write byte verification failed for "${info.relative_path}".`,
    );
  }
  return {
    relative_path: verified.relative_path,
    canonical_path: verified.canonical_path,
    workspace_root: verified.workspace_root,
    size_bytes: verified.size_bytes,
    sha256: verified.sha256,
  };
}

/**
 * Exact raw-byte copy. Authorizes BOTH canonical source and canonical destination
 * BEFORE opening or reading any bytes from source.
 */
export function safeCopyExact(
  workspaceRoot,
  sourceRaw,
  destRaw,
  { allowOverwrite = false, expectedDestSha256 = null, profileDir = null } = {},
) {
  const srcInfo = resolveConfinedPath(workspaceRoot, sourceRaw, { allowMissingLeaf: false, profileDir });
  const dstInfo = resolveConfinedPath(workspaceRoot, destRaw, { allowMissingLeaf: true, profileDir });

  if (!srcInfo.is_file) {
    throw new WorkspaceError('not_a_file', `Copy source "${srcInfo.relative_path}" is not a regular file.`);
  }
  if (srcInfo.canonical_path === dstInfo.canonical_path) {
    throw new WorkspaceError('same_source_and_dest', 'Copy source and destination cannot be the same path.');
  }
  if (dstInfo.exists && !allowOverwrite) {
    throw new WorkspaceError('already_exists', `Copy destination "${dstInfo.relative_path}" already exists.`);
  }

  const srcData = safeReadBytes(workspaceRoot, sourceRaw, { maxBytes: 50 * 1024 * 1024, profileDir });
  const written = safeWriteBytes(workspaceRoot, destRaw, srcData.buffer, {
    mode: allowOverwrite && dstInfo.exists ? 'overwrite' : 'create_only',
    expectedSha256: expectedDestSha256,
    profileDir,
  });

  if (written.sha256 !== srcData.sha256 || written.size_bytes !== srcData.size_bytes) {
    throw new WorkspaceError('copy_verification_failed', 'Copied file bytes did not match source SHA-256.');
  }

  return {
    source_relative_path: srcData.relative_path,
    destination_relative_path: written.relative_path,
    size_bytes: written.size_bytes,
    sha256: written.sha256,
    byte_identical: true,
  };
}

/**
 * Safe confined directory creation inside workspaceRoot.
 * Checks canonical confinement and rejects any symlink component along the path.
 */
export function safeMkdir(workspaceRoot, rawPath, { profileDir = null } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new WorkspaceError('invalid_path', 'Directory path must be a non-empty string.');
  }
  const info = resolveConfinedPath(workspaceRoot, rawPath, { allowMissingLeaf: true, profileDir });
  if (info.exists) {
    if (!info.is_dir) {
      throw new WorkspaceError(
        'already_exists_as_file',
        `Cannot create directory "${info.relative_path}": a regular file already exists at that path.`,
      );
    }
    return {
      workspace_root: info.workspace_root,
      relative_path: info.relative_path,
      canonical_path: info.canonical_path,
      created: false,
      already_existed: true,
    };
  }

  const rel = path.relative(info.workspace_root, info.canonical_path);
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = info.workspace_root;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) {
      fs.mkdirSync(cur, { mode: 0o755 });
    } else {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new WorkspaceError('symlink_not_allowed', `Unsafe directory component at "${cur}".`);
      }
    }
  }

  const verified = resolveConfinedPath(workspaceRoot, rawPath, { allowMissingLeaf: false, profileDir });
  if (!verified.is_dir) {
    throw new WorkspaceError('mkdir_verification_failed', `Failed to verify created directory "${info.relative_path}".`);
  }
  return {
    workspace_root: verified.workspace_root,
    relative_path: verified.relative_path,
    canonical_path: verified.canonical_path,
    created: true,
    already_existed: false,
  };
}
