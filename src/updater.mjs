import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isLoopbackOpenAiUrl } from './config.mjs';
import {
  applyVerifiedRuntimePatch,
  buildRuntimePatchArchiveBuffer,
  pruneCompletedUpdateInstallers,
} from './local/runtime_patch_bundle.mjs';

export {
  applyVerifiedRuntimePatch,
  buildRuntimePatchArchiveBuffer,
  pruneCompletedUpdateInstallers,
};

export const DEFAULT_UPDATE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEApprTYJ0kKviMyxDONLMv2lfw9pESNAzenXVw8y5NP4E=
-----END PUBLIC KEY-----`;
export const PRIMARY_DEFAULT_MANIFEST_URL = 'https://vool.dev/releases/goblin-desktop-latest.json';
export const FALLBACK_GITHUB_MANIFEST_URL = 'https://github.com/Parad0x-Labs/vool/releases/latest/download/goblin-desktop-latest.json';

export const UPDATE_PRESERVATION_NOTICE =
  '100% of your chats, memories, skills, Vault backups, and Keychain secrets in VOOL-Goblin are preserved across updates.';

const SAFE_UPDATE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const SHA3_512_HEX_RE = /^[a-f0-9]{128}$/i;
const MAX_UPDATE_PACKAGE_BYTES = 512 * 1024 * 1024; // 512 MiB cap

export function canonicalizeJsonValue(val) {
  if (val === null || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map((item) => canonicalizeJsonValue(item)).join(',')}]`;
  }
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJsonValue(val[k])}`).join(',')}}`;
}

export function buildUpdateManifestSigningPayload(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Update manifest must be a JSON object.');
  }
  const clean = {};
  for (const [k, v] of Object.entries(manifest)) {
    if (k === 'signature_ed25519') continue;
    clean[k] = v;
  }
  return canonicalizeJsonValue(clean);
}

export function signUpdateManifest(manifestWithoutSig, privateKeyPem) {
  const payload = buildUpdateManifestSigningPayload(manifestWithoutSig);
  const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privateKeyPem);
  return {
    ...manifestWithoutSig,
    signature_ed25519: sig.toString('base64'),
  };
}

function decodeEd25519Signature(rawSig) {
  const s = typeof rawSig === 'string' ? rawSig.trim() : '';
  if (!s) return null;
  if (/^[a-f0-9]{128}$/i.test(s)) {
    return Buffer.from(s, 'hex');
  }
  try {
    const buf = Buffer.from(s, 'base64');
    return buf.length === 64 ? buf : null;
  } catch {
    return null;
  }
}

export function verifyUpdateManifestSignature(manifest, publicKeyPem = DEFAULT_UPDATE_PUBLIC_KEY_PEM) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, error_code: 'invalid_manifest', error: 'Update manifest is not a valid JSON object.' };
  }
  const sigBuf = decodeEd25519Signature(manifest.signature_ed25519);
  if (!sigBuf) {
    return {
      ok: false,
      error_code: 'signature_invalid',
      error: 'Update manifest is missing a valid 64-byte Ed25519 signature.',
    };
  }
  try {
    const payload = buildUpdateManifestSigningPayload(manifest);
    const keyPem = String(publicKeyPem || DEFAULT_UPDATE_PUBLIC_KEY_PEM).trim();
    const verified = crypto.verify(null, Buffer.from(payload, 'utf8'), keyPem, sigBuf);
    if (!verified) {
      return {
        ok: false,
        error_code: 'signature_invalid',
        error: 'Update manifest Ed25519 signature verification failed.',
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error_code: 'signature_invalid',
      error: `Ed25519 verification error: ${err?.message || 'invalid signature or public key'}`,
    };
  }
}

function parseSemverParts(rawVersion) {
  const s = String(rawVersion || '').trim().replace(/^v/i, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

export function compareUpdateSemver(verA, verB) {
  const a = parseSemverParts(verA);
  const b = parseSemverParts(verB);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1; // clean release > prerelease
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const pa = a.prerelease[i];
    const pb = b.prerelease[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa) ? Number(pa) : NaN;
    const nb = /^\d+$/.test(pb) ? Number(pb) : NaN;
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      return na > nb ? 1 : -1;
    }
    if (Number.isFinite(na)) return -1;
    if (Number.isFinite(nb)) return 1;
    return pa > pb ? 1 : -1;
  }
  return 0;
}

