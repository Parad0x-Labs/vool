/**
 * VOOL Spark & VOOL Mind — Restart-Proof SQLite Session Identity (`_internal_vool_session_salt`)
 *
 * Persists a 16-byte random salt inside `goblin.sqlite` (`settings` table under `_internal_*`,
 * excluded from `db.getSettings()` and `/api/settings` / diagnostics) so restarting or auto-updating
 * VOOL Desktop NEVER destroys `5m`/`1h` KV caches or strands `PassLedgerDO.session_cache_stats`,
 * while spawning `0` OS Keychain / PowerShell subprocesses!
 * Calling `rotateVoolSessionSalt(db)` on `POST /api/vool-cloud/signout` cleanly breaks cross-account linkage.
 */
import crypto from 'node:crypto';

export const INTERNAL_SESSION_SALT_KEY = '_internal_vool_session_salt';

let fallbackMemorySalt = crypto.randomBytes(16).toString('hex');
const cachedSaltByDb = new WeakMap();

export function getOrCreateVoolSessionSalt(db = null) {
  if (!db || typeof db.getInternalMeta !== 'function' || typeof db.setInternalMeta !== 'function') {
    return fallbackMemorySalt;
  }
  const cached = cachedSaltByDb.get(db);
  if (cached) return cached;

  const existing = db.getInternalMeta(INTERNAL_SESSION_SALT_KEY);
  if (typeof existing === 'string' && /^[0-9a-f]{32,64}$/i.test(existing.trim())) {
    const clean = existing.trim().toLowerCase();
    cachedSaltByDb.set(db, clean);
    return clean;
  }

  const fresh = crypto.randomBytes(16).toString('hex');
  db.setInternalMeta(INTERNAL_SESSION_SALT_KEY, fresh);
  cachedSaltByDb.set(db, fresh);
  return fresh;
}

export function rotateVoolSessionSalt(db = null) {
  const fresh = crypto.randomBytes(16).toString('hex');
  fallbackMemorySalt = fresh;
  if (db && typeof db.setInternalMeta === 'function') {
    db.setInternalMeta(INTERNAL_SESSION_SALT_KEY, fresh);
    cachedSaltByDb.set(db, fresh);
  }
  return fresh;
}

export function deriveStableChatSessionId({ db = null, chatId }) {
  if (!chatId) return null;
  const salt = getOrCreateVoolSessionSalt(db);
  return crypto
    .createHmac('sha256', salt)
    .update(`vool.chat.session.v2:${String(chatId)}`)
    .digest('hex')
    .slice(0, 24);
}
