/**
 * Loopback Verified Extensions Vault Catalog Routes (<= 230 LOC).
 * - GET  /api/extensions/catalog
 * - POST /api/extensions/catalog/install
 * - POST /api/extensions/catalog/uninstall
 * Zero outbound network calls, zero arbitrary URL/package execution, zero secret value exposure.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ExtensionError, isPathInsideDir } from '../extensions.mjs';
import { CATALOG_CATEGORIES, VERIFIED_EXTENSIONS_CATALOG, getCatalogEntryById } from '../tools/verified_extensions_catalog.mjs';

const SAFE_CATALOG_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;

function validateCatalogRequestId(rawId) {
  if (typeof rawId !== 'string') {
    return { ok: false, status: 400, error_code: 'invalid_catalog_extension_id', error: 'Catalog extension "id" must be a non-empty string.' };
  }
  const trimmed = rawId.trim();
  if (!trimmed || /[\\/.\0]|\.\./.test(trimmed) || !SAFE_CATALOG_ID_RE.test(trimmed)) {
    return { ok: false, status: 400, error_code: 'invalid_catalog_extension_id', error: 'Invalid catalog extension ID format.' };
  }
  const entry = getCatalogEntryById(trimmed);
  if (!entry) {
    return { ok: false, status: 404, error_code: 'catalog_extension_not_found', error: `Extension "${trimmed}" is not in the Verified VOOL Vault allowlist.` };
  }
  return { ok: true, id: entry.id, entry };
}

function hasSkillMarkdownOnDisk(skillsDir, id) {
  if (!skillsDir || !SAFE_CATALOG_ID_RE.test(id)) return false;
  const candidateDir = path.resolve(skillsDir, id);
  if (!isPathInsideDir(skillsDir, candidateDir)) return false;
  try {
    const skillMd = path.join(candidateDir, 'SKILL.md');
    return fs.existsSync(skillMd) && fs.statSync(skillMd).isFile();
  } catch {
    return false;
  }
}

function annotateCatalogEntry(entry, { registeredById, secretStore, skillsDir }) {
  const reg = registeredById.get(entry.id) || null;
  const onDisk = hasSkillMarkdownOnDisk(skillsDir, entry.id);
  const secretKey = entry.required_secret?.key || null;
  return {
    id: entry.id,
    display_name: entry.display_name,
    category: entry.category,
    publisher: entry.publisher,
    version: reg?.version || entry.version,
    confinement_badge: entry.confinement_badge,
    required_secret: entry.required_secret
      ? {
          key: entry.required_secret.key,
          label: entry.required_secret.label,
          placeholder: entry.required_secret.placeholder,
          optional: Boolean(entry.required_secret.optional),
        }
      : null,
    summary: entry.summary,
    skill_markdown: entry.skill_markdown,
    installed: Boolean(reg || onDisk),
    enabled: Boolean(reg?.enabled),
    secret_configured: Boolean(secretKey && secretStore?.hasSecret?.(secretKey)),
  };
}

function buildCatalogListSnapshot({ extensionManager, secretStore, skillsDir }) {
  const registeredById = new Map((extensionManager.listExtensions() || []).map((ext) => [ext.id, ext]));
  return VERIFIED_EXTENSIONS_CATALOG.map((entry) => annotateCatalogEntry(entry, { registeredById, secretStore, skillsDir }));
}

export async function handleExtensionsCatalogRoutes({
  method, pathname, req, res, extensionManager, secretStore, authority, runtime,
  getManagedSkillsDir, finalizeRevokedExtensionPlans, readJsonBody, sendJson,
}) {
  if (pathname === '/api/extensions/catalog' && method === 'GET') {
    const skillsDir = getManagedSkillsDir();
    const catalog = buildCatalogListSnapshot({ extensionManager, secretStore, skillsDir });
    sendJson(res, 200, {
      ok: true,
      total: catalog.length,
      categories: CATALOG_CATEGORIES,
      catalog,
      active_summary: extensionManager.getActiveExtensionContext().overhead,
    });
    return true;
  }

  if (pathname === '/api/extensions/catalog/install' && method === 'POST') {
    const body = await readJsonBody(req, 64 * 1024, { requireJsonContentType: true });
    const check = validateCatalogRequestId(body?.id);
    if (!check.ok) {
      sendJson(res, check.status, { ok: false, error_code: check.error_code, error: check.error });
      return true;
    }
    const { entry } = check;
    const enable = body?.enable !== false;
    const skillsDir = getManagedSkillsDir();
    const targetDir = path.resolve(skillsDir, entry.id);
    if (!isPathInsideDir(skillsDir, targetDir)) {
      sendJson(res, 400, { ok: false, error_code: 'extension_path_escape', error: 'Resolved catalog skill path escaped managed skills directory.' });
      return true;
    }
    try {
      const saved = await extensionManager.upsertManagedSkill({
        skillsDir,
        id: entry.id,
        display_name: entry.display_name,
        version: entry.version,
        description: entry.summary,
        instructions: entry.skill_markdown,
        domain: entry.category,
        network: entry.confinement_badge === 'Seatbelt + Blind Keychain',
        enable,
        disable_conflicting: false,
        allow_overwrite: true,
      });
      let extView = saved.extension;
      if (!enable && extView?.enabled) {
        extView = extensionManager.updateExtensionState(entry.id, { enabled: false });
      }
      runtime?.emitGlobalEvent?.('extensions_updated', { action: 'catalog_installed', extension_id: entry.id });
      const registeredById = new Map([[entry.id, extView]]);
      sendJson(res, 200, {
        ok: true,
        mode: saved.mode,
        item: annotateCatalogEntry(entry, { registeredById, secretStore, skillsDir }),
        extension: extView,
        active_summary: extensionManager.getActiveExtensionContext().overhead,
      });
      return true;
    } catch (err) {
      if (err instanceof ExtensionError) {
        sendJson(res, err.statusCode || 400, { ok: false, error_code: err.code, error: err.message });
        return true;
      }
      throw err;
    }
  }

  if (pathname === '/api/extensions/catalog/uninstall' && method === 'POST') {
    const body = await readJsonBody(req, 64 * 1024, { requireJsonContentType: true });
    const check = validateCatalogRequestId(body?.id);
    if (!check.ok) {
      sendJson(res, check.status, { ok: false, error_code: check.error_code, error: check.error });
      return true;
    }
    const { entry } = check;
    const skillsDir = getManagedSkillsDir();
    let removed = false;
    const existing = extensionManager.getExtension(entry.id);
    if (existing) {
      if (authority?.revokePendingExtensionPlans) {
        const rev = authority.revokePendingExtensionPlans({ extId: entry.id, reason: 'extension_disabled_or_revoked' });
        finalizeRevokedExtensionPlans?.(rev, 'extension_disabled_or_revoked');
      }
      extensionManager.removeExtension(entry.id);
      removed = true;
    }
    const targetDir = path.resolve(skillsDir, entry.id);
    if (isPathInsideDir(skillsDir, targetDir) && fs.existsSync(targetDir)) {
      const st = fs.lstatSync(targetDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        fs.rmSync(targetDir, { recursive: true, force: true });
        removed = true;
      }
    }
    if (removed) {
      runtime?.emitGlobalEvent?.('extensions_updated', { action: 'catalog_uninstalled', extension_id: entry.id });
    }
    sendJson(res, 200, {
      ok: true,
      removed,
      item: annotateCatalogEntry(entry, { registeredById: new Map(), secretStore, skillsDir }),
      active_summary: extensionManager.getActiveExtensionContext().overhead,
    });
    return true;
  }

  return false;
}