export function formatShortUpdateVersion(rawVersion) {
  const p = parseSemverParts(rawVersion);
  if (!p) return String(rawVersion || '').trim();
  return p.patch > 0 ? `${p.major}.${p.minor}.${p.patch}` : `${p.major}.${p.minor}`;
}

export const MACOS_CODESIGN_VERIFY_ARGS = Object.freeze(['--verify', '--deep', '--strict']);
export const WINDOWS_NSIS_INPLACE_UPDATE_ARGS = Object.freeze(['/UPDATE', '/P', '/R']);

export function resolveEffectiveAppVersion(
  appVersion,
  desktopBinaryVersion = process.env.GOBLIN_DESKTOP_BINARY_VERSION,
  { runtimeOverlayActive = process.env.GOBLIN_RUNTIME_OVERLAY_ACTIVE === '1' } = {},
) {
  const cleanApp = String(appVersion || '').trim().replace(/^v/i, '');
  const cleanBin = String(desktopBinaryVersion || '').trim().replace(/^v/i, '');
  if (!cleanBin || !parseSemverParts(cleanBin) || !parseSemverParts(cleanApp)) {
    return cleanApp || String(appVersion || '').trim();
  }
  if (runtimeOverlayActive && compareUpdateSemver(cleanApp, cleanBin) > 0) {
    return cleanApp;
  }
  return compareUpdateSemver(cleanBin, cleanApp) < 0 ? cleanBin : cleanApp;
}

function isAllowedUpdateAssetUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && isLoopbackOpenAiUrl(s)) return true;
    return false;
  } catch {
    return false;
  }
}

function validatePlatformAsset(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, error_code: 'invalid_platform_asset', error: 'Platform asset entry is missing or malformed.' };
  }
  const filename = String(entry.filename || '').trim();
  if (!filename || filename.includes('..') || !SAFE_UPDATE_FILENAME_RE.test(filename)) {
    return { ok: false, error_code: 'invalid_filename', error: 'Update asset filename failed safety validation.' };
  }
  const sha256 = String(entry.sha256 || '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(sha256)) {
    return { ok: false, error_code: 'invalid_sha256', error: 'Update asset sha256 must be a 64-char hex digest.' };
  }
  const rawSha3 = entry.sha3_512 !== undefined && entry.sha3_512 !== null ? String(entry.sha3_512).trim().toLowerCase() : '';
  if (rawSha3 && !SHA3_512_HEX_RE.test(rawSha3)) {
    return { ok: false, error_code: 'invalid_sha3_512', error: 'Update asset sha3_512 must be a 128-char hex digest.' };
  }
  const sizeBytes = Number(entry.size_bytes);
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_UPDATE_PACKAGE_BYTES) {
    return { ok: false, error_code: 'invalid_size_bytes', error: 'Update asset size_bytes is invalid or exceeds 512 MiB cap.' };
  }
  const url = String(entry.url || '').trim();
  if (!isAllowedUpdateAssetUrl(url)) return { ok: false, error_code: 'insecure_download_url', error: 'Update asset URL must use HTTPS (or loopback HTTP in local tests).' };
  return { ok: true, asset: { url, sha256, ...(rawSha3 ? { sha3_512: rawSha3 } : {}), size_bytes: sizeBytes, filename } };
}

async function fetchWithHttpsRedirectGuard(initialUrl, fetchOpts, fetchImpl = globalThis.fetch, maxHops = 5) {
  let curUrl = String(initialUrl || '').trim();
  const startedHttps = curUrl.toLowerCase().startsWith('https://');
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const res = await fetchImpl(curUrl, { ...fetchOpts, redirect: 'manual' });
    const status = Number(res?.status || 0);
    const loc = status >= 300 && status < 400 && typeof res?.headers?.get === 'function' ? res.headers.get('location') : null;
    if (loc) {
      try { await res.body?.cancel?.(); } catch {}
      let nextUrl;
      try { nextUrl = new URL(loc, curUrl).toString(); } catch { return { insecureRedirect: true, res: null }; }
      if ((startedHttps && !nextUrl.toLowerCase().startsWith('https://')) || !isAllowedUpdateAssetUrl(nextUrl)) {
        return { insecureRedirect: true, res: null };
      }
      curUrl = nextUrl;
      continue;
    }
    if (startedHttps && typeof res?.url === 'string' && res.url.length > 0 && !res.url.toLowerCase().startsWith('https://')) {
      try { await res.body?.cancel?.(); } catch {}
      return { insecureRedirect: true, res: null };
    }
    return { insecureRedirect: false, res };
  }
  throw new Error('Too many HTTP redirects while fetching update resource.');
}

