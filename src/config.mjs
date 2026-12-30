import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..');
export const APP_NAME = 'VOOL Goblin v1.1';
export const APP_CODENAME = 'GOBLIN';
export const APP_VERSION = '1.1.4';
export const DEFAULT_PORT = 41866;
export const OWNER_ID = 'owner_local';

// Built-in unflagged `node:sqlite` (`DatabaseSync`) landed in Node.js v22.13.0.
// Earlier Node 22.0-22.12 minors either lack `node:sqlite` or require `--experimental-sqlite`.
export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 13;
export const MIN_NODE_VERSION = '22.13.0';
export const TESTED_NODE_VERSIONS = Object.freeze(['22.23.1', '24.24.0']);

export function parseNodeVersion(rawVersion = process.versions.node) {
  const cleaned = String(rawVersion || '').trim().replace(/^v/i, '');
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) {
    return { raw: cleaned, major: 0, minor: 0, patch: 0, valid: false };
  }
  return {
    raw: cleaned,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    valid: true,
  };
}

export function isSupportedNodeVersion(rawVersion = process.versions.node) {
  const parsed = parseNodeVersion(rawVersion);
  if (!parsed.valid) return false;
  return parsed.major > MIN_NODE_MAJOR || (parsed.major === MIN_NODE_MAJOR && parsed.minor >= MIN_NODE_MINOR);
}

/**
 * Verifies Node.js minimum version (>= 22.13.0, tested baseline v22.23.1) and executes
 * a live in-memory `node:sqlite` `DatabaseSync` capability check before startup.
 */
export async function verifyRuntimePrerequisites({
  nodeVersion = process.versions.node,
  sqliteImporter = () => import('node:sqlite'),
} = {}) {
  const parsed = parseNodeVersion(nodeVersion);
  const displayVer = parsed.raw ? `v${parsed.raw}` : String(nodeVersion || 'unknown');
  if (!isSupportedNodeVersion(nodeVersion)) {
    return {
      ok: false,
      error_code: 'unsupported_node_version',
      node_version: displayVer,
      minimum_required: MIN_NODE_VERSION,
      tested_baselines: TESTED_NODE_VERSIONS,
      sqlite_builtin: false,
      message: `Node.js >= ${MIN_NODE_VERSION} with built-in node:sqlite is required (tested baseline: v${TESTED_NODE_VERSIONS[0]}; detected ${displayVer}). Node 22.0-22.12 lack unflagged node:sqlite.`,
    };
  }

  let db = null;
  try {
    const sqliteMod = await sqliteImporter();
    const DatabaseSync = sqliteMod?.DatabaseSync;
    if (typeof DatabaseSync !== 'function') {
      throw new Error('node:sqlite did not export DatabaseSync.');
    }
    db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE __goblin_prereq_probe (id INTEGER PRIMARY KEY, marker TEXT NOT NULL);');
    db.prepare('INSERT INTO __goblin_prereq_probe (id, marker) VALUES (?, ?)').run(1, 'sqlite_ok');
    const row = db.prepare('SELECT marker FROM __goblin_prereq_probe WHERE id = ?').get(1);
    if (!row || row.marker !== 'sqlite_ok') {
      throw new Error('node:sqlite in-memory probe query returned unexpected result.');
    }
    db.close();
    db = null;
    return {
      ok: true,
      error_code: null,
      node_version: displayVer,
      minimum_required: MIN_NODE_VERSION,
      tested_baselines: TESTED_NODE_VERSIONS,
      sqlite_builtin: true,
      message: `Verified Node.js ${displayVer} (>= ${MIN_NODE_VERSION}) and built-in node:sqlite capability.`,
    };
  } catch (err) {
    try {
      db?.close();
    } catch {
      // ignore
    }
    return {
      ok: false,
      error_code: 'sqlite_capability_missing',
      node_version: displayVer,
      minimum_required: MIN_NODE_VERSION,
      tested_baselines: TESTED_NODE_VERSIONS,
      sqlite_builtin: false,
      message: `Built-in node:sqlite capability check failed on Node.js ${displayVer} (requires Node.js >= ${MIN_NODE_VERSION} built with SQLite; tested baseline v${TESTED_NODE_VERSIONS[0]}): ${err?.message || String(err)}`,
    };
  }
}

