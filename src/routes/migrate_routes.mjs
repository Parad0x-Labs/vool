/**
 * VOOL Migrate v1.2 — Authenticated Loopback Routes (`POST /api/migrate/scan` & `POST /api/migrate/apply`, `<= 220` LOC)
 */
import { applyMigration, scanMigration } from '../tools/agent_migrator.mjs';
import { SUPPORTED_MIGRATION_SOURCES } from '../tools/agent_migrator_scanner.mjs';

const ALLOWED_CUSTOM_PATH_KEYS = new Set([...SUPPORTED_MIGRATION_SOURCES, 'claude_desktop_config']);

function validateCustomPathsInput(rawCustomPaths, rawFromDir) {
  let customPaths = {};
  if (rawCustomPaths !== undefined && rawCustomPaths !== null) {
    if (typeof rawCustomPaths !== 'object' || Array.isArray(rawCustomPaths)) {
      const err = new Error('custom_paths must be a JSON object mapping source names to local directory paths.');
      err.code = 'invalid_custom_paths';
      err.statusCode = 400;
      throw err;
    }
    for (const [k, v] of Object.entries(rawCustomPaths)) {
      const cleanKey = String(k || '').trim().toLowerCase();
      if (!ALLOWED_CUSTOM_PATH_KEYS.has(cleanKey)) {
        const err = new Error(`Unsupported custom_paths key "${k}".`);
        err.code = 'invalid_custom_paths';
        err.statusCode = 400;
        throw err;
      }
      if (v === null || v === undefined || String(v).trim() === '') continue;
      const strVal = String(v).trim();
      if (strVal.includes('\0') || /^[a-z][a-z0-9+.-]*:\/\//i.test(strVal)) {
        const err = new Error(`Invalid local filesystem path for custom_paths.${cleanKey}.`);
        err.code = 'invalid_custom_paths';
        err.statusCode = 400;
        throw err;
      }
      customPaths[cleanKey] = strVal;
    }
  }

  let fromDir = null;
  if (rawFromDir !== undefined && rawFromDir !== null && String(rawFromDir).trim() !== '') {
    const cleanFrom = String(rawFromDir).trim();
    if (cleanFrom.includes('\0') || /^[a-z][a-z0-9+.-]*:\/\//i.test(cleanFrom)) {
      const err = new Error('Invalid from_dir: expected a local directory path.');
      err.code = 'invalid_from_dir';
      err.statusCode = 400;
      throw err;
    }
    fromDir = cleanFrom;
  }

  return { customPaths, fromDir };
}

export async function handleMigrateRoutes({
  method,
  pathname,
  req,
  res,
  db,
  config,
  overrides,
  secretStore,
  memory,
  extensionManager,
  getSecretsStatus,
  syncIntegrationsAfterSecretSave,
  runtimeRef,
  readJsonBody,
  sendJson,
}) {
  if (pathname !== '/api/migrate/scan' && pathname !== '/api/migrate/apply') {
    return false;
  }
  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error_code: 'method_not_allowed', error: 'Use POST for /api/migrate/* endpoints.' });
    return true;
  }

  let body;
  try {
    body = (await readJsonBody(req, 512 * 1024, { requireJsonContentType: true })) || {};
  } catch (err) {
    sendJson(res, err?.statusCode || 400, {
      ok: false,
      error_code: err?.code || 'invalid_json',
      error: err?.message || 'Invalid JSON request body.',
    });
    return true;
  }

  try {
    const { customPaths, fromDir } = validateCustomPathsInput(body.custom_paths, body.from_dir ?? body.from);
    const homeDir = overrides?.migrateHomeDir || null;
    const platform = overrides?.platform || process.platform;

    if (pathname === '/api/migrate/scan') {
      const report = scanMigration({
        sources: body.sources ?? null,
        customPaths,
        fromDir,
        homeDir,
        platform,
      });
      sendJson(res, 200, {
        ok: true,
        dry_run: true,
        ...report,
      });
      return true;
    }

    const applied = await applyMigration({
      db,
      memory,
      secretStore,
      extensionManager,
      profileDir: config.profileDir,
      ownerId: config.ownerId || 'owner_local',
      sources: body.sources ?? null,
      customPaths,
      fromDir,
      homeDir,
      platform,
      options: {
        import_memories: body.import_memories !== false,
        import_skills: body.import_skills !== false,
        import_mcps: body.import_mcps !== false,
        vault_keys: body.vault_keys !== false,
        include_quarantined_disabled: body.include_quarantined_disabled === true,
      },
    });

    if (typeof syncIntegrationsAfterSecretSave === 'function') {
      for (const gk of applied.vaulted_global_keys || []) {
        await syncIntegrationsAfterSecretSave(gk, { isBootSync: false }).catch(() => {});
      }
    }
    const updatedSettings = db.getSettings();
    runtimeRef?.emitGlobalEvent?.('settings_updated', { settings: updatedSettings });

    sendJson(res, 200, {
      ok: true,
      dry_run: false,
      ...applied,
      settings: updatedSettings,
      secrets_status: typeof getSecretsStatus === 'function' ? getSecretsStatus() : undefined,
    });
    return true;
  } catch (err) {
    const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
    sendJson(res, status, {
      ok: false,
      error_code: err?.code || 'migration_error',
      error: err?.message || 'Agent migration failed.',
    });
    return true;
  }
}