async function fetchAndVerifySignedManifest({
  manifestUrl,
  _triedFallback = false,
  publicKeyPem,
  platformKey = null,
  currentVersion = null,
  desktopBinaryVersion = process.env.GOBLIN_DESKTOP_BINARY_VERSION,
  timeoutMs = 8000,
  fetchImpl = globalThis.fetch,
}) {
  if (!isAllowedUpdateAssetUrl(manifestUrl)) return { ok: false, offline: false, error_code: 'insecure_manifest_url', error: 'Update manifest URL must use HTTPS (or loopback HTTP in local tests).' };
  let res;
  try {
    const hopRes = await fetchWithHttpsRedirectGuard(manifestUrl, { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) }, fetchImpl);
    if (hopRes.insecureRedirect) {
      return { ok: false, offline: false, error_code: 'insecure_redirect_blocked', error: 'Update manifest HTTPS request was redirected to a non-HTTPS URL.' };
    }
    res = hopRes.res;
  } catch (err) {
    if (!_triedFallback && manifestUrl === PRIMARY_DEFAULT_MANIFEST_URL) {
      return fetchAndVerifySignedManifest({ manifestUrl: FALLBACK_GITHUB_MANIFEST_URL, _triedFallback: true, publicKeyPem, platformKey, currentVersion, desktopBinaryVersion, timeoutMs, fetchImpl });
    }
    return { ok: false, offline: true, error_code: 'update_manifest_unreachable', error: err?.message || 'Unable to reach update manifest URL.' };
  }
  if (!res.ok) {
    if (!_triedFallback && manifestUrl === PRIMARY_DEFAULT_MANIFEST_URL) {
      return fetchAndVerifySignedManifest({ manifestUrl: FALLBACK_GITHUB_MANIFEST_URL, _triedFallback: true, publicKeyPem, platformKey, currentVersion, desktopBinaryVersion, timeoutMs, fetchImpl });
    }
    return { ok: false, offline: true, error_code: 'update_manifest_http_error', status: res.status, error: `Update manifest returned HTTP ${res.status}.` };
  }

  let manifest;
  try {
    manifest = await res.json();
  } catch {
    if (!_triedFallback && manifestUrl === PRIMARY_DEFAULT_MANIFEST_URL) {
      return fetchAndVerifySignedManifest({ manifestUrl: FALLBACK_GITHUB_MANIFEST_URL, _triedFallback: true, publicKeyPem, platformKey, currentVersion, desktopBinaryVersion, timeoutMs, fetchImpl });
    }
    return { ok: false, offline: false, error_code: 'invalid_manifest_json', error: 'Update manifest response was not valid JSON.' };
  }
  const sigCheck = verifyUpdateManifestSignature(manifest, publicKeyPem || DEFAULT_UPDATE_PUBLIC_KEY_PEM);
  if (!sigCheck.ok) {
    if (!_triedFallback && manifestUrl === PRIMARY_DEFAULT_MANIFEST_URL) {
      return fetchAndVerifySignedManifest({ manifestUrl: FALLBACK_GITHUB_MANIFEST_URL, _triedFallback: true, publicKeyPem, platformKey, currentVersion, desktopBinaryVersion, timeoutMs, fetchImpl });
    }
    return { ok: false, offline: false, error_code: 'signature_invalid', error: sigCheck.error };
  }
  const latestVersion = String(manifest.version || '').trim();
  if (!parseSemverParts(latestVersion)) return { ok: false, offline: false, error_code: 'invalid_manifest_version', error: 'Signed update manifest contains an invalid semver version.' };
  const platforms = Object.create(null);
  if (manifest.platforms && typeof manifest.platforms === 'object' && !Array.isArray(manifest.platforms)) {
    for (const k of Object.keys(manifest.platforms)) {
      if (Object.hasOwn(manifest.platforms, k) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
        platforms[k] = manifest.platforms[k];
      }
    }
  }
  const effectivePlatformKey = platformKey || `${process.platform}-${process.arch}`;
  const winAlias = effectivePlatformKey === 'win32-x64' ? 'windows-x64' : effectivePlatformKey === 'windows-x64' ? 'win32-x64' : null;
  const rawEntry =
    (Object.hasOwn(platforms, effectivePlatformKey) ? platforms[effectivePlatformKey] : null) ||
    (winAlias && Object.hasOwn(platforms, winAlias) ? platforms[winAlias] : null) ||
    (Object.hasOwn(platforms, `${process.platform}-universal`) ? platforms[`${process.platform}-universal`] : null);
  let validatedAsset = null;
  const cleanBinVer = String(desktopBinaryVersion || '').trim().replace(/^v/i, '');
  if (
    manifest.runtime_patch &&
    typeof manifest.runtime_patch === 'object' &&
    !Array.isArray(manifest.runtime_patch) &&
    cleanBinVer &&
    parseSemverParts(cleanBinVer) &&
    parseSemverParts(manifest.runtime_patch.min_binary_version) &&
    compareUpdateSemver(cleanBinVer, manifest.runtime_patch.min_binary_version) >= 0
  ) {
    const patchCheck = validatePlatformAsset(manifest.runtime_patch);
    if (patchCheck.ok && patchCheck.asset.filename.endsWith('.vpatch.gz')) {
      validatedAsset = { ...patchCheck.asset, is_runtime_patch: true, min_binary_version: String(manifest.runtime_patch.min_binary_version).trim().replace(/^v/i, '') };
    }
  }
  if (!validatedAsset && rawEntry) {
    const assetCheck = validatePlatformAsset(rawEntry);
    if (!assetCheck.ok) return { ok: false, offline: false, error_code: assetCheck.error_code, error: assetCheck.error };
    validatedAsset = assetCheck.asset;
  }
  if (!_triedFallback && manifestUrl === PRIMARY_DEFAULT_MANIFEST_URL && currentVersion && compareUpdateSemver(latestVersion, currentVersion) <= 0) {
    const fb = await fetchAndVerifySignedManifest({ manifestUrl: FALLBACK_GITHUB_MANIFEST_URL, _triedFallback: true, publicKeyPem, platformKey, currentVersion, desktopBinaryVersion, timeoutMs, fetchImpl });
    if (fb.ok && compareUpdateSemver(fb.latestVersion, latestVersion) > 0) return fb;
  }
  return { ok: true, manifest, latestVersion, platformKey: effectivePlatformKey, platformAsset: validatedAsset };
}