/**
 * Resolves default profile and workspace base directories across portable/repo mode
 * and standard OS per-user application data locations (macOS, Windows, Linux).
 * Pure and exported for deterministic cross-platform unit testing.
 */
export function resolveDefaultUserDataPaths({
  platform = process.platform,
  env = process.env,
  repoRoot = REPO_ROOT,
  useOsAppData = null,
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const wantOsAppData =
    typeof useOsAppData === 'boolean' ? useOsAppData : String(env?.GOBLIN_USE_OS_APPDATA || '').trim() === '1';

  if (!wantOsAppData) {
    return {
      mode: 'portable',
      profileDir: pathMod.join(repoRoot, 'profile'),
      workspaceBase: pathMod.join(repoRoot, 'workspace'),
    };
  }

  if (platform === 'win32') {
    const localAppData =
      env?.LOCALAPPDATA ||
      env?.APPDATA ||
      path.win32.join(env?.USERPROFILE || 'C:\\Users\\Default', 'AppData', 'Local');
    const base = path.win32.join(localAppData, 'VOOL-Goblin');
    return {
      mode: 'os_appdata',
      profileDir: path.win32.join(base, 'profile'),
      workspaceBase: path.win32.join(base, 'workspace'),
    };
  }

  if (platform === 'darwin') {
    const home = env?.HOME || os.homedir();
    const base = path.posix.join(home, 'Library', 'Application Support', 'VOOL-Goblin');
    return {
      mode: 'os_appdata',
      profileDir: path.posix.join(base, 'profile'),
      workspaceBase: path.posix.join(base, 'workspace'),
    };
  }

  const home = env?.HOME || os.homedir();
  const xdg = env?.XDG_DATA_HOME || path.posix.join(home, '.local', 'share');
  const base = path.posix.join(xdg, 'vool-goblin');
  return {
    mode: 'os_appdata',
    profileDir: path.posix.join(base, 'profile'),
    workspaceBase: path.posix.join(base, 'workspace'),
  };
}

export function isCloudProvider(provider = 'ollama') {
  const p = String(provider || 'ollama').toLowerCase();
  return p !== 'ollama' && p !== 'local_openai';
}

export function isLoopbackOpenAiUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function resolveRuntimeConfig(overrides = {}) {
  const effectivePlatform = overrides.platform || process.platform;
  const effectiveEnv = overrides.env || process.env;
  const effectiveRepoRoot = overrides.repoRoot || REPO_ROOT;
  const pathMod = effectivePlatform === 'win32' ? path.win32 : path.posix;

  const defaultPaths = resolveDefaultUserDataPaths({
    platform: effectivePlatform,
    env: effectiveEnv,
    repoRoot: effectiveRepoRoot,
    useOsAppData: overrides.useOsAppData ?? null,
  });

  const explicitProfile = overrides.profileDir || effectiveEnv?.GOBLIN_PROFILE_DIR || '';
  const explicitWorkspace = overrides.workspaceBase || effectiveEnv?.GOBLIN_WORKSPACE_BASE || '';

  const profileDir = pathMod.resolve(String(explicitProfile || defaultPaths.profileDir));
  const workspaceBase = pathMod.resolve(String(explicitWorkspace || defaultPaths.workspaceBase));
  const dbPath = pathMod.join(profileDir, 'goblin.sqlite');
  const vaultDir = pathMod.join(profileDir, 'vault');
  const attachmentsDir = pathMod.join(profileDir, 'attachments');
  const host = '127.0.0.1';
  const port = Number(overrides.port ?? effectiveEnv?.GOBLIN_PORT ?? DEFAULT_PORT);
  const ollamaUrl = String(
    overrides.ollamaUrl || effectiveEnv?.GOBLIN_OLLAMA_URL || 'http://127.0.0.1:11434',
  ).replace(/\/+$/, '');
  const openRouterBaseUrl = String(overrides.openRouterBaseUrl || effectiveEnv?.GOBLIN_OPENROUTER_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
  const voolCloudBaseUrl = String(overrides.voolCloudBaseUrl || effectiveEnv?.GOBLIN_VOOL_CLOUD_URL || 'https://cloud.vool.dev/v1').replace(/\/+$/, '');
  const voolCloudWebUrl = String(overrides.voolCloudWebUrl || effectiveEnv?.GOBLIN_VOOL_SPARK_WEB_URL || 'https://vool.dev/spark').replace(/\/+$/, '');
  const localOpenAiBaseUrl = String(overrides.localOpenAiBaseUrl || effectiveEnv?.GOBLIN_LOCAL_OPENAI_URL || 'http://127.0.0.1:1234/v1').replace(/\/+$/, '');
  const llamaCppBaseUrl = String(overrides.llamaCppBaseUrl || effectiveEnv?.GOBLIN_LLAMACPP_URL || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');
  const updateManifestUrl = String(overrides.updateManifestUrl || effectiveEnv?.GOBLIN_UPDATE_MANIFEST_URL || 'https://vool.dev/releases/goblin-desktop-latest.json').trim();
  const updatePublicKeyPem = overrides.updatePublicKeyPem || effectiveEnv?.GOBLIN_UPDATE_PUBLIC_KEY_PEM || null;
  const profileLocationMode = explicitProfile ? 'custom_override' : defaultPaths.mode;
  const workspaceLocationMode = explicitWorkspace ? 'custom_override' : defaultPaths.mode;
  const dataLocationMode = explicitProfile || explicitWorkspace ? 'custom_override' : defaultPaths.mode;

  return {
    appName: APP_NAME, codename: APP_CODENAME, version: APP_VERSION, ownerId: OWNER_ID, repoRoot: effectiveRepoRoot,
    dataLocationMode, profileLocationMode, workspaceLocationMode, profileDir, dbPath, vaultDir, attachmentsDir,
    workspaceBase, host, port, ollamaUrl, openRouterBaseUrl, openRouterBaseUrlOverride: Boolean(overrides.openRouterBaseUrl),
    voolCloudBaseUrl, voolCloudBaseUrlOverride: Boolean(overrides.voolCloudBaseUrl || effectiveEnv?.GOBLIN_VOOL_CLOUD_URL), voolCloudWebUrl,
    localOpenAiBaseUrl, localOpenAiBaseUrlOverride: Boolean(overrides.localOpenAiBaseUrl || effectiveEnv?.GOBLIN_LOCAL_OPENAI_URL),
    llamaCppBaseUrl, updateManifestUrl, updatePublicKeyPem,
  };
}

export function resolveLauncherStatePaths(config, { platform = process.platform } = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const profileDir = config.profileDir;
  return {
    pidFile: pathMod.join(profileDir, 'goblin.pid'),
    instanceFile: pathMod.join(profileDir, 'goblin.instance.json'),
    logFile: pathMod.join(profileDir, 'goblin.log'),
    stdoutLog: pathMod.join(profileDir, 'goblin.out.log'),
    stderrLog: pathMod.join(profileDir, 'goblin.err.log'),
  };
}

export function ensureProfileDir(config, { platform = process.platform, execAcl = execFileSync } = {}) {
  fs.mkdirSync(config.profileDir, { recursive: true, mode: 0o700 });
  if (platform === 'win32') {
    const marker = path.join(config.profileDir, '.ntfs-acl-v1');
    const winUser = String(process.env.USERNAME || '').trim();
    if (!fs.existsSync(marker) && winUser && !/[\r\n\0":]/.test(winUser)) {
      try {
        execAcl(
          'icacls.exe',
          [config.profileDir, '/inheritance:r', '/grant:r', `${winUser}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'],
          { stdio: 'ignore', timeout: 2500, windowsHide: true },
        );
        fs.writeFileSync(marker, '1\n', { mode: 0o600 });
      } catch {
        // non-fatal on restricted filesystems
      }
    }
  }
}

function runGit(args, cwd = REPO_ROOT) {
  try {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
  } catch {
    return null;
  }
}

function computeDirectoryRuntimeFingerprint(rootDir) {
  try {
    const relFiles = [];
    const walk = (relPrefix) => {
      const absDir = relPrefix ? path.join(rootDir, relPrefix) : rootDir;
      if (!fs.existsSync(absDir)) return;
      const entries = fs.readdirSync(absDir, { withFileTypes: true });
      for (const entry of entries) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (rel === 'src' || rel.startsWith('src/') || rel === 'public' || rel.startsWith('public/')) {
            walk(rel);
          }
        } else if (entry.isFile()) {
          if (
            rel === 'package.json' ||
            rel === 'LICENSE' ||
            rel.startsWith('src/') ||
            rel.startsWith('public/')
          ) {
            relFiles.push(rel);
          }
        }
      }
    };
    walk('');
    relFiles.sort();
    if (relFiles.length === 0) return null;
    const manifestHasher = crypto.createHash('sha256');
    for (const rel of relFiles) {
      const abs = path.join(rootDir, ...rel.split('/'));
      const fileHash = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      manifestHasher.update(`${rel}\0${fileHash}\n`, 'utf8');
    }
    return manifestHasher.digest('hex');
  } catch {
    return null;
  }
}

export function computeBuildProvenance(repoRoot = REPO_ROOT) {
  const hasDotGit = fs.existsSync(path.join(repoRoot, '.git'));
  const headCommit = hasDotGit ? runGit(['rev-parse', 'HEAD'], repoRoot)?.trim() || null : null;
  const branch = hasDotGit ? runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot)?.trim() || null : null;
  const statusPorcelain = hasDotGit ? runGit(['status', '--porcelain'], repoRoot) : null;
  const dirtyFiles = statusPorcelain
    ? statusPorcelain
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter(Boolean)
    : [];
  const isDirty = statusPorcelain === null ? null : dirtyFiles.length > 0;

  let sourceFingerprint = null;
  try {
    const trackedRaw = hasDotGit ? runGit(['ls-files'], repoRoot) : null;
    const untrackedRaw = hasDotGit ? runGit(['ls-files', '--others', '--exclude-standard'], repoRoot) : null;
    if (trackedRaw !== null) {
      const files = [
        ...new Set([
          ...trackedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
          ...(untrackedRaw ? untrackedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : []),
        ]),
      ].sort();
      const manifestHasher = crypto.createHash('sha256');
      for (const rel of files) {
        const abs = path.join(repoRoot, rel);
        if (!fs.existsSync(abs)) continue;
        const stat = fs.lstatSync(abs);
        if (!stat.isFile()) continue;
        const fileHash = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
        manifestHasher.update(`${rel}\0${fileHash}\n`, 'utf8');
      }
      sourceFingerprint = manifestHasher.digest('hex');
    }
  } catch {
    sourceFingerprint = null;
  }

  // Packaged distribution fallback when `.git` is excluded from the release archive
  const embeddedPath = path.join(repoRoot, 'BUILD-PROVENANCE.json');
  if (!headCommit && fs.existsSync(embeddedPath)) {
    try {
      const embedded = JSON.parse(fs.readFileSync(embeddedPath, 'utf8'));
      const liveRuntimeSha = computeDirectoryRuntimeFingerprint(repoRoot);
      const expectedRuntimeSha = embedded.runtime_manifest_sha256 || null;
      const modified = Boolean(expectedRuntimeSha && liveRuntimeSha && expectedRuntimeSha !== liveRuntimeSha);
      const embeddedDirty = Boolean(embedded.git_dirty);
      const embeddedDirtyCount = Number.isInteger(embedded.dirty_file_count)
        ? embedded.dirty_file_count
        : embeddedDirty
          ? 1
          : 0;
      return {
        app_name: APP_NAME,
        codename: APP_CODENAME,
        version: APP_VERSION,
        repo_root: repoRoot,
        packaged_distribution: true,
        package_target: embedded.package_target || null,
        git_branch: embedded.git_branch || 'release',
        git_commit: embedded.git_commit || null,
        git_tag: embedded.git_tag || null,
        git_dirty: Boolean(embeddedDirty || modified),
        dirty_file_count: modified ? Math.max(1, embeddedDirtyCount) : embeddedDirtyCount,
        source_manifest_sha256: embedded.source_manifest_sha256 || liveRuntimeSha,
        runtime_manifest_sha256: liveRuntimeSha,
        node_version: process.version,
        platform: process.platform,
        arch: process.arch,
        pid: process.pid,
      };
    } catch {
      // Fall through to standard unverified provenance object
    }
  }

  return {
    app_name: APP_NAME,
    codename: APP_CODENAME,
    version: APP_VERSION,
    repo_root: repoRoot,
    packaged_distribution: false,
    git_branch: branch,
    git_commit: headCommit,
    git_dirty: isDirty,
    dirty_file_count: isDirty === null ? null : dirtyFiles.length,
    source_manifest_sha256: sourceFingerprint || computeDirectoryRuntimeFingerprint(repoRoot),
    node_version: process.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
  };
}
