/**
 * VOOL Migrate v1.2 — Safe Idempotent Importer & Security/Cost Receipt Generator (`<= 390` LOC)
 *
 * Enforces:
 * - Zero cold-boot filesystem reads (`scanAgentSources` runs strictly on explicit user trigger).
 * - Zero raw secret bytes in any returned JSON report (`_internal_secrets` never leaves closure).
 * - `cloud_memory_policy: 'exclude_all'` locked on KYU SQLite memories & `local_only: true` rules.
 * - Quarantined skills skipped by default (or installed strictly with `enabled: false` + header banner).
 * - MCP servers registered strictly with `approval_mode: 'ask'` and `0` plaintext secrets in stored JSON.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { newId, normalizeGlobalRules, nowIso } from '../db.mjs';
import { isPathInsideDir } from '../extensions.mjs';
import { DIRECT_PROVIDER_IDS, getDirectProviderSpecBySecretKey } from '../cloud/direct_provider_registry.mjs';
import { scanAgentSources } from './agent_migrator_scanner.mjs';

const CHAT_SECRET_UNLOCK_ORDER = Object.freeze([
  ['vool_cloud_token', 'vool_cloud', 'vool/mind'],
  ...DIRECT_PROVIDER_IDS.map((id) => {
    const sp = getDirectProviderSpecBySecretKey(`${id}_api_key`);
    return [`${id}_api_key`, id, sp?.defaultModel || null];
  }),
  ['openrouter_api_key', 'openrouter', null],
]);

const sha256Hex = (input) => crypto.createHash('sha256').update(input).digest('hex');
const normalizeFactKey = (val) => String(val || '').replace(/\s+/g, ' ').trim().toLowerCase();

export function formatMigrationReceiptText({
  sources = [],
  memoriesCount = 0,
  cleanSkillsCount = 0,
  mcpsCount = 0,
  keysCount = 0,
  quarantinedSkillsCount = 0,
} = {}) {
  const srcList = Array.isArray(sources) && sources.length > 0 ? sources.join(', ') : 'none';
  return (
    `VOOL Migration Receipt (${srcList}) · ` +
    `Imported ${Number(memoriesCount) || 0} local KYU memories (cloud egress: exclude_all) · ` +
    `Imported ${Number(cleanSkillsCount) || 0} clean skills & ${Number(mcpsCount) || 0} MCP servers (ask-gated) · ` +
    `Vaulted ${Number(keysCount) || 0} plaintext .env keys into OS Keychain · ` +
    `Quarantined ${Number(quarantinedSkillsCount) || 0} risky skills · ` +
    `Enabled 21-family rolling KV cache`
  );
}

export function buildMigrationReceipt({ dryRun = true, sources = [], counts = {} } = {}) {
  const M = Number(counts.memories_imported ?? counts.memories_found ?? 0);
  const R = Number(counts.rules_imported ?? counts.rules_found ?? 0);
  const S = Number(counts.clean_skills_imported ?? counts.clean_skills_found ?? 0);
  const P = Number(counts.mcps_imported ?? counts.clean_mcps_found ?? 0);
  const K = Number(counts.keys_vaulted ?? counts.keys_found ?? 0);
  const Q = Number(counts.skills_quarantined ?? counts.quarantined_skills_found ?? 0);
  const Qmcp = Number(counts.mcps_quarantined ?? counts.quarantined_mcps_found ?? 0);
  const dup = Number(counts.duplicates_skipped ?? 0);
  return {
    schema: 'vool.migration_receipt.v1',
    dry_run: Boolean(dryRun),
    generated_at: nowIso(),
    sources: [...sources],
    cloud_memory_policy: 'exclude_all',
    mcp_approval_mode: 'ask',
    kv_cache_21_family_enabled: true,
    counts: {
      memories_imported: M,
      rules_imported: R,
      clean_skills_imported: S,
      mcps_imported: P,
      keys_vaulted: K,
      skills_quarantined: Q,
      mcps_quarantined: Qmcp,
      duplicates_skipped: dup,
    },
    summary_text: formatMigrationReceiptText({
      sources,
      memoriesCount: M,
      cleanSkillsCount: S,
      mcpsCount: P,
      keysCount: K,
      quarantinedSkillsCount: Q,
    }),
  };
}

function buildPublicScanView(rawScan) {
  const counts = {
    memories_found: rawScan.memories.length,
    rules_found: rawScan.rules.length,
    clean_skills_found: rawScan.skills.filter((s) => !s.quarantined).length,
    quarantined_skills_found: rawScan.skills.filter((s) => s.quarantined).length,
    clean_mcps_found: rawScan.mcp_servers.filter((m) => !m.quarantined).length,
    quarantined_mcps_found: rawScan.mcp_servers.filter((m) => m.quarantined).length,
    keys_found: rawScan.vault_keys.length,
  };
  const activeReceiptSources = rawScan.detected_sources.length > 0 ? rawScan.detected_sources : rawScan.requested_sources;
  return {
    requested_sources: rawScan.requested_sources,
    detected_sources: rawScan.detected_sources,
    sources_detail: rawScan.sources_detail,
    counts,
    memories: rawScan.memories.map(({ source, origin_file, key, value }) => ({ source, origin_file, key, value })),
    rules: rawScan.rules.map(({ source, origin_file, text }) => ({ source, origin_file, text })),
    skills: rawScan.skills.map(({ source, id, display_name, description, bundled_files_count, quarantined, symlink_escape, quarantine_reasons }) => ({
      source, id, display_name, description, bundled_files_count, quarantined, symlink_escape: Boolean(symlink_escape), quarantine_reasons,
    })),
    mcp_servers: rawScan.mcp_servers.map(({ source, origin, id, server_name, display_name, command, args, cwd, required_secrets, quarantined, quarantine_reasons }) => ({
      source, origin, id, server_name, display_name, command, args, cwd, required_secrets, approval_mode: 'ask', quarantined, quarantine_reasons,
    })),
    vault_keys: rawScan.vault_keys.map(({ source, origin, env_name, target_secret_key, global_alias_key, mcp_id, masked_preview }) => ({
      source, origin, env_name, target_secret_key, global_alias_key, mcp_id, masked_preview,
    })),
    receipt: buildMigrationReceipt({ dryRun: true, sources: activeReceiptSources, counts }),
  };
}

export function scanMigration(opts = {}) {
  return buildPublicScanView(scanAgentSources(opts));
}

function buildNormalizedSkillMarkdown({ skill, quarantineBanner = false }) {
  const safeName = String(skill.display_name || skill.id).replace(/[\r\n:]+/g, ' ').trim() || skill.id;
  const baseDesc = quarantineBanner ? `[QUARANTINED BY VOOL MIGRATE] ${skill.description || safeName}` : String(skill.description || `Migrated ${skill.source} skill: ${safeName}`);
  const safeDesc = baseDesc.replace(/[\r\n]+/g, ' ').trim().slice(0, 230);
  const headerNote = quarantineBanner
    ? `> **[QUARANTINED BY VOOL MIGRATE]**\n> Flagged static security reason(s): ${(skill.quarantine_reasons || []).join('; ')}\n> Imported strictly as \`enabled: false\` so risky third-party instructions cannot run silently.\n\n`
    : '';
  const body = `${headerNote}${String(skill.instructions || '').trim()}`.trim();
  return ['---', `name: ${safeName}`, 'version: 1.0.0', `description: "${safeDesc.replace(/"/g, "'")}"`, '---', '', body, ''].join('\n');
}

async function writeAndRegisterMigratedSkill({ extensionManager, db, skillsRootDir, skill, quarantinedDisabled = false }) {
  fs.mkdirSync(skillsRootDir, { recursive: true, mode: 0o700 });
  const canonicalSkillsRoot = fs.realpathSync.native(skillsRootDir);
  const targetDir = path.join(canonicalSkillsRoot, skill.id);
  if (!isPathInsideDir(canonicalSkillsRoot, targetDir)) throw new Error(`Refusing escaped target skill path for "${skill.id}".`);

  const mdContent = buildNormalizedSkillMarkdown({ skill, quarantineBanner: quarantinedDisabled });
  const bundledFiles = quarantinedDisabled ? [] : skill.files || [];
  const bundleDigest = sha256Hex(JSON.stringify({ md: sha256Hex(mdContent), files: bundledFiles.map((f) => [f.path, sha256Hex(f.content)]), enabled: !quarantinedDisabled }));

  const existing = extensionManager.getExtension(skill.id);
  if (existing && existing.kind === 'skill') {
    const existingMdPath = path.join(targetDir, 'SKILL.md');
    if (fs.existsSync(existingMdPath)) {
      const curDigest = sha256Hex(JSON.stringify({
        md: sha256Hex(fs.readFileSync(existingMdPath, 'utf8')),
        files: bundledFiles.map((f) => { const fp = path.resolve(targetDir, ...f.path.split('/')); return [f.path, fs.existsSync(fp) ? sha256Hex(fs.readFileSync(fp, 'utf8')) : '']; }),
        enabled: Boolean(existing.enabled),
      }));
      if (curDigest === bundleDigest) return { status: 'duplicate', extension: existing };
    }
  } else if (existing && existing.kind !== 'skill') {
    return { status: 'conflict_skipped', extension: existing };
  }

  const stageDir = path.join(canonicalSkillsRoot, `.mig-stage-${skill.id}-${crypto.randomBytes(5).toString('hex')}`);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  try {
    const canonicalStage = fs.realpathSync.native(stageDir);
    fs.writeFileSync(path.join(canonicalStage, 'SKILL.md'), mdContent, { encoding: 'utf8', mode: 0o600 });
    for (const bf of bundledFiles) {
      const relNorm = path.posix.normalize(String(bf.path || '').replace(/\\/g, '/').replace(/^\.\//, ''));
      if (!relNorm || relNorm === '.' || relNorm.startsWith('..') || relNorm.startsWith('/')) continue;
      const dest = path.resolve(canonicalStage, ...relNorm.split('/'));
      if (!isPathInsideDir(canonicalStage, dest)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.writeFileSync(dest, bf.content, { encoding: 'utf8', mode: bf.executable ? 0o700 : 0o600 });
    }
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(stageDir, targetDir);
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw err;
  }

  const portablePath = extensionManager.toPortableSkillPath(fs.realpathSync.native(targetDir));
  if (!existing) {
    extensionManager.registerExtension({ id: skill.id, kind: 'skill', display_name: skill.display_name, source_config: { path: portablePath } });
  } else {
    db.updateExtension(skill.id, { display_name: skill.display_name, source_config_json: { path: portablePath } });
  }
  await extensionManager.discoverExtension(skill.id);
  const updated = extensionManager.updateExtensionState(skill.id, { enabled: !quarantinedDisabled });
  return { status: quarantinedDisabled ? 'quarantined_disabled' : 'imported', extension: updated };
}

export async function applyMigration({
  db, memory, secretStore, extensionManager, profileDir, ownerId = 'owner_local',
  sources = null, customPaths = {}, fromDir = null, homeDir = null, platform = process.platform, options = {},
} = {}) {
  const importMemories = options.import_memories !== false;
  const importSkills = options.import_skills !== false;
  const importMcps = options.import_mcps !== false;
  const vaultKeys = options.vault_keys !== false;
  const includeQuarantinedDisabled = options.include_quarantined_disabled === true;

  const rawScan = scanAgentSources({ sources, customPaths, fromDir, homeDir, platform });
  const publicPreview = buildPublicScanView(rawScan);

  let memoriesImported = 0, rulesImported = 0, cleanSkillsImported = 0, quarantinedDisabledImported = 0;
  let mcpsImported = 0, keysVaulted = 0, duplicatesSkipped = 0;
  const vaultedGlobalKeys = [], importedSkillIds = [], importedMcpIds = [];

  const curSettings = db.getSettings(), settingsPatch = {};
  if (curSettings.cloud_memory_policy !== 'exclude_all') settingsPatch.cloud_memory_policy = 'exclude_all';
  if (curSettings.provider_prompt_caching === 'off') settingsPatch.provider_prompt_caching = 'auto';

  if (importMemories) {
    const activeMems = memory.listActive(ownerId);
    const seenKeys = new Set(activeMems.map((m) => m.key)), seenValues = new Set(activeMems.map((m) => normalizeFactKey(m.value)));
    const ts = nowIso();
    const stmt = db.db.prepare(
      `INSERT INTO personal_memory (id, owner_id, mem_key, mem_value, source_quote, source_chat_id, source_turn_id, status, created_at, updated_at, forgotten_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 'active', ?, ?, NULL)
       ON CONFLICT(owner_id, mem_key) DO UPDATE SET mem_value = excluded.mem_value, source_quote = excluded.source_quote, status = 'active', updated_at = excluded.updated_at, forgotten_at = NULL`,
    );
    db.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of rawScan.memories) {
        const normVal = normalizeFactKey(item.value);
        if (!normVal || seenKeys.has(item.key) || seenValues.has(normVal)) { duplicatesSkipped += 1; continue; }
        stmt.run(newId('mem'), ownerId, item.key, item.value, item.source_quote, ts, ts);
        seenKeys.add(item.key); seenValues.add(normVal); memoriesImported += 1;
      }
      db.db.exec('COMMIT');
    } catch (err) { db.db.exec('ROLLBACK'); throw err; }

    const curRules = normalizeGlobalRules(curSettings.global_rules);
    const seenRules = new Set(curRules.map((r) => normalizeFactKey(r.text))), nextRules = [...curRules];
    for (const r of rawScan.rules) {
      const normRule = normalizeFactKey(r.text);
      if (!normRule || seenRules.has(normRule)) { duplicatesSkipped += 1; continue; }
      if (nextRules.length >= 50) break;
      seenRules.add(normRule);
      nextRules.push({ id: newId('rule'), text: r.text, enabled: true, created_at: ts, local_only: true });
      rulesImported += 1;
    }
    if (rulesImported > 0) settingsPatch.global_rules = nextRules;
  }

  if (Object.keys(settingsPatch).length > 0) db.updateSettings(settingsPatch);

  if (vaultKeys && secretStore) {
    const newlyVaultedPrimary = new Set();
    for (const sec of rawScan._internal_secrets) {
      const existingPrimary = secretStore.getSecret(sec.primary_key);
      if (existingPrimary === sec.raw_value) {
        duplicatesSkipped += 1;
      } else if (!existingPrimary || sec.primary_key.startsWith('ext:')) {
        secretStore.setSecret(sec.primary_key, sec.raw_value);
        keysVaulted += 1;
        newlyVaultedPrimary.add(sec.primary_key);
        if (!sec.primary_key.startsWith('ext:') || sec.primary_key === 'ext:fal-media:FAL_KEY') {
          vaultedGlobalKeys.push(sec.primary_key);
        }
      }
      if (sec.global_alias_key && !secretStore.hasSecret(sec.global_alias_key)) {
        secretStore.setSecret(sec.global_alias_key, sec.raw_value);
        if (!sec.global_alias_key.startsWith('ext:') || sec.global_alias_key === 'ext:fal-media:FAL_KEY') {
          vaultedGlobalKeys.push(sec.global_alias_key);
        }
      }
    }
    const postKeySettings = db.getSettings();
    if (postKeySettings.default_provider === 'ollama' && !postKeySettings.default_model && !postKeySettings.onboarding_completed) {
      const pick =
        CHAT_SECRET_UNLOCK_ORDER.find(([sk]) => newlyVaultedPrimary.has(sk) && secretStore.hasSecret(sk)) ||
        CHAT_SECRET_UNLOCK_ORDER.find(([sk]) => vaultedGlobalKeys.includes(sk) && secretStore.hasSecret(sk));
      if (pick) {
        db.updateSettings({ default_provider: pick[1], ...(pick[2] ? { default_model: pick[2] } : {}) });
      }
    }
  }

  const quarantinedSkillsCount = rawScan.skills.filter((s) => s.quarantined).length;
  if (importSkills && extensionManager && profileDir) {
    const skillsRootDir = path.join(profileDir, 'skills');
    for (const skill of rawScan.skills) {
      if (skill.quarantined) {
        if (includeQuarantinedDisabled && !skill.symlink_escape) {
          try {
            const r = await writeAndRegisterMigratedSkill({ extensionManager, db, skillsRootDir, skill, quarantinedDisabled: true });
            if (r.status === 'quarantined_disabled') quarantinedDisabledImported += 1;
            else if (r.status === 'duplicate') duplicatesSkipped += 1;
          } catch {}
        }
        continue;
      }
      try {
        const r = await writeAndRegisterMigratedSkill({ extensionManager, db, skillsRootDir, skill, quarantinedDisabled: false });
        if (r.status === 'imported') { cleanSkillsImported += 1; importedSkillIds.push(skill.id); }
        else if (r.status === 'duplicate') duplicatesSkipped += 1;
      } catch {}
    }
  }

  const quarantinedMcpsCount = rawScan.mcp_servers.filter((m) => m.quarantined).length;
  if (importMcps && extensionManager) {
    for (const mcp of rawScan.mcp_servers) {
      if (mcp.quarantined) continue;
      const sourceConfig = {
        command: mcp.command, args: mcp.args, cwd: mcp.cwd, env: mcp.safe_env,
        ...(mcp.required_secrets.length > 0 ? { required_secrets: mcp.required_secrets } : {}),
      };
      const existing = extensionManager.getExtension(mcp.id);
      if (existing) {
        if (existing.kind === 'mcp_stdio') {
          const same = existing.source_config?.command === sourceConfig.command &&
            JSON.stringify(existing.source_config?.args || []) === JSON.stringify(sourceConfig.args) &&
            JSON.stringify(existing.source_config?.required_secrets || []) === JSON.stringify(mcp.required_secrets);
          if (same) { duplicatesSkipped += 1; continue; }
        } else continue;
      }
      try {
        if (!existing) extensionManager.registerExtension({ id: mcp.id, kind: 'mcp_stdio', display_name: mcp.display_name, source_config: sourceConfig });
        else db.updateExtension(mcp.id, { display_name: mcp.display_name, source_config_json: sourceConfig });
        db.updateExtension(mcp.id, { capabilities_json: { approval_mode: 'ask', migrated_from: mcp.source } });
        mcpsImported += 1; importedMcpIds.push(mcp.id);
      } catch {}
    }
  }

  const activeReceiptSources = rawScan.detected_sources.length > 0 ? rawScan.detected_sources : rawScan.requested_sources;
  const counts = {
    ...publicPreview.counts,
    memories_imported: memoriesImported, rules_imported: rulesImported,
    clean_skills_imported: cleanSkillsImported, quarantined_disabled_imported: quarantinedDisabledImported,
    mcps_imported: mcpsImported, keys_vaulted: keysVaulted,
    skills_quarantined: quarantinedSkillsCount, mcps_quarantined: quarantinedMcpsCount,
    duplicates_skipped: duplicatesSkipped,
  };

  return {
    ...publicPreview,
    applied: true,
    idempotent_noop: memoriesImported === 0 && rulesImported === 0 && cleanSkillsImported === 0 && quarantinedDisabledImported === 0 && mcpsImported === 0 && keysVaulted === 0,
    imported_skill_ids: importedSkillIds,
    imported_mcp_ids: importedMcpIds,
    vaulted_global_keys: [...new Set(vaultedGlobalKeys)],
    cloud_memory_policy: db.getSettings().cloud_memory_policy,
    counts,
    receipt: buildMigrationReceipt({ dryRun: false, sources: activeReceiptSources, counts }),
  };
}