export async function checkForSignedUpdate({
  manifestUrl,
  publicKeyPem = null,
  currentVersion,
  desktopBinaryVersion = process.env.GOBLIN_DESKTOP_BINARY_VERSION,
  platformKey = null,
  silent = false,
  timeoutMs = 8000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const effectiveVersion = resolveEffectiveAppVersion(currentVersion, desktopBinaryVersion);
  const verified = await fetchAndVerifySignedManifest({ manifestUrl, publicKeyPem: publicKeyPem || DEFAULT_UPDATE_PUBLIC_KEY_PEM, platformKey, currentVersion: effectiveVersion, desktopBinaryVersion, timeoutMs, fetchImpl });
  if (!verified.ok) {
    if (silent && verified.offline) return { ok: true, checked: false, offline: true, update_available: false, current_version: effectiveVersion };
    return { ok: false, checked: false, offline: Boolean(verified.offline), update_available: false, current_version: effectiveVersion, error_code: verified.error_code, error: verified.error };
  }
  const isNewer = compareUpdateSemver(verified.latestVersion, effectiveVersion) > 0;
  return {
    ok: true, checked: true, verified_manifest: true, signature_algorithm: 'Ed25519', current_version: effectiveVersion,
    latest_version: verified.latestVersion, short_version: formatShortUpdateVersion(verified.latestVersion),
    update_available: Boolean(isNewer && verified.platformAsset),
    published_at: typeof verified.manifest.published_at === 'string' ? verified.manifest.published_at : null,
    notes_summary: typeof verified.manifest.notes_summary === 'string' ? verified.manifest.notes_summary.slice(0, 2000) : '',
    platform_key: verified.platformKey, platform_asset: verified.platformAsset, preservation_notice: UPDATE_PRESERVATION_NOTICE,
  };
}

export async function downloadAndVerifySignedUpdate({
  manifestUrl,
  publicKeyPem = null,
  currentVersion,
  desktopBinaryVersion = process.env.GOBLIN_DESKTOP_BINARY_VERSION,
  profileDir,
  platformKey = null,
  timeoutMs = 120_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const effectiveVersion = resolveEffectiveAppVersion(currentVersion, desktopBinaryVersion);
  const verified = await fetchAndVerifySignedManifest({ manifestUrl, publicKeyPem: publicKeyPem || DEFAULT_UPDATE_PUBLIC_KEY_PEM, platformKey, currentVersion: effectiveVersion, desktopBinaryVersion, timeoutMs: Math.min(10_000, timeoutMs), fetchImpl });
  if (!verified.ok) return { ok: false, verified: false, error_code: verified.error_code, error: verified.error };
  if (effectiveVersion && compareUpdateSemver(verified.latestVersion, effectiveVersion) <= 0) {
    return {
      ok: false, verified: false, error_code: 'downgrade_blocked', current_version: effectiveVersion, latest_version: verified.latestVersion,
      error: `Refusing to download older or equal version (${verified.latestVersion} <= ${effectiveVersion}).`,
    };
  }
  if (!verified.platformAsset) return { ok: false, verified: false, error_code: 'platform_not_supported', error: `No signed update package found for platform ${verified.platformKey}.` };

  const asset = verified.platformAsset;
  const updatesDir = path.join(profileDir, 'updates');
  fs.mkdirSync(updatesDir, { recursive: true, mode: 0o700 });
  const finalPath = path.join(updatesDir, asset.filename);
  const receiptPath = path.join(updatesDir, `${asset.filename}.verified.json`);
  const partPath = path.join(updatesDir, `.${asset.filename}.${crypto.randomBytes(6).toString('hex')}.part`);

  if (fs.existsSync(finalPath)) {
    try {
      const st = fs.statSync(finalPath);
      if (st.isFile() && st.size === asset.size_bytes) {
        const cachedBuf = fs.readFileSync(finalPath);
        const existingSha = crypto.createHash('sha256').update(cachedBuf).digest('hex');
        const existingSha3 = crypto.createHash('sha3-512').update(cachedBuf).digest('hex');
        if (existingSha === asset.sha256 && (!asset.sha3_512 || existingSha3 === asset.sha3_512)) {
          fs.writeFileSync(receiptPath, `${JSON.stringify({ version: verified.latestVersion, filename: asset.filename, sha256: existingSha, sha3_512: existingSha3, size_bytes: st.size, verified_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
          return { ok: true, verified: true, cached: true, current_version: effectiveVersion, version: verified.latestVersion, short_version: formatShortUpdateVersion(verified.latestVersion), filename: asset.filename, file_path: finalPath, sha256: existingSha, sha3_512: existingSha3, size_bytes: st.size, preservation_notice: UPDATE_PRESERVATION_NOTICE };
        }
      }
    } catch {}
  }

  let res;
  try {
    const hopRes = await fetchWithHttpsRedirectGuard(asset.url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) }, fetchImpl);
    if (hopRes.insecureRedirect) {
      return { ok: false, verified: false, error_code: 'insecure_redirect_blocked', error: 'Update binary HTTPS download was redirected to a non-HTTPS URL.' };
    }
    res = hopRes.res;
  } catch (err) {
    return { ok: false, verified: false, error_code: 'download_unreachable', error: err?.message || 'Failed to download update package.' };
  }
  if (!res.ok || !res.body) return { ok: false, verified: false, error_code: 'download_http_error', status: res.status, error: `Update package download returned HTTP ${res.status}.` };

  const hasher = crypto.createHash('sha256'), hasher3 = crypto.createHash('sha3-512');
  let receivedBytes = 0, fd = null;
  const cleanupPart = () => {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} fd = null; }
    try { fs.rmSync(partPath, { force: true }); } catch {}
  };

  try {
    fd = fs.openSync(partPath, 'wx', 0o600);
    const reader = res.body.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      receivedBytes += value.byteLength;
      if (receivedBytes > asset.size_bytes) {
        await reader.cancel().catch(() => {});
        cleanupPart();
        return { ok: false, verified: false, error_code: 'size_mismatch', expected_size_bytes: asset.size_bytes, actual_size_bytes: receivedBytes, error: `Downloaded update exceeded signed size_bytes (${asset.size_bytes}).` };
      }
      hasher.update(value);
      hasher3.update(value);
      fs.writeSync(fd, value);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
  } catch (err) {
    cleanupPart();
    return { ok: false, verified: false, error_code: 'download_stream_failed', error: err?.message || 'Interrupted while downloading update package.' };
  }

  if (receivedBytes !== asset.size_bytes) {
    cleanupPart();
    return { ok: false, verified: false, error_code: 'size_mismatch', expected_size_bytes: asset.size_bytes, actual_size_bytes: receivedBytes, error: `Update package size mismatch (expected ${asset.size_bytes} bytes, got ${receivedBytes}).` };
  }

  const actualSha256 = hasher.digest('hex').toLowerCase(), actualSha3 = hasher3.digest('hex').toLowerCase();
  if (actualSha256 !== asset.sha256) {
    cleanupPart();
    return { ok: false, verified: false, error_code: 'sha256_mismatch', expected_sha256: asset.sha256, actual_sha256: actualSha256, error: 'Update package SHA-256 checksum mismatch — unverified file discarded.' };
  }
  if (asset.sha3_512 && actualSha3 !== asset.sha3_512) {
    cleanupPart();
    return { ok: false, verified: false, error_code: 'sha3_512_mismatch', expected_sha3_512: asset.sha3_512, actual_sha3_512: actualSha3, error: 'Update package SHA3-512 post-quantum checksum mismatch — unverified file discarded.' };
  }

  const recheckSig = verifyUpdateManifestSignature(verified.manifest, publicKeyPem || DEFAULT_UPDATE_PUBLIC_KEY_PEM);
  if (!recheckSig.ok) { cleanupPart(); return { ok: false, verified: false, error_code: 'signature_invalid', error: recheckSig.error }; }

  fs.renameSync(partPath, finalPath);
  fs.writeFileSync(receiptPath, `${JSON.stringify({ version: verified.latestVersion, filename: asset.filename, sha256: actualSha256, sha3_512: actualSha3, size_bytes: receivedBytes, verified_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  try {
    for (const oldName of fs.readdirSync(updatesDir)) {
      if (oldName !== asset.filename && oldName !== `${asset.filename}.verified.json` && /^(?:VOOL_|vool-goblin-)/i.test(oldName)) {
        fs.rmSync(path.join(updatesDir, oldName), { force: true });
      }
    }
  } catch {}
  return { ok: true, verified: true, cached: false, current_version: effectiveVersion, version: verified.latestVersion, short_version: formatShortUpdateVersion(verified.latestVersion), filename: asset.filename, file_path: finalPath, sha256: actualSha256, sha3_512: actualSha3, size_bytes: receivedBytes, preservation_notice: UPDATE_PRESERVATION_NOTICE };
}

export function revealVerifiedUpdatePackage({ profileDir, filename, dryRun = false, openInstaller = false } = {}) {
  const cleanName = String(filename || '').trim();
  if (!cleanName || cleanName.includes('..') || !SAFE_UPDATE_FILENAME_RE.test(cleanName)) {
    return { ok: false, error_code: 'invalid_filename', error: 'Invalid update package filename.' };
  }
  const updatesDir = path.resolve(profileDir, 'updates'), targetPath = path.resolve(updatesDir, cleanName), receiptPath = path.resolve(updatesDir, `${cleanName}.verified.json`);
  if (path.dirname(targetPath) !== updatesDir || !fs.existsSync(targetPath) || !fs.existsSync(receiptPath)) {
    return { ok: false, error_code: 'verified_package_not_found', error: 'Verified update package was not found in updates directory.' };
  }
  try {
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')), pkgBuf = fs.readFileSync(targetPath);
    const actualSha = crypto.createHash('sha256').update(pkgBuf).digest('hex');
    if (!receipt?.sha256 || actualSha !== String(receipt.sha256).toLowerCase()) {
      return { ok: false, error_code: 'sha256_mismatch', error: 'Update package on disk no longer matches verified receipt SHA-256.' };
    }
    if (receipt?.sha3_512 && crypto.createHash('sha3-512').update(pkgBuf).digest('hex') !== String(receipt.sha3_512).toLowerCase()) {
      return { ok: false, error_code: 'sha3_512_mismatch', error: 'Update package on disk no longer matches verified receipt SHA3-512.' };
    }
  } catch {
    return { ok: false, error_code: 'invalid_verification_receipt', error: 'Could not read verification receipt for update package.' };
  }
  if (!dryRun) {
    try {
      if (process.platform === 'win32' && openInstaller && cleanName.toLowerCase().endsWith('.exe')) {
        spawn(targetPath, [...WINDOWS_NSIS_INPLACE_UPDATE_ARGS], { detached: true, windowsHide: false, stdio: 'ignore' }).unref();
      } else if (process.platform === 'win32') {
        const safeWinTarget = targetPath.replace(/"/g, '');
        spawn('explorer.exe', [`/select,"${safeWinTarget}"`], { windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore' }).unref();
      } else {
        const cmd = process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
        const args = process.platform === 'darwin' ? (openInstaller && cleanName.toLowerCase().endsWith('.dmg') ? [targetPath] : ['-R', targetPath]) : [updatesDir];
        spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
      }
    } catch {}
  }
  return { ok: true, revealed: true, file_path: targetPath, updates_dir: updatesDir };
}

export function installVerifiedMacOsUpdate({ profileDir, filename, targetAppPath = null, dryRun = false } = {}) {
  const verifyRes = revealVerifiedUpdatePackage({ profileDir, filename, dryRun: true });
  if (!verifyRes.ok) return verifyRes;
  if (process.platform !== 'darwin' || !String(filename || '').toLowerCase().endsWith('.dmg')) {
    return { ok: false, error_code: 'unsupported_platform', error: 'In-place .dmg install is only supported on macOS.' };
  }
  const execIdx = String(process.execPath || '').indexOf('.app/Contents/MacOS/');
  const destApp = path.resolve(targetAppPath || (execIdx > 0 ? process.execPath.slice(0, execIdx + 4) : '/Applications/VOOL.app'));
  if (!destApp.endsWith('.app')) return { ok: false, error_code: 'invalid_target_app', error: 'Target install path must end in .app.' };
  try {
    fs.accessSync(path.dirname(destApp), fs.constants.W_OK);
  } catch {
    return { ok: false, error_code: 'target_not_writable', error: `No write permission to ${path.dirname(destApp)} — use Open Verified Installer (.dmg) instead.` };
  }
  let expectedSha = '';
  try {
    const receipt = JSON.parse(fs.readFileSync(path.resolve(profileDir, 'updates', `${String(filename || '').trim()}.verified.json`), 'utf8'));
    expectedSha = String(receipt?.sha256 || '').trim().toLowerCase();
  } catch {}
  if (!SHA256_HEX_RE.test(expectedSha)) return { ok: false, error_code: 'invalid_verification_receipt', error: 'Missing verified SHA-256 receipt for macOS installer.' };
  if (!dryRun) {
    const helperJs = [
      'const crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path"), os = require("node:os"), { execFileSync } = require("node:child_process");',
      'const [, dmg, dest, ppidStr, pidStr, expSha] = process.argv;',
      'const mnt = fs.mkdtempSync(path.join(os.tmpdir(), "vool-upd-mnt-")), stg = `${dest}.new.${process.pid}`, bak = `${dest}.bak.${process.pid}`;',
      'const detach = () => { try { execFileSync("/usr/bin/hdiutil", ["detach", mnt, "-force"], { stdio: "ignore" }); } catch {} try { fs.rmdirSync(mnt); } catch {} };',
      'try {',
      '  if (crypto.createHash("sha256").update(fs.readFileSync(dmg)).digest("hex") !== expSha) throw new Error("dmg hash mismatch");',
      '  execFileSync("/usr/bin/hdiutil", ["attach", dmg, "-nobrowse", "-readonly", "-mountpoint", mnt], { stdio: "ignore" });',
      '  const srcApp = path.join(mnt, "VOOL.app");',
      '  if (!fs.existsSync(path.join(srcApp, "Contents", "Info.plist"))) throw new Error("missing bundle");',
      '  execFileSync("/usr/bin/ditto", [srcApp, stg], { stdio: "ignore" });',
      '  detach();',
      '  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", stg], { stdio: "ignore" });',
      '  try { execFileSync("/usr/bin/xattr", ["-dr", "com.apple.quarantine", stg], { stdio: "ignore" }); } catch {}',
      '  if (!fs.existsSync(path.join(stg, "Contents", "Info.plist"))) throw new Error("stage incomplete");',
      '  const ppid = Number(ppidStr) || 0, npid = Number(pidStr) || 0;',
      '  if (ppid > 1) { try { const c = execFileSync("/bin/ps", ["-p", String(ppid), "-o", "comm="], { encoding: "utf8" }); if (/vool/i.test(c)) process.kill(ppid, "SIGTERM"); } catch {} }',
      '  if (npid > 1) { try { const nc = execFileSync("/bin/ps", ["-p", String(npid), "-o", "comm="], { encoding: "utf8" }); if (/(?:vool|node)/i.test(nc)) process.kill(npid, "SIGTERM"); } catch {} }',
      '  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));',
      '  for (let i = 0; i < 8 && ppid > 1; i++) { try { process.kill(ppid, 0); Atomics.wait(sleepBuf, 0, 0, 350); } catch { break; } }',
      '  if (fs.existsSync(dest)) fs.renameSync(dest, bak);',
      '  try { fs.renameSync(stg, dest); fs.rmSync(bak, { recursive: true, force: true }); } catch (e) { if (!fs.existsSync(dest) && fs.existsSync(bak)) { try { fs.renameSync(bak, dest); } catch {} } throw e; }',
      '  try { fs.rmSync(dmg, { force: true }); fs.rmSync(`${dmg}.verified.json`, { force: true }); } catch {}',
      '  execFileSync("/usr/bin/open", [dest], { stdio: "ignore" });',
      '} catch { detach(); try { fs.rmSync(stg, { recursive: true, force: true }); } catch {} process.exit(1); }',
    ].join('\n');
    spawn(process.execPath, ['-e', helperJs, verifyRes.file_path, destApp, String(process.ppid || 0), String(process.pid), expectedSha], {
      detached: true, stdio: 'ignore',
    }).unref();
  }
  return { ok: true, installing: true, file_path: verifyRes.file_path, target_app: destApp };
}

export function installVerifiedWindowsUpdate({
  profileDir,
  filename,
  dryRun = false,
  platform = process.platform,
  env = process.env,
} = {}) {
  const verifyRes = revealVerifiedUpdatePackage({ profileDir, filename, dryRun: true });
  if (!verifyRes.ok) return verifyRes;
  if (platform !== 'win32' || !String(filename || '').toLowerCase().endsWith('.exe')) {
    return { ok: false, error_code: 'unsupported_platform', error: 'In-place .exe update is only supported on Windows.' };
  }
  let expectedSha = '';
  try {
    const receipt = JSON.parse(fs.readFileSync(path.resolve(profileDir, 'updates', `${String(filename || '').trim()}.verified.json`), 'utf8'));
    expectedSha = String(receipt?.sha256 || '').trim().toLowerCase();
  } catch {}
  if (!SHA256_HEX_RE.test(expectedSha)) {
    return { ok: false, error_code: 'invalid_verification_receipt', error: 'Missing verified SHA-256 receipt for Windows installer.' };
  }
  const launchInstanceId = String(env?.GOBLIN_LAUNCH_INSTANCE_ID || '').trim();
  const isTauriParent = env?.GOBLIN_DESKTOP_SHELL === 'tauri-v2' && /^inst_tauri_\d+_\d+$/.test(launchInstanceId);
  if (!dryRun) {
    if (isTauriParent) {
      setTimeout(() => {
        try { process.stderr.write(`\n[VOOL_WIN_APPLY_UPDATE:${launchInstanceId}]${verifyRes.file_path}\n`); } catch {}
      }, 120).unref();
    } else {
      const safeTarget = verifyRes.file_path.replace(/"/g, '');
      spawn('cmd.exe', ['/d', '/s', '/c', `"ping -n 2 127.0.0.1 >nul & "${safeTarget}" /UPDATE /P /R"`], {
        detached: true,
        windowsVerbatimArguments: true,
        windowsHide: true,
        stdio: 'ignore',
      }).unref();
      setTimeout(() => process.exit(0), 220).unref();
    }
  }
  return {
    ok: true,
    installing: true,
    file_path: verifyRes.file_path,
    installer_args: [...WINDOWS_NSIS_INPLACE_UPDATE_ARGS],
    handoff: isTauriParent ? 'tauri_parent_exit' : 'standalone_detached',
  };
}
