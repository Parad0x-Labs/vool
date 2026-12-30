import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APP_VERSION, computeBuildProvenance, ensureProfileDir, isCloudProvider, resolveRuntimeConfig, verifyRuntimePrerequisites, REPO_ROOT } from './config.mjs';
import { GoblinDB, newId, normalizeGlobalRules, nowIso } from './db.mjs';
import { OllamaClient } from './ollama.mjs';
import { OpenRouterClient } from './openrouter.mjs';
import { ACTION_PIN_SECRET_KEY, SecretStore, buildOsSecretStoreCommand, decodeBase58, encodeBase58, generateBlindBurnerWallet, hashActionPin, isAllowedSecretKey, isValidActionPin, parseExtensionSecretKey, verifyActionPin } from './secrets.mjs';
import { ChatRuntime, deriveDeterministicTitle, isProvisionalGreetingTitle } from './chat_runtime.mjs';
import { resolveDefaultLocalKeepAlive, resolveEffectiveContext } from './budget.mjs';
import { RecoveryVault } from './vault.mjs';
import { AuthorityManager } from './authority.mjs';
import { MemoryStore } from './memory.mjs';
import { ToolExecutor, buildCompactToolSchemas, collectSystemInfo } from './tools.mjs';
import { isPrivateOrReservedIp } from './web.mjs';
import {
  deleteAttachmentFile,
  extractDocViaTextutil,
  extractDocViaTextutilAsync,
  extractPdfViaQuartz,
  extractPdfViaQuartzAsync,
  ingestAttachmentAsync,
  readChatAttachmentAsync,
  serializeAttachmentSummary,
} from './attachments.mjs';
import {
  detectArchiveFormat,
  extractArchiveStructuredAsync,
  extractDocxText,
  extractOoxmlOrArchiveAsync,
  extractPdfTextCrossPlatformFallback,
  extractPptxText,
  extractXlsxStructured,
  parseCsvOrTsvRows,
  renderPdfPagePreviewPng,
} from './doc_formats.mjs';
import {
  resolveApprovedHostDirectory,
  resolveConfinedPath,
  resolveWorkspaceRoot,
  safeReadBytes,
  WorkspaceError,
} from './workspace.mjs';
import { PRICING_AS_OF_DATE, REFERENCE_CLOUD_RATES } from './cost.mjs';
import { buildChatAuditJsonExport, buildChatMarkdownExport } from './export.mjs';
import { buildSelfAwarenessSnapshot, detectOsLocalePreferences, detectPostQuantumCapabilities } from './system_info.mjs';
import { resolveLabFlags } from './lab/flags.mjs';
import { ContinuityO1Manager } from './lab/continuity_o1.mjs';
import { ExtensionError, ExtensionManager, normalizeExtensionId } from './extensions.mjs';
import {
  buildHardwareSetupAdvice,
  detectActiveModelsDriveWarning,
  detectInstalledLocalApps,
  discoverExistingApiKeys,
  ensureLocalOllamaRunning,
  isValidOllamaPullTag,
  listAvailableModelStorageDrives,
  maskDiscoveredSecret,
  persistPreferredModelsDir,
  readPersistedPreferredModelsDir,
  restartLocalOllamaWithModelsDir,
  scanLocalSetup,
  startInstalledLocalEngine,
  validateRequestedModelsDir,
} from './hardware_advisor.mjs';
import {
  checkForSignedUpdate,
  downloadAndVerifySignedUpdate,
  installVerifiedMacOsUpdate,
  installVerifiedWindowsUpdate,
  resolveEffectiveAppVersion,
  revealVerifiedUpdatePackage,
} from './updater.mjs';
import { computeHardwareEnvelope, invalidateCachedHostGpuProbe, readFreeDiskBytesSafe } from './local/compute_envelope.mjs';
import { resolveLocalGear } from './local/gear_catalog.mjs';
import { estimateModelWeightBytesFromTag } from './local/kv_slot_budget.mjs';
import { handleVoolCloudAuthRoutes, sanitizePassStatus } from './routes/vool_cloud_auth_routes.mjs';
import { handleVoolCloudCheckoutRoutes } from './routes/vool_cloud_checkout_routes.mjs';
import { handleVoolCloudGiftRoutes } from './routes/vool_cloud_gift_routes.mjs';
import {
  readStdinHandshake,
  readWorkspaceGitStatus,
  removeOwnTauriDesktopInstanceFile,
  writeTauriDesktopInstanceFile,
} from './routes/tauri_instance_helpers.mjs';
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};
const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};
const TAURI_DESKTOP_SECURITY_HEADERS = {
  ...BASE_SECURITY_HEADERS,
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};
function getSecurityHeaders() {
  return process.env.GOBLIN_DESKTOP_SHELL === 'tauri-v2'
    ? TAURI_DESKTOP_SECURITY_HEADERS
    : BASE_SECURITY_HEADERS;
}
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...getSecurityHeaders(),
  });
  res.end(body);
}
function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const raw = String(hostHeader).trim().toLowerCase();
  if (!raw) return true;
  const m = raw.match(/^(\[[^\]]+\]|[^:\s]+)(?::(\d+))?$/);
  if (!m) return false;
  const host = m[1];
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}
function isAllowedLoopbackOrigin(originHeader, actualPort) {
  if (!originHeader) return true;
  const raw = String(originHeader).trim();
  if (!raw) return true;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:') return false;
    const hostOk = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]' || u.hostname === '::1';
    if (!hostOk) return false;
    const portNum = u.port ? Number(u.port) : 80;
    return portNum === Number(actualPort);
  } catch {
    return false;
  }
}
function validateMutatingLoopbackRequest(req, actualPort) {
  const hostHdr = req.headers.host;
  if (!isLoopbackHostHeader(hostHdr)) {
    const err = new Error('Forbidden Host header: only loopback requests are allowed.');
    err.statusCode = 403;
    err.error_code = 'forbidden_host';
    throw err;
  }
  const sfs = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].trim().toLowerCase() : '';
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
    const err = new Error(`Cross-origin request blocked (Sec-Fetch-Site: ${sfs}).`);
    err.statusCode = 403;
    err.error_code = 'cross_origin_blocked';
    throw err;
  }
  const originHdr = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (originHdr && !isAllowedLoopbackOrigin(originHdr, actualPort)) {
    const err = new Error(`Cross-origin request blocked (Origin: ${originHdr}).`);
    err.statusCode = 403;
    err.error_code = 'cross_origin_blocked';
    throw err;
  }
}
async function readJsonBody(req, maxBytes = 2 * 1024 * 1024, { requireJsonContentType = false } = {}) {
  const ct = String(req.headers['content-type'] || '').trim().toLowerCase();
  if (ct && !ct.startsWith('application/json')) {
    const err = new Error('Unsupported Content-Type: expected application/json.');
    err.statusCode = 415;
    err.error_code = 'unsupported_media_type';
    throw err;
  }
  if (requireJsonContentType && !ct.startsWith('application/json')) {
    const err = new Error('Content-Type: application/json is required.');
    err.statusCode = 415;
    err.error_code = 'unsupported_media_type';
    throw err;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Request body too large.');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  if (!ct.startsWith('application/json')) {
    const err = new Error('Content-Type: application/json is required for JSON payloads.');
    err.statusCode = 415;
    err.error_code = 'unsupported_media_type';
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON request body.');
    err.statusCode = 400;
    throw err;
  }
}
function parseCookieHeader(raw) {
  const out = {};
  for (const part of String(raw || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8'), bb = Buffer.from(String(b || ''), 'utf8');
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function isValidSessionRequest(req, token) {
  const hdr = typeof req.headers['x-goblin-session'] === 'string' ? req.headers['x-goblin-session'].trim() : '';
  return timingSafeEqualStr(hdr, token) || timingSafeEqualStr(parseCookieHeader(req.headers.cookie).goblin_session, token);
}
function serveStatic(res, relPath, extraHeaders = {}) {
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const abs = path.join(PUBLIC_DIR, safePath);
  if (!abs.startsWith(PUBLIC_DIR) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return false;
  }
  const ext = path.extname(abs).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    ...getSecurityHeaders(),
    ...extraHeaders,
  });
  fs.createReadStream(abs).pipe(res);
  return true;
}
function sanitizeFolderName(name) {
  const clean = String(name || '')
    .trim()
    .replace(/[^a-zA-Z0-9._ -]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64);
  if (!clean || clean === '.' || clean === '..') return null;
  return clean;
}
let _ephemeralRepoProvenance = null;
export function createGoblinServer(overrides = {}) {
  const config = resolveRuntimeConfig(overrides);
  ensureProfileDir(config);
  const sessionToken = String(
    overrides.sessionToken || process.env.GOBLIN_SESSION_TOKEN || crypto.randomBytes(32).toString('hex'),
  ).trim();
  let bootNonce = String(
    overrides.bootNonce || process.env.GOBLIN_BOOT_NONCE || crypto.randomBytes(32).toString('hex'),
  ).trim();
  const bootNonceGraceMs =
    overrides.bootNonceGraceMs !== undefined && Number.isFinite(Number(overrides.bootNonceGraceMs))
      ? Math.max(0, Number(overrides.bootNonceGraceMs))
      : 3000;
  let bootNonceExpiresAt = null;
  let bootNonceExpiryTimer = null;
  const getActiveBootNonce = () => {
    if (bootNonce && bootNonceExpiresAt !== null && Date.now() >= bootNonceExpiresAt) {
      bootNonce = null;
      bootNonceExpiresAt = null;
    }
    return bootNonce;
  };
  const requireSessionAuth =
    overrides.requireSessionAuth !== undefined
      ? Boolean(overrides.requireSessionAuth)
      : !(process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK === '1' && process.env.GOBLIN_DESKTOP_SHELL !== 'tauri-v2' && process.env.GOBLIN_IPC_HANDSHAKE !== 'stdin');
  const db = new GoblinDB(config.dbPath);
  db.getSelfPort = () => Number(config.port) || 41866;
  const secretStore = overrides.secretStore || new SecretStore({ profileDir: config.profileDir });
  secretStore.warmKnownSecrets?.();
  if (!db.isActionPinEnrolled() && secretStore.hasSecret(ACTION_PIN_SECRET_KEY)) db.markActionPinEnrolled();
  const initSettings = db.getSettings();
  const effectiveShell = String(overrides.env?.GOBLIN_DESKTOP_SHELL ?? process.env.GOBLIN_DESKTOP_SHELL ?? '').trim();
  const isTauriDesktopShell = effectiveShell === 'tauri-v2';
  const isTestEphemeral = Number(config.port) === 0 && !(isTauriDesktopShell && !process.env.NODE_TEST_CONTEXT && overrides.env?.GOBLIN_DESKTOP_SHELL === undefined);
  let runtimeRef = null;
  const ollama = new OllamaClient(config.ollamaUrl);
  let _ollamaWakeInFlight = null;
  ollama.autoStartEngineFn = async ({ signal = null } = {}) => {
    if ((isTestEphemeral && !overrides.allowScanAutoStart) || (!(process.env.NODE_TEST_CONTEXT && overrides.allowScanAutoStart) && !/:11434(?:\/|$)/.test(String(config.ollamaUrl || '')))) return false;
    if (_ollamaWakeInFlight) return _ollamaWakeInFlight;
    _ollamaWakeInFlight = (async () => {
      try {
        if ((await ollama.checkHealth()).ok) return true;
        const apps = detectInstalledLocalApps({ profileDir: config.profileDir, fsRootsOverride: overrides.setupFsRootsOverride || null });
        if (!apps.some((a) => a.engine === 'ollama')) return false;
        const prefDir = readPersistedPreferredModelsDir(config.profileDir);
        const started = startInstalledLocalEngine({ engine: 'ollama', installedApps: apps, extraEnv: prefDir ? { OLLAMA_MODELS: prefDir } : null, ollamaClient: ollama });
        if (!started.started) return false;
        for (let i = 0, max = process.platform === 'win32' ? 90 : 45; i < max && !signal?.aborted; i += 1) {
          await new Promise((r) => setTimeout(r, 280));
          if ((await ollama.checkHealth()).ok) { invalidateCachedHostGpuProbe(); ollama.clearRuntimeCtxCaps(); runtimeRef?.emitGlobalEvent?.('local_engine_ready', { provider: 'ollama', url: config.ollamaUrl }); return true; }
        }
        return false;
      } catch { return false; } finally { _ollamaWakeInFlight = null; }
    })();
    return _ollamaWakeInFlight;
  };
  const openRouter =
    overrides.openRouter ||
    new OpenRouterClient({
      baseUrl: overrides.openRouterBaseUrl || initSettings.openrouter_base_url || config.openRouterBaseUrl,
      secretStore,
      db,
      allowKeylessLoopback: overrides.allowKeylessLoopback ?? !Boolean(overrides.openRouterBaseUrl),
      fetchImpl: overrides.openRouterFetchImpl || null,
      retryOptions: overrides.openRouterRetryOptions || {},
    });
  const voolCloud =
    overrides.voolCloud ||
    new OpenRouterClient({
      baseUrl: overrides.voolCloudBaseUrl || initSettings.vool_cloud_base_url || config.voolCloudBaseUrl,
      secretStore,
      db,
      providerId: 'vool_cloud',
      fetchImpl: overrides.voolCloudFetchImpl || null,
      retryOptions: overrides.voolCloudRetryOptions || {},
    });
  let activeCloudPairing = null;
  const BUYER_SESSION_SECRET_KEY = 'vool_cloud_buyer_session';
  const PENDING_INTENTS_SECRET_KEY = 'vool_cloud_pending_intents';
  const getOrCreateBuyerSessionId = () => {
    let cur = secretStore.getSecret(BUYER_SESSION_SECRET_KEY);
    if (!cur || !/^bs_[0-9a-f]{48}$/i.test(cur)) {
      cur = `bs_${crypto.randomBytes(24).toString('hex')}`;
      try { secretStore.setSecret(BUYER_SESSION_SECRET_KEY, cur); } catch {}
    }
    return cur;
  };
  const readPendingIntentsMap = () => {
    try {
      const raw = secretStore.getSecret(PENDING_INTENTS_SECRET_KEY);
      const j = raw ? JSON.parse(raw) : {};
      return j && typeof j === 'object' ? j : {};
    } catch { return {}; }
  };
  const writePendingIntent = (it) => {
    if (!it?.intent_id || !it?.claim_secret) return;
    const ch = String(it.chain || 'solana').toLowerCase(), map = readPendingIntentsMap();
    map[ch] = it; map._latest = ch;
    try { secretStore.setSecret(PENDING_INTENTS_SECRET_KEY, JSON.stringify(map)); } catch {}
  };
  const clearPendingIntents = (chain = null) => {
    const map = readPendingIntentsMap();
    if (!chain) { try { secretStore.deleteSecret(PENDING_INTENTS_SECRET_KEY); } catch {} return; }
    delete map[String(chain).toLowerCase()];
    try { secretStore.setSecret(PENDING_INTENTS_SECRET_KEY, JSON.stringify(map)); } catch {}
  };
  const getLatestPendingIntent = () => {
    const map = readPendingIntentsMap();
    return (map._latest && map[map._latest]) || map.solana || map.base || null;
  };
  const localOpenAi =
    overrides.localOpenAi ||
    new OpenRouterClient({
      baseUrl: overrides.localOpenAiBaseUrl || initSettings.local_openai_base_url || config.localOpenAiBaseUrl,
      secretStore,
      db,
      providerId: 'local_openai',
      allowKeylessLoopback: true,
      retryOptions: { maxRetries: 0 },
    });
  const vault = new RecoveryVault({ db, vaultDir: config.vaultDir });
  const extensionManager =
    overrides.extensionManager ||
    new ExtensionManager({
      db,
      secretStore,
      profileDir: config.profileDir,
      exposeVaultSecretHints: !isTestEphemeral || Boolean(overrides.secretStore) || Boolean(overrides.autoProvisionSavedKeys),
    });
  try {
    const declaredExtKeys = [];
    for (const ext of extensionManager.listExtensions()) {
      for (const envName of ext?.capabilities?.required_secrets || []) {
        declaredExtKeys.push(`ext:${ext.id}:${envName}`);
      }
    }
    if (declaredExtKeys.length > 0) {
      secretStore.warmKnownSecrets?.(undefined, declaredExtKeys);
    }
  } catch {}
  const evaluateActionPinGate = ({
    suppliedPin = '',
    allowInlineEnroll = false,
    setActionPinFlag = false,
    requirePinWhenUnenrolled = false,
    unconfiguredCode = 'action_pin_not_configured',
    unconfiguredMessage = 'Set a 4–6 digit Action PIN first.',
    invalidCode = 'invalid_action_pin',
    invalidMessage = 'Valid 4–6 digit Action PIN is required.',
  } = {}) => {
    const lockout = db.getActionPinLockoutState();
    if (lockout.locked) {
      return {
        ok: false,
        status: 429,
        payload: {
          ok: false,
          error_code: 'action_pin_locked_out',
          failures: lockout.failures,
          retry_after_seconds: lockout.retry_after_seconds,
          locked_until_ms: lockout.locked_until_ms,
          error: `Action PIN entry is locked after ${lockout.failures} failed attempts. Try again in ${lockout.retry_after_seconds}s.`,
        },
      };
    }
    let pinVerifier = null;
    let storeReadFailed = false;
    try {
      pinVerifier = secretStore.getSecret(ACTION_PIN_SECRET_KEY);
      if (secretStore.hasStoreReadFailure?.()) storeReadFailed = true;
    } catch {
      storeReadFailed = true;
      pinVerifier = null;
    }
    const validVerifier = typeof pinVerifier === 'string' && pinVerifier.startsWith('pbkdf2_sha256$');
    if (validVerifier && !db.isActionPinEnrolled()) {
      db.markActionPinEnrolled();
    }
    if (!validVerifier && (storeReadFailed || db.isActionPinEnrolled())) {
      return {
        ok: false,
        status: 503,
        payload: {
          ok: false,
          error_code: 'credential_store_locked_or_unavailable',
          error:
            'OS credential store is locked or unavailable while an Action PIN is enrolled. Unlock your OS Keychain / Credential Manager and retry.',
        },
      };
    }
    const cleanSupplied = String(suppliedPin ?? '').trim();
    if (validVerifier) {
      if (!verifyActionPin(cleanSupplied, pinVerifier)) {
        const nextLock = db.recordActionPinFailure();
        if (nextLock.locked) {
          return {
            ok: false,
            status: 429,
            payload: {
              ok: false,
              error_code: 'action_pin_locked_out',
              failures: nextLock.failures,
              retry_after_seconds: nextLock.retry_after_seconds,
              locked_until_ms: nextLock.locked_until_ms,
              error: `Too many invalid Action PIN attempts (${nextLock.failures}). Locked for ${nextLock.retry_after_seconds}s.`,
            },
          };
        }
        return {
          ok: false,
          status: 403,
          payload: {
            ok: false,
            error_code: invalidCode,
            failures: nextLock.failures,
            remaining_attempts: Math.max(0, 5 - nextLock.failures),
            error: invalidMessage,
          },
        };
      }
      db.resetActionPinFailures();
      return { ok: true, enrolled: true, verified: true };
    }
    if (allowInlineEnroll && setActionPinFlag === true) {
      if (!isValidActionPin(cleanSupplied)) {
        return {
          ok: false,
          status: 400,
          payload: {
            ok: false,
            error_code: 'invalid_action_pin_format',
            error: 'Action PIN must be 4 to 6 numeric digits (0-9).',
          },
        };
      }
      secretStore.setSecret(ACTION_PIN_SECRET_KEY, hashActionPin(cleanSupplied));
      db.markActionPinEnrolled();
      db.resetActionPinFailures();
      return { ok: true, enrolled: true, newly_enrolled: true };
    }
    if (requirePinWhenUnenrolled) {
      return {
        ok: false,
        status: 403,
        payload: { ok: false, error_code: unconfiguredCode, error: unconfiguredMessage },
      };
    }
    return { ok: true, enrolled: false, verified: false };
  };
  const authority = new AuthorityManager({
    db,
    vault,
    extensionManager,
    profileDir: config.profileDir,
    workspaceBase: config.workspaceBase,
  });
  const memory = new MemoryStore({ db });
  const labFlags = resolveLabFlags(overrides.labFlags || {});
  const continuity = labFlags.continuity ? new ContinuityO1Manager({ db, memoryStore: memory }) : null;
  const toolExecutor =
    overrides.toolExecutor !== undefined
      ? overrides.toolExecutor
      : new ToolExecutor({
          db,
          ollama,
          openRouter,
          secretStore,
          config,
          authority,
          vault,
          memory,
          continuity,
          extensionManager,
          labFlags,
          onSettingsUpdated: (s) => runtimeRef?.emitGlobalEvent('settings_updated', { settings: s }),
        });
  const runtime = new ChatRuntime({
    db,
    ollama,
    openRouter,
    voolCloud,
    localOpenAi,
    secretStore,
    config,
    toolExecutor,
    localMaxConcurrency: overrides.localMaxConcurrency ?? null,
    cloudMaxConcurrency: overrides.cloudMaxConcurrency ?? null,
    hardwareAdviceOverride: overrides.hardwareAdviceOverride || null,
  });
  runtimeRef = runtime;
  const sseClients = new Set();
  const provenance = isTestEphemeral && config.repoRoot === REPO_ROOT ? (_ephemeralRepoProvenance ||= computeBuildProvenance(config.repoRoot)) : computeBuildProvenance(config.repoRoot);
  const startedAt = new Date().toISOString();
  const launchInstanceId = String(
    overrides.launchInstanceId ||
      process.env.GOBLIN_LAUNCH_INSTANCE_ID ||
      (isTauriDesktopShell ? `inst_${crypto.randomUUID()}` : crypto.randomUUID()),
  ).trim();
  const tauriInstanceFile = path.join(config.profileDir, 'goblin.instance.json');
  const getSecretsStatus = () => {
    const extKeys = secretStore
      .listConfiguredExtensionSecrets()
      .flatMap((g) => (g.envNames || []).map((env) => `ext:${g.extensionId}:${env}`));
    return {
      storage: secretStore.getStorageDescription(),
      openrouter_api_key: secretStore.hasSecret('openrouter_api_key'),
      vool_cloud_token: secretStore.hasSecret('vool_cloud_token'),
      exa_api_key: secretStore.hasSecret('exa_api_key'),
      brave_search_api_key: secretStore.hasSecret('brave_search_api_key'),
      tavily_api_key: secretStore.hasSecret('tavily_api_key'),
      fal_media_key: extKeys.includes('ext:fal-media:FAL_KEY'),
      configured_extension_keys: extKeys,
      phone_ntfy_topic: secretStore.hasSecret('phone_ntfy_topic'),
      phone_telegram_bot_token: secretStore.hasSecret('phone_telegram_bot_token'),
      phone_telegram_chat_id: secretStore.hasSecret('phone_telegram_chat_id'),
    };
  };
  const getManagedSkillsDirPath = () => {
    const dir = path.join(config.profileDir, 'skills');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return fs.existsSync(dir) ? fs.realpathSync.native(dir) : dir;
  };
  const syncIntegrationsAfterSecretSave = async (key, { rawValue = null, isBootSync = false } = {}) => {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return;
    if (cleanKey === 'exa_api_key' || cleanKey === 'brave_search_api_key' || cleanKey === 'tavily_api_key') {
      const targetAdapter = cleanKey === 'exa_api_key' ? 'exa' : cleanKey === 'brave_search_api_key' ? 'brave' : 'tavily';
      if (isBootSync) {
        const hasExplicitRow = Boolean(db.db.prepare("SELECT 1 FROM settings WHERE key = 'web_search_adapter'").get());
        if (!hasExplicitRow) {
          db.updateSettings({ web_search_adapter: targetAdapter });
        }
      } else if ((db.getSettings().web_search_adapter || 'public_default') === 'public_default') {
        const updatedSettings = db.updateSettings({ web_search_adapter: targetAdapter });
        runtimeRef?.emitGlobalEvent('settings_updated', { settings: updatedSettings });
      }
      return;
    }
    if (cleanKey === 'ext:fal-media:FAL_KEY' && typeof extensionManager.ensureBuiltinFalMediaSkill === 'function') {
      try {
        const resSkill = await extensionManager.ensureBuiltinFalMediaSkill({ skillsDir: getManagedSkillsDirPath() });
        if (resSkill?.ok && !resSkill.already_exists) {
          runtimeRef?.emitGlobalEvent('extensions_updated', { action: 'auto_provisioned', extension_id: 'fal-media' });
        }
      } catch {
      }
      return;
    }
    if (
      cleanKey === 'phone_telegram_bot_token' &&
      !isBootSync &&
      !secretStore.hasSecret('phone_telegram_chat_id') &&
      (!isTestEphemeral || overrides.keyDiscoveryTestFetchImpl || overrides.phonePushFetchImpl || overrides.telegramApiBaseUrl)
    ) {
      const tok = rawValue || secretStore.getSecret('phone_telegram_bot_token');
      if (!tok) return;
      try {
        const fetchFn = overrides.keyDiscoveryTestFetchImpl || overrides.phonePushFetchImpl || fetch;
        const tgBase = String(overrides.telegramApiBaseUrl || 'https://api.telegram.org').replace(/\/+$/, '');
        const r = await fetchFn(`${tgBase}/bot${encodeURIComponent(tok)}/getUpdates?limit=5`, {
          method: 'GET',
          signal: AbortSignal.timeout(4000),
        });
        if (r?.ok) {
          const payload = await r.json().catch(() => ({}));
          const updates = Array.isArray(payload?.result) ? payload.result : [];
          for (let i = updates.length - 1; i >= 0; i--) {
            const chatObj = updates[i]?.message?.chat || updates[i]?.my_chat_member?.chat;
            if (chatObj && chatObj.type === 'private' && chatObj.id != null) {
              secretStore.setSecret('phone_telegram_chat_id', String(chatObj.id));
              if ((db.getSettings().phone_push_mode || 'off') === 'off') {
                const updatedSettings = db.updateSettings({ phone_push_mode: 'telegram' });
                runtimeRef?.emitGlobalEvent('settings_updated', { settings: updatedSettings });
              }
              break;
            }
          }
        }
      } catch {
      }
    }
  };
  const spawnDetachedQuiet = (bin, bArgs) => { const c = spawn(bin, bArgs, { shell: false, detached: process.platform !== 'win32', windowsHide: true, stdio: 'ignore' }); c.on('error', () => {}); c.unref(); };
  const playNativeMacChime = (kind = 'reminder') => {
    if (process.platform !== 'darwin' || isTestEphemeral || process.env.GOBLIN_DISABLE_SOUND === '1' || db.getSettings().sound_alerts_enabled === false) return;
    spawnDetachedQuiet('/usr/bin/afplay', ['-v', '0.55', `/System/Library/Sounds/${kind === 'approval' ? 'Tink.aiff' : 'Glass.aiff'}`]);
  };
  const sanitizePushText = (val) => {
    const home = os.homedir(), red = secretStore.redactText(String(val || ''));
    return (home ? red.split(home).join('~') : red).replace(/\/(?:Users|private\/var|var\/folders|home)\/[^\s"'`)\]]+/g, '[local-path]').trim();
  };
  const sendPhonePush = async ({ title, body: msgBody, priority = 'default' } = {}) => {
    const s = db.getSettings(), mode = s.phone_push_mode || 'off';
    if (mode === 'off') return { ok: false, skipped: true, error_code: 'phone_push_off', error: 'Phone push is turned off.' };
    const fetchFn = overrides.phonePushFetchImpl || globalThis.fetch;
    const cleanTitle = sanitizePushText(title).slice(0, 100), cleanBody = sanitizePushText(msgBody).slice(0, 400);
    if (mode === 'ntfy') {
      const topic = secretStore.getSecret('phone_ntfy_topic');
      if (!topic) return { ok: false, error_code: 'missing_ntfy_topic', error: 'Save phone_ntfy_topic in Keychain first.' };
      const srv = String(s.phone_ntfy_server || 'https://ntfy.sh').replace(/\/+$/, ''), u = new URL(srv);
      if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return { ok: false, error_code: 'insecure_ntfy_server', error: 'ntfy server must use HTTPS.' };
      const r = await fetchFn(`${srv}/${encodeURIComponent(topic)}`, { method: 'POST', headers: { Title: cleanTitle, Priority: priority === 'high' ? '4' : '3' }, body: cleanBody, signal: AbortSignal.timeout(8000) });
      return { ok: r.ok, mode: 'ntfy', status: r.status };
    }
    if (mode === 'telegram') {
      const tok = secretStore.getSecret('phone_telegram_bot_token'), cid = secretStore.getSecret('phone_telegram_chat_id');
      if (!tok || !cid) return { ok: false, error_code: 'missing_telegram_credentials', error: 'Save Telegram bot token and chat ID in Keychain first.' };
      const tgBase = String(overrides.telegramApiBaseUrl || 'https://api.telegram.org').replace(/\/+$/, '');
      const r = await fetchFn(`${tgBase}/bot${encodeURIComponent(tok)}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: cid, text: `${cleanTitle}\n${cleanBody}` }), signal: AbortSignal.timeout(8000) });
      return { ok: r.ok, mode: 'telegram', status: r.status };
    }
    return { ok: false, error_code: 'unsupported_mode', error: 'Unsupported phone push mode.' };
  };
  const getNotificationsSnapshot = () => {
    const rows = db.db.prepare('SELECT * FROM notifications WHERE owner_id = ? AND dismissed_at IS NULL ORDER BY created_at DESC LIMIT 40').all(config.ownerId);
    return { notifications: rows, unread_count: rows.filter((n) => !n.read_at).length };
  };
  const pumpDueFollowups = async () => {
    if (!continuity) return { ok: true, fired: [], ...getNotificationsSnapshot() };
    const now = continuity.nowIso(), fired = [];
    const due = db.db.prepare("SELECT * FROM continuity_followups WHERE owner_id = ? AND status = 'pending' AND trigger_mode = 'after_time' AND due_after <= ? ORDER BY due_after ASC LIMIT 12").all(config.ownerId, now);
    for (const f of due) {
      if (f.expires_at && f.expires_at <= now) { db.db.prepare("UPDATE continuity_followups SET status = 'expired', updated_at = ? WHERE id = ?").run(now, f.id); continue; }
      if (continuity.isTopicSuppressed(config.ownerId, f.subject)) continue;
      if (!db.db.prepare("UPDATE continuity_followups SET status = 'surfaced', last_surfaced_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(now, now, f.id).changes) continue;
      const ntf = { id: newId('ntf'), owner_id: config.ownerId, kind: 'followup', ref_id: f.id, chat_id: f.source_chat_id || null, title: 'Reminder Due', body: String(f.subject || '').slice(0, 240), read_at: null, dismissed_at: null, created_at: now };
      db.db.prepare('INSERT INTO notifications (id, owner_id, kind, ref_id, chat_id, title, body, read_at, dismissed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(ntf.id, ntf.owner_id, ntf.kind, ntf.ref_id, ntf.chat_id, ntf.title, ntf.body, ntf.created_at);
      fired.push(ntf);
      runtime.emitGlobalEvent('notification_fired', { notification: ntf, unread_count: getNotificationsSnapshot().unread_count });
      playNativeMacChime('reminder');
      await sendPhonePush({ title: 'VOOL Reminder', body: ntf.body }).catch(() => null);
    }
    return { ok: true, fired, ...getNotificationsSnapshot() };
  };
  const approvalPushTimers = new Map();
  const unsubRuntimeAlerts = runtime.subscribeEvents((evName, evPayload) => {
    const pid = evPayload?.plan_id || evPayload?.plan?.id;
    if (evName === 'approval_required') {
      playNativeMacChime('approval');
      if (pid && !approvalPushTimers.has(pid)) {
        const tm = setTimeout(() => {
          approvalPushTimers.delete(pid);
          if (db.getSettings().phone_push_approvals && authority.getPlan(pid)?.status === 'pending') {
            sendPhonePush({ title: 'VOOL Approval Pending', body: 'An action in VOOL is waiting for your approval or PIN.', priority: 'high' }).catch(() => null);
          }
        }, overrides.approvalPushDelayMs ?? 15_000);
        tm.unref?.(); approvalPushTimers.set(pid, tm);
      }
    } else if (evName === 'approval_resolved' && pid && approvalPushTimers.has(pid)) {
      clearTimeout(approvalPushTimers.get(pid)); approvalPushTimers.delete(pid);
    }
  });
  const followupWatchTimer = continuity ? setInterval(() => { pumpDueFollowups().catch(() => {}); }, 30_000) : null;
  followupWatchTimer?.unref?.();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${config.host}:${config.port}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // P0-1 (RC10): Per-boot session auth on EVERY /api/* request (GET + mutating) + loopback/origin guard
      if (pathname.startsWith('/api/')) {
        if (!isLoopbackHostHeader(req.headers.host)) {
          return sendJson(res, 403, { error: 'Forbidden Host header: only loopback requests are allowed.', error_code: 'forbidden_host' });
        }
        if (requireSessionAuth && !isValidSessionRequest(req, sessionToken)) {
          return sendJson(res, 401, {
            error: 'Unauthorized: valid per-boot session cookie or X-Goblin-Session header is required.',
            error_code: 'unauthorized',
          });
        }
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
          db.getSelfPort = () => actualPort;
          validateMutatingLoopbackRequest(req, actualPort);
        }
      }

      // ---- Static UI (?boot=<nonce> sets HttpOnly; SameSite=Strict session cookie with 3s startup grace window) ----
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const extraHeaders = {};
        const suppliedBoot = url.searchParams.get('boot') || '';
        const activeBootNonce = getActiveBootNonce();
        if (suppliedBoot && activeBootNonce && timingSafeEqualStr(suppliedBoot, activeBootNonce)) {
          if (bootNonceExpiresAt === null) {
            if (bootNonceGraceMs <= 0) {
              bootNonce = null;
            } else {
              bootNonceExpiresAt = Date.now() + bootNonceGraceMs;
              bootNonceExpiryTimer = setTimeout(() => {
                bootNonce = null;
                bootNonceExpiresAt = null;
                bootNonceExpiryTimer = null;
              }, bootNonceGraceMs);
              bootNonceExpiryTimer.unref?.();
            }
          }
          extraHeaders['Set-Cookie'] = `goblin_session=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`;
        }
        if (serveStatic(res, 'index.html', extraHeaders)) return;
      }
      if (method === 'GET' && !pathname.startsWith('/api/') && pathname !== '/healthz') {
        const stripped = pathname.replace(/^\/+/, '');
        if (stripped && serveStatic(res, stripped)) return;
      }

      // ---- Health & Build Provenance (redacted when unauthenticated) ----
      if (method === 'GET' && pathname === '/healthz') {
        if (!isLoopbackHostHeader(req.headers.host)) {
          return sendJson(res, 403, { error: 'Forbidden Host header: only loopback requests are allowed.', error_code: 'forbidden_host' });
        }
        let ollamaVersion = null;
        let ollamaReachable = false;
        try {
          ollamaVersion = await ollama.getVersion(1500);
          ollamaReachable = true;
        } catch {
          ollamaReachable = false;
        }
        const boundAddr = server.address();
        const boundPort = typeof boundAddr === 'object' && boundAddr ? boundAddr.port : config.port;
        const authedHealthz = !requireSessionAuth || isValidSessionRequest(req, sessionToken);
        if (!authedHealthz) {
          return sendJson(res, 200, {
            ok: true, status: 'ok', auth_required: true,
            instance: { launch_instance_id: launchInstanceId, host: config.host, port: boundPort, started_at: startedAt },
            provenance: { version: provenance.version, git_commit: provenance.git_commit, git_tag: provenance.git_tag },
            ollama: { reachable: ollamaReachable },
            pq_tls_ready: Boolean(detectPostQuantumCapabilities().pq_tls_supported),
            host_summary: { platform: process.platform, arch: process.arch, desktop_shell: process.env.GOBLIN_DESKTOP_SHELL || null },
          });
        }
        return sendJson(res, 200, {
          ok: true,
          instance: {
            launch_instance_id: launchInstanceId,
            pid: process.pid,
            started_at: startedAt,
            host: config.host,
            port: boundPort,
            data_location_mode: config.dataLocationMode,
          },
          milestone_b_enabled: Boolean(toolExecutor),
          lab_flags: labFlags,
          extensions: {
            registered_count: extensionManager.listExtensions().length,
            ...extensionManager.getActiveExtensionContext().overhead,
          },
          cloud_pricing_reference: {
            pricing_as_of: PRICING_AS_OF_DATE,
            simulated_estimate_only: true,
            models: REFERENCE_CLOUD_RATES,
          },
          started_at: startedAt,
          uptime_s: Math.round(process.uptime()),
          rss_bytes: process.memoryUsage().rss,
          provenance,
          paths: {
            data_location_mode: config.dataLocationMode,
            repo_root: config.repoRoot,
            profile_dir: config.profileDir,
            db_path: config.dbPath,
            vault_dir: config.vaultDir,
            workspace_base: config.workspaceBase,
          },
          ollama: {
            url: config.ollamaUrl,
            reachable: ollamaReachable,
            version: ollamaVersion,
          },
          post_quantum: detectPostQuantumCapabilities(),
          host_summary: {
            platform: process.platform,
            arch: process.arch,
            desktop_shell: process.env.GOBLIN_DESKTOP_SHELL || null,
            total_ram_bytes: os.totalmem(),
            free_ram_bytes: os.freemem(),
          },
        });
      }

      // ---- Multi-Chat Live Event Stream (GET /api/events) & Scheduler Telemetry ----
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          ...getSecurityHeaders(),
        });
        res.flushHeaders?.();
        const sendSse = (eventName, payload) => {
          if (res.writableEnded) return;
          try {
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
          } catch {
            // ignore broken pipe
          }
        };
        sendSse('snapshot', {
          chats_runtime: runtime.getAllChatsRuntimeState(),
          scheduler: runtime.getSchedulerSnapshot(),
        });
        const unsub = runtime.subscribeEvents(sendSse);
        const pingTimer = setInterval(() => {
          if (res.writableEnded) return;
          try {
            res.write(': ping\n\n');
          } catch {
            // ignore
          }
        }, 20_000);
        pingTimer.unref?.();
        const clientHandle = {
          close: () => {
            clearInterval(pingTimer);
            unsub();
            if (!res.writableEnded) {
              try {
                res.end();
              } catch {
                // ignore
              }
            }
          },
        };
        sseClients.add(clientHandle);
        res.on('close', () => {
          sseClients.delete(clientHandle);
          clearInterval(pingTimer);
          unsub();
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/scheduler') {
        return sendJson(res, 200, runtime.getSchedulerSnapshot());
      }

      // ---- System Info & Privacy-Safe Diagnostics Bundle ----
      if (method === 'GET' && pathname === '/api/system-info') {
        const scope = url.searchParams.get('scope') || 'all';
        const info = await collectSystemInfo({ scope, config, ollama, openRouter });
        return sendJson(res, 200, info);
      }

      if (method === 'GET' && pathname === '/api/diagnostics/pq-tls') {
        const localCaps = detectPostQuantumCapabilities();
        if (url.searchParams.get('probe_remote') !== '1') return sendJson(res, 200, { ok: true, local_capabilities: localCaps, remote_probe: null });
        const fetchFn = overrides.pqProbeFetchImpl || globalThis.fetch;
        const endpointHost = url.searchParams.get('target') === 'vool_cloud' ? 'cloud.vool.dev' : 'openrouter.ai';
        try {
          const traceRes = await fetchFn(`https://${endpointHost}/cdn-cgi/trace`, {
            method: 'GET',
            headers: { 'User-Agent': `VOOL/${String(APP_VERSION || '0.40.0').split('-')[0]} (+https://vool.dev)`, 'X-Client-Name': 'VOOL' },
            signal: AbortSignal.timeout(4000),
          });
          if (!traceRes.ok) throw new Error(`HTTP ${traceRes.status}`);
          let tlsVer = null, kex = null;
          for (const line of String(await traceRes.text() || '').split(/\r?\n/)) {
            if (line.startsWith('tls=')) tlsVer = line.slice(4).trim() || null;
            else if (line.startsWith('kex=')) kex = line.slice(4).trim() || null;
          }
          return sendJson(res, 200, {
            ok: true, local_capabilities: localCaps,
            remote_probe: { reachable: true, endpoint: endpointHost, tls_version: tlsVer, negotiated_kex: kex, is_post_quantum_kex: Boolean(kex && /MLKEM|Kyber/i.test(kex)) },
          });
        } catch (err) {
          return sendJson(res, 200, {
            ok: true, local_capabilities: localCaps,
            remote_probe: { reachable: false, endpoint: endpointHost, tls_version: null, negotiated_kex: null, is_post_quantum_kex: false, error: err?.message || 'Probe failed' },
          });
        }
      }

      if (method === 'GET' && pathname === '/api/diagnostics/bundle') {
        const sysInfo = await collectSystemInfo({ scope: 'all', config, ollama, openRouter });
        const chats = db.listChats(config.ownerId);
        const turnCount = chats.reduce((s, c) => s + (c.turn_count || 0), 0);
        const activeMemCount = memory.listActive(config.ownerId).length;
        return sendJson(res, 200, {
          exported_at: new Date().toISOString(),
          privacy_notice: 'Diagnostic bundle excludes conversation text, attachments, file contents, memory values, and secrets.',
          provenance,
          settings: { ...db.getSettings(), system_prompt: db.getSettings().system_prompt ? '[configured]' : '' },
          secrets_status: getSecretsStatus(),
          counts: {
            chats: chats.length,
            turns: turnCount,
            active_personal_memory_keys: activeMemCount,
          },
          system: sysInfo,
        });
      }

      // ---- Models (Local Ollama & Optional OpenRouter) ----
      if (method === 'GET' && pathname === '/api/models') {
        const refresh = url.searchParams.get('refresh') === '1';
        const provider = (url.searchParams.get('provider') || 'ollama').toLowerCase();
        const result = await runtime.getModels({ provider, refresh });
        let running = [];
        let ollamaVersion = null;
        if (provider === 'ollama' && result.ok) {
          try {
            running = await ollama.listRunning(2000);
            ollamaVersion = await ollama.getVersion(2000);
          } catch {
            // non-fatal
          }
        }
        const totalRamBytes = os.totalmem(), totalRamGb = Math.round(totalRamBytes / 1024 ** 3);
        const annotatedModels = provider === 'ollama' && Array.isArray(result.models)
          ? result.models.map((m) => {
              const ramPct = totalRamBytes > 0 && Number(m?.size_bytes) > 0 ? Math.round((Number(m.size_bytes) / totalRamBytes) * 100) : null;
              return { ...m, ...(ramPct !== null ? { ram_pct: ramPct } : {}), ...(ramPct >= 80 ? { ram_fit_warning: `Heavy for ${totalRamGb} GB RAM (may swap)` } : {}) };
            })
          : result.models;
        return sendJson(res, 200, {
          ok: result.ok,
          provider,
          configured: result.configured ?? true,
          openrouter_configured: openRouter.isConfigured(),
          vool_cloud_configured: voolCloud.isConfigured(),
          error: result.error,
          milestone_b_enabled: Boolean(toolExecutor),
          cloud_pricing_reference: {
            pricing_as_of: PRICING_AS_OF_DATE,
            simulated_estimate_only: true,
            models: REFERENCE_CLOUD_RATES,
          },
          ollama_url: config.ollamaUrl,
          ollama_version: ollamaVersion,
          local_openai_url: result.base_url || localOpenAi.baseUrl,
          host_total_ram_bytes: totalRamBytes,
          models: annotatedModels,
          running,
        });
      }

      const buildModelStorageSnapshot = () => {
        const targetPlatform = overrides.hardwareAdviceOverride?.platform || process.platform;
        const persistedDir = readPersistedPreferredModelsDir(config.profileDir);
        const rawDrives = Array.isArray(overrides.storageDrivesOverride)
          ? overrides.storageDrivesOverride.map((d) => ({ ...d, ...(persistedDir ? { is_active: String(d.models_dir || '').toLowerCase() === String(persistedDir).toLowerCase() } : {}) }))
          : listAvailableModelStorageDrives({ platform: targetPlatform, profileDir: config.profileDir, activeModelsDir: persistedDir || undefined, ...(overrides.setupFsRootsOverride?.storageDrivesOpts || {}) });
        const activeDir = persistedDir || rawDrives.find((d) => d.is_active)?.models_dir || null;
        if (!config._activeOllamaModelsDir && activeDir) config._activeOllamaModelsDir = activeDir;
        return { storage_drives: rawDrives, active_models_dir: activeDir, active_models_drive_warning: detectActiveModelsDriveWarning({ storageDrives: rawDrives, activeModelsDir: activeDir, platform: targetPlatform }) };
      };

      // ---- Part 2: Zero-LLM First-Boot Hardware Advisor, Multi-Engine Local Scan & In-App Ollama Pull ----
      if (method === 'GET' && pathname === '/api/setup/hardware-advice') {
        const advice = buildHardwareSetupAdvice(overrides.hardwareAdviceOverride || {});
        return sendJson(res, 200, advice);
      }

      if (method === 'POST' && pathname === '/api/setup/scan-local') {
        const body = await readJsonBody(req).catch(() => ({}));
        let scan = await scanLocalSetup({
          ollama,
          config,
          settings: db.getSettings(),
          includeDownloads: Boolean(body?.include_downloads),
          explicitScan: Boolean(body?.include_downloads || body?.explicit_scan),
          hardwareOverride: overrides.hardwareAdviceOverride || null,
          fsRootsOverride: overrides.setupFsRootsOverride || null,
          storageDrivesOverride: overrides.storageDrivesOverride || null,
        });
        const allowExplicitAutoStart =
          body?.auto_connect !== false &&
          (Boolean(body?.include_downloads) || Boolean(body?.auto_start_installed)) &&
          !scan.can_pull_ollama &&
          !scan.ready &&
          scan.installed_apps?.some((a) => a.engine === 'ollama') &&
          (!isTestEphemeral || Boolean(overrides.allowScanAutoStart));
        if (allowExplicitAutoStart) {
          const prefDir = readPersistedPreferredModelsDir(config.profileDir);
          const started = startInstalledLocalEngine({
            engine: 'ollama',
            installedApps: scan.installed_apps,
            platform: scan.advice?.hardware?.platform || process.platform,
            extraEnv: prefDir ? { OLLAMA_MODELS: prefDir } : null,
            ollamaClient: ollama,
          });
          if (started.started) {
            for (let attempt = 0; attempt < 25; attempt += 1) {
              await new Promise((r) => setTimeout(r, 340));
              scan = await scanLocalSetup({
                ollama,
                config,
                settings: db.getSettings(),
                includeDownloads: Boolean(body?.include_downloads),
                explicitScan: Boolean(body?.include_downloads || body?.explicit_scan),
                hardwareOverride: overrides.hardwareAdviceOverride || null,
                fsRootsOverride: overrides.setupFsRootsOverride || null,
                storageDrivesOverride: overrides.storageDrivesOverride || null,
              });
              if (scan.can_pull_ollama || scan.ready) break;
            }
          }
        }
        if (scan.engines?.ollama?.reachable && scan.engines.ollama.url && config.ollamaUrl !== scan.engines.ollama.url) {
          config.ollamaUrl = scan.engines.ollama.url;
        }
        let updatedChat = null;
        if (scan.ready && body?.auto_connect !== false) {
          if (scan.ready_provider === 'local_openai' && scan.ready_base_url) {
            localOpenAi.setBaseUrl(scan.ready_base_url);
            if (!config.localOpenAiBaseUrlOverride) {
              try {
                db.updateSettings({ local_openai_base_url: scan.ready_base_url });
              } catch {
                // ignore
              }
            }
          }
          const curSettings = db.getSettings();
          if (!curSettings.default_model) {
            db.updateSettings({
              default_provider: scan.ready_provider,
              default_model: scan.ready_model,
            });
          }
          if (typeof body?.chat_id === 'string' && body.chat_id.trim()) {
            const targetChat = db.getChat(body.chat_id.trim());
            if (targetChat && !targetChat.selected_model && (!targetChat.provider || targetChat.provider === scan.ready_provider) && !runtime.isRunning(targetChat.id)) {
              updatedChat = db.updateChat(targetChat.id, {
                provider: scan.ready_provider,
                selected_model: scan.ready_model,
              });
            }
          }
        }
        return sendJson(res, 200, {
          ...scan,
          ...(updatedChat ? { updated_chat: updatedChat } : {}),
        });
      }

      if (method === 'POST' && pathname === '/api/setup/start-local-engine') {
        const body = await readJsonBody(req).catch(() => ({}));
        const initialScan = await scanLocalSetup({
          ollama,
          config,
          settings: db.getSettings(),
          includeDownloads: false,
          hardwareOverride: overrides.hardwareAdviceOverride || null,
          fsRootsOverride: overrides.setupFsRootsOverride || null,
          storageDrivesOverride: overrides.storageDrivesOverride || null,
        });
        const targetPlatform = initialScan.advice?.hardware?.platform || process.platform;
        let validatedModelsDir = null;
        if (typeof body?.models_dir === 'string' && body.models_dir.trim()) {
          const v = validateRequestedModelsDir(body.models_dir, {
            storageDrives: initialScan.storage_drives,
            platform: targetPlatform,
            profileDir: config.profileDir,
          });
          if (!v.ok) return sendJson(res, 400, { ok: false, error_code: v.error_code, error: v.error });
          validatedModelsDir = v.models_dir;
          persistPreferredModelsDir(config.profileDir, validatedModelsDir);
        }
        const launch = startInstalledLocalEngine({
          engine: typeof body?.engine === 'string' ? body.engine : '',
          installedApps: initialScan.installed_apps,
          platform: targetPlatform,
          dryRun: Boolean(body?.dry_run === true || overrides.openUrlDryRun),
          extraEnv: validatedModelsDir ? { OLLAMA_MODELS: validatedModelsDir } : null,
          ollamaClient: ollama,
        });
        if (!launch.started) {
          return sendJson(res, 400, { ok: false, error: launch.error || 'Unable to start local engine.' });
        }
        let latestScan = initialScan;
        if (!launch.dry_run) {
          for (let attempt = 0; attempt < 25; attempt += 1) {
            await new Promise((r) => setTimeout(r, 340));
            latestScan = await scanLocalSetup({
              ollama,
              config,
              settings: db.getSettings(),
              includeDownloads: false,
              hardwareOverride: overrides.hardwareAdviceOverride || null,
              fsRootsOverride: overrides.setupFsRootsOverride || null,
              storageDrivesOverride: overrides.storageDrivesOverride || null,
            });
            if (latestScan.can_pull_ollama || latestScan.ready || latestScan.engines?.lmstudio?.reachable) break;
          }
          if (latestScan.can_pull_ollama || latestScan.ready) {
            runtime.emitGlobalEvent('local_engine_ready', { provider: 'ollama', url: config.ollamaUrl });
          }
        }
        return sendJson(res, 200, { ...latestScan, launch, ...(validatedModelsDir ? { models_dir: validatedModelsDir } : {}) });
      }

      if (method === 'POST' && (pathname === '/api/setup/model-storage-drive' || pathname === '/api/setup/models-drive')) {
        const body = await readJsonBody(req).catch(() => ({}));
        const targetPlatform = overrides.hardwareAdviceOverride?.platform || process.platform;
        const snapBefore = buildModelStorageSnapshot();
        const v = validateRequestedModelsDir(body?.models_dir, {
          storageDrives: snapBefore.storage_drives,
          platform: targetPlatform,
          profileDir: config.profileDir,
        });
        if (!v.ok) return sendJson(res, 400, { ok: false, error_code: v.error_code, error: v.error });
        persistPreferredModelsDir(config.profileDir, v.models_dir);
        let restartRes = { restarted: false };
        const hasLocalActiveRun = [...(runtime.activeRuns?.values?.() || [])].some((r) => {
          const t = r?.turnId ? db.getTurn(r.turnId) : null;
          return !isCloudProvider(t?.provider || 'ollama');
        });
        const targetHasManifests = targetPlatform === process.platform && (() => {
          try { return fs.existsSync(path.join(v.models_dir, 'manifests')); } catch { return false; }
        })();
        const currentDaemonDir = config._activeOllamaModelsDir || snapBefore.active_models_dir || '';
        const sameAsRunningDaemon =
          body?.restart_engine !== true &&
          Boolean(currentDaemonDir && currentDaemonDir.toLowerCase() === v.models_dir.toLowerCase()) &&
          (await ollama.getVersion(600).then(() => true, () => false));
        if (!sameAsRunningDaemon && !hasLocalActiveRun && (body?.restart_engine === true || targetHasManifests) && (!isTestEphemeral || Boolean(overrides.ollamaBootstrapOptions))) {
          restartRes = await restartLocalOllamaWithModelsDir({
            ollama,
            config,
            modelsDir: v.models_dir,
            platform: targetPlatform,
            fsRootsOverride: overrides.setupFsRootsOverride || null,
            dryRun: Boolean(body?.dry_run === true || overrides.openUrlDryRun),
          });
          if (restartRes.restarted) await runtime.getModels({ provider: 'ollama', refresh: true }).catch(() => {});
        }
        return sendJson(res, 200, {
          ok: true,
          models_dir: v.models_dir,
          restarted: Boolean(restartRes.restarted),
          ...buildModelStorageSnapshot(),
        });
      }

      if (method === 'POST' && pathname === '/api/setup/discover-keys') {
        if (!secretStore._discoveredKeyCandidates) secretStore._discoveredKeyCandidates = new Map();
        const candMap = secretStore._discoveredKeyCandidates;
        const now = Date.now();
        for (const [cid, entry] of candMap.entries()) {
          if (now - entry.createdAt > 10 * 60 * 1000) candMap.delete(cid);
        }
        const rawList = discoverExistingApiKeys(overrides.keyDiscoveryOverride || {});
        const items = [];
        for (const item of rawList) {
          const currentSaved = secretStore.getSecret(item.secret_key);
          if (!item.requires_os_unlock && currentSaved && currentSaved === item.raw_value) continue;
          const candidateId = `cand_${crypto.randomBytes(12).toString('hex')}`;
          if (candMap.size >= 64) {
            const oldest = candMap.keys().next().value;
            if (oldest) candMap.delete(oldest);
          }
          candMap.set(candidateId, {
            ...item,
            createdAt: now,
          });
          items.push({
            candidate_id: candidateId,
            secret_key: item.secret_key,
            provider_label: item.provider_label,
            category: item.category || 'core',
            benefit_note: item.benefit_note || '',
            masked_preview: item.masked_preview,
            source_label: item.source_label,
            requires_os_unlock: Boolean(item.requires_os_unlock),
            replaces_existing: Boolean(currentSaved),
          });
        }
        return sendJson(res, 200, {
          ok: true,
          found_count: items.length,
          candidates: items,
          storage_target: secretStore.getStorageDescription(),
        });
      }

      // Verify a key strictly against ONE explicit provider selected by the user (0 cross-provider key spraying!)
      const verifySingleProviderSecret = async (secretKey, rawValue, providerLabel = '') => {
        const cleanVal = String(rawValue || '').trim();
        if (!cleanVal) return { valid: false, status_label: '✗ Paste a non-empty key first' };
        const testFetch = overrides.keyDiscoveryTestFetchImpl || fetch;
        try {
          if (secretKey === 'vool_cloud_token') {
            const vcOrigin = String(voolCloud.baseUrl || 'https://cloud.vool.dev/v1').replace(/\/v1\/?$/, '');
            const vcFetch = overrides.voolCloudFetchImpl || testFetch;
            const r = await vcFetch(`${vcOrigin}/v1/pass/status`, {
              method: 'GET',
              headers: { Authorization: `Bearer ${cleanVal}` },
              signal: AbortSignal.timeout(5000),
            });
            if (!r.ok) return { valid: false, status_label: `✗ VOOL Spark token rejected (HTTP ${r.status})` };
            const payload = await r.json().catch(() => ({}));
            const p = payload?.pass;
            return {
              valid: Boolean(payload?.ok && p),
              status_label: p
                ? `✓ Active VOOL Spark (${String(p.tier || '').toUpperCase()} · ${p.overall_pct_remaining ?? 100}% fuel remaining)`
                : '✗ VOOL Spark not found',
            };
          }
          if (secretKey === 'openrouter_api_key') {
            const base = String(openRouter.baseUrl || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
            const orHeaders = { Authorization: `Bearer ${cleanVal}`, 'HTTP-Referer': 'https://vool.dev', 'X-OpenRouter-Title': 'VOOL' };
            const [authSettled, credSettled] = await Promise.allSettled([
              testFetch(`${base}/auth/key`, { method: 'GET', headers: orHeaders, signal: AbortSignal.timeout(5000) }),
              testFetch(`${base}/credits`, { method: 'GET', headers: orHeaders, signal: AbortSignal.timeout(5000) }),
            ]);
            let r = authSettled.status === 'fulfilled' ? authSettled.value : null;
            if (!r) throw authSettled.reason || new Error('network error');
            if (r.status === 404) {
              r = await testFetch(`${base}/models`, { method: 'GET', headers: { Authorization: `Bearer ${cleanVal}` }, signal: AbortSignal.timeout(5000) });
            }
            if (!r.ok) return { valid: false, status_label: `✗ Key rejected (HTTP ${r.status})` };
            const payload = await r.json().catch(() => ({}));
            const keyCapRem = payload?.data?.limit_remaining;
            let walletRem = null;
            if (credSettled.status === 'fulfilled' && credSettled.value?.ok) {
              const credJson = await credSettled.value.json().catch(() => ({}));
              const tot = credJson?.data?.total_credits, used = credJson?.data?.total_usage;
              if (typeof tot === 'number' && Number.isFinite(tot) && typeof used === 'number' && Number.isFinite(used)) {
                walletRem = Math.max(0, tot - used);
              }
            }
            const hasKeyCap = typeof keyCapRem === 'number' && Number.isFinite(keyCapRem);
            const spendable = walletRem !== null && hasKeyCap ? Math.min(walletRem, Math.max(0, keyCapRem)) : walletRem !== null ? walletRem : hasKeyCap ? Math.max(0, keyCapRem) : null;
            return { valid: true, status_label: `✓ Working OpenRouter key${spendable !== null ? ` · $${spendable.toFixed(2)} remaining` : ''}` };
          }
          if (secretKey === 'exa_api_key') {
            const r = await testFetch('https://api.exa.ai/search', {
              method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': cleanVal },
              body: JSON.stringify({ query: 'vool', type: 'auto', numResults: 1, contents: { highlights: true } }), signal: AbortSignal.timeout(5000),
            });
            return { valid: r.ok, status_label: r.ok ? '✓ Working Exa AI Search key' : `✗ Exa key rejected (HTTP ${r.status})` };
          }
          if (secretKey === 'brave_search_api_key') {
            const r = await testFetch('https://api.search.brave.com/res/v1/web/search?q=vool&count=1', {
              method: 'GET', headers: { Accept: 'application/json', 'X-Subscription-Token': cleanVal }, signal: AbortSignal.timeout(5000),
            });
            return { valid: r.ok, status_label: r.ok ? '✓ Working Brave Search key' : `✗ Brave key rejected (HTTP ${r.status})` };
          }
          if (secretKey === 'tavily_api_key') {
            const r = await testFetch('https://api.tavily.com/search', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ api_key: cleanVal, query: 'vool', max_results: 1 }), signal: AbortSignal.timeout(5000),
            });
            return { valid: r.ok, status_label: r.ok ? '✓ Working Tavily Search key' : `✗ Tavily key rejected (HTTP ${r.status})` };
          }
          if (secretKey === 'phone_telegram_bot_token') {
            const tgBase = String(overrides.telegramApiBaseUrl || 'https://api.telegram.org').replace(/\/+$/, '');
            const r = await testFetch(`${tgBase}/bot${cleanVal}/getMe`, { method: 'GET', signal: AbortSignal.timeout(5000) });
            return { valid: r.ok, status_label: r.ok ? '✓ Working Telegram Bot token' : `✗ Telegram token rejected (HTTP ${r.status})` };
          }
          const bearerModelEndpoints = {
            'ext:openai-api:OPENAI_API_KEY': 'https://api.openai.com/v1/models',
            'ext:deepseek-api:DEEPSEEK_API_KEY': 'https://api.deepseek.com/models',
            'ext:groq-api:GROQ_API_KEY': 'https://api.groq.com/openai/v1/models',
            'ext:xai-api:XAI_API_KEY': 'https://api.x.ai/v1/models',
            'ext:kimi-api:KIMI_MODEL_API_KEY': 'https://api.moonshot.ai/v1/models',
            'ext:github-api:GITHUB_TOKEN': 'https://api.github.com/user',
          };
          if (bearerModelEndpoints[secretKey]) {
            const r = await testFetch(bearerModelEndpoints[secretKey], {
              method: 'GET', headers: { Authorization: `Bearer ${cleanVal}`, 'User-Agent': 'VOOL/1.0' }, signal: AbortSignal.timeout(5000),
            });
            return { valid: r.ok, status_label: r.ok ? `✓ Working ${providerLabel || secretKey} key` : `✗ Rejected (HTTP ${r.status})` };
          }
          if (secretKey === 'ext:helius-rpc:HELIUS_API_KEY') {
            const r = await testFetch(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(cleanVal)}`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }), signal: AbortSignal.timeout(5000),
            });
            return { valid: r.ok, status_label: r.ok ? '✓ Working Helius Solana RPC key' : `✗ Helius key rejected (HTTP ${r.status})` };
          }
          if (secretKey === 'ext:fal-media:FAL_KEY') {
            const r = await testFetch('https://api.fal.ai/v1/models?limit=1', {
              method: 'GET', headers: { Authorization: `Key ${cleanVal}`, Accept: 'application/json' }, signal: AbortSignal.timeout(5000),
            });
            return { valid: r.ok, status_label: r.ok ? '✓ Working Fal.ai Media key · auto-enables fal-media image skill' : `✗ Fal.ai key rejected (HTTP ${r.status})` };
          }
          const valid = cleanVal.length >= 8;
          return {
            valid,
            network_tested: false,
            status_label: valid
              ? `✓ Format checked locally (${cleanVal.length} chars · 0 external calls) — ready for Blind Skill Vault`
              : '✗ Key looks too short (< 8 chars)',
          };
        } catch (err) {
          return { valid: false, status_label: `✗ Connection check failed: ${err?.message || 'network error'}` };
        }
      };

      if (method === 'POST' && pathname === '/api/setup/test-discovered-key') {
        const body = await readJsonBody(req).catch(() => ({}));
        const cid = typeof body?.candidate_id === 'string' ? body.candidate_id.trim() : '';
        const entry = secretStore._discoveredKeyCandidates?.get(cid);
        if (!entry || Date.now() - entry.createdAt > 10 * 60 * 1000) {
          secretStore._discoveredKeyCandidates?.delete(cid);
          return sendJson(res, 404, { ok: false, error: 'Discovered key session expired — click Scan Again.' });
        }

        // Step 1: If locked in macOS Keychain, trigger native OS Keychain / Touch ID permission prompt for THIS item only!
        if (entry.requires_os_unlock && !entry.raw_value && entry.keychain_service) {
          try {
            const unlockFn = overrides.keychainUnlockImpl;
            let unlockedVal = '';
            if (typeof unlockFn === 'function') {
              unlockedVal = String(await unlockFn(entry.keychain_service, entry.keychain_account)).trim();
            } else {
              const secArgs = [
                'find-generic-password',
                '-s',
                entry.keychain_service,
                ...(entry.keychain_account ? ['-a', entry.keychain_account] : []),
                '-w',
              ];
              unlockedVal = execFileSync('/usr/bin/security', secArgs, {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: 45000,
              }).trim();
            }
            if (!unlockedVal) {
              return sendJson(res, 200, {
                ok: true,
                candidate_id: cid,
                secret_key: entry.secret_key,
                valid: false,
                requires_os_unlock: true,
                masked_preview: entry.masked_preview,
                status_label: '✗ Empty value returned from Keychain',
              });
            }
            entry.raw_value = unlockedVal;
            entry.requires_os_unlock = false;
            entry.masked_preview = maskDiscoveredSecret(unlockedVal);
          } catch {
            return sendJson(res, 200, {
              ok: true,
              candidate_id: cid,
              secret_key: entry.secret_key,
              valid: false,
              requires_os_unlock: true,
              masked_preview: entry.masked_preview,
              status_label: '✗ macOS Keychain access denied or cancelled',
            });
          }
        }

        const existingSavedBeforeTest = secretStore.getSecret(entry.secret_key);
        const alreadySavedIdentical = Boolean(existingSavedBeforeTest && entry.raw_value && existingSavedBeforeTest === entry.raw_value);
        const checkRes = await verifySingleProviderSecret(entry.secret_key, entry.raw_value, entry.provider_label);
        const valid = Boolean(checkRes.valid);
        const statusLabel = checkRes.status_label;
        entry.tested = true;
        entry.valid = valid;
        const finalStatusLabel =
          alreadySavedIdentical && valid
            ? `${statusLabel} · Key already saved & approved for use in VOOL`
            : statusLabel;
        return sendJson(res, 200, {
          ok: true,
          candidate_id: cid,
          secret_key: entry.secret_key,
          valid,
          already_saved: alreadySavedIdentical,
          replaces_existing: Boolean(existingSavedBeforeTest && !alreadySavedIdentical),
          requires_os_unlock: false,
          masked_preview: entry.masked_preview,
          status_label: finalStatusLabel,
        });
      }

      if (method === 'POST' && pathname === '/api/setup/adopt-discovered-key') {
        const body = await readJsonBody(req).catch(() => ({}));
        const cid = typeof body?.candidate_id === 'string' ? body.candidate_id.trim() : '';
        const action = String(body?.action || 'adopt').trim().toLowerCase();
        const entry = secretStore._discoveredKeyCandidates?.get(cid);
        if (action === 'dismiss') {
          secretStore._discoveredKeyCandidates?.delete(cid);
          return sendJson(res, 200, { ok: true, dismissed: true, candidate_id: cid });
        }
        if (!entry || Date.now() - entry.createdAt > 10 * 60 * 1000) {
          secretStore._discoveredKeyCandidates?.delete(cid);
          return sendJson(res, 404, { ok: false, error: 'Discovered key session expired — click Scan Again.' });
        }
        if (!entry.raw_value) {
          return sendJson(res, 400, { ok: false, error: 'Click Unlock & Test first before saving this Keychain item.' });
        }
        const existingSavedVal = secretStore.getSecret(entry.secret_key);
        if (existingSavedVal && existingSavedVal === entry.raw_value) {
          await syncIntegrationsAfterSecretSave(entry.secret_key, { rawValue: entry.raw_value });
          secretStore._discoveredKeyCandidates?.delete(cid);
          return sendJson(res, 200, {
            ok: true,
            adopted: true,
            already_saved: true,
            secret_key: entry.secret_key,
            provider_label: entry.provider_label,
            storage: secretStore.getStorageDescription(),
            status_label: '✓ Key already saved & approved for use in VOOL',
            secrets_status: getSecretsStatus(),
            settings: db.getSettings(),
          });
        }
        // Preserve Action PIN protection when overwriting an existing ext:* secret with a different value
        if (entry.secret_key.startsWith('ext:') && existingSavedVal) {
          const isWalletKey = Boolean(
            (db.getSettings()?.extension_public_addresses || {})[`${entry.secret_key}:pub`] ||
              /(?:PRIVATE_KEY|SECRET_KEY|SEED|MNEMONIC|WALLET)/i.test(entry.secret_key),
          );
          const pinGate = evaluateActionPinGate({
            suppliedPin: body?.action_pin || req.headers['x-action-pin'] || '',
            allowInlineEnroll: isWalletKey,
            setActionPinFlag: body?.set_action_pin === true,
            requirePinWhenUnenrolled: isWalletKey,
            unconfiguredCode: 'action_pin_setup_required',
            unconfiguredMessage: 'Set an Action PIN first before overwriting an existing burner wallet key.',
            invalidCode: 'action_pin_required',
            invalidMessage: 'Valid Action PIN required to overwrite an existing extension secret.',
          });
          if (!pinGate.ok) {
            return sendJson(res, pinGate.status, pinGate.payload);
          }
        }
        const saved = secretStore.setSecret(entry.secret_key, entry.raw_value);
        if (entry.secret_key === 'openrouter_api_key') {
          openRouter.modelsCache = null;
          openRouter.modelsCacheAt = 0;
        }
        await syncIntegrationsAfterSecretSave(entry.secret_key, { rawValue: entry.raw_value });
        secretStore._discoveredKeyCandidates?.delete(cid);
        return sendJson(res, 200, {
          ok: true,
          adopted: true,
          already_saved: false,
          secret_key: entry.secret_key,
          provider_label: entry.provider_label,
          storage: saved.storage,
          secrets_status: getSecretsStatus(),
          settings: db.getSettings(),
        });
      }

      if (method === 'POST' && pathname === '/api/ollama/unload') {
        const hasLocalActiveRun = [...(runtime.activeRuns?.values?.() || [])].some((r) => !isCloudProvider((r?.turnId ? db.getTurn(r.turnId) : null)?.provider || 'ollama'));
        if (hasLocalActiveRun) return sendJson(res, 409, { ok: false, error_code: 'local_turn_active', error: 'Cannot unload local Ollama models while a local turn is actively streaming.' });
        const out = await ollama.unloadAllLoadedModels();
        invalidateCachedHostGpuProbe(); ollama.clearRuntimeCtxCaps();
        runtime.emitGlobalEvent('local_models_unloaded', { unloaded: out.unloaded || [] });
        return sendJson(res, 200, { ok: true, unloaded: out.unloaded || [] });
      }

      if (method === 'POST' && pathname === '/api/ollama/pull') {
        const body = await readJsonBody(req).catch(() => ({}));
        const rawModel = typeof body?.model === 'string' ? body.model.trim() : '';
        if (!isValidOllamaPullTag(rawModel)) {
          return sendJson(res, 400, {
            ok: false,
            error_code: 'invalid_model_tag',
            error: 'Invalid Ollama model tag. Only alphanumeric, ., _, :, /, and - characters are allowed.',
          });
        }
        let validatedModelsDir = null;
        if (typeof body?.models_dir === 'string' && body.models_dir.trim()) {
          const targetPlatform = overrides.ollamaBootstrapOptions?.platform || overrides.hardwareAdviceOverride?.platform || process.platform;
          const v = validateRequestedModelsDir(body.models_dir, {
            storageDrives: overrides.storageDrivesOverride || null,
            platform: targetPlatform,
            profileDir: config.profileDir,
          });
          if (!v.ok) return sendJson(res, 400, { ok: false, error_code: v.error_code, error: v.error });
          validatedModelsDir = v.models_dir;
          persistPreferredModelsDir(config.profileDir, validatedModelsDir);
        }

        const pullCheckDir = validatedModelsDir || readPersistedPreferredModelsDir(config.profileDir) || config.profileDir;
        const estWeightBytes = estimateModelWeightBytesFromTag(rawModel);
        const freeDiskBytes =
          typeof overrides.freeDiskBytesOverride === 'number'
            ? overrides.freeDiskBytesOverride
            : readFreeDiskBytesSafe(pullCheckDir);
        const requiredDiskBytes =
          estWeightBytes > 0 ? Math.round(estWeightBytes * 1.2 + 1024 ** 3) : 2 * 1024 ** 3;
        if (typeof freeDiskBytes === 'number' && freeDiskBytes >= 0 && freeDiskBytes < requiredDiskBytes) {
          return sendJson(res, 507, {
            ok: false,
            error_code: 'insufficient_disk_space',
            model: rawModel,
            free_disk_bytes: freeDiskBytes,
            required_disk_bytes: requiredDiskBytes,
            error: `Insufficient free disk space to pull ${rawModel}: ${(freeDiskBytes / 1024 ** 3).toFixed(1)} GiB free, ~${(requiredDiskBytes / 1024 ** 3).toFixed(1)} GiB required.`,
          });
        }
        const pullHwEnv = computeHardwareEnvelope(overrides.hardwareAdviceOverride || {});
        const maxSafeWeightBytes =
          !pullHwEnv.isCpuOnly && pullHwEnv.usableAcceleratorBytes > 0
            ? pullHwEnv.asymmetricHostRamTight
              ? pullHwEnv.usableAcceleratorBytes
              : Math.round(pullHwEnv.usableAcceleratorBytes * 1.15)
            : Math.round(pullHwEnv.ramBytes * 0.65);
        if (
          estWeightBytes > 0 &&
          maxSafeWeightBytes > 0 &&
          estWeightBytes > maxSafeWeightBytes &&
          body?.confirm_oversized !== true &&
          body?.force !== true
        ) {
          const recChampion = resolveLocalGear(pullHwEnv).champion.tag;
          return sendJson(res, 409, {
            ok: false,
            error_code: 'oversized_model_for_hardware',
            model: rawModel,
            estimated_model_bytes: estWeightBytes,
            safe_hardware_budget_bytes: maxSafeWeightBytes,
            gear_id: pullHwEnv.gearId,
            recommended_model: recChampion,
            error: `Model ${rawModel} (~${(estWeightBytes / 1024 ** 3).toFixed(1)} GiB) exceeds safe local memory budget (~${(maxSafeWeightBytes / 1024 ** 3).toFixed(1)} GiB) for this machine. Recommended: ${recChampion} (or pass confirm_oversized: true).`,
          });
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          ...getSecurityHeaders(),
        });
        res.flushHeaders?.();

        const pullAbort = new AbortController();
        let clientClosed = false;
        req.on('close', () => {
          clientClosed = true;
          pullAbort.abort();
        });
        const emitPull = (ev, payload) => {
          if (clientClosed || res.writableEnded) return;
          res.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`);
        };

        try {
          const effectiveModelsDir = validatedModelsDir || readPersistedPreferredModelsDir(config.profileDir);
          let daemonUp = false;
          try {
            await ollama.getVersion(900);
            daemonUp = true;
          } catch {
            daemonUp = false;
          }
          if (daemonUp && effectiveModelsDir && (!config._activeOllamaModelsDir || config._activeOllamaModelsDir.toLowerCase() !== effectiveModelsDir.toLowerCase()) && (!isTestEphemeral || Boolean(overrides.ollamaBootstrapOptions))) {
            const rst = await restartLocalOllamaWithModelsDir({
              ollama,
              config,
              modelsDir: effectiveModelsDir,
              platform: overrides.ollamaBootstrapOptions?.platform || overrides.hardwareAdviceOverride?.platform || process.platform,
              fsRootsOverride: overrides.setupFsRootsOverride || null,
            });
            if (rst.restarted) emitPull('progress', { model: rawModel, status: `Step 1/2 · Switched local Ollama storage to ${effectiveModelsDir}`, completed: null, total: null, percent: 5 });
          } else if (!daemonUp && (!isTestEphemeral || Boolean(overrides.ollamaBootstrapOptions))) {
            const bootOpts = overrides.ollamaBootstrapOptions || {};
            const bootRes = await ensureLocalOllamaRunning({
              ollama,
              config,
              modelsDir: effectiveModelsDir,
              signal: pullAbort.signal,
              onProgress: (p) => emitPull('progress', { model: rawModel, ...p }),
              ...bootOpts,
            });
            if (bootRes?.url) config.ollamaUrl = bootRes.url;
            if (effectiveModelsDir) config._activeOllamaModelsDir = effectiveModelsDir;
          }
          emitPull('progress', {
            model: rawModel,
            status: 'Step 2/2 · Pulling model weights…',
            digest: null,
            completed: null,
            total: null,
            percent: null,
          });
          const upstream = await fetch(`${config.ollamaUrl}/api/pull`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: rawModel, stream: true }),
            signal: pullAbort.signal,
          });
          if (!upstream.ok || !upstream.body) {
            const errTxt = await upstream.text().catch(() => '');
            emitPull('error', {
              ok: false,
              error_code: 'ollama_pull_http_error',
              status: upstream.status,
              error: `Ollama /api/pull HTTP ${upstream.status}: ${errTxt.slice(0, 200)}`,
            });
            res.end();
            return;
          }

          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          let pullError = null;

          const handlePullLine = (line) => {
            if (!line) return;
            try {
              const obj = JSON.parse(line);
              if (obj.error) {
                pullError = String(obj.error);
                emitPull('error', { ok: false, error_code: 'ollama_pull_error', error: pullError });
                return;
              }
              const completed = typeof obj.completed === 'number' ? obj.completed : null;
              const total = typeof obj.total === 'number' && obj.total > 0 ? obj.total : null;
              const percent =
                completed !== null && total !== null
                  ? Math.min(100, Math.max(0, Math.round((completed / total) * 100)))
                  : null;
              emitPull('progress', {
                model: rawModel,
                status: obj.status || 'pulling',
                digest: obj.digest || null,
                completed,
                total,
                percent,
              });
            } catch {
              // ignore malformed partial line
            }
          };

          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let nl;
            while ((nl = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              handlePullLine(line);
            }
          }
          if (buf.trim()) handlePullLine(buf.trim());

          if (!pullError && !clientClosed) {
            await runtime.getModels({ provider: 'ollama', refresh: true }).catch(() => {});
            const warmModelInfo = await runtime.findModelInfo(rawModel, 'ollama').catch(() => null);
            const warmSettings = db.getSettings();
            const warmCtx = resolveEffectiveContext({
              modelInfo: warmModelInfo,
              userCtxOverride: warmSettings.context_cap_override,
              provider: 'ollama',
            }).effective_context;
            await ollama.warmModelSlot(rawModel, {
              numCtx: warmCtx,
              keepAlive: warmSettings.keep_alive || resolveDefaultLocalKeepAlive(),
            }).catch(() => {});
            let updatedChat = null;
            if (body?.auto_select !== false) {
              const curSettings = db.getSettings();
              if (!curSettings.default_model) {
                db.updateSettings({ default_provider: 'ollama', default_model: rawModel });
              }
              if (typeof body?.chat_id === 'string' && body.chat_id.trim()) {
                const targetChat = db.getChat(body.chat_id.trim());
                if (targetChat && !runtime.isRunning(targetChat.id)) {
                  updatedChat = db.updateChat(targetChat.id, {
                    provider: 'ollama',
                    selected_model: rawModel,
                  });
                }
              }
            }
            emitPull('done', { ok: true, model: rawModel, ...(validatedModelsDir ? { models_dir: validatedModelsDir } : {}), ...(updatedChat ? { updated_chat: updatedChat } : {}) });
            runtime.emitGlobalEvent('local_engine_ready', { provider: 'ollama', url: config.ollamaUrl, model: rawModel });
          }
        } catch (err) {
          if (!clientClosed) {
            emitPull('error', {
              ok: false,
              error_code: 'ollama_pull_failed',
              error: err?.message || 'Ollama pull connection failed.',
            });
          }
        } finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      // ---- Part 3: Non-Intrusive Signed Update Checker (Ed25519 + SHA-256, Zero Telemetry) ----
      const effectiveCurrentVersion = resolveEffectiveAppVersion(
        config.version,
        overrides.desktopBinaryVersion ?? process.env.GOBLIN_DESKTOP_BINARY_VERSION,
      );
      if ((method === 'GET' || method === 'POST') && pathname === '/api/updates/check') {
        const body = method === 'POST' ? await readJsonBody(req).catch(() => ({})) : {};
        const silent = url.searchParams.get('silent') === '1' || Boolean(body?.silent);
        const curSettings = db.getSettings();
        if (silent && curSettings.check_updates === false) {
          return sendJson(res, 200, {
            ok: true,
            checked: false,
            disabled: true,
            update_available: false,
            current_version: effectiveCurrentVersion,
          });
        }
        const checkRes = await checkForSignedUpdate({
          manifestUrl: config.updateManifestUrl,
          publicKeyPem: config.updatePublicKeyPem,
          currentVersion: effectiveCurrentVersion,
          desktopBinaryVersion: overrides.desktopBinaryVersion ?? process.env.GOBLIN_DESKTOP_BINARY_VERSION,
          platformKey: overrides.updatePlatformKey || null,
          silent,
          fetchImpl: overrides.updateFetchImpl || globalThis.fetch,
        });
        const status = checkRes.ok
          ? 200
          : checkRes.error_code === 'signature_invalid' ||
              checkRes.error_code === 'insecure_redirect_blocked'
            ? 422
            : 502;
        return sendJson(res, status, checkRes);
      }

      if (method === 'POST' && pathname === '/api/updates/download') {
        const dlRes = await downloadAndVerifySignedUpdate({
          manifestUrl: config.updateManifestUrl,
          publicKeyPem: config.updatePublicKeyPem,
          currentVersion: effectiveCurrentVersion,
          desktopBinaryVersion: overrides.desktopBinaryVersion ?? process.env.GOBLIN_DESKTOP_BINARY_VERSION,
          profileDir: config.profileDir,
          platformKey: overrides.updatePlatformKey || null,
          fetchImpl: overrides.updateFetchImpl || globalThis.fetch,
        });
        const status = dlRes.ok
          ? 200
          : dlRes.error_code === 'signature_invalid' ||
              dlRes.error_code === 'downgrade_blocked' ||
              dlRes.error_code === 'sha256_mismatch' ||
              dlRes.error_code === 'sha3_512_mismatch' ||
              dlRes.error_code === 'size_mismatch' ||
              dlRes.error_code === 'insecure_redirect_blocked'
            ? 422
            : 502;
        return sendJson(res, status, dlRes);
      }

      if (method === 'POST' && pathname === '/api/updates/reveal') {
        const body = await readJsonBody(req).catch(() => ({}));
        const revRes = revealVerifiedUpdatePackage({
          profileDir: config.profileDir,
          filename: body?.filename,
          dryRun: Boolean(body?.dry_run || overrides.updateRevealDryRun),
          openInstaller: Boolean(body?.open_installer),
        });
        return sendJson(res, revRes.ok ? 200 : 400, revRes);
      }

      if (method === 'POST' && pathname === '/api/updates/apply') {
        const body = await readJsonBody(req).catch(() => ({}));
        const dryRun = Boolean(body?.dry_run || overrides.updateRevealDryRun);
        const appRes = process.platform === 'win32'
          ? installVerifiedWindowsUpdate({ profileDir: config.profileDir, filename: body?.filename, dryRun })
          : installVerifiedMacOsUpdate({ profileDir: config.profileDir, filename: body?.filename, targetAppPath: overrides.updateTargetAppPath || null, dryRun });
        return sendJson(res, appRes.ok ? 200 : 400, appRes);
      }

      // ---- Settings & Secure Secrets (Keychain) ----
      if (method === 'GET' && pathname === '/api/settings') {
        if (!db.isActionPinEnrolled() && secretStore.hasSecret(ACTION_PIN_SECRET_KEY)) db.markActionPinEnrolled();
        return sendJson(res, 200, {
          settings: db.getSettings(),
          action_pin_configured: Boolean(db.isActionPinEnrolled() || secretStore.hasSecret(ACTION_PIN_SECRET_KEY)),
          openrouter_configured: openRouter.isConfigured(),
          vool_cloud_configured: voolCloud.isConfigured(),
          locale_preferences: overrides.localePreferencesOverride || detectOsLocalePreferences(),
          post_quantum: detectPostQuantumCapabilities(),
          secrets_status: getSecretsStatus(),
          model_storage: buildModelStorageSnapshot(),
          milestone_b_enabled: Boolean(toolExecutor),
          lab_flags: labFlags,
          cloud_pricing_reference: {
            pricing_as_of: PRICING_AS_OF_DATE,
            simulated_estimate_only: true,
            models: REFERENCE_CLOUD_RATES,
          },
          paths: {
            profile_dir: config.profileDir,
            db_path: config.dbPath,
            vault_dir: config.vaultDir,
            attachments_dir: config.attachmentsDir,
            workspace_base: config.workspaceBase,
          },
          provenance,
        });
      }
      if (method === 'PATCH' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { error: 'Settings patch must be a JSON object.' });
        }
        const nowMs = continuity ? Date.parse(continuity.nowIso()) : Date.now();
        let settings;
        try {
          settings = db.updateSettings(body, {
            source: 'settings_patch',
            nowMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
          });
        } catch (err) {
          return sendJson(res, err?.statusCode || 400, { error: err?.message || 'Invalid settings update.' });
        }
        if (!config.openRouterBaseUrlOverride && settings.openrouter_base_url) {
          openRouter.setBaseUrl(settings.openrouter_base_url);
        }
        if (!config.voolCloudBaseUrlOverride && settings.vool_cloud_base_url) {
          voolCloud.setBaseUrl(settings.vool_cloud_base_url);
        }
        if (!config.localOpenAiBaseUrlOverride && settings.local_openai_base_url) {
          localOpenAi.setBaseUrl(settings.local_openai_base_url);
        }
        if (body.local_max_concurrency !== undefined || body.cloud_max_concurrency !== undefined) {
          runtime.scheduler.pump();
        }
        runtime.emitGlobalEvent('settings_updated', { settings });
        return sendJson(res, 200, {
          settings,
          action_pin_configured: Boolean(db.isActionPinEnrolled() || secretStore.hasSecret(ACTION_PIN_SECRET_KEY)),
          openrouter_configured: openRouter.isConfigured(),
          vool_cloud_configured: voolCloud.isConfigured(),
          secrets_status: getSecretsStatus(),
          scheduler: runtime.getSchedulerSnapshot(),
        });
      }
      if (method === 'POST' && pathname === '/api/system/open-url') {
        const body = await readJsonBody(req, 16 * 1024), rawUrl = typeof body?.url === 'string' ? body.url.trim() : '';
        let parsed = null;
        if (rawUrl && rawUrl.length <= 2048 && !/[\u0000-\u001F\u007F]/.test(rawUrl)) { try { parsed = new URL(rawUrl); } catch {} }
        const host = parsed ? parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '') : '';
        const badHost = !host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || (net.isIP(host) !== 0 && isPrivateOrReservedIp(host));
        if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || Boolean(parsed.username || parsed.password) || badHost) {
          return sendJson(res, 400, { ok: false, error_code: 'invalid_external_url', error: 'Only external http(s) URLs are allowed.' });
        }
        const dryRun = Boolean(body?.dry_run === true || overrides.openUrlDryRun);
        if (!dryRun) {
          const [bin, bArgs] = process.platform === 'darwin' ? ['/usr/bin/open', [parsed.href]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', parsed.href]] : ['xdg-open', [parsed.href]];
          const child = spawn(bin, bArgs, { shell: false, detached: process.platform !== 'win32', windowsHide: true, stdio: 'ignore' });
          child.on('error', () => {}); child.unref();
        }
        return sendJson(res, 200, { ok: true, url: parsed.href, dry_run: dryRun });
      }
      if (method === 'GET' && pathname === '/api/system/text-replacements') {
        const replacements = {};
        try {
          const xml = typeof overrides.macosDefaultsXmlOverride === 'string' ? overrides.macosDefaultsXmlOverride
            : process.platform === 'darwin' ? execFileSync('/usr/bin/defaults', ['export', '-g', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }) : '';
          const arrM = xml.match(/<key>NSUserDictionaryReplacementItems<\/key>\s*<array>([\s\S]*?)<\/array>/);
          const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
          for (const dm of arrM ? arrM[1].matchAll(/<dict>([\s\S]*?)<\/dict>/g) : []) {
            if (/<key>on<\/key>\s*(?:<integer>0<\/integer>|<false\s*\/>)/.test(dm[1])) continue;
            const repM = dm[1].match(/<key>replace<\/key>\s*<string>([\s\S]*?)<\/string>/), withM = dm[1].match(/<key>with<\/key>\s*<string>([\s\S]*?)<\/string>/);
            const trig = repM ? unesc(repM[1]).trim() : '', val = withM ? unesc(withM[1]).trim() : '';
            if (trig && trig.length <= 48 && !/\s/.test(trig) && val && val.length <= 500 && Object.keys(replacements).length < 200) replacements[trig] = val;
          }
        } catch {}
        return sendJson(res, 200, { ok: true, platform: process.platform, replacements, count: Object.keys(replacements).length });
      }
      if ((method === 'POST' || method === 'DELETE') && pathname === '/api/security/action-pin') {
        const body = await readJsonBody(req).catch(() => ({}));
        const suppliedPin = String(body?.current_pin ?? body?.old_pin ?? body?.pin ?? req.headers['x-action-pin'] ?? '');
        if (method === 'DELETE' || body.clear === true || body.action === 'clear') {
          const pinGate = evaluateActionPinGate({
            suppliedPin,
            requirePinWhenUnenrolled: false,
            invalidCode: 'invalid_action_pin',
            invalidMessage: 'Current 4–6 digit Action PIN is required to change or clear the PIN.',
          });
          if (!pinGate.ok) return sendJson(res, pinGate.status, pinGate.payload);
          secretStore.deleteSecret(ACTION_PIN_SECRET_KEY);
          db.clearActionPinEnrolledAfterVerifiedDelete();
          db.resetActionPinFailures();
          return sendJson(res, 200, { ok: true, action_pin_configured: false });
        }
        const changeGate = evaluateActionPinGate({
          suppliedPin: String(body.current_pin ?? body.old_pin ?? req.headers['x-action-pin'] ?? ''),
          requirePinWhenUnenrolled: false,
          invalidCode: 'invalid_action_pin',
          invalidMessage: 'Current 4–6 digit Action PIN is required to change or clear the PIN.',
        });
        if (!changeGate.ok) return sendJson(res, changeGate.status, changeGate.payload);
        const nextPin = String(body.new_pin ?? body.pin ?? '').trim();
        if (!isValidActionPin(nextPin)) return sendJson(res, 400, { ok: false, error_code: 'invalid_action_pin_format', error: 'Action PIN must be 4 to 6 numeric digits (0-9).' });
        secretStore.setSecret(ACTION_PIN_SECRET_KEY, hashActionPin(nextPin));
        db.markActionPinEnrolled();
        db.resetActionPinFailures();
        return sendJson(res, 200, { ok: true, action_pin_configured: true });
      }
      const requirePinForExistingExtSecret = (key, body) => {
        if (!parseExtensionSecretKey(key)) return null;
        const pubExists = Boolean((db.getSettings()?.extension_public_addresses || {})[`${key}:pub`]);
        const secretExists = secretStore.hasSecret(key);
        const storeFailed = Boolean(secretStore.hasStoreReadFailure?.());
        const walletNamed = /(?:PRIVATE_KEY|SECRET_KEY|SEED|MNEMONIC|WALLET)/i.test(key);
        if (!secretExists && !pubExists && !(storeFailed && (db.isActionPinEnrolled() || walletNamed))) return null;
        if (!secretExists && (pubExists || storeFailed)) {
          return { status: 503, payload: { ok: false, error_code: 'credential_store_locked_or_unavailable', error: 'OS credential store is locked or unavailable while an extension secret or burner wallet is registered. Unlock your OS Keychain / Credential Manager and retry.' } };
        }
        const isWalletKey = Boolean(pubExists || walletNamed);
        const supplied = String(body?.action_pin || req.headers['x-goblin-action-pin'] || req.headers['x-action-pin'] || '').trim();
        const pinGate = evaluateActionPinGate({
          suppliedPin: supplied,
          allowInlineEnroll: isWalletKey,
          setActionPinFlag: body?.set_action_pin === true,
          requirePinWhenUnenrolled: isWalletKey,
          unconfiguredCode: 'action_pin_not_configured',
          unconfiguredMessage: 'Set an Action PIN first before overwriting or deleting an existing burner wallet key.',
          invalidCode: 'invalid_action_pin',
          invalidMessage: 'Valid Action PIN is required to overwrite or delete an existing extension secret or burner wallet.',
        });
        return pinGate.ok ? null : { status: pinGate.status, payload: pinGate.payload };
      };
      if (method === 'POST' && pathname === '/api/secrets/refresh') {
        await readJsonBody(req).catch(() => ({}));
        secretStore.refreshCache?.();
        for (const ext of extensionManager.listExtensions()) {
          for (const envName of ext.capabilities?.required_secrets || []) {
            secretStore.hasSecret(`ext:${ext.id}:${envName}`);
          }
        }
        return sendJson(res, 200, {
          ok: true,
          secrets_status: getSecretsStatus(),
          extensions: extensionManager.listExtensions(),
          active_summary: extensionManager.getActiveExtensionContext().overhead,
        });
      }
      if (method === 'POST' && pathname === '/api/secrets/verify') {
        const body = await readJsonBody(req).catch(() => ({}));
        const key = String(body.key || '').trim();
        const providedVal = typeof body.value === 'string' ? body.value.trim() : '';
        const isInternalProtectedKey =
          key === ACTION_PIN_SECRET_KEY ||
          key === 'vool_cloud_token_backup_ring' ||
          key === 'ext:vool-spark-backup:PREV_SPARK_TOKEN';
        if (!isAllowedSecretKey(key) || isInternalProtectedKey) {
          return sendJson(res, 400, { ok: false, error: `Unsupported secret key: ${key}` });
        }
        const valToTest = providedVal || (body.use_saved ? secretStore.getSecret(key) || '' : '');
        if (!valToTest) {
          return sendJson(res, 400, { ok: false, error: 'Paste a key (or save one first) before testing.' });
        }
        const checkRes = await verifySingleProviderSecret(key, valToTest);
        return sendJson(res, 200, { ok: true, key, used_saved: !providedVal && Boolean(body.use_saved), ...checkRes });
      }
      if (method === 'POST' && pathname === '/api/secrets') {
        const body = await readJsonBody(req);
        const key = String(body.key || '').trim();
        const value = String(body.value || '').trim();
        const isInternalProtectedKey =
          key === ACTION_PIN_SECRET_KEY ||
          key === 'vool_cloud_token_backup_ring' ||
          key === 'ext:vool-spark-backup:PREV_SPARK_TOKEN';
        if (!isAllowedSecretKey(key) || isInternalProtectedKey) {
          return sendJson(res, 400, { error: `Unsupported secret key: ${key}` });
        }
        const pinErr = requirePinForExistingExtSecret(key, body);
        if (pinErr) return sendJson(res, pinErr.status, pinErr.payload);
        const saved = secretStore.setSecret(key, value);
        if (key === 'openrouter_api_key') { openRouter.modelsCache = null; openRouter.modelsCacheAt = 0; }
        if (key === 'vool_cloud_token') { voolCloud.modelsCache = null; voolCloud.modelsCacheAt = 0; }
        if (value) {
          await syncIntegrationsAfterSecretSave(key, { rawValue: value });
        }
        const parsedExt = parseExtensionSecretKey(key);
        if (parsedExt) {
          runtime.emitGlobalEvent('extensions_updated', { action: 'secret_updated', extension_id: parsedExt.extensionId });
        }
        return sendJson(res, 200, { ...saved, secrets_status: getSecretsStatus(), settings: db.getSettings() });
      }
      const secretDelMatch = pathname.match(/^\/api\/secrets\/([^/]+)$/);
      if (secretDelMatch && method === 'DELETE') {
        const key = decodeURIComponent(secretDelMatch[1]);
        const isInternalProtectedKey =
          key === ACTION_PIN_SECRET_KEY ||
          key === 'vool_cloud_token_backup_ring' ||
          key === 'ext:vool-spark-backup:PREV_SPARK_TOKEN';
        if (!isAllowedSecretKey(key) || isInternalProtectedKey) {
          return sendJson(res, 400, { error: `Unsupported secret key: ${key}` });
        }
        const delBody = await readJsonBody(req).catch(() => ({})), pinErr = requirePinForExistingExtSecret(key, delBody);
        if (pinErr) return sendJson(res, pinErr.status, pinErr.payload);
        const resDel = secretStore.deleteSecret(key);
        if (key === 'openrouter_api_key') { openRouter.modelsCache = null; openRouter.modelsCacheAt = 0; }
        if (key === 'vool_cloud_token') { voolCloud.modelsCache = null; voolCloud.modelsCacheAt = 0; }
        const searchKeyAdapterMap = { exa_api_key: 'exa', brave_search_api_key: 'brave', tavily_api_key: 'tavily' };
        if (searchKeyAdapterMap[key] && db.getSettings().web_search_adapter === searchKeyAdapterMap[key]) {
          const fallbackAdapter = secretStore.hasSecret('exa_api_key') ? 'exa' : secretStore.hasSecret('tavily_api_key') ? 'tavily' : secretStore.hasSecret('brave_search_api_key') ? 'brave' : 'public_default';
          const updatedSettings = db.updateSettings({ web_search_adapter: fallbackAdapter });
          runtime.emitGlobalEvent('settings_updated', { settings: updatedSettings });
        }
        const parsedExt = parseExtensionSecretKey(key);
        if (parsedExt) {
          const curPubs = db.getSettings().extension_public_addresses || {};
          if (curPubs[`${key}:pub`]) {
            const nextPubs = { ...curPubs };
            delete nextPubs[`${key}:pub`];
            db.updateSettings({ extension_public_addresses: nextPubs });
          }
          runtime.emitGlobalEvent('extensions_updated', { action: 'secret_deleted', extension_id: parsedExt.extensionId });
        }
        return sendJson(res, 200, { ...resDel, secrets_status: getSecretsStatus() });
      }

      // ---- VOOL Spark Endpoints (STRICTLY user-triggered; 0 cold-boot WAN packets!) ----
      if (pathname.startsWith('/api/vool-cloud/')) {
        const vcOrigin = String(voolCloud.baseUrl || 'https://cloud.vool.dev/v1').replace(/\/v1\/?$/, '');
        const vcFetch = overrides.voolCloudFetchImpl || globalThis.fetch;
        const saveClaimedSparkToken = (newTok) => {
          if (typeof newTok !== 'string' || !newTok.startsWith('vool_cp_')) return;
          const prevTok = secretStore.getSecret('vool_cloud_token');
          if (prevTok && prevTok !== newTok) {
            try {
              const rawRing = secretStore.getSecret('vool_cloud_token_backup_ring');
              const parsedRing = rawRing ? JSON.parse(rawRing) : [];
              const ring = Array.isArray(parsedRing) ? parsedRing.filter((e) => e && typeof e.token === 'string' && e.token !== prevTok && e.token !== newTok) : [];
              ring.unshift({ token: prevTok, saved_at: nowIso() });
              secretStore.setSecret('vool_cloud_token_backup_ring', JSON.stringify(ring.slice(0, 8)));
            } catch {}
            if (!prevTok.startsWith('vool_cp_s1')) {
              try { secretStore.setSecret('ext:vool-spark-backup:PREV_SPARK_TOKEN', prevTok); } catch {}
            }
          }
          secretStore.setSecret('vool_cloud_token', newTok);
          voolCloud.modelsCache = null; voolCloud.modelsCacheAt = 0; clearPendingIntents();
        };
        const fetchLiveSanitizedPass = async (tok) => {
          if (!tok) return null;
          const r = await vcFetch(`${vcOrigin}/v1/pass/status`, { method: 'GET', headers: { Authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(6000) });
          if (!r.ok) return null;
          const j = await r.json().catch(() => ({}));
          return sanitizePassStatus(j?.pass);
        };
        const findBlindKeychainWallets = () => {
          const pubs = db.getSettings().extension_public_addresses || {};
          const out = [];
          for (const g of secretStore.listConfiguredExtensionSecrets()) {
            for (const envName of g.envNames || []) {
              const sk = `ext:${g.extensionId}:${envName}`;
              const pub = pubs[`${sk}:pub`] || null;
              if (pub || /(?:SOLANA_PRIVATE_KEY|BASE_PRIVATE_KEY|WALLET_PRIVATE_KEY)/i.test(envName)) {
                out.push({ secret_key: sk, extension_id: g.extensionId, env_name: envName, chain: /BASE|EVM/i.test(envName) ? 'base' : 'solana', public_address: pub });
              }
            }
          }
          return out;
        };
        const vcCtx = {
          method, pathname, req, res, db, config, overrides, secretStore, voolCloud,
          vcOrigin, vcFetch, actionPinSecretKey: ACTION_PIN_SECRET_KEY,
          readJsonBody, sendJson, getSecretsStatus,
          getOrCreateBuyerSessionId, readPendingIntentsMap, writePendingIntent, clearPendingIntents, getLatestPendingIntent,
          saveClaimedSparkToken, fetchLiveSanitizedPass, findBlindKeychainWallets,
          getActiveCloudPairing: () => activeCloudPairing,
          setActiveCloudPairing: (next) => { activeCloudPairing = next; },
          requirePinForExistingExtSecret, evaluateActionPinGate, generateBlindBurnerWallet,
          verifyActionPin, isValidActionPin, hashActionPin, encodeBase58, decodeBase58,
        };
        if ((await handleVoolCloudAuthRoutes(vcCtx)) !== false || res.writableEnded) return;
        if ((await handleVoolCloudCheckoutRoutes(vcCtx)) !== false || res.writableEnded) return;
        if ((await handleVoolCloudGiftRoutes(vcCtx)) !== false || res.writableEnded) return;
      }

      // ---- Privacy-Scrubbed Private Bug Reporter (Team-Only Triage) ----
      const scrubTextForBugReport = (rawInput) => {
        let out = secretStore.redactText(String(rawInput ?? ''));
        out = out
          .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[REDACTED_PEM_KEY]')
          .replace(/\bsk-or-(?:v1-)?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_OPENROUTER_KEY]')
          .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]')
          .replace(/\bBSA[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_BRAVE_KEY]')
          .replace(/\btvly-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TAVILY_KEY]')
          .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[REDACTED_GITHUB_TOKEN]')
          .replace(/\b\d{7,12}:[A-Za-z0-9_-]{24,}\b/g, '[REDACTED_TELEGRAM_TOKEN]')
          .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
          .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer [REDACTED_TOKEN]')
          .replace(/\bvool_c[ps]_[A-Za-z0-9]{16,}\b/g, '[REDACTED_CLOUD_PASS]').replace(/\bVOOL-GIFT-[A-Za-z0-9-]{20,45}\b/gi, '[REDACTED_GIFT_CODE]');
        const home = os.homedir();
        if (home && home.length > 2) out = out.split(home).join('~');
        try {
          const uname = os.userInfo()?.username || '';
          if (uname.length >= 3 && !/^(?:root|user|admin|test)$/i.test(uname)) {
            out = out.replace(new RegExp(uname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<USER>');
          }
        } catch {}
        try {
          const hname = os.hostname() || '';
          if (hname.length >= 4 && !/^localhost$/i.test(hname)) {
            out = out.replace(new RegExp(hname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<HOST>');
          }
        } catch {}
        out = out
          .replace(/\/Users\/[^/\s"'`)\]:]+/g, '/Users/<USER>')
          .replace(/\/home\/[^/\s"'`)\]:]+/g, '/home/<USER>')
          .replace(/[A-Za-z]:\\Users\\[^\\\s"'`)\]:]+/g, 'C:\\Users\\<USER>')
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
          .replace(/(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, '[REDACTED_PHONE]')
          .replace(/\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]');
        const GENERIC_WORDS = new Set(['dark', 'light', 'auto', 'fast', 'true', 'false', 'english', 'brief', 'short', 'concise', 'ollama', 'openrouter', 'standard', 'yolo']);
        const personalTokens = new Set();
        for (const entry of memory.listActive(config.ownerId) || []) {
          const k = String(entry.key || '').toLowerCase();
          const v = String(entry.value || '').trim();
          if (v.length >= 4 && !GENERIC_WORDS.has(v.toLowerCase())) personalTokens.add(v);
          if (/(?:name|surname|owner|person|user|author|founder|email|company|address|city|phone|handle)/.test(k)) {
            for (const tok of v.split(/[\s,;/|()]+/)) {
              const cleanTok = tok.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
              if (cleanTok.length >= 3 && !GENERIC_WORDS.has(cleanTok.toLowerCase())) personalTokens.add(cleanTok);
            }
          }
        }
        for (const tok of Array.from(personalTokens).sort((a, b) => b.length - a.length)) {
          const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = /^\w+$/.test(tok) ? new RegExp(`\\b${esc}\\b`, 'gi') : new RegExp(esc, 'gi');
          out = out.replace(re, '[REDACTED_PERSONAL]');
        }
        return out;
      };
      if (method === 'POST' && pathname === '/api/support/prepare-bug-report') {
        const body = await readJsonBody(req).catch(() => ({}));
        const scope = ['selected_turn', 'all_chat', 'metadata_only'].includes(body.scope) ? body.scope : 'selected_turn';
        const chatId = typeof body.chat_id === 'string' ? body.chat_id.trim() : '';
        const reqTurnId = typeof body.turn_id === 'string' ? body.turn_id.trim() : '';
        const userTitle = scrubTextForBugReport(String(body.title || '').trim()).slice(0, 140);
        const userNotes = scrubTextForBugReport(String(body.description || '').trim()).slice(0, 3000);
        const curSettings = db.getSettings();
        const chat = chatId ? db.getChat(chatId) : null;
        const turns = chat ? db.listTurns(chat.id) : [];
        const lines = [
          `# VOOL Private Bug Report${userTitle ? `: ${userTitle}` : ''}`,
          '',
          '> Visibility: **PRIVATE TEAM TRIAGE ONLY** (personal names, local paths, emails, and API keys auto-scrubbed locally before review).',
          '',
          '## 1. What Happened',
          userNotes || '_(Describe what went wrong or felt confusing before submitting)_',
          '',
          '## 2. Runtime & Environment',
          `- VOOL Version: \`${provenance.version}\` (\`${String(provenance.git_commit || '').slice(0, 10)}\`)`,
          `- Platform: \`${process.platform}-${process.arch}\` · RAM: \`${Math.round(os.totalmem() / 1024 ** 3)} GB\``,
          `- Active Provider / Model: \`${chat?.provider || curSettings.default_provider || 'ollama'}\` / \`${chat?.selected_model || curSettings.default_model || 'none'}\``,
          `- Permissions / Think Mode: \`${curSettings.default_permission_mode || 'standard'}\` / \`${curSettings.think_mode || 'auto'}\``,
          `- Report Scope: \`${scope}\``,
        ];
        if (scope !== 'metadata_only' && chat && turns.length > 0) {
          const pickedTurns =
            scope === 'selected_turn'
              ? [turns.find((t) => t.id === reqTurnId) || turns[turns.length - 1]].filter(Boolean)
              : turns.slice(-12);
          lines.push('', `## 3. Sanitized ${scope === 'selected_turn' ? 'Selected Message' : 'Chat Context'} (${pickedTurns.length} turn${pickedTurns.length === 1 ? '' : 's'})`);
          for (const t of pickedTurns) {
            const tCalls = (db.listToolCallsForTurn(t.id) || []).map(
              (c) => `${c.tool_name}:${c.status}${c.error_code ? `(${c.error_code})` : ''}`,
            );
            lines.push(
              `### Turn #${t.seq ?? '?'} · status=\`${t.status}\` · model=\`${t.resolved_model || t.requested_model || 'none'}\``,
              ...(tCalls.length > 0 ? [`- Tool calls: \`${tCalls.join(', ')}\``] : []),
              ...(t.error_message ? [`- Runtime error: \`${scrubTextForBugReport(t.error_message).slice(0, 400)}\``] : []),
              `- User: ${scrubTextForBugReport(t.user_text || '').slice(0, 900) || '_(empty)_'}`,
              `- Assistant: ${scrubTextForBugReport(t.assistant_text || '').slice(0, 1400) || '_(empty)_'}`,
              '',
            );
          }
        } else {
          lines.push('', '## 3. Chat Context', '_(No chat messages included — metadata-only report)_');
        }
        const reportMarkdown = lines.join('\n').slice(0, 18_000);
        return sendJson(res, 200, {
          ok: true,
          scope,
          visibility: 'private_team_only',
          report_markdown: reportMarkdown,
        });
      }
      if (method === 'POST' && pathname === '/api/support/submit-bug-report') {
        const body = await readJsonBody(req).catch(() => ({}));
        const cleanTitle = scrubTextForBugReport(String(body.title || 'VOOL Bug Report').trim()).slice(0, 140) || 'VOOL Bug Report';
        const cleanBody = scrubTextForBugReport(String(body.report_markdown || '').trim()).slice(0, 20_000);
        if (cleanBody.length < 20) {
          return sendJson(res, 400, { ok: false, error: 'Bug report content is empty — describe the issue first.' });
        }
        const reportId = `bug_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
        const reportsDir = path.join(config.profileDir, 'bug-reports');
        fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
        const localFile = path.join(reportsDir, `${reportId}.md`);
        fs.writeFileSync(localFile, cleanBody + '\n', { encoding: 'utf8', mode: 0o600 });
        const ingestUrl = String(
          overrides.bugReportIngestUrl ?? process.env.VOOL_BUG_REPORT_INGEST_URL ?? 'https://vool.dev/api/v1/bug-reports',
        ).trim();
        const ingestFetch = overrides.bugReportFetchImpl || (isTestEphemeral ? null : fetch);
        let deliveredRemote = false;
        let remoteTicketId = null;
        if (ingestUrl && ingestFetch) {
          try {
            const r = await ingestFetch(ingestUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'User-Agent': `VOOL/${provenance.version}` },
              body: JSON.stringify({
                report_id: reportId,
                version: provenance.version,
                visibility: 'private_team_only',
                title: cleanTitle,
                report_markdown: cleanBody,
              }),
              signal: AbortSignal.timeout(4500),
            });
            if (r?.ok) {
              deliveredRemote = true;
              const j = await r.json().catch(() => ({}));
              remoteTicketId = j?.ticket_id || reportId;
            }
          } catch {
            deliveredRemote = false;
          }
        }
        const advParams = new URLSearchParams({
          title: `[Private Bug] ${cleanTitle}`.slice(0, 120),
          body: cleanBody.slice(0, 6500),
        });
        const privateGithubAdvisoryUrl = `https://github.com/Parad0x-Labs/vool/security/advisories/new?${advParams.toString()}`;
        return sendJson(res, 200, {
          ok: true,
          report_id: remoteTicketId || reportId,
          visibility: 'private_team_only',
          delivered_remote: deliveredRemote,
          saved_filename: path.basename(localFile),
          sanitized_markdown: cleanBody,
          private_github_advisory_url: privateGithubAdvisoryUrl,
        });
      }
      if (pathname === '/api/memory') {
        if (method === 'GET') {
          return sendJson(res, 200, {
            entries: memory.listActive(config.ownerId),
            note: 'Explicit owner-stated preferences only. Separate from chat history.',
          });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const resMem = memory.rememberExplicitByOwner({
            ownerId: config.ownerId,
            key: body.key,
            value: body.value,
          });
          if (!resMem.ok) return sendJson(res, 400, { error: resMem.error });
          return sendJson(res, 201, { ...resMem, entries: memory.listActive(config.ownerId) });
        }
        if (method === 'DELETE') {
          const resForget = memory.forget({ ownerId: config.ownerId, forgetAll: true });
          return sendJson(res, 200, { ...resForget, entries: memory.listActive(config.ownerId) });
        }
      }
      const memKeyMatch = pathname.match(/^\/api\/memory\/([^/]+)$/);
      if (memKeyMatch && method === 'DELETE') {
        const key = decodeURIComponent(memKeyMatch[1]);
        const resForget = continuity
          ? continuity.forgetMemoryAndDependents({ ownerId: config.ownerId, key })
          : memory.forget({ ownerId: config.ownerId, key });
        return sendJson(res, 200, { ...resForget, entries: memory.listActive(config.ownerId) });
      }
      if (method === 'GET' && pathname === '/api/self-awareness') {
        if (!labFlags.selfAwareness) {
          return sendJson(res, 404, { error: 'Self-Awareness lab flag is disabled.' });
        }
        const chatId = url.searchParams.get('chat_id');
        const chat = chatId ? db.getChat(chatId) : null;
        const settings = db.getSettings();
        const workspaceGrant =
          chat && chat.workspace_root
            ? authority.getActiveWorkspaceGrant({
                ownerId: config.ownerId,
                chatId: chat.id,
                workspaceRoot: chat.workspace_root,
              })
            : null;
        const continuitySummary = continuity
          ? continuity.getProfileOverview({ ownerId: config.ownerId, settings }).scaling_guarantees
          : null;
        const modelInfo =
          chat && chat.selected_model
            ? await runtime.findModelInfo(chat.selected_model, chat.provider || settings.default_provider || 'ollama')
            : null;
        const extCtxForSelf = extensionManager.getActiveExtensionContext();
        const toolsEnabledForSelf = chat ? chat.tools_enabled !== false : settings.default_tools_enabled !== false;
        const webAllowedForSelf = Boolean(
          (chat ? chat.web_enabled !== false : true) && settings.web_access_enabled !== false,
        );
        const contActiveForSelf = Boolean(
          continuity && continuity.getPolicies(settings).memory_policy !== 'off',
        );
        const hasAttachmentsForSelf = chat ? db.listAttachmentsForChat(chat.id).length > 0 : false;
        const nativeSelfSchemas = toolsEnabledForSelf
          ? buildCompactToolSchemas({
              webEnabled: webAllowedForSelf,
              continuityEnabled: contActiveForSelf,
              selfAwarenessEnabled: Boolean(labFlags?.selfAwareness),
              appearanceToolEnabled: Boolean(labFlags?.appearanceTool),
              attachmentsEnabled: hasAttachmentsForSelf,
            })
          : [];
        const activeSelfSchemas =
          toolsEnabledForSelf && extCtxForSelf.hasEnabledExtensions
            ? [...nativeSelfSchemas, ...extCtxForSelf.schemas]
            : nativeSelfSchemas;
        return sendJson(res, 200, {
          ok: true,
          self: buildSelfAwarenessSnapshot({
            config,
            selfContext: {
              chat,
              settings,
              modelInfo,
              workspaceGrant,
              activeSchemas: activeSelfSchemas,
              labFlags,
              continuitySummary,
              extensionsSummary: {
                registered_count: extensionManager.listExtensions().length,
                ...extCtxForSelf.overhead,
              },
            },
          }),
        });
      }
      const finalizeRevokedExtensionPlans = (revokedResult, reason) => {
        if (!revokedResult || !Array.isArray(revokedResult.revoked_plans) || revokedResult.revoked_plans.length === 0) {
          return;
        }
        const seen = new Set();
        for (const p of revokedResult.revoked_plans) {
          const key = `${p.chat_id}:${p.turn_id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          runtime.finalizeWaitingTurnsCancelled(p.chat_id, reason, p.turn_id);
        }
      };
      if (pathname === '/api/rules') {
        if (method === 'GET') {
          const rules = normalizeGlobalRules(db.getSettings().global_rules);
          return sendJson(res, 200, { ok: true, rules });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const text = String(body.text || '').replace(/\s+/g, ' ').trim();
          if (!text) return sendJson(res, 400, { error: 'Rule text cannot be empty.' });
          if (text.length > 400) return sendJson(res, 400, { error: 'Rule text must be 400 characters or fewer.' });
          const existing = normalizeGlobalRules(db.getSettings().global_rules);
          const next = normalizeGlobalRules([
            ...existing,
            { id: newId('rule'), text, enabled: body.enabled !== false, created_at: nowIso() },
          ]);
          if (next.length === existing.length) {
            return sendJson(res, 400, { error: 'Rule already exists or contains a blocked secret pattern.' });
          }
          const updatedSettings = db.updateSettings({ global_rules: next });
          return sendJson(res, 201, { ok: true, rules: normalizeGlobalRules(updatedSettings.global_rules) });
        }
      }
      const ruleItemMatch = pathname.match(/^\/api\/rules\/([^/]+)$/);
      if (ruleItemMatch) {
        const ruleId = decodeURIComponent(ruleItemMatch[1]);
        const existing = normalizeGlobalRules(db.getSettings().global_rules);
        const idx = existing.findIndex((r) => r.id === ruleId);
        if (idx === -1) return sendJson(res, 404, { error: 'Rule not found.' });
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = existing.slice();
          updated[idx] = {
            ...updated[idx],
            ...(body.text !== undefined ? { text: String(body.text).replace(/\s+/g, ' ').trim() } : {}),
            ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
          };
          const normalized = normalizeGlobalRules(updated);
          const savedSettings = db.updateSettings({ global_rules: normalized });
          return sendJson(res, 200, { ok: true, rules: normalizeGlobalRules(savedSettings.global_rules) });
        }
        if (method === 'DELETE') {
          const filtered = existing.filter((r) => r.id !== ruleId);
          const savedSettings = db.updateSettings({ global_rules: filtered });
          return sendJson(res, 200, { ok: true, rules: normalizeGlobalRules(savedSettings.global_rules) });
        }
      }
      const getManagedSkillsDir = () => {
        const dir = path.join(config.profileDir, 'skills');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return fs.existsSync(dir) ? fs.realpathSync.native(dir) : dir;
      };
      if (pathname === '/api/extensions/skills-folder' && method === 'GET') {
        const skillsDir = getManagedSkillsDir();
        const registered = extensionManager.listExtensions();
        const registeredPaths = new Set(
          registered
            .filter((e) => e.kind === 'skill' && e.source_config?.path)
            .map((e) => {
              try {
                return fs.realpathSync.native(e.source_config.path);
              } catch {
                return path.resolve(e.source_config.path);
              }
            }),
        );
        const registeredIds = new Set(registered.map((e) => e.id));
        const discovered = [];
        try {
          for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
            const fullDir = path.join(skillsDir, ent.name);
            const skillMd = path.join(fullDir, 'SKILL.md');
            if (!fs.existsSync(skillMd)) continue;
            let canonicalDir = fullDir;
            try {
              canonicalDir = fs.realpathSync.native(fullDir);
            } catch {
            }
            let rawText = '';
            try {
              rawText = fs.readFileSync(skillMd, 'utf8').slice(0, 4096);
            } catch {
              rawText = '';
            }
            const nameMatch = rawText.match(/^\s*name\s*:\s*(.+)$/m);
            const descMatch = rawText.match(/^\s*description\s*:\s*(.+)$/m);
            const suggestedId = ent.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 40) || 'skill-item';
            discovered.push({
              folder_name: ent.name,
              suggested_id: suggestedId,
              display_name: nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, '') : ent.name,
              description: descMatch ? descMatch[1].trim().replace(/^["']|["']$/g, '') : '',
              path: canonicalDir,
              already_registered: registeredPaths.has(canonicalDir) || registeredIds.has(suggestedId),
            });
          }
        } catch {
          // ignore unreadable dir
        }
        return sendJson(res, 200, { ok: true, skills_dir: skillsDir, discovered });
      }

      if (pathname === '/api/extensions/skills-create' && method === 'POST') {
        try {
          const body = await readJsonBody(req, 512 * 1024, { requireJsonContentType: true });
          let existingExt = null;
          try { if (body?.id) existingExt = extensionManager.listExtensions().find((e) => e.id === normalizeExtensionId(body.id)) || null; } catch {}
          if (existingExt && body.overwrite !== false) {
            const pubs = db.getSettings()?.extension_public_addresses || {};
            const hasWalletPub = Object.keys(pubs).some((k) => k.startsWith(`ext:${existingExt.id}:`));
            const reqSecs = Array.isArray(existingExt.capabilities?.required_secrets) ? existingExt.capabilities.required_secrets : [];
            const hasWalletReq = reqSecs.some((s) => /(?:PRIVATE_KEY|SECRET_KEY|SEED|MNEMONIC|WALLET)/i.test(String(s)));
            const hasConfSec = reqSecs.some((s) => secretStore.hasSecret(`ext:${existingExt.id}:${s}`));
            const hasPinEp = Array.isArray(existingExt.capabilities?.pin_entrypoints) && existingExt.capabilities.pin_entrypoints.length > 0;
            const strictWalletOrPin = hasPinEp || hasWalletPub || hasWalletReq;
            if (strictWalletOrPin || (hasConfSec && (db.isActionPinEnrolled() || secretStore.hasSecret(ACTION_PIN_SECRET_KEY)))) {
              const supplied = String(body?.action_pin || req.headers['x-goblin-action-pin'] || req.headers['x-action-pin'] || '').trim();
              const pinGate = evaluateActionPinGate({
                suppliedPin: supplied, allowInlineEnroll: strictWalletOrPin, setActionPinFlag: body?.set_action_pin === true,
                requirePinWhenUnenrolled: strictWalletOrPin, unconfiguredCode: 'action_pin_not_configured',
                unconfiguredMessage: 'Set a 4–6 digit Action PIN before overwriting a PIN-gated or wallet-bearing skill.',
                invalidCode: 'invalid_action_pin', invalidMessage: 'Valid 4–6 digit Action PIN is required to overwrite a PIN-gated or wallet-bearing skill.',
              });
              if (!pinGate.ok) return sendJson(res, pinGate.status, pinGate.payload);
            }
          }
          const skillsDir = getManagedSkillsDir();
          const saved = await extensionManager.upsertManagedSkill({
            skillsDir,
            id: body.id,
            display_name: body.display_name,
            version: body.version,
            description: body.description,
            instructions: body.instructions,
            domain: body.domain,
            replaces: body.replaces,
            files: body.files,
            delete_files: body.delete_files,
            network: body.network,
            apple_events: body.apple_events,
            write_entrypoints: body.write_entrypoints,
            pin_entrypoints: body.pin_entrypoints,
            required_secrets: body.required_secrets,
            enable: body.enable === true,
            disable_conflicting: body.disable_conflicting !== false,
            allow_overwrite: body.overwrite !== false,
          });
          runtime.emitGlobalEvent('extensions_updated', {
            action: saved.mode === 'update' ? 'updated' : 'created',
            extension_id: saved.extension?.id || null,
            disabled_conflicting_skills: saved.disabled_conflicting_skills || [],
          });
          return sendJson(res, saved.mode === 'update' ? 200 : 201, {
            ok: true,
            mode: saved.mode,
            extension: saved.extension,
            skill_dir: saved.skill_dir,
            skills_dir: skillsDir,
            files_written: saved.files_written,
            conflicting_skills: saved.conflicting_skills,
            disabled_conflicting_skills: saved.disabled_conflicting_skills,
            active_summary: extensionManager.getActiveExtensionContext().overhead,
          });
        } catch (err) {
          if (err instanceof ExtensionError) {
            return sendJson(res, err.statusCode || err.status || 400, { error: err.message, error_code: err.code });
          }
          throw err;
        }
      }

      const extGenerateWalletMatch = pathname.match(/^\/api\/extensions\/([^/]+)\/generate-wallet$/);
      if (extGenerateWalletMatch && method === 'POST') {
        const body = await readJsonBody(req, 32 * 1024);
        let extId;
        try { extId = normalizeExtensionId(decodeURIComponent(extGenerateWalletMatch[1])); }
        catch (err) { return sendJson(res, 400, { ok: false, error_code: 'invalid_extension_id', error: err.message }); }
        const hasPendingSave = !db.getExtension(extId) && db.db.prepare("SELECT proposed_payload_json FROM operation_plans WHERE action = 'skill_save' AND status = 'pending'").all().some((r) => { try { return JSON.parse(r.proposed_payload_json)?.id === extId; } catch { return false; } });
        if (!db.getExtension(extId) && !hasPendingSave) return sendJson(res, 404, { ok: false, error_code: 'extension_not_found', error: `Extension "${extId}" not found.` });
        const envName = String(body.env_name || 'SOLANA_PRIVATE_KEY').trim().toUpperCase(), secretKey = `ext:${extId}:${envName}`;
        if (!parseExtensionSecretKey(secretKey)) return sendJson(res, 400, { ok: false, error_code: 'invalid_env_name', error: `Invalid secret env_name "${envName}".` });
        const pubAlready = Boolean((db.getSettings()?.extension_public_addresses || {})[`${secretKey}:pub`]);
        if ((secretStore.hasSecret(secretKey) || pubAlready) && body.overwrite !== true) {
          return sendJson(res, 409, { ok: false, error_code: 'secret_already_exists', error: `Secret "${envName}" already exists in Keychain for "${extId}". Pass overwrite: true to replace it.` });
        }
        const pinErr = requirePinForExistingExtSecret(secretKey, body);
        if (pinErr) return sendJson(res, pinErr.status, pinErr.payload);
        try {
          const { chain, publicAddress, secretValue } = generateBlindBurnerWallet({ chain: body.chain || 'solana' });
          secretStore.setSecret(secretKey, secretValue);
          const curPubs = db.getSettings().extension_public_addresses || {};
          db.updateSettings({ extension_public_addresses: { ...curPubs, [`${secretKey}:pub`]: publicAddress } });
          runtime.emitGlobalEvent('extensions_updated', { action: 'wallet_generated', extension_id: extId, env_name: envName, public_address: publicAddress });
          return sendJson(res, 200, { ok: true, extension_id: extId, chain, env_name: envName, public_address: publicAddress, storage: secretStore.getStorageDescription() });
        } catch (err) {
          return sendJson(res, err?.statusCode || 400, { ok: false, error_code: err?.code || 'wallet_generation_failed', error: err?.message || 'Burner wallet generation failed.' });
        }
      }

      const extResolveConflictsMatch = pathname.match(/^\/api\/extensions\/([^/]+)\/resolve-conflicts$/);
      if (extResolveConflictsMatch && method === 'POST') {
        const extId = decodeURIComponent(extResolveConflictsMatch[1]);
        await readJsonBody(req, 64 * 1024, { requireJsonContentType: true });
        try {
          const resolved = extensionManager.disableConflictingOlderSkills(extId);
          runtime.emitGlobalEvent('extensions_updated', {
            action: 'conflicts_resolved',
            extension_id: extId,
            disabled_skills: resolved.disabled_skills,
          });
          return sendJson(res, 200, {
            ok: true,
            extension: resolved.extension,
            disabled_skills: resolved.disabled_skills,
            active_summary: extensionManager.getActiveExtensionContext().overhead,
          });
        } catch (err) {
          if (err instanceof ExtensionError) {
            return sendJson(res, err.statusCode || 400, { error: err.message, error_code: err.code });
          }
          throw err;
        }
      }

      // ---- Lightweight Opt-in Extensions API (F016: Local Skills + Local Stdio MCP) ----
      if (pathname === '/api/extensions') {
        if (method === 'GET') {
          if (url.searchParams.get('refresh') === '1') secretStore.refreshCache?.();
          return sendJson(res, 200, {
            ok: true,
            extensions: extensionManager.listExtensions(),
            active_summary: extensionManager.getActiveExtensionContext().overhead,
            secrets_status: getSecretsStatus(),
          });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, 2 * 1024 * 1024, { requireJsonContentType: true });
          const created = extensionManager.registerExtension({
            id: body.id,
            kind: body.kind,
            display_name: body.display_name,
            source_config: body.source_config,
          });
          return sendJson(res, 201, {
            ok: true,
            extension: created,
            active_summary: extensionManager.getActiveExtensionContext().overhead,
          });
        }
      }

      const extDiscoverMatch = pathname.match(/^\/api\/extensions\/([^/]+)\/discover$/);
      if (extDiscoverMatch && method === 'POST') {
        const extId = decodeURIComponent(extDiscoverMatch[1]);
        secretStore.refreshCache?.();
        await readJsonBody(req, 64 * 1024, { requireJsonContentType: true });
        const discoverAbort = new AbortController();
        const onDisconnect = () => {
          if (!res.writableEnded) discoverAbort.abort();
        };
        res.on('close', onDisconnect);
        let discovered;
        try {
          discovered = await extensionManager.discoverExtension(extId, { signal: discoverAbort.signal });
        } catch (err) {
          // Failed re-discovery invalidates any pending plans for this extension immediately!
          const rev = authority.revokePendingExtensionPlans({
            extId,
            reason: 'extension_disabled_or_revoked',
          });
          finalizeRevokedExtensionPlans(rev, 'extension_disabled_or_revoked');
          throw err;
        } finally {
          res.off('close', onDisconnect);
        }
        // If re-discovery drifted manifest/tool digests, invalidate stale pending plans immediately!
        const revStale = authority.revokePendingExtensionPlans({
          extId,
          staleOnly: true,
          reason: 'extension_permission_stale',
        });
        finalizeRevokedExtensionPlans(revStale, 'extension_permission_stale');
        return sendJson(res, 200, {
          ok: true,
          extension: discovered,
          active_summary: extensionManager.getActiveExtensionContext().overhead,
          secrets_status: getSecretsStatus(),
        });
      }

      const extSkillAuthMatch = pathname.match(/^\/api\/extensions\/([^/]+)\/skill-authorization$/);
      if (extSkillAuthMatch && method === 'POST') {
        const extId = decodeURIComponent(extSkillAuthMatch[1]);
        const body = await readJsonBody(req, 64 * 1024, { requireJsonContentType: true });
        const updated = extensionManager.updateSkillRunAuthorization(extId, {
          authorized: body.authorized !== false,
          allow_network: body.allow_network,
          read_auto_allowed: body.read_auto_allowed,
          write_requires_approval: body.write_requires_approval,
        });
        return sendJson(res, 200, {
          ok: true,
          extension: updated,
          active_summary: extensionManager.getActiveExtensionContext().overhead,
        });
      }

      const extItemMatch = pathname.match(/^\/api\/extensions\/([^/]+)$/);
      if (extItemMatch) {
        const extId = decodeURIComponent(extItemMatch[1]);
        if (method === 'GET') {
          const ext = extensionManager.getExtension(extId);
          if (!ext) return sendJson(res, 404, { error: `Extension "${extId}" not found.` });
          return sendJson(res, 200, {
            ok: true,
            extension: ext,
            active_summary: extensionManager.getActiveExtensionContext().overhead,
          });
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req, 2 * 1024 * 1024, { requireJsonContentType: true });
          const updated = extensionManager.updateExtensionState(extId, {
            enabled: body.enabled,
            tool_authorizations: body.tool_authorizations,
          });
          // Revoke any pending MCP plans for disabled extension or revoked tool authorizations!
          const revokedToolNames = [];
          if (body.tool_authorizations && typeof body.tool_authorizations === 'object') {
            for (const [cName, spec] of Object.entries(body.tool_authorizations)) {
              if (spec === null || spec === false || spec?.authorized === false) {
                revokedToolNames.push(cName);
              }
            }
          }
          if (body.enabled === false || updated.enabled === false) {
            const rev = authority.revokePendingExtensionPlans({
              extId,
              reason: 'extension_disabled_or_revoked',
            });
            finalizeRevokedExtensionPlans(rev, 'extension_disabled_or_revoked');
          } else if (revokedToolNames.length > 0) {
            const rev = authority.revokePendingExtensionPlans({
              extId,
              canonicalToolNames: revokedToolNames,
              reason: 'extension_disabled_or_revoked',
            });
            finalizeRevokedExtensionPlans(rev, 'extension_disabled_or_revoked');
          }
          return sendJson(res, 200, {
            ok: true,
            extension: updated,
            active_summary: extensionManager.getActiveExtensionContext().overhead,
          });
        }
        if (method === 'DELETE') {
          const deleted = extensionManager.removeExtension(extId);
          const rev = authority.revokePendingExtensionPlans({
            extId,
            reason: 'extension_disabled_or_revoked',
          });
          finalizeRevokedExtensionPlans(rev, 'extension_disabled_or_revoked');
          return sendJson(res, 200, {
            ok: true,
            ...deleted,
            active_summary: extensionManager.getActiveExtensionContext().overhead,
          });
        }
      }

      // ---- LAB-002 O(1) Personal Continuity Profile Routes (Flag-Gated) ----
      if (pathname.startsWith('/api/continuity/')) {
        if (!continuity) {
          return sendJson(res, 404, { error: 'Continuity lab flag is disabled.' });
        }
        const settings = db.getSettings();

        if (method === 'GET' && pathname === '/api/continuity/profile') {
          return sendJson(res, 200, {
            ok: true,
            ...continuity.getProfileOverview({ ownerId: config.ownerId, settings }),
          });
        }
        if (method === 'GET' && pathname === '/api/continuity/export') {
          const overview = continuity.getProfileOverview({ ownerId: config.ownerId, settings });
          return sendJson(res, 200, {
            exported_at: continuity.nowIso(),
            schema_version: 'goblin-lab-002-o1-continuity-v1',
            owner_id: config.ownerId,
            ...overview,
          });
        }
        if (method === 'POST' && pathname === '/api/continuity/reset') {
          const resReset = continuity.resetProfile({ ownerId: config.ownerId });
          return sendJson(res, 200, {
            ...resReset,
            profile: continuity.getProfileOverview({ ownerId: config.ownerId, settings }),
          });
        }
        if (method === 'POST' && pathname === '/api/continuity/cloud-consent') {
          const body = await readJsonBody(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, { error: 'Cloud consent payload must be a JSON object.' });
          }
          const hasAction = body.action !== undefined && body.action !== null && String(body.action).trim() !== '';
          const rawAction = hasAction ? String(body.action).trim().toLowerCase() : null;
          const action =
            rawAction !== null
              ? rawAction
              : body.cloud_memory_policy === 'exclude_all'
                ? 'revoke'
                : null;
          if (action !== 'grant' && action !== 'revoke') {
            return sendJson(res, 400, {
              error: `Invalid cloud consent action: "${body.action ?? ''}". Expected "grant" or "revoke".`,
            });
          }
          if (body.indefinite !== undefined && typeof body.indefinite !== 'boolean') {
            return sendJson(res, 400, { error: 'Invalid indefinite flag: must be a boolean.' });
          }
          const nowMs = Date.parse(continuity.nowIso());
          const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();

          if (action === 'revoke') {
            if (body.cloud_memory_policy !== undefined && body.cloud_memory_policy !== 'exclude_all') {
              return sendJson(res, 400, {
                error: `Contradictory revoke request with cloud_memory_policy="${body.cloud_memory_policy}".`,
              });
            }
            const revokePatch = { cloud_memory_policy: 'exclude_all' };
            if (body.ttl_ms !== undefined) revokePatch.cloud_memory_consent_ttl_ms = body.ttl_ms;
            if (body.expires_at !== undefined) revokePatch.cloud_memory_consent_expires_at = body.expires_at;
            try {
              const nextSettings = db.updateSettings(revokePatch, {
                source: 'consent_endpoint',
                nowMs: effectiveNowMs,
                explicitIndefinite: body.indefinite === true,
              });
              return sendJson(res, 200, {
                ok: true,
                revoked: true,
                policies: continuity.getPolicies(nextSettings),
                settings: nextSettings,
              });
            } catch (err) {
              return sendJson(res, err?.statusCode || 400, { error: err?.message || 'Invalid revoke request.' });
            }
          }

          if (body.cloud_memory_policy !== undefined && body.cloud_memory_policy !== 'ordinary_only') {
            return sendJson(res, 400, {
              error: `Invalid cloud_memory_policy for grant: "${body.cloud_memory_policy}". Only "ordinary_only" may be granted.`,
            });
          }
          const grantPatch = { cloud_memory_policy: 'ordinary_only' };
          if (body.ttl_ms !== undefined) grantPatch.cloud_memory_consent_ttl_ms = body.ttl_ms;
          if (body.expires_at !== undefined) grantPatch.cloud_memory_consent_expires_at = body.expires_at;
          try {
            const nextSettings = db.updateSettings(grantPatch, {
              source: 'consent_endpoint',
              nowMs: effectiveNowMs,
              explicitIndefinite: body.indefinite === true,
            });
            return sendJson(res, 200, {
              ok: true,
              granted: true,
              indefinite: nextSettings.cloud_memory_consent_expires_at === null,
              policies: continuity.getPolicies(nextSettings),
              settings: nextSettings,
            });
          } catch (err) {
            return sendJson(res, err?.statusCode || 400, { error: err?.message || 'Invalid grant request.' });
          }
        }
        if (method === 'POST' && pathname === '/api/continuity/memory') {
          const body = await readJsonBody(req);
          try {
            const saved = continuity.saveExplicitFromUi({
              ownerId: config.ownerId,
              key: body.key,
              value: body.value,
              category: body.category || null,
              sensitivity: body.sensitivity || 'ordinary',
              expiresAt: body.expires_at || null,
            });
            return sendJson(res, 201, {
              ok: true,
              saved,
              profile: continuity.getProfileOverview({ ownerId: config.ownerId, settings }),
            });
          } catch (err) {
            return sendJson(res, 400, { error: err?.message || 'Memory save failed.' });
          }
        }
        const contMemDel = pathname.match(/^\/api\/continuity\/memory\/([^/]+)$/);
        if (contMemDel && method === 'DELETE') {
          const key = decodeURIComponent(contMemDel[1]);
          const resDel = continuity.forgetMemoryAndDependents({ ownerId: config.ownerId, key });
          return sendJson(res, 200, {
            ...resDel,
            profile: continuity.getProfileOverview({ ownerId: config.ownerId, settings }),
          });
        }
        if (method === 'POST' && pathname === '/api/continuity/followups') {
          const body = await readJsonBody(req);
          const resFup = continuity.scheduleFollowup({
            ownerId: config.ownerId,
            subject: body.subject,
            dueAfter: body.due_after || null,
            expiresAt: body.expires_at || null,
            sourceMemoryKey: body.source_memory_key || null,
            authorized: body.authorized !== false,
            settings,
          });
          if (!resFup.ok) return sendJson(res, 400, resFup);
          return sendJson(res, 201, {
            ...resFup,
            profile: continuity.getProfileOverview({ ownerId: config.ownerId, settings }),
          });
        }
        const contFupPatch = pathname.match(/^\/api\/continuity\/followups\/([^/]+)$/);
        if (contFupPatch && method === 'PATCH') {
          const fupId = decodeURIComponent(contFupPatch[1]);
          const body = await readJsonBody(req);
          try {
            const up = continuity.updateFollowupStatus({
              ownerId: config.ownerId,
              followupId: fupId,
              status: String(body.status || ''),
            });
            return sendJson(res, 200, {
              ok: true,
              ...up,
              profile: continuity.getProfileOverview({ ownerId: config.ownerId, settings }),
            });
          } catch (err) {
            return sendJson(res, 400, { error: err?.message || 'Follow-up update failed.' });
          }
        }
        if (method === 'POST' && pathname === '/api/continuity/suppressions') {
          const body = await readJsonBody(req);
          const resSup = continuity.suppressTopic({
            ownerId: config.ownerId,
            topicLabel: body.topic_label || body.topic || '',
          });
          if (!resSup.ok) return sendJson(res, 400, resSup);
          return sendJson(res, 201, {
            ...resSup,
            profile: continuity.getProfileOverview({ ownerId: config.ownerId, settings }),
          });
        }
        const contSupDel = pathname.match(/^\/api\/continuity\/suppressions\/([^/]+)$/);
        if (contSupDel && method === 'DELETE') {
          const supId = decodeURIComponent(contSupDel[1]);
          const resDel = continuity.clearSuppression({ ownerId: config.ownerId, suppressionId: supId });
          return sendJson(res, 200, {
            ok: true,
            ...resDel,
            profile: continuity.getProfileOverview({ ownerId: config.ownerId, settings }),
          });
        }
        if (method === 'POST' && pathname === '/api/continuity/test-clock') {
          if (process.env.GOBLIN_LAB_ALLOW_TEST_CLOCK !== '1' && !overrides.allowTestClock) {
            return sendJson(res, 403, { error: 'Test clock override is disabled.' });
          }
          const body = await readJsonBody(req);
          continuity.setClockForTest(body.now_iso || null);
          return sendJson(res, 200, { ok: true, now_iso: continuity.nowIso() });
        }
      }

      // ---- Chats ----
      if (method === 'GET' && pathname === '/api/chats') {
        const chats = db.listChats(config.ownerId).map((c) => ({
          ...c,
          runtime_state: runtime.getChatRuntimeState(c.id, c),
        }));
        return sendJson(res, 200, { chats, scheduler: runtime.getSchedulerSnapshot() });
      }
      if (method === 'POST' && pathname === '/api/chats') {
        const body = await readJsonBody(req);
        if ((body.workspace_root !== undefined && body.workspace_root !== null) || (body.workspace_dir !== undefined && body.workspace_dir !== null)) {
          return sendJson(res, 400, { ok: false, error_code: 'use_workspace_bind_endpoint', error: 'Bind host workspace folders via POST /api/chats/:id/workspace with { "path": "..." }.' });
        }
        const settings = db.getSettings();
        const provider = String(body.provider || settings.default_provider || 'ollama').toLowerCase();
        let selectedModel =
          (body.selected_model !== undefined ? body.selected_model : body.model) ??
          (!settings.default_provider || settings.default_provider === provider ? settings.default_model : null) ??
          null;
        if (!selectedModel && provider === 'vool_cloud') {
          selectedModel = 'vool/mind';
        } else if (!selectedModel && (provider === 'ollama' || provider === 'local_openai')) {
          const mRes = await runtime.getModels({ provider });
          const firstChatModel = mRes.models.find((m) => !m.is_embedding);
          if (firstChatModel) selectedModel = firstChatModel.name;
        }
        const toolsEnabled =
          body.tools_enabled !== undefined
            ? Boolean(body.tools_enabled)
            : Boolean(toolExecutor && settings.default_tools_enabled !== false);
        const webEnabled =
          body.web_enabled !== undefined
            ? Boolean(body.web_enabled)
            : Boolean(settings.web_access_enabled !== false);

        const chat = db.createChat({
          ownerId: config.ownerId,
          title: body.title ? String(body.title).trim() : 'New chat',
          titleSource: body.title ? 'user' : 'derived',
          provider,
          routingMode: (body.routing_mode ?? settings.default_routing_mode) === 'vool_hybrid' ? 'vool_hybrid' : 'pinned',
          selectedModel,
          toolsEnabled,
          webEnabled,
          workspaceRoot: null,
        });

        // Assign a visible, canonical workspace root (user-configured default_workspace_dir if valid,
        // otherwise an isolated per-chat workspace folder inside workspaceBase created lazily when used)
        if (toolsEnabled && body.workspace_root === undefined) {
          let chosenWs = null;
          if (settings.default_workspace_dir && typeof settings.default_workspace_dir === 'string' && settings.default_workspace_dir.trim()) {
            try {
              const verifiedDef = resolveApprovedHostDirectory(settings.default_workspace_dir.trim(), {
                profileDir: config.profileDir,
              });
              chosenWs = verifiedDef.canonical_path;
            } catch {
              chosenWs = null;
            }
          }
          if (!chosenWs) {
            fs.mkdirSync(config.workspaceBase, { recursive: true, mode: 0o700 });
            const canonicalBase = fs.realpathSync.native(config.workspaceBase);
            chosenWs = path.join(canonicalBase, `chat-${chat.id.slice(-8)}`);
          }
          const updated = db.updateChat(chat.id, { workspace_root: chosenWs });
          runtime.emitGlobalEvent('chat_updated', { chat_id: updated.id, action: 'created', chat: updated });
          return sendJson(res, 201, { chat: updated });
        }
        runtime.emitGlobalEvent('chat_updated', { chat_id: chat.id, action: 'created', chat });
        return sendJson(res, 201, { chat });
      }

      const chatMatch = pathname.match(/^\/api\/chats\/([^/]+)$/);
      if (chatMatch) {
        const chatId = decodeURIComponent(chatMatch[1]);
        if (method === 'GET') {
          const chat = db.getChat(chatId);
          if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
          const turns = db.listTurns(chatId);
          const model_changes = db.listModelChanges(chatId);
          const workspace_grant = authority.getActiveWorkspaceGrant({
            ownerId: config.ownerId,
            chatId,
            workspaceRoot: chat.workspace_root,
          });
          const pending_plans = authority.listPendingPlansForChat(chatId);
          const allPlans = authority.listPlansForChat(chatId);
          const plans_by_turn = {};
          for (const pl of allPlans) {
            if (!plans_by_turn[pl.turn_id]) plans_by_turn[pl.turn_id] = [];
            plans_by_turn[pl.turn_id].push(pl);
          }
          const allToolCalls = db.listToolCallsForChat(chatId);
          const tool_calls_by_turn = {};
          for (const tc of allToolCalls) {
            if (!tool_calls_by_turn[tc.turn_id]) tool_calls_by_turn[tc.turn_id] = [];
            tool_calls_by_turn[tc.turn_id].push(tc);
          }
          const allAttachments = db.listAttachmentsForChat(chatId).map(serializeAttachmentSummary);
          const pending_attachments = allAttachments.filter((a) => !a.turn_id);
          const attachments_by_turn = {};
          for (const a of allAttachments) {
            if (!a.turn_id) continue;
            if (!attachments_by_turn[a.turn_id]) attachments_by_turn[a.turn_id] = [];
            attachments_by_turn[a.turn_id].push(a);
          }
          const activeMems = memory.listActive(config.ownerId);
          const asstNameRow = activeMems.find((m) => m.key === 'assistant_name');
          const userNameRow = activeMems.find((m) => m.key === 'user_name');
          const active_owner = runtime.getActiveLifecycleOwner(chatId);
          const queue_items = db.listQueueItems(chatId);
          const lifecycle_events = db.listLifecycleEvents(chatId, { limit: 150 });
          const live_turn = runtime.getLiveTurnForChat(chatId);
          const runtime_state = runtime.getChatRuntimeState(chatId, chat);
          return sendJson(res, 200, {
            chat,
            turns,
            live_turn,
            runtime_state,
            queue_paused: Boolean(chat.queue_paused),
            model_changes,
            is_running: runtime.isRunning(chatId),
            active_owner,
            lifecycle_generation: chat.lifecycle_generation,
            queue_items,
            lifecycle_events,
            workspace_grant,
            pending_plans,
            plans_by_turn,
            tool_calls_by_turn,
            pending_attachments,
            attachments_by_turn,
            deleted_files: chat.workspace_root ? vault.listDeletions({ ownerId: config.ownerId, workspaceRoot: chat.workspace_root }) : [],
            git_status: readWorkspaceGitStatus(chat.workspace_root),
            configured_identity: {
              assistant_name: asstNameRow ? asstNameRow.value : null,
              user_name: userNameRow ? userNameRow.value : null,
            },
          });
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          if ((body.workspace_root !== undefined && body.workspace_root !== null) || (body.workspace_dir !== undefined && body.workspace_dir !== null)) {
            return sendJson(res, 400, { ok: false, error_code: 'use_workspace_bind_endpoint', error: 'Bind host workspace folders via POST /api/chats/:id/workspace with { "path": "..." }.' });
          }
          const patch = {};
          if (body.title !== undefined) {
            patch.title = String(body.title).trim();
            patch.title_source = 'user';
          }
          if (body.provider !== undefined) {
            patch.provider = String(body.provider || 'ollama').toLowerCase();
          }
          if (body.routing_mode !== undefined) {
            patch.routing_mode = body.routing_mode === 'vool_hybrid' ? 'vool_hybrid' : 'pinned';
          }
          const nextSelectedModel = body.selected_model !== undefined ? body.selected_model : body.model;
          if (nextSelectedModel !== undefined) {
            patch.selected_model = nextSelectedModel ? String(nextSelectedModel) : null;
          }
          if (body.tools_enabled !== undefined) {
            patch.tools_enabled = Boolean(body.tools_enabled);
          }
          if (body.web_enabled !== undefined) {
            patch.web_enabled = Boolean(body.web_enabled);
          }
          if (body.archived !== undefined) {
            patch.archived = Boolean(body.archived);
          }
          if (body.permission_mode_override !== undefined) {
            if (body.permission_mode_override !== null && !['strict', 'standard', 'workspace_yolo', 'host_yolo'].includes(body.permission_mode_override)) {
              return sendJson(res, 400, { ok: false, error: 'permission_mode_override must be "strict", "standard", "workspace_yolo", "host_yolo", or null.' });
            }
            patch.permission_mode_override = body.permission_mode_override;
          }
          const prevChat = db.getChat(chatId);
          const chat = db.updateChat(chatId, patch);
          if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
          // P1-3 & HIGH-29: Toggling tools OFF immediately revokes parked pending plans AND finalizes waiting_approval turns unconditionally!
          if (prevChat && prevChat.tools_enabled !== false && chat.tools_enabled === false) {
            authority.revokePendingPlansForChat({
              chatId,
              reason: 'tools_disabled',
              bumpGeneration: true,
            });
            runtime.finalizeWaitingTurnsCancelled(chatId, 'tools_disabled');
          }
          runtime.emitGlobalEvent('chat_updated', { chat_id: chatId, action: 'updated', chat });
          return sendJson(res, 200, { chat });
        }
        if (method === 'DELETE') {
          runtime.cancelChat(chatId, { reason: 'chat_deleted' });
          for (const att of db.listAttachmentsForChat(chatId)) {
            deleteAttachmentFile(att);
          }
          const deleted = db.deleteChat(chatId);
          if (!deleted) return sendJson(res, 404, { error: 'Chat not found.' });
          authority.revokeChatSkillWriteGrants(chatId);
          toolExecutor?.clearChatWebRegistry?.(chatId);
          runtime.liveTurnsByChat.delete(chatId);
          runtime.emitGlobalEvent('chat_updated', { chat_id: chatId, action: 'deleted' });
          runtime.scheduler.pump();
          return sendJson(res, 200, { deleted: true, id: chatId });
        }
      }

      // ---- Governed Same-Origin Workspace Deliverable Preview, Raster Image, PDF Page Render & Safe Download ----
      const resolveConfinedChatDeliverable = (chatIdRaw, relQuery, { maxBytes = 25 * 1024 * 1024, minBytes = 0 } = {}) => {
        const chatId = decodeURIComponent(chatIdRaw);
        const chat = db.getChat(chatId);
        if (!chat || !chat.workspace_root) return { error: 'Chat workspace not found.', status: 404 };
        const rawRel = String(relQuery || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
        if (!rawRel || rawRel.includes('\0') || rawRel.startsWith('/') || rawRel.split('/').includes('..')) {
          return { error: 'Invalid relative workspace path.', status: 400 };
        }
        let wsCanonical;
        try {
          wsCanonical = resolveWorkspaceRoot(chat.workspace_root, { createIfMissing: false });
        } catch {
          return { error: 'Workspace directory does not exist yet.', status: 404 };
        }
        let confined;
        try {
          confined = resolveConfinedPath(wsCanonical, rawRel, { allowMissingLeaf: false, profileDir: config.profileDir });
        } catch (err) {
          if (err instanceof WorkspaceError) {
            const stCode = err.code === 'not_found' ? 404 : err.code === 'invalid_path' || err.code === 'empty_path' ? 400 : 403;
            return { error: err.message || 'Workspace path access denied.', status: stCode };
          }
          return { error: 'Deliverable file unreadable.', status: 404 };
        }
        const realFile = confined.canonical_path;
        if (realFile === wsCanonical) return { error: 'Workspace path escape blocked.', status: 403 };
        let st;
        try { st = fs.statSync(realFile); } catch { return { error: 'Deliverable file not found in workspace.', status: 404 }; }
        if (!st.isFile() || st.size < minBytes || st.size > maxBytes) {
          return { error: `Deliverable is not a regular file or outside size bounds (${maxBytes} B max).`, status: 413 };
        }
        return { ok: true, chatId, wsCanonical, realFile, relCanonical: confined.relative_path, filename: path.basename(realFile), sizeBytes: st.size };
      };

      const wsImgMatch = pathname.match(/^\/api\/chats\/([^/]+)\/workspace-image$/);
      if (wsImgMatch && method === 'GET') {
        const resolved = resolveConfinedChatDeliverable(wsImgMatch[1], url.searchParams.get('path'), { maxBytes: 15 * 1024 * 1024, minBytes: 16 });
        if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error });
        const realImg = resolved.realFile;
        const ext = path.extname(realImg).toLowerCase();
        const RASTER_MIMES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
        if (!RASTER_MIMES[ext]) {
          return sendJson(res, 415, { error: 'Only raster images (.png, .jpg, .jpeg, .webp, .gif) are served.' });
        }
        const buf = fs.readFileSync(realImg);
        const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        const isJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
        const isWebp = buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
        const isGif = buf.subarray(0, 4).toString('ascii') === 'GIF8';
        const actualMime = isPng ? 'image/png' : isJpg ? 'image/jpeg' : isWebp ? 'image/webp' : isGif ? 'image/gif' : null;
        if (!actualMime) {
          return sendJson(res, 415, { error: 'File contents are not a valid raster image.' });
        }
        res.writeHead(200, {
          'Content-Type': actualMime,
          'Content-Length': buf.length,
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Cache-Control': 'private, no-cache',
        });
        res.end(buf);
        return;
      }

      const wsPdfPrevMatch = pathname.match(/^\/api\/chats\/([^/]+)\/workspace-pdf-preview$/);
      if (wsPdfPrevMatch && method === 'GET') {
        const resolved = resolveConfinedChatDeliverable(wsPdfPrevMatch[1], url.searchParams.get('path'));
        if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error });
        if (path.extname(resolved.realFile).toLowerCase() !== '.pdf') {
          return sendJson(res, 415, { error: 'Target file is not a .pdf document.' });
        }
        const buf = fs.readFileSync(resolved.realFile);
        if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
          return sendJson(res, 415, { error: 'Invalid PDF header.' });
        }
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        const pageNum = Math.max(1, Math.min(200, Math.floor(Number(url.searchParams.get('page')) || 1)));
        const rendered = await renderPdfPagePreviewPng(resolved.realFile, { pageNumber: pageNum, sha256: sha });
        if (!rendered.ok || !rendered.buffer) {
          return sendJson(res, 501, { error: rendered.error || 'PDF page preview unavailable on this host.' });
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': rendered.buffer.length,
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Cache-Control': 'private, no-cache',
          'X-PDF-Page': String(rendered.page),
          'X-PDF-Page-Count': String(rendered.page_count),
        });
        res.end(rendered.buffer);
        return;
      }

      const wsHtmlPrevMatch = pathname.match(/^\/api\/chats\/([^/]+)\/workspace-html-preview$/);
      if (wsHtmlPrevMatch && method === 'GET') {
        const secFetchDest = String(req.headers['sec-fetch-dest'] || '').trim().toLowerCase();
        const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
        const explicitTok = String(req.headers['x-goblin-session'] || '').trim();
        const hasExplicitHeaderAuth = Boolean(explicitTok && sessionToken && timingSafeEqualStr(explicitTok, sessionToken));
        const allowUnauthTest = process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK === '1' && !requireSessionAuth;
        const allowSrcdocFetch =
          secFetchDest === 'empty' &&
          (hasExplicitHeaderAuth ||
            (req.headers['x-goblin-preview-srcdoc'] === '1' &&
              secFetchSite === 'same-origin' &&
              (isValidSessionRequest(req, sessionToken) || allowUnauthTest)));
        const allowRawNodeFetch = !secFetchDest && (hasExplicitHeaderAuth || allowUnauthTest);
        if (secFetchDest === 'document' || (secFetchDest !== 'iframe' && !allowSrcdocFetch && !allowRawNodeFetch)) {
          return sendJson(res, 403, {
            ok: false,
            error_code: 'iframe_preview_only',
            error: 'Workspace HTML preview must be loaded inside a sandboxed iframe or authenticated preview loader.',
          });
        }
        const resolved = resolveConfinedChatDeliverable(wsHtmlPrevMatch[1], url.searchParams.get('path'));
        if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error });
        const extH = path.extname(resolved.realFile).toLowerCase();
        if (extH !== '.html' && extH !== '.htm') return sendJson(res, 415, { error: 'Target file is not an HTML document.' });
        const rawHtml = fs.readFileSync(resolved.realFile, 'utf8');
        const inlineCspMeta = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'\">";
        const dtMatch = rawHtml.match(/^\uFEFF?\s*<!doctype[^>]*>/i);
        const buf = Buffer.from(dtMatch ? `${rawHtml.slice(0, dtMatch[0].length)}${inlineCspMeta}${rawHtml.slice(dtMatch[0].length)}` : `${inlineCspMeta}${rawHtml}`, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': buf.length,
          'X-Frame-Options': 'SAMEORIGIN',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Cache-Control': 'private, no-cache',
          'Content-Security-Policy': "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'",
        });
        res.end(buf);
        return;
      }

      const wsDelivPrevMatch = pathname.match(/^\/api\/chats\/([^/]+)\/workspace-deliverable-preview$/);
      if (wsDelivPrevMatch && method === 'GET') {
        const resolved = resolveConfinedChatDeliverable(wsDelivPrevMatch[1], url.searchParams.get('path'));
        if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error });
        const buf = await fs.promises.readFile(resolved.realFile);
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        const ext = path.extname(resolved.filename).toLowerCase();
        const archFmt = detectArchiveFormat(resolved.filename);
        const base = {
          ok: true,
          filename: resolved.filename,
          relative_path: resolved.relCanonical,
          size_bytes: resolved.sizeBytes,
          sha256,
        };
        if (ext === '.pdf') {
          let pdf = await extractPdfViaQuartzAsync(resolved.realFile);
          if (!pdf.ok) pdf = extractPdfTextCrossPlatformFallback(buf);
          return sendJson(res, 200, {
            ...base,
            kind: 'pdf',
            badge: 'PDF',
            page_count: pdf.page_count ?? 1,
            can_render_page_png: process.platform === 'darwin' && buf.subarray(0, 5).toString('ascii') === '%PDF-',
            text_preview: pdf.ok ? String(pdf.text || '').slice(0, 1200) : '',
          });
        }
        if (ext === '.xlsx' || ext === '.csv' || ext === '.tsv') {
          if (ext === '.xlsx') {
            const parsed = await extractOoxmlOrArchiveAsync(buf, resolved.filename, 'xlsx_structured');
            const sheets = parsed.ok
              ? parsed.sheets.map((sh) => ({
                  name: sh.name,
                  row_count: sh.row_count,
                  column_count: sh.column_count,
                  rows: sh.rows.slice(0, 18),
                }))
              : [];
            return sendJson(res, 200, { ...base, kind: 'spreadsheet', badge: 'XLSX', sheet_count: sheets.length, sheets });
          }
          const rows = parseCsvOrTsvRows(buf.toString('utf8'));
          const colCount = rows.reduce((m, r) => Math.max(m, r.length), 0);
          return sendJson(res, 200, {
            ...base,
            kind: 'spreadsheet',
            badge: ext === '.tsv' ? 'TSV' : 'CSV',
            sheet_count: 1,
            sheets: [{ name: resolved.filename, row_count: rows.length, column_count: colCount, rows: rows.slice(0, 18) }],
          });
        }
        if (ext === '.docx' || ext === '.doc' || ext === '.rtf' || ext === '.odt' || ext === '.pptx') {
          let docRes;
          if (ext === '.pptx') {
            docRes = await extractOoxmlOrArchiveAsync(buf, resolved.filename, 'pptx');
          } else if (ext === '.docx') {
            const dx = await extractOoxmlOrArchiveAsync(buf, resolved.filename, 'docx');
            docRes = dx.ok ? dx : await extractDocViaTextutilAsync(resolved.realFile);
          } else {
            docRes = await extractDocViaTextutilAsync(resolved.realFile);
          }
          return sendJson(res, 200, {
            ...base,
            kind: 'document',
            badge: ext.slice(1).toUpperCase(),
            slide_count: docRes.slide_count ?? null,
            text_preview: docRes.ok ? String(docRes.text || '').slice(0, 1600) : '',
          });
        }
        if (archFmt) {
          const archRes = await extractArchiveStructuredAsync(buf, resolved.filename);
          return sendJson(res, 200, {
            ...base,
            kind: 'archive',
            badge: archFmt.toUpperCase(),
            format: archFmt,
            entry_count: archRes.entry_count ?? 0,
            uncompressed_bytes: archRes.uncompressed_bytes ?? null,
            entries: Array.isArray(archRes.entries) ? archRes.entries.slice(0, 32) : [],
          });
        }
        if (ext === '.html' || ext === '.htm') {
          return sendJson(res, 200, {
            ...base,
            kind: 'html',
            badge: 'HTML',
            can_render_iframe: true,
            text_preview: !buf.includes(0) ? buf.toString('utf8').slice(0, 1200) : '',
          });
        }
        return sendJson(res, 200, {
          ...base,
          kind: 'artifact',
          badge: (ext.slice(1) || 'FILE').toUpperCase(),
          text_preview: !buf.includes(0) ? buf.toString('utf8').slice(0, 1000) : '',
        });
      }

      const wsDownloadMatch = pathname.match(/^\/api\/chats\/([^/]+)\/workspace-download$/);
      if (wsDownloadMatch && method === 'GET') {
        const resolved = resolveConfinedChatDeliverable(wsDownloadMatch[1], url.searchParams.get('path'));
        if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error });
        const buf = fs.readFileSync(resolved.realFile);
        const safeDispName = resolved.filename.replace(/["\\\r\n]/g, '_');
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': buf.length,
          'Content-Disposition': `attachment; filename="${safeDispName}"`,
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Cache-Control': 'private, no-cache',
        });
        res.end(buf);
        return;
      }
      const exportMatch = pathname.match(/^\/api\/chats\/([^/]+)\/export$/);
      if (exportMatch && method === 'GET') {
        const chatId = decodeURIComponent(exportMatch[1]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        const turns = db.listTurns(chatId);
        const workspaceGrant = authority.getActiveWorkspaceGrant({
          ownerId: config.ownerId,
          chatId,
          workspaceRoot: chat.workspace_root,
        });
        const plansByTurn = {};
        for (const pl of authority.listPlansForChat(chatId)) {
          if (!plansByTurn[pl.turn_id]) plansByTurn[pl.turn_id] = [];
          plansByTurn[pl.turn_id].push(pl);
        }
        const toolCallsByTurn = {};
        for (const tc of db.listToolCallsForChat(chatId)) {
          if (!toolCallsByTurn[tc.turn_id]) toolCallsByTurn[tc.turn_id] = [];
          toolCallsByTurn[tc.turn_id].push(tc);
        }
        const providerCallsByTurn = {};
        for (const pc of db.listProviderCallsForChat(chatId)) {
          if (!providerCallsByTurn[pc.turn_id]) providerCallsByTurn[pc.turn_id] = [];
          providerCallsByTurn[pc.turn_id].push(pc);
        }
        const attachmentsByTurn = {};
        for (const a of db.listAttachmentsForChat(chatId).map(serializeAttachmentSummary)) {
          if (!a.turn_id) continue;
          if (!attachmentsByTurn[a.turn_id]) attachmentsByTurn[a.turn_id] = [];
          attachmentsByTurn[a.turn_id].push(a);
        }
        const exportArgs = {
          chat, turns, providerCallsByTurn, toolCallsByTurn, plansByTurn, attachmentsByTurn,
          workspaceGrant, isRunning: runtime.isRunning(chatId), activeOwner: runtime.getActiveLifecycleOwner(chatId),
          queueItems: db.listQueueItems(chatId, { includeHistory: true }),
          lifecycleEvents: db.listLifecycleEvents(chatId, { limit: 250 }),
          modelChanges: db.listChatModelChanges(chatId), provenance, secretStore,
        };
        const reqFmt = url.searchParams.get('format');
        if (reqFmt === 'json') {
          const { json } = buildChatAuditJsonExport(exportArgs);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...getSecurityHeaders() });
          res.end(json);
          return;
        }
        const exported = buildChatMarkdownExport(exportArgs);
        if (reqFmt === 'md') {
          res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store', ...getSecurityHeaders() });
          res.end(exported.markdown);
          return;
        }
        return sendJson(res, 200, { ok: true, ...exported });
      }
      const attListMatch = pathname.match(/^\/api\/chats\/([^/]+)\/attachments$/);
      if (attListMatch && method === 'POST') {
        const chatId = decodeURIComponent(attListMatch[1]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        const body = await readJsonBody(req, 22 * 1024 * 1024);
        const filename = String(body.filename || '').trim();
        if (!filename) return sendJson(res, 400, { error: 'Attachment filename is required.' });
        if (typeof body.content_base64 !== 'string') {
          return sendJson(res, 400, { error: 'Attachment content_base64 is required.' });
        }
        const buffer = Buffer.from(body.content_base64, 'base64');
        const att = await ingestAttachmentAsync({
          db,
          config,
          chatId,
          filename,
          mimeType: body.mime_type || '',
          buffer,
        });
        return sendJson(res, 201, { attachment: serializeAttachmentSummary(att) });
      }
      const attReadMatch = pathname.match(/^\/api\/chats\/([^/]+)\/attachments\/([^/]+)\/read$/);
      if (attReadMatch && method === 'GET') {
        const chatId = decodeURIComponent(attReadMatch[1]);
        const attId = decodeURIComponent(attReadMatch[2]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        const parseIntParam = (k) => {
          const raw = url.searchParams.get(k);
          if (raw === null || raw === '') return null;
          const n = Number(raw);
          return Number.isInteger(n) ? n : null;
        };
        const result = await readChatAttachmentAsync({
          db,
          config,
          chatId,
          attachmentId: attId,
          startLine: parseIntParam('start_line'),
          endLine: parseIntParam('end_line'),
          tailLines: parseIntParam('tail_lines'),
          page: parseIntParam('page'),
          find: url.searchParams.get('find'),
          maxChars: parseIntParam('max_chars') ?? 12_000,
        });
        return sendJson(res, result.ok ? 200 : result.error_code === 'attachment_not_found' ? 404 : 400, result);
      }
      const attDelMatch = pathname.match(/^\/api\/chats\/([^/]+)\/attachments\/([^/]+)$/);
      if (attDelMatch && method === 'DELETE') {
        const chatId = decodeURIComponent(attDelMatch[1]);
        const attId = decodeURIComponent(attDelMatch[2]);
        const deleted = db.deleteAttachment(attId, chatId);
        if (!deleted) return sendJson(res, 404, { error: 'Attachment not found.' });
        deleteAttachmentFile(deleted);
        return sendJson(res, 200, { deleted: true, id: attId });
      }
      const wsMatch = pathname.match(/^\/api\/chats\/([^/]+)\/workspace$/);
      if (wsMatch && method === 'POST') {
        const chatId = decodeURIComponent(wsMatch[1]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        if (runtime.isRunning(chatId)) {
          return sendJson(res, 409, { error: 'Cannot change workspace while a turn is actively running.' });
        }
        const body = await readJsonBody(req);
        let targetDir;
        if (body.path && typeof body.path === 'string' && body.path.trim()) {
          const approved = resolveApprovedHostDirectory(body.path.trim(), {
            profileDir: config.profileDir,
            allowCreateNewLeaf: Boolean(body.create),
            allowCreateMissing: Boolean(body.create),
          });
          targetDir = resolveWorkspaceRoot(approved.canonical_path, {
            createIfMissing: Boolean(body.create && approved.will_create_directory),
          });
        } else {
          const folder = sanitizeFolderName(body.folder_name) || `chat-${chat.id.slice(-8)}`;
          fs.mkdirSync(config.workspaceBase, { recursive: true, mode: 0o700 });
          const candidate = path.join(config.workspaceBase, folder);
          targetDir = resolveWorkspaceRoot(candidate, { createIfMissing: true });
        }
        const prevWs = chat.workspace_root || null;
        if (prevWs !== targetDir) {
          if (prevWs) authority.revokeChatWorkspace(chatId);
          authority.revokePendingPlansForChat({
            chatId,
            reason: 'workspace_root_changed',
            bumpGeneration: true,
          });
          runtime.finalizeWaitingTurnsCancelled(chatId, 'workspace_root_changed');
        }
        const updated = db.updateChat(chatId, { workspace_root: targetDir });
        return sendJson(res, 200, {
          chat: updated,
          workspace_grant: authority.getActiveWorkspaceGrant({
            ownerId: config.ownerId,
            chatId,
            workspaceRoot: updated.workspace_root,
          }),
        });
      }
      const grantMatch = pathname.match(/^\/api\/chats\/([^/]+)\/workspace-grant$/);
      if (grantMatch && method === 'POST') {
        const chatId = decodeURIComponent(grantMatch[1]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        const body = await readJsonBody(req);
        const mode = body.mode === 'workspace_yolo' ? 'workspace_yolo' : 'trust_workspace';
        const allowVaultDelete = mode === 'workspace_yolo' && Boolean(body.allow_vault_delete);
        const ttlMs = body.ttl_ms != null ? Number(body.ttl_ms) : undefined;
        let wsRoot = chat.workspace_root;
        if (!wsRoot) {
          wsRoot = resolveWorkspaceRoot(path.join(config.workspaceBase, `chat-${chat.id.slice(-8)}`), {
            createIfMissing: true,
          });
          db.updateChat(chatId, { workspace_root: wsRoot });
        } else {
          wsRoot = resolveWorkspaceRoot(wsRoot, { createIfMissing: true });
        }
        const grant = authority.grantChatWorkspace({
          ownerId: config.ownerId,
          chatId,
          workspaceRoot: wsRoot,
          mode,
          allowVaultDelete,
          ...(Number.isFinite(ttlMs) ? { ttlMs } : {}),
        });
        db.recordLifecycleEvent({
          chatId,
          eventType: 'workspace_grant_updated',
          lifecycleGeneration: db.getChatLifecycleGeneration(chatId),
          details: {
            mode: grant.mode,
            allow_vault_delete: grant.allow_vault_delete,
            allowed_actions: grant.allowed_actions,
            expires_at: grant.expires_at,
          },
        });
        return sendJson(res, 200, { workspace_grant: grant });
      }
      if (grantMatch && method === 'DELETE') {
        const chatId = decodeURIComponent(grantMatch[1]);
        authority.revokeChatWorkspace(chatId);
        db.recordLifecycleEvent({
          chatId,
          eventType: 'workspace_grant_revoked',
          lifecycleGeneration: db.getChatLifecycleGeneration(chatId),
          details: {},
        });
        return sendJson(res, 200, { revoked: true });
      }
      const wsTreeMatch = pathname.match(/^\/api\/chats\/([^/]+)\/workspace\/tree$/);
      if (wsTreeMatch && method === 'GET') {
        const chatId = decodeURIComponent(wsTreeMatch[1]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        if (!chat.workspace_root) {
          return sendJson(res, 200, { bound: false, exists: false, workspace_root: null, git_status: null, entries: [] });
        }
        if (!fs.existsSync(chat.workspace_root)) {
          return sendJson(res, 200, { bound: true, exists: false, workspace_root: chat.workspace_root, git_status: null, entries: [] });
        }
        const canonicalRoot = resolveWorkspaceRoot(chat.workspace_root, { createIfMissing: false });
        const entries = [];
        const TOP_LEVEL_MAX = 140;
        const PER_SUBDIR_MAX = 25;
        const TOTAL_MAX = 240;
        let truncated = false;
        const readSorted = (dirPath) => {
          let items;
          try {
            items = fs.readdirSync(dirPath, { withFileTypes: true });
          } catch {
            return [];
          }
          items.sort((a, b) => {
            if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
            return a.name.localeCompare(b.name);
          });
          return items;
        };
        const topItems = readSorted(canonicalRoot);
        const topDirsToExpand = [];
        let topCount = 0;
        for (const d of topItems) {
          if (d.name === '.git' || d.name === 'node_modules' || d.name.startsWith('.goblin-tmp-')) continue;
          if (d.isSymbolicLink()) continue;
          if (topCount >= TOP_LEVEL_MAX || entries.length >= TOTAL_MAX) {
            truncated = true;
            break;
          }
          const full = path.join(canonicalRoot, d.name);
          let st;
          try {
            st = fs.lstatSync(full);
          } catch {
            continue;
          }
          if (st.isSymbolicLink()) continue;
          const rel = path.relative(canonicalRoot, full).split(path.sep).join('/');
          if (st.isDirectory()) {
            const subItems = readSorted(full).filter(
              (s) => !s.isSymbolicLink() && s.name !== '.git' && s.name !== 'node_modules' && !s.name.startsWith('.goblin-tmp-'),
            );
            entries.push({
              relative_path: rel,
              name: d.name,
              kind: 'dir',
              depth: 0,
              child_count: subItems.length,
              size_bytes: 0,
              mtime_iso: st.mtime.toISOString(),
            });
            topDirsToExpand.push({ full, subItems });
            topCount += 1;
          } else if (st.isFile()) {
            entries.push({
              relative_path: rel,
              name: d.name,
              kind: 'file',
              depth: 0,
              size_bytes: st.size,
              mtime_iso: st.mtime.toISOString(),
            });
            topCount += 1;
          }
        }
        for (const { full, subItems } of topDirsToExpand) {
          if (entries.length >= TOTAL_MAX) {
            truncated = true;
            break;
          }
          let added = 0;
          for (const d of subItems) {
            if (added >= PER_SUBDIR_MAX || entries.length >= TOTAL_MAX) {
              truncated = true;
              break;
            }
            const childFull = path.join(full, d.name);
            let st;
            try {
              st = fs.lstatSync(childFull);
            } catch {
              continue;
            }
            if (st.isSymbolicLink()) continue;
            const rel = path.relative(canonicalRoot, childFull).split(path.sep).join('/');
            if (st.isDirectory()) {
              entries.push({ relative_path: rel, name: d.name, kind: 'dir', depth: 1, size_bytes: 0, mtime_iso: st.mtime.toISOString() });
            } else if (st.isFile()) {
              entries.push({ relative_path: rel, name: d.name, kind: 'file', depth: 1, size_bytes: st.size, mtime_iso: st.mtime.toISOString() });
            }
            added += 1;
          }
        }
        return sendJson(res, 200, {
          bound: true,
          exists: true,
          workspace_root: canonicalRoot,
          git_status: readWorkspaceGitStatus(canonicalRoot),
          total_top_level: topItems.length,
          truncated,
          entries,
        });
      }
      const wsPreviewMatch = pathname.match(/^\/api\/chats\/([^/]+)\/workspace\/preview$/);
      if (wsPreviewMatch && method === 'GET') {
        const chatId = decodeURIComponent(wsPreviewMatch[1]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        if (!chat.workspace_root) return sendJson(res, 400, { error: 'No workspace bound to this chat.' });
        const relPath = url.searchParams.get('path') || '';
        const info = resolveConfinedPath(chat.workspace_root, relPath, { allowMissingLeaf: false });
        if (!info.is_file) return sendJson(res, 400, { error: 'Preview target must be a regular file.' });
        const MAX_PREVIEW = 64 * 1024;
        const read = safeReadBytes(chat.workspace_root, relPath, { maxBytes: 2 * 1024 * 1024 });
        const slice = read.buffer.subarray(0, MAX_PREVIEW);
        const isBinary = slice.includes(0);
        return sendJson(res, 200, {
          relative_path: read.relative_path,
          size_bytes: read.size_bytes,
          sha256: read.sha256,
          is_binary: isBinary,
          truncated: read.buffer.length > MAX_PREVIEW,
          content: isBinary ? null : slice.toString('utf8'),
        });
      }
      const delListMatch = pathname.match(/^\/api\/chats\/([^/]+)\/deletions$/);
      if (delListMatch && method === 'GET') {
        const chatId = decodeURIComponent(delListMatch[1]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        const deletions = chat.workspace_root
          ? vault.listDeletions({ ownerId: config.ownerId, workspaceRoot: chat.workspace_root })
          : [];
        return sendJson(res, 200, { deletions });
      }
      const delRestoreMatch = pathname.match(/^\/api\/chats\/([^/]+)\/deletions\/([^/]+)\/restore$/);
      if (delRestoreMatch && method === 'POST') {
        const chatId = decodeURIComponent(delRestoreMatch[1]);
        const deletionId = decodeURIComponent(delRestoreMatch[2]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        if (!chat.workspace_root) return sendJson(res, 400, { error: 'No workspace bound to this chat.' });
        if (runtime.isRunning(chatId)) {
          return sendJson(res, 409, { error: 'Cannot restore while a turn is actively running.' });
        }
        const deletions = vault.listDeletions({ ownerId: config.ownerId, workspaceRoot: chat.workspace_root });
        const match = deletions.find((d) => d.id === deletionId && !d.restored_at);
        if (!match) {
          return sendJson(res, 404, { error: `Recoverable deletion ${deletionId} not found in this workspace.` });
        }
        const restored = vault.restoreFile({
          ownerId: config.ownerId,
          turnId: null,
          planId: null,
          workspaceRoot: chat.workspace_root,
          relativePath: match.relative_path,
          deletionId: match.id,
        });
        return sendJson(res, 200, { ok: true, restored });
      }
      const apprMatch = pathname.match(/^\/api\/chats\/([^/]+)\/approvals\/([^/]+)$/);
      const directPlanMatch = !apprMatch ? pathname.match(/^\/api\/plans\/([^/]+)\/decide$/) : null;
      if ((apprMatch || directPlanMatch) && method === 'POST') {
        const planId = decodeURIComponent(apprMatch ? apprMatch[2] : directPlanMatch[1]);
        const body = await readJsonBody(req);
        const decision = String(body.decision || '');
        if (!toolExecutor) {
          return sendJson(res, 400, { error: 'Tools are not enabled on this server.' });
        }
        const existingPlan = authority.getPlan(planId);
        const chatId = apprMatch ? decodeURIComponent(apprMatch[1]) : (existingPlan?.chat_id || '');
        if (!existingPlan || existingPlan.chat_id !== chatId) {
          return sendJson(res, 404, { error_code: 'plan_not_found', error: 'Approval plan not found for this chat.' });
        }
        const decidedAtMs = Date.now();
        const decisionReceiptId = `rcpt_${planId}_${decision}_${decidedAtMs}`;
        if (runtime.isRunning(chatId)) {
          return sendJson(res, 409, {
            error_code: 'chat_already_running',
            error: 'An approval decision or generation is already in progress for this chat.',
          });
        }
        if (existingPlan.status === 'executing') {
          return sendJson(res, 409, {
            error_code: 'plan_already_executing',
            error: `Approval plan ${planId} is already executing.`,
          });
        }
        const ownerTurnCheck = db.getTurn(existingPlan.turn_id);
        const committedTurnDone =
          existingPlan.status === 'committed' &&
          (!ownerTurnCheck || ['completed', 'cancelled', 'failed', 'partial'].includes(ownerTurnCheck.status));
        if ((existingPlan.status !== 'pending' && existingPlan.status !== 'committed') || committedTurnDone) {
          db.recordLifecycleEvent({
            chatId,
            turnId: existingPlan.turn_id,
            planId: existingPlan.id,
            eventType: 'approval_rejected_stale',
            details: { reason: 'plan_already_closed', current_status: existingPlan.status, decision },
          });
          return sendJson(res, 409, {
            error_code: 'plan_already_closed',
            error: `Approval plan ${planId} is already ${existingPlan.status} and cannot be replayed.`,
          });
        }
        if (!['allow_once', 'allow_unconfined_once', 'allow_workspace', 'allow_keep_both', 'deny'].includes(decision)) {
          return sendJson(res, 400, {
            error_code: 'invalid_decision',
            error: `Unsupported approval decision: "${decision}".`,
          });
        }
        if (existingPlan.status === 'pending') {
          const isUnconfinedShellPlan =
            existingPlan.action === 'shell_run' &&
            existingPlan.proposed_payload?.execution_scope === 'host_unconfined';
          if (isUnconfinedShellPlan && (decision === 'allow_once' || decision === 'allow_workspace')) {
            db.recordLifecycleEvent({
              chatId,
              turnId: existingPlan.turn_id,
              planId: existingPlan.id,
              eventType: 'authority_violation_blocked',
              details: {
                action: 'shell_run',
                reason: 'unconfined_approval_required',
                rejected_decision: decision,
                required_decision: 'allow_unconfined_once',
              },
            });
            return sendJson(res, 409, {
              error_code: 'unconfined_approval_required',
              error:
                'Workspace write isolation is unavailable for this command (execution_scope=host_unconfined). Generic "allow_once" is refused so workspace-restricted intent is never silently weakened; submit distinct affirmative decision "allow_unconfined_once" or "deny".',
              supported_choices: existingPlan.supported_choices,
            });
          }
          if (
            decision !== 'deny' &&
            Array.isArray(existingPlan.supported_choices) &&
            !existingPlan.supported_choices.includes(decision)
          ) {
            return sendJson(res, 409, {
              error_code: 'unsupported_decision_for_plan',
              error: `Decision "${decision}" is not supported for action "${existingPlan.action}". Supported: ${existingPlan.supported_choices.join(', ')}.`,
              supported_choices: existingPlan.supported_choices,
            });
          }
        }
        if (existingPlan.status === 'pending') {
          const ownerChat = db.getChat(chatId);
          const ownerTurn = db.getTurn(existingPlan.turn_id);
          const terminalTurn = !ownerTurn || ['cancelled', 'completed', 'failed', 'partial'].includes(ownerTurn.status);
          const staleGen =
            !ownerChat ||
            Number(ownerChat.lifecycle_generation || 1) !== Number(existingPlan.lifecycle_generation || 1);
          if (existingPlan.expires_at && Date.now() > Date.parse(existingPlan.expires_at)) {
            const expTs = new Date().toISOString();
            const expPayload = JSON.stringify({ ok: false, error_code: 'plan_expired', file_modified: false });
            db.db
              .prepare(
                `UPDATE operation_plans
                 SET status = 'expired', decision_at = COALESCE(decision_at, ?),
                     result_json = COALESCE(result_json, ?)
                 WHERE id = ? AND status = 'pending'`,
              )
              .run(expTs, expPayload, existingPlan.id);
            db.db
              .prepare(`UPDATE tool_calls SET status = 'failed', error_code = 'plan_expired', observation_json = ? WHERE id = ? AND status = 'waiting_approval'`)
              .run(expPayload, existingPlan.call_id);
            if (ownerTurn && ownerTurn.status === 'waiting_approval' && existingPlan.status === 'pending') {
              const remPlans = db.db
                .prepare(`SELECT COUNT(*) AS cnt FROM operation_plans WHERE turn_id = ? AND status IN ('pending', 'executing')`)
                .get(ownerTurn.id)?.cnt;
              if (Number(remPlans || 0) === 0) {
                const failedTurn = db.updateTurn(ownerTurn.id, {
                  status: 'failed', error_code: 'plan_expired', error_message: 'Pending approval plan expired before decision.', completed_at: expTs,
                });
                runtime.emitGlobalEvent('turn_error', { chat_id: chatId, turn: failedTurn, error_code: 'plan_expired', message: failedTurn.error_message });
              }
            }
            db.recordLifecycleEvent({
              chatId,
              turnId: existingPlan.turn_id,
              planId: existingPlan.id,
              eventType: 'approval_rejected_stale',
              details: { reason: 'plan_expired', expires_at: existingPlan.expires_at, decision },
            });
            return sendJson(res, 409, {
              error_code: 'plan_expired',
              error: `Approval plan ${planId} has expired and cannot be executed.`,
            });
          }
          if (terminalTurn || staleGen) {
            authority.cancelPendingPlansForTurn(existingPlan.turn_id, { reason: 'turn_cancelled', bumpGeneration: false });
            db.recordLifecycleEvent({
              chatId,
              turnId: existingPlan.turn_id,
              planId: existingPlan.id,
              eventType: 'approval_rejected_stale',
              details: {
                reason: 'turn_cancelled_or_stale_generation',
                turn_status: ownerTurn?.status || 'missing',
                plan_generation: existingPlan.lifecycle_generation,
                chat_generation: ownerChat?.lifecycle_generation ?? null,
                decision,
              },
            });
            return sendJson(res, 409, {
              error_code: 'turn_cancelled',
              error: `Approval plan ${planId} is invalidated because its owner turn is no longer active.`,
            });
          }
        }
        if (existingPlan.status === 'pending' && decision !== 'deny' && existingPlan.proposed_payload?.pin_required === true) {
          const pinGate = evaluateActionPinGate({
            suppliedPin: body.action_pin ?? req.headers['x-action-pin'] ?? '',
            allowInlineEnroll: true,
            setActionPinFlag: body.set_action_pin === true,
            requirePinWhenUnenrolled: true,
            unconfiguredCode: 'action_pin_not_configured',
            unconfiguredMessage: 'Set a 4–6 digit Action PIN first to approve this PIN-protected action.',
            invalidCode: 'invalid_action_pin',
            invalidMessage: 'Valid 4–6 digit Action PIN is required to approve this high-risk action.',
          });
          if (!pinGate.ok) {
            return sendJson(res, pinGate.status, pinGate.payload);
          }
        }
        const denySource = body.deny_source === 'non_interactive_policy' ? 'non_interactive_policy' : 'user';
        if (body.mode === 'async') {
          toolExecutor
            .resolveApprovalAndResume({
              chatId, planId, decision, denySource,
              grantChatCommand: Boolean(body.grant_chat_command),
              grantChatSandbox: Boolean(body.grant_chat_sandbox),
              grantWorkspaceEdits: Boolean(body.grant_workspace_edits),
              authorizeSkillRead: Boolean(body.authorize_skill_read),
              grantChatSkillWrites: Boolean(body.grant_chat_skill_writes),
              approveBatch: Boolean(body.approve_batch),
              chatRuntime: runtime,
              onEvent: () => {},
            })
            .catch((err) => {
              runtime.emitGlobalEvent('turn_error', {
                chat_id: chatId,
                turn_id: existingPlan.turn_id,
                error_code: err instanceof WorkspaceError ? err.code : 'approval_error',
                message: secretStore.redactText(err?.message || String(err)),
              });
            });
          return sendJson(res, 202, {
            accepted: true,
            chat_id: chatId,
            plan_id: planId,
            turn_id: existingPlan.turn_id,
            decision,
            decision_receipt_id: decisionReceiptId,
            decided_at_ms: decidedAtMs,
            active_owner: runtime.getActiveLifecycleOwner(chatId),
          });
        }
        if (directPlanMatch && body.mode !== 'sse') {
          const out = await toolExecutor.resolveApprovalAndResume({
            chatId, planId, decision, denySource,
            grantChatCommand: Boolean(body.grant_chat_command),
            grantChatSandbox: Boolean(body.grant_chat_sandbox),
            grantWorkspaceEdits: Boolean(body.grant_workspace_edits),
            authorizeSkillRead: Boolean(body.authorize_skill_read),
            grantChatSkillWrites: Boolean(body.grant_chat_skill_writes),
            approveBatch: Boolean(body.approve_batch),
            chatRuntime: runtime,
            onEvent: () => {},
          });
          const updatedPlan = authority.getPlan(planId);
          return sendJson(res, 200, {
            ok: true,
            chat_id: chatId,
            plan_id: planId,
            turn_id: existingPlan.turn_id,
            decision,
            decision_receipt_id: updatedPlan?.result?.decision_receipt_id || decisionReceiptId,
            decided_at_ms: decidedAtMs,
            plan: updatedPlan,
            turn: out || null,
          });
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          ...getSecurityHeaders(),
        });
        res.flushHeaders?.();
        let closed = false;
        if (!res.writableEnded) res.write(': keepalive\n\n');
        const decideKeepaliveTimer = setInterval(() => {
          if (!closed && !res.writableEnded) { try { res.write(': keepalive\n\n'); } catch {} }
        }, 15_000);
        decideKeepaliveTimer.unref?.();
        res.on('close', () => { closed = true; clearInterval(decideKeepaliveTimer); });
        const sendEvent = (eventName, payload) => {
          if (closed || res.writableEnded) return;
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        };
        try {
          await toolExecutor.resolveApprovalAndResume({
            chatId, planId, decision, denySource,
            grantChatCommand: Boolean(body.grant_chat_command),
            grantChatSandbox: Boolean(body.grant_chat_sandbox),
            grantWorkspaceEdits: Boolean(body.grant_workspace_edits),
            authorizeSkillRead: Boolean(body.authorize_skill_read),
            grantChatSkillWrites: Boolean(body.grant_chat_skill_writes),
            approveBatch: Boolean(body.approve_batch),
            chatRuntime: runtime,
            onEvent: sendEvent,
          });
        } catch (err) {
          sendEvent('turn_error', {
            error_code: err instanceof WorkspaceError ? err.code : 'approval_error',
            message: err?.message || String(err),
          });
        } finally {
          clearInterval(decideKeepaliveTimer);
          if (!res.writableEnded) res.end();
        }
        return;
      }
      if (method === 'GET' && pathname === '/api/notifications') return sendJson(res, 200, { ok: true, ...getNotificationsSnapshot() });
      if (method === 'POST' && pathname === '/api/notifications/pump') return sendJson(res, 200, await pumpDueFollowups());
      if (method === 'POST' && pathname === '/api/notifications/ack') {
        const body = await readJsonBody(req, 16 * 1024), act = String(body?.action || 'dismiss'), ts = nowIso();
        if (act === 'clear_all') db.db.prepare('UPDATE notifications SET dismissed_at = ?, read_at = COALESCE(read_at, ?) WHERE owner_id = ? AND dismissed_at IS NULL').run(ts, ts, config.ownerId);
        else if (act === 'read' && body?.id) db.db.prepare('UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE owner_id = ? AND id = ?').run(ts, config.ownerId, String(body.id));
        else if (body?.id) db.db.prepare('UPDATE notifications SET dismissed_at = ?, read_at = COALESCE(read_at, ?) WHERE owner_id = ? AND id = ?').run(ts, ts, config.ownerId, String(body.id));
        const snap = getNotificationsSnapshot();
        runtime.emitGlobalEvent('notifications_updated', snap);
        return sendJson(res, 200, { ok: true, ...snap });
      }
      if (method === 'POST' && pathname === '/api/notifications/test-phone') {
        try {
          const pushRes = await sendPhonePush({ title: 'VOOL Chief of Staff', body: 'Direct-to-Phone push is active and verified.', priority: 'high' });
          return sendJson(res, pushRes.ok ? 200 : 400, pushRes);
        } catch (err) {
          return sendJson(res, 502, { ok: false, error_code: 'phone_push_failed', error: sanitizePushText(err?.message || String(err)).slice(0, 200) });
        }
      }
      const turnFbMatch = pathname.match(/^\/api\/chats\/([^/]+)\/turns\/([^/]+)\/feedback$/);
      if (turnFbMatch && method === 'POST') {
        const chatId = decodeURIComponent(turnFbMatch[1]), turnId = decodeURIComponent(turnFbMatch[2]);
        const turn = db.getTurn(turnId);
        if (!turn || turn.chat_id !== chatId) return sendJson(res, 404, { error: 'Turn not found for this chat.' });
        const body = await readJsonBody(req, 16 * 1024);
        const fb = body?.feedback === null || body?.feedback === undefined ? null : String(body.feedback);
        if (fb !== null && fb !== 'up' && fb !== 'down') return sendJson(res, 400, { error: 'feedback must be "up", "down", or null.' });
        const VALID_FB_REASONS = new Set(['too_long', 'too_brief', 'wrong_format', 'inaccurate']);
        const rawReason = fb === 'down' && typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 80) : null;
        if (rawReason !== null && !VALID_FB_REASONS.has(rawReason)) return sendJson(res, 400, { error: 'Invalid feedback reason.' });
        const STYLE_PREFS = {
          too_long: 'Keep replies concise and scannable; avoid long walls of text unless asked.',
          too_brief: 'Provide thorough detail and concrete examples rather than overly brief answers.',
          wrong_format: 'Use clean structured bullets or tables instead of dense prose.',
        };
        const updatedTurn = db.updateTurn(turnId, { feedback: fb, feedback_reason: rawReason });
        const upsertStyle = (val) => continuity
          ? continuity.saveExplicitFromUi({ ownerId: config.ownerId, key: 'response_feedback_style', value: val, category: 'core_preference', sensitivity: 'ordinary' })
          : memory.rememberExplicitByOwner({ ownerId: config.ownerId, key: 'response_feedback_style', value: val });
        let style_pref_saved = false, style_pref_deleted = false;
        if (fb === 'down' && rawReason && STYLE_PREFS[rawReason]) {
          upsertStyle(STYLE_PREFS[rawReason]); style_pref_saved = true;
        } else {
          const rem = db.db.prepare("SELECT feedback_reason FROM turns WHERE feedback = 'down' AND feedback_reason IN ('too_long','too_brief','wrong_format') ORDER BY created_at DESC LIMIT 1").get();
          if (rem?.feedback_reason && STYLE_PREFS[rem.feedback_reason]) { upsertStyle(STYLE_PREFS[rem.feedback_reason]); }
          else {
            const delRes = continuity ? continuity.forgetMemoryAndDependents({ ownerId: config.ownerId, key: 'response_feedback_style' }) : memory.forget({ ownerId: config.ownerId, key: 'response_feedback_style' });
            style_pref_deleted = Boolean(delRes?.forgotten_count > 0 || delRes?.deleted);
          }
        }
        return sendJson(res, 200, { ok: true, turn_id: turnId, feedback: updatedTurn.feedback, feedback_reason: updatedTurn.feedback_reason, style_pref_saved, style_pref_deleted });
      }
      const contMatch = pathname.match(/^\/api\/chats\/([^/]+)\/turns\/([^/]+)\/continue$/);
      if (contMatch && method === 'POST') {
        const chatId = decodeURIComponent(contMatch[1]);
        const turnId = decodeURIComponent(contMatch[2]);
        const body = await readJsonBody(req);
        const extraSteps = Number(body.extra_steps) || 8;
        const turn = db.getTurn(turnId);
        if (!turn || turn.chat_id !== chatId) {
          return sendJson(res, 404, { error: 'Turn not found for this chat.' });
        }
        const isResumablePartial = turn.status === 'partial' && turn.error_code === 'output_token_limit';
        if (turn.status !== 'needs_continuation' && !isResumablePartial) {
          return sendJson(res, 409, { error: `Turn is not paused for continuation (status=${turn.status}).` });
        }
        if (body.mode === 'async') {
          if (runtime.isRunning(chatId)) {
            return sendJson(res, 409, { error_code: 'chat_already_running', error: 'A turn is already running in this chat.' });
          }
          runtime.continueTurn({ chatId, turnId, extraSteps, onEvent: () => {} }).catch((err) => {
            runtime.emitGlobalEvent('turn_error', {
              chat_id: chatId,
              turn_id: turnId,
              error_code: 'continuation_error',
              message: secretStore.redactText(err?.message || String(err)),
            });
          });
          return sendJson(res, 202, {
            accepted: true,
            chat_id: chatId,
            turn_id: turnId,
            active_owner: runtime.getActiveLifecycleOwner(chatId),
          });
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          ...getSecurityHeaders(),
        });
        res.flushHeaders?.();
        let closed = false;
        res.on('close', () => {
          closed = true;
        });
        const sendEvent = (eventName, payload) => {
          if (closed || res.writableEnded) return;
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        };
        try {
          await runtime.continueTurn({ chatId, turnId, extraSteps, onEvent: sendEvent });
        } catch (err) {
          sendEvent('turn_error', {
            error_code: 'continuation_error',
            message: secretStore.redactText(err?.message || String(err)),
          });
        } finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }
      const queueResumeMatch = pathname.match(/^\/api\/chats\/([^/]+)\/queue\/resume$/);
      if (queueResumeMatch && method === 'POST') {
        const chatId = decodeURIComponent(queueResumeMatch[1]);
        const result = runtime.resumeQueue(chatId);
        return sendJson(res, 200, result);
      }
      const stopAndSendMatch = pathname.match(/^\/api\/chats\/([^/]+)\/stop-and-send$/);
      if (stopAndSendMatch && method === 'POST') {
        const chatId = decodeURIComponent(stopAndSendMatch[1]);
        const body = await readJsonBody(req);
        const result = await runtime.stopAndSendAsync({
          chatId,
          userText: typeof body.text === 'string' ? body.text : '',
          attachmentIds: Array.isArray(body.attachment_ids) ? body.attachment_ids.map(String) : [],
          attachmentNames: Array.isArray(body.attachment_names) ? body.attachment_names.map(String) : [],
          fromQueueItemId: typeof body.from_queue_item_id === 'string' ? body.from_queue_item_id : null,
          clientRequestId: typeof body.client_request_id === 'string' ? body.client_request_id : null,
        });
        return sendJson(res, 202, result);
      }
      const queueMatch = pathname.match(/^\/api\/chats\/([^/]+)\/queue$/);
      if (queueMatch) {
        const chatId = decodeURIComponent(queueMatch[1]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        if (method === 'GET') {
          return sendJson(res, 200, {
            chat_id: chatId,
            queue_paused: Boolean(chat.queue_paused),
            active_owner: runtime.getActiveLifecycleOwner(chatId),
            queue_items: db.listQueueItems(chatId),
          });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          const attachmentIds = Array.isArray(body.attachment_ids) ? body.attachment_ids.map(String) : [];
          const attachmentNames = Array.isArray(body.attachment_names) ? body.attachment_names.map(String) : [];
          if (!text && attachmentIds.length === 0) {
            return sendJson(res, 400, { error: 'Queued message text or attachment is required.' });
          }
          const dupQueued = typeof body.client_request_id === 'string' && body.client_request_id.trim() ? db.findQueuedByClientRequestId(chatId, body.client_request_id.trim()) : null;
          if (dupQueued) return sendJson(res, 200, { item: dupQueued, deduplicated: true, active_owner: runtime.getActiveLifecycleOwner(chatId), queue_items: db.listQueueItems(chatId) });
          const owner = runtime.getActiveLifecycleOwner(chatId);
          const liveSettings = db.getSettings();
          const autoDispatch = Boolean(body.auto_dispatch);
          const item = db.enqueueQueueItem({
            chatId,
            text,
            attachmentIds,
            attachmentNames,
            ownerTurnId: owner.turn_id,
            id: typeof body.id === 'string' && /^q_[a-zA-Z0-9_-]{4,64}$/.test(body.id) ? body.id : null,
            provider: String(chat.provider || liveSettings.default_provider || 'ollama').toLowerCase(),
            selectedModel: chat.selected_model || (chat.provider === 'ollama' ? liveSettings.default_model : null),
            toolsEnabled: Boolean(chat.tools_enabled),
            webEnabled: Boolean(chat.web_enabled),
            settingsSnapshot: runtime.buildSubmissionSettingsSnapshot(liveSettings),
            autoDispatch,
            clientRequestId: typeof body.client_request_id === 'string' ? body.client_request_id : null,
          });
          runtime.emitGlobalEvent('queue_updated', {
            chat_id: chatId,
            queue_items: db.listQueueItems(chatId),
            queue_paused: Boolean(chat.queue_paused),
            chat_runtime: runtime.getChatRuntimeState(chatId),
          });
          if (autoDispatch) {
            runtime.scheduler.pump();
          }
          return sendJson(res, 201, {
            item: db.getQueueItem(chatId, item.id) || item,
            active_owner: runtime.getActiveLifecycleOwner(chatId),
            queue_items: db.listQueueItems(chatId),
          });
        }
        if (method === 'DELETE') {
          const cleared = db.clearQueue(chatId);
          runtime.emitGlobalEvent('queue_updated', {
            chat_id: chatId,
            queue_items: db.listQueueItems(chatId),
            queue_paused: Boolean(db.getChat(chatId)?.queue_paused),
            chat_runtime: runtime.getChatRuntimeState(chatId),
          });
          runtime.scheduler.pump();
          return sendJson(res, 200, {
            ...cleared,
            queue_items: db.listQueueItems(chatId),
          });
        }
      }
      const queueItemMatch = pathname.match(/^\/api\/chats\/([^/]+)\/queue\/([^/]+)$/);
      if (queueItemMatch) {
        const chatId = decodeURIComponent(queueItemMatch[1]);
        const itemId = decodeURIComponent(queueItemMatch[2]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = db.updateQueueItem({
            chatId,
            itemId,
            text: body.text !== undefined ? String(body.text) : undefined,
            attachmentIds: Array.isArray(body.attachment_ids) ? body.attachment_ids.map(String) : undefined,
            attachmentNames: Array.isArray(body.attachment_names) ? body.attachment_names.map(String) : undefined,
          });
          if (!updated) return sendJson(res, 404, { error: 'Queued item not found.' });
          runtime.emitGlobalEvent('queue_updated', {
            chat_id: chatId,
            queue_items: db.listQueueItems(chatId),
            queue_paused: Boolean(chat.queue_paused),
            chat_runtime: runtime.getChatRuntimeState(chatId),
          });
          return sendJson(res, 200, { item: updated, queue_items: db.listQueueItems(chatId) });
        }
        if (method === 'DELETE') {
          const reason = url.searchParams.get('reason') || 'deleted';
          const deleted = db.deleteQueueItem({ chatId, itemId, reason });
          if (!deleted) return sendJson(res, 404, { error: 'Queued item not found.' });
          runtime.emitGlobalEvent('queue_updated', {
            chat_id: chatId,
            queue_items: db.listQueueItems(chatId),
            queue_paused: Boolean(db.getChat(chatId)?.queue_paused),
            chat_runtime: runtime.getChatRuntimeState(chatId),
          });
          runtime.scheduler.pump();
          return sendJson(res, 200, { deleted: true, item: deleted, queue_items: db.listQueueItems(chatId) });
        }
      }
      const lcMatch = pathname.match(/^\/api\/chats\/([^/]+)\/lifecycle-events$/);
      if (lcMatch && method === 'GET') {
        const chatId = decodeURIComponent(lcMatch[1]);
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        const limit = Number(url.searchParams.get('limit')) || 250;
        return sendJson(res, 200, {
          chat_id: chatId,
          lifecycle_generation: chat.lifecycle_generation,
          active_owner: runtime.getActiveLifecycleOwner(chatId),
          events: db.listLifecycleEvents(chatId, { limit }),
        });
      }
      const msgMatch = pathname.match(/^\/api\/chats\/([^/]+)\/(?:messages|send)$/);
      if (msgMatch && method === 'POST') {
        const chatId = decodeURIComponent(msgMatch[1]);
        const body = await readJsonBody(req);
        const userText = typeof body.text === 'string' ? body.text : '';
        const retryFromTurnId = typeof body.retry_from_turn_id === 'string' && body.retry_from_turn_id.trim() ? body.retry_from_turn_id.trim() : null;
        const prevRetryTurn = retryFromTurnId ? db.getTurn(retryFromTurnId) : null;
        const sterileCloudConsult = Boolean(body.sterile_cloud_consult || prevRetryTurn?.disposition?.sterile_cloud_consult);
        const confirmSterileDeictic = Boolean(body.confirm_sterile_deictic);
        const retryAtts = retryFromTurnId && body.attachment_ids === undefined ? db.listAttachmentsForTurn(retryFromTurnId) : [];
        const pendingForAuto = body.attachment_ids === undefined && retryAtts.length === 0 ? db.listAttachmentsForChat(chatId).filter((a) => !a.turn_id) : retryAtts;
        const attachmentIds = Array.isArray(body.attachment_ids) ? body.attachment_ids.map(String) : pendingForAuto.map((a) => a.id);
        const attachmentNames = Array.isArray(body.attachment_names) ? body.attachment_names.map(String) : pendingForAuto.map((a) => a.filename);
        const queueItemId = typeof body.queue_item_id === 'string' && body.queue_item_id ? body.queue_item_id : null;
        if (!userText.trim() && attachmentIds.length === 0) {
          return sendJson(res, 400, { error: 'Message text or attachment is required.' });
        }
        const chat = db.getChat(chatId);
        if (!chat) return sendJson(res, 404, { error: 'Chat not found.' });
        const livePreSettings = db.getSettings();
        const effChatProvider = String(chat.provider || livePreSettings.default_provider || 'ollama').toLowerCase();
        const effChatModel =
          chat.selected_model ||
          (effChatProvider === 'vool_cloud'
            ? 'vool/mind'
            : !isCloudProvider(effChatProvider) &&
                (!livePreSettings.default_provider || livePreSettings.default_provider === effChatProvider)
              ? livePreSettings.default_model
              : null);
        if (!effChatModel && !(effChatProvider === 'openrouter' && openRouter.isConfigured())) {
          const scan = await scanLocalSetup({
            ollama,
            config,
            settings: livePreSettings,
            includeDownloads: true,
            hardwareOverride: overrides.hardwareAdviceOverride || null,
            fsRootsOverride: overrides.setupFsRootsOverride || null,
          });
          let activeChatAfterScan = chat;
          if (scan.ready && scan.ready_provider && scan.ready_model) {
            if (scan.ready_provider === 'local_openai' && scan.ready_base_url) {
              localOpenAi.setBaseUrl(scan.ready_base_url);
              if (!config.localOpenAiBaseUrlOverride) {
                try {
                  db.updateSettings({ local_openai_base_url: scan.ready_base_url });
                } catch {
                }
              }
            }
            if (!livePreSettings.default_model) {
              db.updateSettings({
                default_provider: scan.ready_provider,
                default_model: scan.ready_model,
              });
            }
            activeChatAfterScan = db.updateChat(chatId, {
              provider: scan.ready_provider,
              selected_model: scan.ready_model,
            });
          }
          if (
            activeChatAfterScan &&
            activeChatAfterScan.title_source !== 'user' &&
            isProvisionalGreetingTitle(activeChatAfterScan.title) &&
            userText.trim()
          ) {
            activeChatAfterScan = db.updateChat(chatId, {
              title: deriveDeterministicTitle(userText.trim()),
              title_source: 'derived',
            });
          }
          const setupTurn = db.createTurn({
            chatId,
            userText: userText.trim() || 'Setup check',
            provider: scan.ready_provider || effChatProvider,
            requestedModel: scan.ready_model || 'setup-advisor',
            modelDigest: null,
          });
          const asksKeychainCmd = /\b(?:keychain|keyring|secret-tool|openrouter|api\s*key|terminal\s*command|paste\s*key)\b/i.test(
            userText,
          );
          const activePlatform = scan.advice?.hardware?.platform || process.platform;
          const osCmd = buildOsSecretStoreCommand({
            platform: activePlatform,
            secretKey: 'openrouter_api_key',
          });
          const setupReplyText = asksKeychainCmd
            ? `${scan.summary_message}\n\nTo save your OpenRouter key directly into **${osCmd.os_label}** from Terminal (hidden input, zero shell history):\n\`\`\`bash\n${osCmd.command}\n\`\`\`\n${osCmd.verify_hint}`
            : scan.summary_message;
          const savedSetupTurn = db.updateTurn(setupTurn.id, {
            status: 'completed',
            reported_model: 'deterministic-setup-advisor',
            assistant_text: setupReplyText,
            metrics_json: {
              provider: 'setup_advisor',
              provider_calls: 0,
              tool_calls: 0,
              retries: 0,
              wall_ms: 1,
              active_work_ms: 1,
              queue_wait_ms: 0,
              approval_wait_ms: 0,
              end_to_end_wall_ms: 1,
              zero_llm_setup_intercept: true,
            },
            disposition_json: {
              record_integrity: 'intact',
              fulfillment: 'completed',
              reason: 'zero_llm_setup_advisor',
            },
            completed_at: nowIso(),
          });
          runtime.emitGlobalEvent('turn_completed', {
            chat_id: chatId,
            turn: savedSetupTurn,
            setup_scan: scan,
          });
          runtime.emitGlobalEvent('chats_changed', { chat_id: chatId });
          if (body.close_paused_continuation === true && !runtime.isRunning(chatId) && runtime.getActiveLifecycleOwner(chatId).phase === 'needs_continuation') {
          runtime.cancelChat(chatId, { reason: 'superseded_by_new_message' });
        }
        if (body.mode === 'async' || body.enqueue_if_busy === true) {
            return sendJson(res, 200, {
              action: 'setup_intercepted',
              intercepted_setup: true,
              connected: scan.ready,
              scan,
              turn: savedSetupTurn,
              chat: activeChatAfterScan,
              queue_items: db.listQueueItems(chatId),
              chat_runtime: runtime.getChatRuntimeState(chatId),
              scheduler: runtime.getSchedulerSnapshot(),
            });
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            ...getSecurityHeaders(),
          });
          res.flushHeaders?.();
          res.write(
            `event: turn_started\ndata: ${JSON.stringify({
              turn_id: savedSetupTurn.id,
              chat_id: chatId,
              seq: savedSetupTurn.seq,
              provider: savedSetupTurn.provider,
              requested_model: savedSetupTurn.requested_model,
              zero_llm_setup_intercept: true,
            })}\n\n`,
          );
          res.write(
            `event: content_delta\ndata: ${JSON.stringify({
              turn_id: savedSetupTurn.id,
              text: scan.summary_message,
            })}\n\n`,
          );
          res.write(
            `event: turn_completed\ndata: ${JSON.stringify({
              turn: savedSetupTurn,
              setup_scan: scan,
              chat: activeChatAfterScan,
            })}\n\n`,
          );
          res.end();
          return;
        }
        if (body.close_paused_continuation === true && !runtime.isRunning(chatId) && runtime.getActiveLifecycleOwner(chatId).phase === 'needs_continuation') {
          runtime.cancelChat(chatId, { reason: 'superseded_by_new_message' });
        }
        if (body.mode === 'async' || body.enqueue_if_busy === true) {
          const result = runtime.submitMessageAsync({
            chatId,
            userText,
            attachmentIds,
            attachmentNames,
            clientRequestId: typeof body.client_request_id === 'string' ? body.client_request_id : null,
            retryFromTurnId,
            sterileCloudConsult,
            confirmSterileDeictic,
          });
          return sendJson(res, 202, result);
        }
        const activeOwner = runtime.getActiveLifecycleOwner(chatId);
        if (activeOwner.active) {
          return sendJson(res, 409, {
            error_code: 'chat_owner_active',
            error:
              activeOwner.phase === 'waiting_approval'
                ? 'A pending approval turn owns this chat. Approve, deny, or explicitly cancel it before sending a new turn.'
                : activeOwner.phase === 'executing_effect'
                  ? 'An approved operation is currently executing in this chat. Wait for it to finish or cancel it first.'
                  : 'A turn already owns this chat. Enqueue your message or stop the active turn first.',
            active_owner: activeOwner,
          });
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          ...getSecurityHeaders(),
        });
        res.flushHeaders?.();
        let closed = false;
        res.on('close', () => {
          closed = true;
        });
        const sendEvent = (eventName, payload) => {
          if (closed || res.writableEnded) return;
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        };
        try {
          await runtime.runTurn({
            chatId,
            userText,
            attachmentIds,
            queueItemId,
            retryFromTurnId,
            sterileCloudConsult,
            confirmSterileDeictic,
            onEvent: sendEvent,
          });
        } catch (err) {
          sendEvent('turn_error', {
            error_code: err?.errorCode || 'request_error',
            message: secretStore.redactText(err?.message || String(err)),
          });
        } finally {
          if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }
      const cancelMatch = pathname.match(/^\/api\/chats\/([^/]+)\/(?:cancel|stop)$/);
      if (cancelMatch && method === 'POST') {
        const chatId = decodeURIComponent(cancelMatch[1]);
        const body = await readJsonBody(req).catch(() => ({}));
        const result = await runtime.cancelChatAsync(chatId, {
          reason: typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'cancelled_by_user',
          turnId: typeof body?.turn_id === 'string' && body.turn_id.trim() ? body.turn_id.trim() : null,
          pauseQueue: Boolean(body?.pause_queue),
        });
        return sendJson(res, 200, result);
      }
      const turnMatch = pathname.match(/^\/api\/turns\/([^/]+)\/details$/);
      if (turnMatch && method === 'GET') {
        const turnId = decodeURIComponent(turnMatch[1]);
        const turn = db.getTurn(turnId);
        if (!turn) return sendJson(res, 404, { error: 'Turn not found.' });
        const provider_calls = db.listProviderCallsForTurn(turnId);
        const tool_calls = db.listToolCallsForTurn(turnId);
        const plans = authority.listPlansForTurn(turnId);
        return sendJson(res, 200, { turn, provider_calls, tool_calls, plans });
      }
      return sendJson(res, 404, { error: 'Not found.' });
    } catch (err) {
      const code =
        err instanceof ExtensionError
          ? err.statusCode || 400
          : err instanceof WorkspaceError
            ? err.code === 'restore_conflict_exists'
              ? 409
              : err.code === 'not_found'
                ? 404
                : 400
            : Number(err?.statusCode) || 500;
      const safeMsg = secretStore.redactText(err?.message || 'Internal server error.');
      const errCode =
        err instanceof ExtensionError || err instanceof WorkspaceError
          ? err.code
          : typeof err?.error_code === 'string'
            ? err.error_code
            : null;
      if (!res.headersSent) {
        return sendJson(res, code, {
          error: safeMsg,
          ...(errCode ? { error_code: errCode } : {}),
        });
      }
      if (!res.writableEnded) {
        res.end();
      }
    }
  });
  return {
    server,
    config,
    db,
    secretStore,
    ollama,
    openRouter,
    voolCloud,
    localOpenAi,
    vault,
    authority,
    memory,
    continuity,
    extensionManager,
    labFlags,
    toolExecutor,
    runtime,
    provenance,
    launchInstanceId,
    sessionToken,
    requireSessionAuth,
    getBootNonce: () => getActiveBootNonce(),
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
          db.getSelfPort = () => actualPort;
          if (typeof authority.setBlockedLoopbackPorts === 'function') {
            authority.setBlockedLoopbackPorts([actualPort]);
          }
          extensionManager.setBlockedLoopbackPorts?.([actualPort]);
          try {
            extensionManager.syncManagedSkillsOnBoot?.();
          } catch {
          }
          if (!isTestEphemeral) Promise.resolve().then(() => ollama.autoStartEngineFn?.()).catch(() => {});
          if (!isTestEphemeral || overrides.autoProvisionSavedKeys) {
            Promise.resolve()
              .then(async () => {
                if (secretStore.hasSecret('exa_api_key')) {
                  await syncIntegrationsAfterSecretSave('exa_api_key', { isBootSync: true });
                } else if (secretStore.hasSecret('brave_search_api_key')) {
                  await syncIntegrationsAfterSecretSave('brave_search_api_key', { isBootSync: true });
                } else if (secretStore.hasSecret('tavily_api_key')) {
                  await syncIntegrationsAfterSecretSave('tavily_api_key', { isBootSync: true });
                }
                const extSecrets = secretStore.listConfiguredExtensionSecrets?.() || [];
                if (extSecrets.some((s) => s.extensionId === 'fal-media' && s.envNames.includes('FAL_KEY'))) {
                  await syncIntegrationsAfterSecretSave('ext:fal-media:FAL_KEY', { isBootSync: true });
                }
              })
              .catch(() => {});
          }
          runtime.recoverQueuedOnStartup();
          if (isTauriDesktopShell) {
            writeTauriDesktopInstanceFile({
              tauriInstanceFile,
              launchInstanceId,
              actualPort,
              config,
              sessionToken,
              startedAt,
            });
          }
          resolve({
            host: config.host,
            port: actualPort,
            url: `http://${config.host}:${actualPort}`,
            sessionToken,
            bootNonce,
          });
        });
      });
    },
    async stop() {
      if (followupWatchTimer) clearInterval(followupWatchTimer);
      unsubRuntimeAlerts?.(); for (const tm of approvalPushTimers.values()) clearTimeout(tm); approvalPushTimers.clear();
      if (bootNonceExpiryTimer) {
        clearTimeout(bootNonceExpiryTimer);
        bootNonceExpiryTimer = null;
      }
      for (const client of Array.from(sseClients)) {
        client.close();
      }
      sseClients.clear();
      await runtime.shutdown({ waitMs: 900 });
      try {
        extensionManager.shutdown();
      } catch {
      }
      if (isTauriDesktopShell) removeOwnTauriDesktopInstanceFile(tauriInstanceFile, launchInstanceId);
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => {
          try {
            db.db?.exec?.('PRAGMA wal_checkpoint(TRUNCATE);');
            db.close();
          } catch {
          }
          resolve();
        });
      });
    },
  };
}
export function isDirectCliEntry(metaUrl = import.meta.url, argv1 = process.argv[1], platform = process.platform) {
  if (!argv1) return false;
  if (platform === 'win32' && process.platform !== 'win32') {
    const normWin = path.win32.resolve(String(argv1)).replace(/\\/g, '/').replace(/^\/+/, '');
    const fallbackHref = `file:///${normWin}`;
    return String(metaUrl).toLowerCase() === fallbackHref.toLowerCase();
  }
  try {
    const selfReal = fs.realpathSync.native(fileURLToPath(metaUrl));
    const argReal = fs.realpathSync.native(path.resolve(argv1));
    return platform === 'win32' ? selfReal.toLowerCase() === argReal.toLowerCase() : selfReal === argReal;
  } catch {
    const fallbackHref = pathToFileURL(path.resolve(argv1)).href;
    return platform === 'win32' ? metaUrl.toLowerCase() === fallbackHref.toLowerCase() : metaUrl === fallbackHref;
  }
}
const isMain = isDirectCliEntry();
if (isMain) {
  Promise.all([readStdinHandshake(), verifyRuntimePrerequisites()])
    .then(([hs, prereq]) => {
      if (!prereq.ok) {
        console.error(`[GOBLIN] Prerequisite check failed: ${prereq.message}`);
        process.exit(1);
      }
      const app = createGoblinServer({ ...(hs.session_token ? { sessionToken: hs.session_token } : {}), ...(hs.boot_nonce ? { bootNonce: hs.boot_nonce } : {}) });
      return app.start().then(({ url }) => ({ app, url }));
    })
    .then(({ app, url }) => {
      console.log(`[GOBLIN] VOOL 1.0 GOBLIN listening at ${url}`);
      if (process.env.GOBLIN_DESKTOP_SHELL !== 'tauri-v2' && app.requireSessionAuth && app.getBootNonce?.()) {
        console.log(`[GOBLIN] Open browser session URL (one-time boot token): ${url}/?boot=${app.getBootNonce()}`);
      }
      console.log(`[GOBLIN] Instance: ${app.launchInstanceId} (PID ${process.pid})`);
      console.log(`[GOBLIN] Mode: ${app.config.dataLocationMode}`);
      console.log(`[GOBLIN] Profile: ${app.config.profileDir}`);
      console.log(`[GOBLIN] Database: ${app.config.dbPath}`);
      console.log(`[GOBLIN] Workspace base: ${app.config.workspaceBase}`);
      console.log(`[GOBLIN] Ollama: ${app.config.ollamaUrl}`);
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log('\n[GOBLIN] Shutting down cleanly...');
        try {
          await app.stop();
        } finally {
          process.exit(0);
        }
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      if (process.platform === 'win32') {
        process.once('SIGBREAK', shutdown);
      }
      if (process.env.GOBLIN_DESKTOP_SHELL === 'tauri-v2') {
        process.stdin.resume();
        process.stdin.once('end', shutdown);
        process.stdin.once('close', shutdown);
        const parentPid = Number(process.env.GOBLIN_PARENT_PID || 0);
        if (Number.isInteger(parentPid) && parentPid > 1) {
          const parentWatch = setInterval(() => {
            try {
              process.kill(parentPid, 0);
            } catch {
              shutdown();
            }
          }, 1500);
          parentWatch.unref();
        }
      }
    })
    .catch((err) => {
      console.error('[GOBLIN] Failed to start:', err?.message || err);
      process.exit(1);
    });
}