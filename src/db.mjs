import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export const VALID_APPEARANCE_ACCENTS = new Set(['amber', 'steel', 'emerald', 'violet']);
export const VALID_APPEARANCE_DENSITIES = new Set(['compact', 'comfortable', 'spacious']);
export const VALID_APPEARANCE_FONT_SCALES = new Set([95, 100, 110]);
export const VALID_MEMORY_POLICIES_DB = new Set(['off', 'explicit_only', 'opt_in_learning']);
export const VALID_FOLLOWUP_POLICIES_DB = new Set(['off', 'ask_first', 'opted_in_low_risk']);
export const VALID_CLOUD_MEMORY_POLICIES_DB = new Set(['exclude_all', 'ordinary_only']);
export const VALID_PROVIDER_PROMPT_CACHING_DB = new Set(['auto', 'conversation', 'off']);
export const VALID_PHONE_PUSH_MODES_DB = new Set(['off', 'ntfy', 'telegram']);
export const VALID_PERMISSION_MODES = new Set(['strict', 'standard', 'workspace_auto', 'workspace_yolo', 'host_yolo']);
export const VALID_PROVIDERS_DB = new Set(['ollama', 'local_openai', 'openrouter']);
export const VALID_UI_LANGUAGES_DB = new Set(['en', 'es', 'zh', 'pt', 'de', 'fr', 'ja', 'ko']);
const MAX_CLOUD_CONSENT_TTL_MS = 365 * 24 * 3600 * 1000;

function consentBadRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/**
 * Single shared validated transition boundary for cloud memory consent.
 * Enforced identically across POST /api/continuity/cloud-consent, PATCH /api/settings,
 * and direct db.updateSettings() calls BEFORE any DB transaction begins (zero partial mutation).
 */
export function validateCloudConsentTransition({
  currentSettings = DEFAULT_SETTINGS,
  patch = {},
  nowMs = Date.now(),
  source = 'settings_patch',
  explicitIndefinite = false,
} = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw consentBadRequest('Settings patch must be a JSON object.');
  }
  const hasOwn = (k) => Object.prototype.hasOwnProperty.call(patch, k) && patch[k] !== undefined;
  const hasPolicy = hasOwn('cloud_memory_policy');
  const hasTtl = hasOwn('cloud_memory_consent_ttl_ms');
  const hasExpires = hasOwn('cloud_memory_consent_expires_at');
  const hasGrantedAt = hasOwn('cloud_memory_consent_granted_at');
  const hasIndefiniteKey = hasOwn('indefinite') || hasOwn('cloud_memory_consent_indefinite');
  const touchesConsent = hasPolicy || hasTtl || hasExpires || hasGrantedAt || hasIndefiniteKey || explicitIndefinite;

  if (!touchesConsent) return {};

  if (source !== 'consent_endpoint' && (explicitIndefinite || hasIndefiniteKey)) {
    throw consentBadRequest(
      'Indefinite cloud memory consent is only permitted via POST /api/continuity/cloud-consent with explicit indefinite: true.',
    );
  }

  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const effectiveNowIso = new Date(effectiveNowMs).toISOString();

  if (hasPolicy && !VALID_CLOUD_MEMORY_POLICIES_DB.has(patch.cloud_memory_policy)) {
    throw consentBadRequest(
      `Invalid cloud_memory_policy: "${patch.cloud_memory_policy}". Allowed: exclude_all, ordinary_only.`,
    );
  }

  const curPolicy =
    currentSettings?.cloud_memory_policy === 'ordinary_only' ? 'ordinary_only' : 'exclude_all';
  const targetPolicy = hasPolicy ? patch.cloud_memory_policy : curPolicy;

  if (targetPolicy === 'exclude_all') {
    if (!hasPolicy) {
      throw consentBadRequest(
        'Cannot modify cloud consent expiry or metadata while cloud_memory_policy is exclude_all.',
      );
    }
    if (explicitIndefinite) {
      throw consentBadRequest('Contradictory revoke: indefinite: true cannot be combined with exclude_all.');
    }
    if (hasTtl) {
      throw consentBadRequest(
        'Contradictory revoke: cloud_memory_consent_ttl_ms cannot be combined with exclude_all.',
      );
    }
    if (
      hasExpires &&
      patch.cloud_memory_consent_expires_at !== null &&
      patch.cloud_memory_consent_expires_at !== ''
    ) {
      throw consentBadRequest(
        'Contradictory revoke: non-null cloud_memory_consent_expires_at cannot be combined with exclude_all.',
      );
    }
    return {
      cloud_memory_policy: 'exclude_all',
      cloud_memory_consent_granted_at: null,
      cloud_memory_consent_expires_at: null,
    };
  }

  // Target policy is 'ordinary_only'
  if (hasTtl && hasExpires) {
    throw consentBadRequest(
      'Specify either cloud_memory_consent_ttl_ms or cloud_memory_consent_expires_at, not both.',
    );
  }
  if (explicitIndefinite && (hasTtl || (hasExpires && patch.cloud_memory_consent_expires_at !== null))) {
    throw consentBadRequest('indefinite: true cannot be combined with ttl_ms or a non-null expires_at.');
  }

  let normalizedGrantedAt =
    hasGrantedAt ? patch.cloud_memory_consent_granted_at : effectiveNowIso;
  if (hasGrantedAt) {
    if (normalizedGrantedAt === null || normalizedGrantedAt === '') {
      throw consentBadRequest('Invalid cloud_memory_consent_granted_at: expected ISO-8601 timestamp string.');
    }
    if (typeof normalizedGrantedAt !== 'string' || !Number.isFinite(Date.parse(normalizedGrantedAt))) {
      throw consentBadRequest(`Invalid cloud_memory_consent_granted_at timestamp: "${normalizedGrantedAt}".`);
    }
    normalizedGrantedAt = new Date(Date.parse(normalizedGrantedAt)).toISOString();
  }

  let normalizedExpiresAt;
  if (hasTtl) {
    const ttl = patch.cloud_memory_consent_ttl_ms;
    if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_CLOUD_CONSENT_TTL_MS) {
      throw consentBadRequest(
        'Invalid cloud_memory_consent_ttl_ms: must be a positive finite number of milliseconds (<= 365 days).',
      );
    }
    normalizedExpiresAt = new Date(effectiveNowMs + ttl).toISOString();
  } else if (hasExpires) {
    const rawExp = patch.cloud_memory_consent_expires_at;
    if (rawExp === null) {
      if (!(source === 'consent_endpoint' && explicitIndefinite)) {
        throw consentBadRequest(
          'Clearing cloud_memory_consent_expires_at (null) would grant or extend indefinite cloud consent; use POST /api/continuity/cloud-consent with explicit indefinite: true.',
        );
      }
      normalizedExpiresAt = null;
    } else if (typeof rawExp !== 'string' || !rawExp.trim()) {
      throw consentBadRequest(
        'Invalid cloud_memory_consent_expires_at: empty or non-string expiry cannot clear or extend cloud consent.',
      );
    } else {
      const parsedMs = Date.parse(rawExp);
      if (!Number.isFinite(parsedMs)) {
        throw consentBadRequest(
          `Invalid cloud_memory_consent_expires_at timestamp: "${rawExp}". Refusing to coerce malformed expiry to indefinite consent.`,
        );
      }
      if (source === 'consent_endpoint' && parsedMs <= effectiveNowMs) {
        throw consentBadRequest('expires_at must be in the future.');
      }
      normalizedExpiresAt = new Date(parsedMs).toISOString();
    }
  } else if (source === 'consent_endpoint' && explicitIndefinite) {
    normalizedExpiresAt = null;
  } else {
    throw consentBadRequest(
      'Explicit consent duration required when enabling or updating cloud_memory_policy="ordinary_only": provide cloud_memory_consent_ttl_ms, a valid ISO cloud_memory_consent_expires_at, or use POST /api/continuity/cloud-consent with explicit indefinite: true.',
    );
  }

  return {
    cloud_memory_policy: 'ordinary_only',
    cloud_memory_consent_granted_at: normalizedGrantedAt,
    cloud_memory_consent_expires_at: normalizedExpiresAt,
  };
}

export const DEFAULT_SETTINGS = Object.freeze({
  default_provider: 'ollama',
  default_model: null,
  default_tools_enabled: true,
  web_access_enabled: true,
  web_search_adapter: 'public_default',
  web_search_endpoint: '',
  openrouter_base_url: 'https://openrouter.ai/api/v1',
  local_openai_base_url: 'http://127.0.0.1:1234/v1',
  check_updates: true,
  temperature: 0.7,
  max_output_tokens: null, // null = model-aware auto (2048 standard, up to 6144 thinking)
  context_cap_override: null,
  keep_alive: null,
  theme: 'system',
  appearance_accent: 'amber',
  appearance_density: 'comfortable',
  appearance_font_scale: 100,
  ui_language: 'en',
  ui_language_prompted: false,
  memory_policy: 'explicit_only',
  followup_policy: 'ask_first',
  cloud_memory_policy: 'exclude_all',
  cloud_memory_consent_granted_at: null,
  cloud_memory_consent_expires_at: null,
  cloud_memory_prompt_dismissed: false,
  system_prompt: '',
  max_tool_steps: 18,
  show_thinking: true,
  think_mode: 'auto',
  local_max_concurrency: 1,
  cloud_max_concurrency: 2,
  provider_prompt_caching: 'auto',
  sound_alerts_enabled: true, phone_push_mode: 'off', phone_ntfy_server: 'https://ntfy.sh', phone_push_approvals: false,
  onboarding_completed: false,
  default_workspace_dir: '',
  default_permission_mode: 'standard',
  global_rules: [],
  favorite_models: [],
  extension_public_addresses: {},
  text_shortcuts: {},
});

const RULE_SECRET_RE =
  /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)\b/;

export function normalizeGlobalRules(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const text =
      typeof item === 'string'
        ? item.replace(/\s+/g, ' ').trim()
        : item && typeof item === 'object' && typeof item.text === 'string'
          ? item.text.replace(/\s+/g, ' ').trim()
          : '';
    if (!text || text.length > 400 || RULE_SECRET_RE.test(text)) continue;
    const normKey = text.toLowerCase();
    if (seen.has(normKey)) continue;
    seen.add(normKey);
    const id =
      item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()
        ? item.id.trim().slice(0, 64)
        : newId('rule');
    const enabled = item && typeof item === 'object' && item.enabled === false ? false : true;
    const created_at =
      item && typeof item === 'object' && typeof item.created_at === 'string' && item.created_at
        ? item.created_at
        : nowIso();
    out.push({ id, text, enabled, created_at });
    if (out.length >= 50) break;
  }
  return out;
}

export function formatGlobalRulesBlock(settings) {
  const rules = normalizeGlobalRules(settings?.global_rules).filter((r) => r.enabled);
  if (rules.length === 0) return '';
  return `MANDATORY USER GLOBAL RULES (already active automatically in every chat — no memory_recall needed; strictly follow every rule in EVERY response and convert units, temperatures, measurements, and currencies from any tool/web output before answering):\n${rules.map((r) => `- ${r.text}`).join('\n')}`;
}

export class GoblinDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.#migrate();
  }

  #ensureColumn(table, column, defSql) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${defSql}`);
    }
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        title_source TEXT NOT NULL CHECK(title_source IN ('derived', 'user')),
        provider TEXT NOT NULL DEFAULT 'ollama',
        selected_model TEXT,
        tools_enabled INTEGER NOT NULL DEFAULT 1,
        web_enabled INTEGER NOT NULL DEFAULT 1,
        workspace_root TEXT,
        lifecycle_generation INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        lifecycle_generation INTEGER NOT NULL DEFAULT 1,
        user_text TEXT NOT NULL,
        assistant_text TEXT NOT NULL DEFAULT '',
        thinking_text TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT 'ollama',
        requested_model TEXT NOT NULL,
        reported_model TEXT,
        model_digest TEXT,
        status TEXT NOT NULL CHECK(status IN ('streaming', 'waiting_approval', 'needs_continuation', 'completed', 'partial', 'cancelled', 'failed')),
        error_code TEXT,
        error_message TEXT,
        truncated INTEGER NOT NULL DEFAULT 0,
        budget_json TEXT,
        metrics_json TEXT,
        disposition_json TEXT,
        continuation_state_json TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT,
        UNIQUE(chat_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_turns_chat_seq ON turns(chat_id, seq);

      CREATE TABLE IF NOT EXISTS provider_calls (
        id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL,
        call_index INTEGER NOT NULL,
        role TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'ollama',
        requested_model TEXT NOT NULL,
        reported_model TEXT,
        model_digest TEXT,
        num_ctx INTEGER,
        ctx_source TEXT,
        tools_offered_count INTEGER NOT NULL DEFAULT 0,
        schema_tokens_est INTEGER NOT NULL DEFAULT 0,
        prompt_tokens_est INTEGER NOT NULL DEFAULT 0,
        prompt_eval_count INTEGER,
        eval_count INTEGER,
        load_duration_ns INTEGER,
        prompt_eval_duration_ns INTEGER,
        eval_duration_ns INTEGER,
        total_duration_ns INTEGER,
        ttft_ms INTEGER,
        wall_ms INTEGER,
        finish_reason TEXT,
        retry_reason TEXT,
        status TEXT NOT NULL,
        error_message TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_provider_calls_turn ON provider_calls(turn_id, call_index);
      CREATE INDEX IF NOT EXISTS idx_provider_calls_chat ON provider_calls(chat_id, created_at);

      CREATE TABLE IF NOT EXISTS chat_model_changes (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        from_model TEXT,
        to_model TEXT NOT NULL,
        changed_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_model_changes_chat ON chat_model_changes(chat_id, changed_at);

      CREATE TABLE IF NOT EXISTS workspace_grants (
        chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        allowed_actions_json TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS chat_shell_grants (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL,
        execution_scope TEXT NOT NULL,
        command_bin TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_chat_shell_grants_chat ON chat_shell_grants(chat_id, execution_scope, command_bin);

      CREATE TABLE IF NOT EXISTS operation_plans (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        call_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        action TEXT NOT NULL,
        operands_json TEXT NOT NULL,
        expected_preimage_json TEXT NOT NULL,
        proposed_content_sha256 TEXT,
        proposed_payload_json TEXT NOT NULL,
        preview_summary TEXT NOT NULL,
        requires_explicit_approval INTEGER NOT NULL DEFAULT 0,
        supported_choices_json TEXT NOT NULL,
        plan_digest TEXT NOT NULL,
        lifecycle_generation INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK(status IN ('pending','executing','approved_once','approved_workspace','denied','cancelled','interrupted','uncertain','expired','committed','failed')),
        decision_at TEXT,
        committed_at TEXT,
        result_json TEXT,
        effect_id TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_plans_chat_status ON operation_plans(chat_id, status);
      CREATE INDEX IF NOT EXISTS idx_plans_turn ON operation_plans(turn_id);

      CREATE TABLE IF NOT EXISTS tool_calls (
        id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL,
        call_index INTEGER NOT NULL,
        provider_call_id TEXT,
        tool_name TEXT NOT NULL,
        proposal_origin TEXT NOT NULL,
        args_digest TEXT NOT NULL,
        args_redacted_json TEXT NOT NULL,
        target_paths_json TEXT NOT NULL,
        permission_decision TEXT NOT NULL,
        plan_id TEXT,
        effect_id TEXT,
        status TEXT NOT NULL,
        observation_json TEXT NOT NULL,
        error_code TEXT,
        duration_ms INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tool_calls_turn ON tool_calls(turn_id, call_index);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_chat ON tool_calls(chat_id, created_at);

      CREATE TABLE IF NOT EXISTS deleted_files (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        plan_id TEXT,
        workspace_root TEXT NOT NULL,
        canonical_path TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        file_mode INTEGER,
        vault_file TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        restored_at TEXT,
        restored_by_turn_id TEXT,
        restored_plan_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_deleted_files_lookup ON deleted_files(owner_id, workspace_root, canonical_path);

      CREATE TABLE IF NOT EXISTS personal_memory (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        mem_key TEXT NOT NULL,
        mem_value TEXT NOT NULL,
        source_quote TEXT NOT NULL,
        source_chat_id TEXT,
        source_turn_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('active', 'forgotten')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        forgotten_at TEXT,
        UNIQUE(owner_id, mem_key)
      );

      CREATE INDEX IF NOT EXISTS idx_personal_memory_owner ON personal_memory(owner_id, status);

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        turn_id TEXT REFERENCES turns(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        kind TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        extracted_text TEXT,
        extracted_chars INTEGER NOT NULL DEFAULT 0,
        total_chars INTEGER,
        total_lines INTEGER,
        page_count INTEGER,
        truncated INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        error_message TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_attachments_chat ON attachments(chat_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_attachments_turn ON attachments(turn_id);

      CREATE TABLE IF NOT EXISTS chat_queue_items (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        attachment_ids_json TEXT NOT NULL DEFAULT '[]',
        attachment_names_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'dispatched', 'deleted', 'cleared')),
        owner_turn_id TEXT,
        dispatched_turn_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_queue_active ON chat_queue_items(chat_id, status, position);

      CREATE TABLE IF NOT EXISTS chat_lifecycle_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        turn_id TEXT,
        plan_id TEXT,
        effect_id TEXT,
        queue_item_id TEXT,
        event_type TEXT NOT NULL,
        lifecycle_generation INTEGER,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scheduler_counters (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS extensions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('skill', 'mcp_stdio')),
        display_name TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '0.0.0',
        description TEXT NOT NULL DEFAULT '',
        source_config_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        discovery_status TEXT NOT NULL DEFAULT 'undiscovered',
        discovery_error TEXT,
        manifest_sha256 TEXT,
        discovered_at TEXT,
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        authorizations_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_lifecycle_events_chat ON chat_lifecycle_events(chat_id, seq);
      CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT, chat_id TEXT, title TEXT NOT NULL, body TEXT NOT NULL, read_at TEXT, dismissed_at TEXT, created_at TEXT NOT NULL);
    `);

    // Forward-compatible column upgrades if opening an earlier schema DB
    this.#ensureColumn('chats', 'provider', "TEXT NOT NULL DEFAULT 'ollama'");
    this.#ensureColumn('chats', 'web_enabled', 'INTEGER NOT NULL DEFAULT 1');
    this.#ensureColumn('chats', 'lifecycle_generation', 'INTEGER NOT NULL DEFAULT 1');
    this.#ensureColumn('chats', 'queue_paused', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('turns', 'provider', "TEXT NOT NULL DEFAULT 'ollama'");
    this.#ensureColumn('turns', 'continuation_state_json', 'TEXT');
    this.#ensureColumn('turns', 'lifecycle_generation', 'INTEGER NOT NULL DEFAULT 1');
    this.#ensureColumn('turns', 'feedback', 'TEXT'); this.#ensureColumn('turns', 'feedback_reason', 'TEXT');
    this.#ensureColumn('provider_calls', 'provider', "TEXT NOT NULL DEFAULT 'ollama'");
    this.#ensureColumn('provider_calls', 'prompt_eval_cached_count', 'INTEGER');
    this.#ensureColumn('provider_calls', 'prompt_eval_uncached_count', 'INTEGER');
    this.#ensureColumn('provider_calls', 'cache_write_tokens', 'INTEGER');
    this.#ensureColumn('provider_calls', 'provider_cost_usd', 'REAL');
    this.#ensureColumn('provider_calls', 'cache_strategy', 'TEXT');
    this.#ensureColumn('provider_calls', 'prefix_hash', 'TEXT');
    this.#ensureColumn('provider_calls', 'estimated_reusable_prefix_tokens', 'INTEGER');
    this.#ensureColumn('provider_calls', 'continuation_reason', 'TEXT');
    this.#ensureColumn('provider_calls', 'transport_retry_count', 'INTEGER');
    this.#ensureColumn('provider_calls', 'usage_anomaly_json', 'TEXT');
    this.#ensureColumn('chats', 'archived_at', 'TEXT');
    this.#ensureColumn('chats', 'scratchpad_auto_revoked', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('operation_plans', 'lifecycle_generation', 'INTEGER NOT NULL DEFAULT 1');
    this.#ensureColumn('attachments', 'total_chars', 'INTEGER');
    this.#ensureColumn('attachments', 'total_lines', 'INTEGER');
    this.#ensureColumn('chat_queue_items', 'global_seq', 'INTEGER');
    this.#ensureColumn('chat_queue_items', 'provider', 'TEXT');
    this.#ensureColumn('chat_queue_items', 'selected_model', 'TEXT');
    this.#ensureColumn('chat_queue_items', 'tools_enabled', 'INTEGER');
    this.#ensureColumn('chat_queue_items', 'web_enabled', 'INTEGER');
    this.#ensureColumn('chat_queue_items', 'settings_snapshot_json', 'TEXT');
    this.#ensureColumn('chat_queue_items', 'auto_dispatch', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('chat_queue_items', 'client_request_id', 'TEXT');

    // Upgrade older operation_plans CHECK constraint if needed to support 'executing', 'interrupted', 'uncertain'
    const planTableSql = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'operation_plans'")
      .get()?.sql;
    if (planTableSql && (!planTableSql.includes("'executing'") || !planTableSql.includes("'uncertain'"))) {
      this.db.exec('PRAGMA foreign_keys = OFF;');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`
          CREATE TABLE operation_plans_v2 (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
            call_id TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            action TEXT NOT NULL,
            operands_json TEXT NOT NULL,
            expected_preimage_json TEXT NOT NULL,
            proposed_content_sha256 TEXT,
            proposed_payload_json TEXT NOT NULL,
            preview_summary TEXT NOT NULL,
            requires_explicit_approval INTEGER NOT NULL DEFAULT 0,
            supported_choices_json TEXT NOT NULL,
            plan_digest TEXT NOT NULL,
            lifecycle_generation INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL CHECK(status IN ('pending','executing','approved_once','approved_workspace','denied','cancelled','interrupted','uncertain','expired','committed','failed')),
            decision_at TEXT,
            committed_at TEXT,
            result_json TEXT,
            effect_id TEXT,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          INSERT INTO operation_plans_v2 (
            id, owner_id, chat_id, turn_id, call_id, workspace_root, action,
            operands_json, expected_preimage_json, proposed_content_sha256,
            proposed_payload_json, preview_summary, requires_explicit_approval,
            supported_choices_json, plan_digest, lifecycle_generation, status,
            decision_at, committed_at, result_json, effect_id, expires_at, created_at
          )
          SELECT
            id, owner_id, chat_id, turn_id, call_id, workspace_root, action,
            operands_json, expected_preimage_json, proposed_content_sha256,
            proposed_payload_json, preview_summary, requires_explicit_approval,
            supported_choices_json, plan_digest, COALESCE(lifecycle_generation, 1), status,
            decision_at, committed_at, result_json, effect_id, expires_at, created_at
          FROM operation_plans;
          DROP TABLE operation_plans;
          ALTER TABLE operation_plans_v2 RENAME TO operation_plans;
          CREATE INDEX IF NOT EXISTS idx_plans_chat_status ON operation_plans(chat_id, status);
          CREATE INDEX IF NOT EXISTS idx_plans_turn ON operation_plans(turn_id);
        `);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      } finally {
        this.db.exec('PRAGMA foreign_keys = ON;');
      }
    }

    // Reconcile any turn stranded in 'streaming' from an abrupt crash/restart.
    const ts = nowIso();
    this.restartRecoverySummary = {
      interrupted_turns: [],
      uncertain_plans: [],
      paused_chats_after_restart: [],
    };
    const affectedChatIds = new Set();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const strandedStreaming = this.db
        .prepare("SELECT id, chat_id, lifecycle_generation FROM turns WHERE status = 'streaming'")
        .all();
      for (const st of strandedStreaming) {
        affectedChatIds.add(st.chat_id);
        this.restartRecoverySummary.interrupted_turns.push({ turn_id: st.id, chat_id: st.chat_id });
      }
      this.db
        .prepare(
          `UPDATE turns
           SET status = 'failed',
               error_code = COALESCE(error_code, 'server_restarted'),
               error_message = COALESCE(error_message, 'Generation interrupted before completion (server restarted).'),
               completed_at = COALESCE(completed_at, ?)
           WHERE status = 'streaming'`,
        )
        .run(ts);
      for (const st of strandedStreaming) {
        this.db
          .prepare(
            `INSERT INTO chat_lifecycle_events (id, chat_id, turn_id, event_type, lifecycle_generation, details_json, created_at)
             VALUES (?, ?, ?, 'turn_reconciled_interrupted', ?, ?, ?)`,
          )
          .run(
            newId('lcevt'),
            st.chat_id,
            st.id,
            Number(st.lifecycle_generation || 1),
            JSON.stringify({ reason: 'server_restarted' }),
            ts,
          );
      }

      // Reconcile any operation_plan stranded in 'executing' during an abrupt crash/restart
      // into an honest terminal 'uncertain' state — NEVER leave pending or auto-replay!
      const strandedExecuting = this.db
        .prepare("SELECT id, chat_id, turn_id, call_id, action, lifecycle_generation FROM operation_plans WHERE status = 'executing'")
        .all();
      for (const sp of strandedExecuting) {
        affectedChatIds.add(sp.chat_id);
        this.restartRecoverySummary.uncertain_plans.push({ plan_id: sp.id, chat_id: sp.chat_id, turn_id: sp.turn_id });
        const uncertainResult = {
          ok: false,
          error_code: 'server_restarted_during_effect',
          uncertain_side_effect: true,
          file_modified: null,
          message:
            'Server restarted while this approved operation was executing. Side effects may have partially or fully committed; inspect workspace before retrying (never replayed automatically).',
        };
        this.db
          .prepare(
            `UPDATE operation_plans
             SET status = 'uncertain',
                 decision_at = COALESCE(decision_at, ?),
                 result_json = ?
             WHERE id = ? AND status = 'executing'`,
          )
          .run(ts, JSON.stringify(uncertainResult), sp.id);
        this.db
          .prepare(
            `UPDATE tool_calls
             SET status = 'failed',
                 error_code = 'server_restarted_during_effect',
                 observation_json = ?
             WHERE id = ?`,
          )
          .run(JSON.stringify(uncertainResult), sp.call_id);
        this.db
          .prepare(
            `INSERT INTO chat_lifecycle_events (id, chat_id, turn_id, plan_id, event_type, lifecycle_generation, details_json, created_at)
             VALUES (?, ?, ?, ?, 'plan_reconciled_uncertain', ?, ?, ?)`,
          )
          .run(
            newId('lcevt'),
            sp.chat_id,
            sp.turn_id,
            sp.id,
            Number(sp.lifecycle_generation || 1),
            JSON.stringify({ action: sp.action, reason: 'server_restarted_during_effect' }),
            ts,
          );
      }

      // Never silently replay queued follow-ups on top of a chat whose active turn or effect was interrupted!
      for (const cid of affectedChatIds) {
        const queuedCount = this.db
          .prepare("SELECT COUNT(*) AS cnt FROM chat_queue_items WHERE chat_id = ? AND status = 'queued'")
          .get(cid)?.cnt;
        if (Number(queuedCount || 0) > 0) {
          this.db.prepare('UPDATE chats SET queue_paused = 1 WHERE id = ?').run(cid);
          this.restartRecoverySummary.paused_chats_after_restart.push(cid);
          this.db
            .prepare(
              `INSERT INTO chat_lifecycle_events (id, chat_id, event_type, details_json, created_at)
               VALUES (?, ?, 'queue_paused_after_restart', ?, ?)`,
            )
            .run(
              newId('lcevt'),
              cid,
              JSON.stringify({ reason: 'interrupted_predecessor_on_restart', queued_count: Number(queuedCount) }),
              ts,
            );
        }
      }

      // Reconcile any lingering 'pending' plan whose parent turn is already terminal
      // so a cancelled/finished turn can NEVER revive an approval after restart!
      const orphanedPending = this.db
        .prepare(
          `SELECT p.id, p.chat_id, p.turn_id, p.call_id, p.action, p.lifecycle_generation, t.status AS turn_status
           FROM operation_plans p
           JOIN turns t ON t.id = p.turn_id
           WHERE p.status = 'pending' AND t.status IN ('cancelled', 'completed', 'failed', 'partial')`,
        )
        .all();
      for (const op of orphanedPending) {
        const cancelResult = {
          ok: false,
          cancelled_by_user: op.turn_status === 'cancelled',
          file_modified: false,
          error_code: 'turn_already_terminal',
          message: `Pending plan invalidated on restart because owner turn is already ${op.turn_status}.`,
        };
        this.db
          .prepare(
            `UPDATE operation_plans
             SET status = 'cancelled',
                 decision_at = COALESCE(decision_at, ?),
                 result_json = COALESCE(result_json, ?)
             WHERE id = ? AND status = 'pending'`,
          )
          .run(ts, JSON.stringify(cancelResult), op.id);
        this.db
          .prepare(
            `UPDATE tool_calls
             SET status = 'cancelled',
                 permission_decision = 'cancelled_by_user',
                 error_code = 'turn_already_terminal',
                 observation_json = ?
             WHERE id = ? AND status = 'waiting_approval'`,
          )
          .run(JSON.stringify(cancelResult), op.call_id);
      }

      // One-time idempotent RC9 migration: upgrade legacy persisted max_tool_steps=12 -> 18
      // without ever overriding a deliberate user choice made after migration.
      const stepMigrated = this.db
        .prepare("SELECT value_json FROM settings WHERE key = '_migration_rc9_bump_legacy_step_budget'")
        .get();
      if (!stepMigrated) {
        const curStepsRow = this.db
          .prepare("SELECT value_json FROM settings WHERE key = 'max_tool_steps'")
          .get();
        if (curStepsRow) {
          try {
            const parsedSteps = JSON.parse(curStepsRow.value_json);
            if (parsedSteps === 12) {
              this.db
                .prepare("UPDATE settings SET value_json = '18', updated_at = ? WHERE key = 'max_tool_steps'")
                .run(ts);
            }
          } catch {
            // ignore malformed value
          }
        }
        this.db
          .prepare(
            `INSERT INTO settings (key, value_json, updated_at)
             VALUES ('_migration_rc9_bump_legacy_step_budget', 'true', ?)
             ON CONFLICT(key) DO NOTHING`,
          )
          .run(ts);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close() {
    this.db.close();
  }

  // ---- Settings ----
  getSettings() {
    const rows = this.db.prepare('SELECT key, value_json FROM settings').all();
    const merged = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      if (typeof row.key === 'string' && row.key.startsWith('_migration_')) continue;
      try {
        merged[row.key] = JSON.parse(row.value_json);
      } catch {
        // Ignore malformed setting value
      }
    }
    return merged;
  }

  updateSettings(patch, opts = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw consentBadRequest('Settings patch must be a JSON object.');
    }
    const allowedKeys = new Set(Object.keys(DEFAULT_SETTINGS));
    const currentSettings = this.getSettings();
    const consentDelta = validateCloudConsentTransition({
      currentSettings,
      patch,
      nowMs: opts.nowMs ?? Date.now(),
      source: opts.source || 'settings_patch',
      explicitIndefinite: opts.explicitIndefinite === true,
    });

    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    );
    const normalizedPatch = { ...patch, ...consentDelta };
    if (
      Object.prototype.hasOwnProperty.call(normalizedPatch, 'cloud_memory_policy') &&
      !Object.prototype.hasOwnProperty.call(patch, 'cloud_memory_prompt_dismissed') &&
      normalizedPatch.cloud_memory_policy !== currentSettings.cloud_memory_policy
    ) {
      normalizedPatch.cloud_memory_prompt_dismissed = false;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [k, rawVal] of Object.entries(normalizedPatch)) {
        if (!allowedKeys.has(k)) continue;
        let v = rawVal;
        if (k === 'default_provider' && !VALID_PROVIDERS_DB.has(String(v).toLowerCase())) {
          v = DEFAULT_SETTINGS.default_provider;
        } else if (k === 'default_provider') {
          v = String(v).toLowerCase();
        }
        if (k === 'local_openai_base_url') {
          const cleanLocalUrl = String(v || DEFAULT_SETTINGS.local_openai_base_url).trim().replace(/\/+$/, '');
          let validLoopback = false;
          try {
            const parsed = new URL(cleanLocalUrl);
            const host = parsed.hostname.toLowerCase();
            validLoopback =
              (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
              !parsed.username &&
              !parsed.password &&
              (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]');
          } catch {
            validLoopback = false;
          }
          if (!validLoopback) {
            throw consentBadRequest(
              'local_openai_base_url must be a local loopback URL (127.0.0.1, localhost, or [::1]).',
            );
          }
          v = cleanLocalUrl;
        }
        if (k === 'check_updates' || k === 'sound_alerts_enabled' || k === 'phone_push_approvals') {
          v = Boolean(v);
        }
        if (k === 'phone_push_mode' && !VALID_PHONE_PUSH_MODES_DB.has(String(v))) v = DEFAULT_SETTINGS.phone_push_mode;
        if (k === 'phone_ntfy_server') {
          const cleanSrv = String(v || DEFAULT_SETTINGS.phone_ntfy_server).trim().replace(/\/+$/, '');
          try { const u = new URL(cleanSrv); if (u.protocol !== 'https:' && u.protocol !== 'http:') throw 0; v = cleanSrv; }
          catch { throw consentBadRequest('phone_ntfy_server must be a valid http(s) URL.'); }
        }
        if (k === 'ui_language') {
          const cleanLang = String(v || '').trim().toLowerCase();
          if (!VALID_UI_LANGUAGES_DB.has(cleanLang)) {
            throw consentBadRequest(
              `Invalid ui_language: "${v}". Supported: ${[...VALID_UI_LANGUAGES_DB].join(', ')}.`,
            );
          }
          v = cleanLang;
        }
        if (k === 'ui_language_prompted' || k === 'cloud_memory_prompt_dismissed') {
          v = Boolean(v);
        }
        if (k === 'appearance_accent' && !VALID_APPEARANCE_ACCENTS.has(String(v))) v = DEFAULT_SETTINGS.appearance_accent;
        if (k === 'appearance_density' && !VALID_APPEARANCE_DENSITIES.has(String(v))) v = DEFAULT_SETTINGS.appearance_density;
        if (k === 'appearance_font_scale') {
          const n = Number(v);
          v = VALID_APPEARANCE_FONT_SCALES.has(n) ? n : DEFAULT_SETTINGS.appearance_font_scale;
        }
        if (k === 'memory_policy' && !VALID_MEMORY_POLICIES_DB.has(String(v))) v = DEFAULT_SETTINGS.memory_policy;
        if (k === 'followup_policy' && !VALID_FOLLOWUP_POLICIES_DB.has(String(v))) v = DEFAULT_SETTINGS.followup_policy;
        if (k === 'cloud_memory_policy' && !VALID_CLOUD_MEMORY_POLICIES_DB.has(String(v))) v = DEFAULT_SETTINGS.cloud_memory_policy;
        if (k === 'local_max_concurrency') {
          const n = Math.floor(Number(v));
          v = Number.isFinite(n) && n >= 1 ? Math.min(4, n) : DEFAULT_SETTINGS.local_max_concurrency;
        }
        if (k === 'cloud_max_concurrency') {
          const n = Math.floor(Number(v));
          v = Number.isFinite(n) && n >= 1 ? Math.min(8, n) : DEFAULT_SETTINGS.cloud_max_concurrency;
        }
        if (k === 'provider_prompt_caching' && !VALID_PROVIDER_PROMPT_CACHING_DB.has(String(v))) {
          v = DEFAULT_SETTINGS.provider_prompt_caching;
        }
        if (k === 'default_permission_mode' && !VALID_PERMISSION_MODES.has(String(v))) {
          v = DEFAULT_SETTINGS.default_permission_mode;
        }
        if (k === 'global_rules') {
          v = normalizeGlobalRules(v);
        }
        if (k === 'favorite_models') {
          const seenFav = new Set();
          v = Array.isArray(v)
            ? v
                .map((x) => String(x || '').trim())
                .filter((x) => x.length > 0 && x.length <= 200 && !seenFav.has(x) && (seenFav.add(x), true))
                .slice(0, 100)
            : [];
        }
        if (k === 'extension_public_addresses' || k === 'text_shortcuts') {
          const out = {}, isShort = k === 'text_shortcuts';
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            for (const [ek, ev] of Object.entries(v)) {
              const ck = String(ek || '').trim(), cv = typeof ev === 'string' ? ev.replace(/[\0\r]/g, '').trim() : String(ev ?? '').trim();
              if (!ck || !cv || Object.keys(out).length >= 200) continue;
              if (isShort ? (ck.length <= 48 && !/\s/.test(ck) && cv.length <= 500 && !RULE_SECRET_RE.test(cv)) : (ck.length <= 140 && cv.length <= 128)) out[ck] = cv;
            }
          }
          v = out;
        }
        stmt.run(k, JSON.stringify(v), ts);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getSettings();
  }

  // ---- Chats ----
  createChat({
    ownerId = 'owner_local',
    title = 'New chat',
    titleSource = 'derived',
    provider = 'ollama',
    selectedModel = null,
    toolsEnabled = false,
    webEnabled = true,
    workspaceRoot = null,
  } = {}) {
    const id = newId('chat');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO chats (id, owner_id, title, title_source, provider, selected_model, tools_enabled, web_enabled, workspace_root, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ownerId,
        title,
        titleSource,
        provider || 'ollama',
        selectedModel,
        toolsEnabled ? 1 : 0,
        webEnabled ? 1 : 0,
        workspaceRoot,
        ts,
        ts,
      );
    return this.getChat(id);
  }

  getChat(chatId) {
    const row = this.db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);
    return row ? this.#hydrateChat(row) : null;
  }

  listChats(ownerId = 'owner_local') {
    const rows = this.db
      .prepare(
        `SELECT c.*,
                (SELECT COUNT(*) FROM turns t WHERE t.chat_id = c.id) AS turn_count
         FROM chats c
         WHERE c.owner_id = ?
         ORDER BY c.updated_at DESC, c.created_at DESC`,
      )
      .all(ownerId);
    return rows.map((r) => ({ ...this.#hydrateChat(r), turn_count: Number(r.turn_count || 0) }));
  }

  updateChat(chatId, patch) {
    const existing = this.getChat(chatId);
    if (!existing) return null;
    const ts = nowIso();
    const nextTitle = patch.title !== undefined ? String(patch.title).trim() || existing.title : existing.title;
    const nextTitleSource =
      patch.title_source !== undefined
        ? patch.title_source
        : patch.title !== undefined
          ? 'user'
          : existing.title_source;
    const nextProvider = patch.provider !== undefined ? String(patch.provider || 'ollama') : existing.provider;
    const nextModel = patch.selected_model !== undefined ? patch.selected_model : existing.selected_model;
    const nextToolsEnabled =
      patch.tools_enabled !== undefined ? (patch.tools_enabled ? 1 : 0) : existing.tools_enabled ? 1 : 0;
    const nextWebEnabled =
      patch.web_enabled !== undefined ? (patch.web_enabled ? 1 : 0) : existing.web_enabled ? 1 : 0;
    const nextWorkspaceRoot =
      patch.workspace_root !== undefined ? patch.workspace_root : existing.workspace_root;
    const nextArchivedAt =
      patch.archived !== undefined
        ? patch.archived
          ? existing.archived_at || ts
          : null
        : patch.archived_at !== undefined
          ? patch.archived_at
          : existing.archived_at;
    const nextScratchpadAutoRevoked =
      patch.scratchpad_auto_revoked !== undefined
        ? patch.scratchpad_auto_revoked
          ? 1
          : 0
        : existing.scratchpad_auto_revoked
          ? 1
          : 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `UPDATE chats
           SET title = ?, title_source = ?, provider = ?, selected_model = ?, tools_enabled = ?, web_enabled = ?, workspace_root = ?, archived_at = ?, scratchpad_auto_revoked = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextTitleSource,
          nextProvider,
          nextModel,
          nextToolsEnabled,
          nextWebEnabled,
          nextWorkspaceRoot,
          nextArchivedAt,
          nextScratchpadAutoRevoked,
          ts,
          chatId,
        );

      if (
        (patch.selected_model !== undefined && patch.selected_model && patch.selected_model !== existing.selected_model) ||
        (patch.provider !== undefined && patch.provider !== existing.provider && nextModel)
      ) {
        const fromLabel = existing.selected_model ? `${existing.provider}:${existing.selected_model}` : null;
        const toLabel = `${nextProvider}:${nextModel}`;
        this.db
          .prepare(
            `INSERT INTO chat_model_changes (id, chat_id, from_model, to_model, changed_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(newId('mchg'), chatId, fromLabel, toLabel, ts);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getChat(chatId);
  }

  deleteChat(chatId) {
    const info = this.db.prepare('DELETE FROM chats WHERE id = ?').run(chatId);
    return info.changes > 0;
  }

  listModelChanges(chatId) {
    return this.db
      .prepare('SELECT * FROM chat_model_changes WHERE chat_id = ? ORDER BY changed_at ASC')
      .all(chatId)
      .map((r) => ({ ...r }));
  }

  listChatModelChanges(chatId) { return this.listModelChanges(chatId); }

  // ---- Turns ----
  getChatLifecycleGeneration(chatId) {
    const row = this.db.prepare('SELECT lifecycle_generation FROM chats WHERE id = ?').get(chatId);
    return row ? Number(row.lifecycle_generation || 1) : 1;
  }

  bumpChatLifecycleGeneration(chatId) {
    const ts = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE chats SET lifecycle_generation = COALESCE(lifecycle_generation, 1) + 1, updated_at = ? WHERE id = ?')
        .run(ts, chatId);
      const gen = this.getChatLifecycleGeneration(chatId);
      this.db.exec('COMMIT');
      return gen;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  createTurn({ chatId, userText, provider = 'ollama', requestedModel, modelDigest = null }) {
    const id = newId('turn');
    const ts = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const seqRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM turns WHERE chat_id = ?')
        .get(chatId);
      const seq = Number(seqRow?.max_seq || 0) + 1;
      // Bump chat lifecycle_generation on each new turn so prior turns' stale plans can never match!
      this.db
        .prepare('UPDATE chats SET lifecycle_generation = COALESCE(lifecycle_generation, 1) + 1, updated_at = ? WHERE id = ?')
        .run(ts, chatId);
      const genRow = this.db.prepare('SELECT lifecycle_generation FROM chats WHERE id = ?').get(chatId);
      const gen = Number(genRow?.lifecycle_generation || 1);
      this.db
        .prepare(
          `INSERT INTO turns (id, chat_id, seq, lifecycle_generation, user_text, assistant_text, thinking_text, provider, requested_model, model_digest, status, created_at)
           VALUES (?, ?, ?, ?, ?, '', '', ?, ?, ?, 'streaming', ?)`,
        )
        .run(id, chatId, seq, gen, userText, provider || 'ollama', requestedModel, modelDigest, ts);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getTurn(id);
  }

  updateTurn(turnId, patch) {
    const existing = this.getTurn(turnId);
    if (!existing) return null;
    const fields = [];
    const values = [];
    const map = {
      assistant_text: (v) => v,
      thinking_text: (v) => v,
      provider: (v) => v,
      reported_model: (v) => v,
      model_digest: (v) => v,
      status: (v) => v,
      error_code: (v) => v,
      error_message: (v) => v,
      truncated: (v) => (v ? 1 : 0),
      budget_json: (v) => (v === null ? null : typeof v === 'string' ? v : JSON.stringify(v)),
      metrics_json: (v) => (v === null ? null : typeof v === 'string' ? v : JSON.stringify(v)),
      disposition_json: (v) => (v === null ? null : typeof v === 'string' ? v : JSON.stringify(v)),
      continuation_state_json: (v) => (v === null ? null : typeof v === 'string' ? v : JSON.stringify(v)),
      feedback: (v) => v ?? null,
      feedback_reason: (v) => (typeof v === 'string' ? v.slice(0, 80) : null),
      completed_at: (v) => v,
    };
    for (const [k, transform] of Object.entries(map)) {
      if (patch[k] !== undefined) {
        fields.push(`${k} = ?`);
        values.push(transform(patch[k]));
      }
    }
    if (fields.length === 0) return existing;
    values.push(turnId);
    this.db.prepare(`UPDATE turns SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    this.db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(nowIso(), existing.chat_id);
    return this.getTurn(turnId);
  }

  getTurn(turnId) {
    const row = this.db.prepare('SELECT * FROM turns WHERE id = ?').get(turnId);
    return row ? this.#hydrateTurn(row) : null;
  }

  listTurns(chatId) {
    const rows = this.db
      .prepare('SELECT * FROM turns WHERE chat_id = ? ORDER BY seq ASC')
      .all(chatId);
    return rows.map((r) => this.#hydrateTurn(r));
  }

  // ---- Provider calls ----
  recordProviderCall(call) {
    const id = call.id || newId('pcall');
    const ts = call.created_at || nowIso();
    this.db
      .prepare(
        `INSERT INTO provider_calls (
          id, turn_id, chat_id, call_index, role, provider,
          requested_model, reported_model, model_digest,
          num_ctx, ctx_source, tools_offered_count, schema_tokens_est, prompt_tokens_est,
          prompt_eval_count, prompt_eval_cached_count, prompt_eval_uncached_count,
          cache_write_tokens, provider_cost_usd, cache_strategy, prefix_hash,
          estimated_reusable_prefix_tokens, eval_count,
          load_duration_ns, prompt_eval_duration_ns, eval_duration_ns, total_duration_ns,
          ttft_ms, wall_ms, finish_reason, retry_reason, continuation_reason,
          transport_retry_count, usage_anomaly_json, status, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        call.turn_id,
        call.chat_id,
        call.call_index ?? 1,
        call.role || 'primary',
        call.provider || 'ollama',
        call.requested_model,
        call.reported_model ?? null,
        call.model_digest ?? null,
        call.num_ctx ?? null,
        call.ctx_source ?? null,
        call.tools_offered_count ?? 0,
        call.schema_tokens_est ?? 0,
        call.prompt_tokens_est ?? 0,
        call.prompt_eval_count ?? null,
        call.prompt_eval_cached_count ?? null,
        call.prompt_eval_uncached_count ?? null,
        call.cache_write_tokens ?? null,
        call.provider_cost_usd ?? null,
        call.cache_strategy ?? null,
        call.prefix_hash ?? null,
        call.estimated_reusable_prefix_tokens ?? null,
        call.eval_count ?? null,
        call.load_duration_ns ?? null,
        call.prompt_eval_duration_ns ?? null,
        call.eval_duration_ns ?? null,
        call.total_duration_ns ?? null,
        call.ttft_ms ?? null,
        call.wall_ms ?? null,
        call.finish_reason ?? null,
        call.retry_reason ?? null,
        call.continuation_reason ?? null,
        call.transport_retry_count ?? null,
        call.usage_anomaly_json != null
          ? typeof call.usage_anomaly_json === 'string'
            ? call.usage_anomaly_json
            : JSON.stringify(call.usage_anomaly_json)
          : null,
        call.status || 'completed',
        call.error_message ?? null,
        ts,
      );
    const saved = this.db.prepare('SELECT * FROM provider_calls WHERE id = ?').get(id);
    return this.#hydrateProviderCall(saved);
  }

  #hydrateProviderCall(r) {
    if (!r) return null;
    let usage_anomaly = null;
    if (typeof r.usage_anomaly_json === 'string' && r.usage_anomaly_json.trim()) {
      try {
        usage_anomaly = JSON.parse(r.usage_anomaly_json);
      } catch {
        usage_anomaly = null;
      }
    }
    return { ...r, usage_anomaly };
  }

  listProviderCallsForTurn(turnId) {
    return this.db
      .prepare('SELECT * FROM provider_calls WHERE turn_id = ? ORDER BY call_index ASC, created_at ASC')
      .all(turnId)
      .map((r) => this.#hydrateProviderCall(r));
  }

  listProviderCallsForChat(chatId) {
    return this.db
      .prepare('SELECT * FROM provider_calls WHERE chat_id = ? ORDER BY created_at ASC')
      .all(chatId)
      .map((r) => this.#hydrateProviderCall(r));
  }

  // ---- Tool calls (lossless ledger) ----
  recordToolCall(call) {
    const id = call.id || newId('tcall');
    const ts = call.created_at || nowIso();
    this.db
      .prepare(
        `INSERT INTO tool_calls (
          id, turn_id, chat_id, call_index, provider_call_id,
          tool_name, proposal_origin, args_digest, args_redacted_json,
          target_paths_json, permission_decision, plan_id, effect_id,
          status, observation_json, error_code, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        call.turn_id,
        call.chat_id,
        call.call_index ?? 1,
        call.provider_call_id ?? null,
        call.tool_name,
        call.proposal_origin || 'native',
        call.args_digest,
        typeof call.args_redacted_json === 'string'
          ? call.args_redacted_json
          : JSON.stringify(call.args_redacted_json ?? {}),
        typeof call.target_paths_json === 'string'
          ? call.target_paths_json
          : JSON.stringify(call.target_paths_json ?? []),
        call.permission_decision || 'allowed',
        call.plan_id ?? null,
        call.effect_id ?? null,
        call.status || 'ok',
        typeof call.observation_json === 'string'
          ? call.observation_json
          : JSON.stringify(call.observation_json ?? {}),
        call.error_code ?? null,
        call.duration_ms ?? null,
        ts,
      );
    return this.getToolCall(id);
  }

  updateToolCall(callId, patch) {
    const fields = [];
    const values = [];
    const cols = [
      'permission_decision',
      'plan_id',
      'effect_id',
      'status',
      'observation_json',
      'error_code',
      'duration_ms',
    ];
    for (const c of cols) {
      if (patch[c] !== undefined) {
        fields.push(`${c} = ?`);
        values.push(
          c === 'observation_json' && typeof patch[c] !== 'string'
            ? JSON.stringify(patch[c])
            : patch[c],
        );
      }
    }
    if (fields.length === 0) return this.getToolCall(callId);
    values.push(callId);
    this.db.prepare(`UPDATE tool_calls SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    return this.getToolCall(callId);
  }

  getToolCall(callId) {
    const r = this.db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(callId);
    return r ? this.#hydrateToolCall(r) : null;
  }

  listToolCallsForTurn(turnId) {
    return this.db
      .prepare('SELECT * FROM tool_calls WHERE turn_id = ? ORDER BY call_index ASC, created_at ASC')
      .all(turnId)
      .map((r) => this.#hydrateToolCall(r));
  }

  listToolCallsForChat(chatId) {
    return this.db
      .prepare('SELECT * FROM tool_calls WHERE chat_id = ? ORDER BY created_at ASC, call_index ASC')
      .all(chatId)
      .map((r) => this.#hydrateToolCall(r));
  }

  // ---- Attachments ----
  createAttachment(att) {
    const id = att.id || newId('att');
    const ts = att.created_at || nowIso();
    this.db
      .prepare(
        `INSERT INTO attachments (
          id, chat_id, turn_id, filename, mime_type, kind, size_bytes, sha256,
          storage_path, extracted_text, extracted_chars, total_chars, total_lines, page_count, truncated,
          status, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        att.chat_id,
        att.turn_id ?? null,
        att.filename,
        att.mime_type,
        att.kind,
        att.size_bytes,
        att.sha256,
        att.storage_path,
        att.extracted_text ?? null,
        att.extracted_chars ?? 0,
        att.total_chars ?? att.extracted_chars ?? 0,
        att.total_lines ?? null,
        att.page_count ?? null,
        att.truncated ? 1 : 0,
        att.status || 'ready',
        att.error_message ?? null,
        ts,
      );
    return this.getAttachment(id);
  }

  getAttachment(attId) {
    const r = this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(attId);
    return r ? this.#hydrateAttachment(r) : null;
  }

  listAttachmentsForChat(chatId) {
    return this.db
      .prepare('SELECT * FROM attachments WHERE chat_id = ? ORDER BY created_at ASC')
      .all(chatId)
      .map((r) => this.#hydrateAttachment(r));
  }

  listAttachmentsForTurn(turnId) {
    return this.db
      .prepare('SELECT * FROM attachments WHERE turn_id = ? ORDER BY created_at ASC')
      .all(turnId)
      .map((r) => this.#hydrateAttachment(r));
  }

  bindAttachmentsToTurn(chatId, turnId, attachmentIds) {
    if (!Array.isArray(attachmentIds) || attachmentIds.length === 0) return [];
    const stmt = this.db.prepare(
      'UPDATE attachments SET turn_id = ? WHERE id = ? AND chat_id = ? AND turn_id IS NULL',
    );
    const bound = [];
    for (const id of attachmentIds) {
      stmt.run(turnId, id, chatId);
      const a = this.getAttachment(id);
      if (a && a.chat_id === chatId) bound.push(a);
    }
    return bound;
  }

  deleteAttachment(attId, chatId) {
    const existing = this.getAttachment(attId);
    if (!existing || existing.chat_id !== chatId) return null;
    this.db.prepare('DELETE FROM attachments WHERE id = ? AND chat_id = ?').run(attId, chatId);
    return existing;
  }

  // ---- Monotonic Global Send Sequence & Queue Pause Helpers ----
  nextGlobalSendSeq() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare("SELECT value FROM scheduler_counters WHERE key = 'global_send_seq'").get();
      const next = Number(row?.value || 0) + 1;
      this.db
        .prepare(
          `INSERT INTO scheduler_counters (key, value) VALUES ('global_send_seq', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(next);
      this.db.exec('COMMIT');
      return next;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  setChatQueuePaused(chatId, paused) {
    this.db.prepare('UPDATE chats SET queue_paused = ? WHERE id = ?').run(paused ? 1 : 0, chatId);
    return this.getChat(chatId);
  }

  // ---- Server-Persisted FIFO Dispatch Queue ----
  listQueueItems(chatId, { includeHistory = false } = {}) {
    const rows = includeHistory
      ? this.db
          .prepare('SELECT * FROM chat_queue_items WHERE chat_id = ? ORDER BY position ASC, created_at ASC')
          .all(chatId)
      : this.db
          .prepare("SELECT * FROM chat_queue_items WHERE chat_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC")
          .all(chatId);
    return rows.map((r) => this.#hydrateQueueItem(r));
  }

  listHeadAutoDispatchQueueItems() {
    const rows = this.db
      .prepare(
        `SELECT q.*,
                c.queue_paused AS chat_queue_paused,
                c.provider AS chat_provider,
                c.selected_model AS chat_selected_model
         FROM chat_queue_items q
         JOIN chats c ON c.id = q.chat_id
         WHERE q.status = 'queued'
           AND q.auto_dispatch = 1
           AND q.position = (
             SELECT MIN(q2.position)
             FROM chat_queue_items q2
             WHERE q2.chat_id = q.chat_id AND q2.status = 'queued'
           )
         ORDER BY COALESCE(q.global_seq, q.position) ASC, q.created_at ASC`,
      )
      .all();
    return rows.map((r) => ({
      ...this.#hydrateQueueItem(r),
      chat_queue_paused: Boolean(r.chat_queue_paused),
      chat_provider: r.chat_provider || 'ollama',
      chat_selected_model: r.chat_selected_model || null,
    }));
  }

  findQueuedByClientRequestId(chatId, clientRequestId) {
    if (!chatId || !clientRequestId) return null;
    const r = this.db
      .prepare(
        `SELECT * FROM chat_queue_items
         WHERE chat_id = ? AND client_request_id = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(chatId, String(clientRequestId));
    return r ? this.#hydrateQueueItem(r) : null;
  }

  markAllQueuedAutoDispatch(chatId, enabled = true) {
    const ts = nowIso();
    const info = this.db
      .prepare("UPDATE chat_queue_items SET auto_dispatch = ?, updated_at = ? WHERE chat_id = ? AND status = 'queued'")
      .run(enabled ? 1 : 0, ts, chatId);
    return Number(info.changes || 0);
  }

  getQueueItem(chatId, itemId) {
    const r = this.db
      .prepare('SELECT * FROM chat_queue_items WHERE id = ? AND chat_id = ?')
      .get(itemId, chatId);
    return r ? this.#hydrateQueueItem(r) : null;
  }

  enqueueQueueItem({
    chatId,
    text = '',
    attachmentIds = [],
    attachmentNames = [],
    ownerTurnId = null,
    id = null,
    provider = null,
    selectedModel = null,
    toolsEnabled = null,
    webEnabled = null,
    settingsSnapshot = null,
    autoDispatch = false,
    clientRequestId = null,
    insertAtFront = false,
  }) {
    const itemId = id || newId('q');
    const ts = nowIso();
    const cleanText = String(text || '');
    const attIds = Array.isArray(attachmentIds) ? attachmentIds.map(String) : [];
    const attNames = Array.isArray(attachmentNames) ? attachmentNames.map(String) : [];
    const settingsSnapStr = settingsSnapshot && typeof settingsSnapshot === 'object' ? JSON.stringify(settingsSnapshot) : null;
    let globalSeq = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const seqRow = this.db.prepare("SELECT value FROM scheduler_counters WHERE key = 'global_send_seq'").get();
      globalSeq = Number(seqRow?.value || 0) + 1;
      this.db
        .prepare(
          `INSERT INTO scheduler_counters (key, value) VALUES ('global_send_seq', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(globalSeq);

      let pos;
      if (insertAtFront) {
        const minRow = this.db
          .prepare("SELECT MIN(position) AS min_pos FROM chat_queue_items WHERE chat_id = ? AND status = 'queued'")
          .get(chatId);
        pos = minRow && minRow.min_pos !== null && minRow.min_pos !== undefined ? Number(minRow.min_pos) - 1 : 1;
      } else {
        const posRow = this.db
          .prepare('SELECT COALESCE(MAX(position), 0) AS max_pos FROM chat_queue_items WHERE chat_id = ?')
          .get(chatId);
        pos = Number(posRow?.max_pos || 0) + 1;
      }

      this.db
        .prepare(
          `INSERT INTO chat_queue_items (
            id, chat_id, position, global_seq, text, attachment_ids_json, attachment_names_json,
            provider, selected_model, tools_enabled, web_enabled, settings_snapshot_json,
            auto_dispatch, client_request_id,
            status, owner_turn_id, dispatched_turn_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL, ?, ?)`,
        )
        .run(
          itemId,
          chatId,
          pos,
          globalSeq,
          cleanText,
          JSON.stringify(attIds),
          JSON.stringify(attNames),
          provider ? String(provider).toLowerCase() : null,
          selectedModel ? String(selectedModel) : null,
          toolsEnabled === null || toolsEnabled === undefined ? null : toolsEnabled ? 1 : 0,
          webEnabled === null || webEnabled === undefined ? null : webEnabled ? 1 : 0,
          settingsSnapStr,
          autoDispatch ? 1 : 0,
          clientRequestId ? String(clientRequestId) : null,
          ownerTurnId ?? null,
          ts,
          ts,
        );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    const item = this.getQueueItem(chatId, itemId);
    this.recordLifecycleEvent({
      chatId,
      turnId: ownerTurnId ?? null,
      queueItemId: itemId,
      eventType: 'queue_enqueued',
      lifecycleGeneration: this.getChatLifecycleGeneration(chatId),
      details: {
        position: item.position,
        global_seq: globalSeq,
        auto_dispatch: Boolean(autoDispatch),
        provider: item.provider,
        selected_model: item.selected_model,
        text_chars: cleanText.length,
        attachments: attIds.length,
      },
    });
    return item;
  }

  updateQueueItem({ chatId, itemId, text, attachmentIds = undefined, attachmentNames = undefined }) {
    const existing = this.getQueueItem(chatId, itemId);
    if (!existing || existing.status !== 'queued') return null;
    const ts = nowIso();
    const nextText = text !== undefined ? String(text) : existing.text;
    const nextAttIds = attachmentIds !== undefined ? attachmentIds.map(String) : existing.attachment_ids;
    const nextAttNames = attachmentNames !== undefined ? attachmentNames.map(String) : existing.attachment_names;
    this.db
      .prepare(
        `UPDATE chat_queue_items
         SET text = ?, attachment_ids_json = ?, attachment_names_json = ?, updated_at = ?
         WHERE id = ? AND chat_id = ? AND status = 'queued'`,
      )
      .run(nextText, JSON.stringify(nextAttIds), JSON.stringify(nextAttNames), ts, itemId, chatId);
    this.recordLifecycleEvent({
      chatId,
      queueItemId: itemId,
      eventType: 'queue_edited',
      lifecycleGeneration: this.getChatLifecycleGeneration(chatId),
      details: { text_chars: nextText.length, attachments: nextAttIds.length },
    });
    return this.getQueueItem(chatId, itemId);
  }

  deleteQueueItem({ chatId, itemId, reason = 'deleted' }) {
    const existing = this.getQueueItem(chatId, itemId);
    if (!existing || existing.status !== 'queued') return null;
    const ts = nowIso();
    this.db
      .prepare("UPDATE chat_queue_items SET status = 'deleted', updated_at = ? WHERE id = ? AND chat_id = ? AND status = 'queued'")
      .run(ts, itemId, chatId);
    this.recordLifecycleEvent({
      chatId,
      queueItemId: itemId,
      eventType: reason === 'edited_to_composer' ? 'queue_edited' : 'queue_deleted',
      lifecycleGeneration: this.getChatLifecycleGeneration(chatId),
      details: { reason },
    });
    return this.getQueueItem(chatId, itemId);
  }

  clearQueue(chatId) {
    const active = this.listQueueItems(chatId);
    if (active.length === 0) return { cleared_count: 0, cleared_ids: [] };
    const ts = nowIso();
    const info = this.db
      .prepare("UPDATE chat_queue_items SET status = 'cleared', updated_at = ? WHERE chat_id = ? AND status = 'queued'")
      .run(ts, chatId);
    const clearedIds = active.map((x) => x.id);
    this.recordLifecycleEvent({
      chatId,
      eventType: 'queue_cleared',
      lifecycleGeneration: this.getChatLifecycleGeneration(chatId),
      details: { cleared_count: Number(info.changes || 0), cleared_ids: clearedIds },
    });
    return { cleared_count: Number(info.changes || 0), cleared_ids: clearedIds };
  }

  markQueueItemDispatched({ chatId, itemId, dispatchedTurnId }) {
    if (!itemId) return null;
    const existing = this.getQueueItem(chatId, itemId);
    if (!existing || existing.status !== 'queued') return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE chat_queue_items
         SET status = 'dispatched', dispatched_turn_id = ?, updated_at = ?
         WHERE id = ? AND chat_id = ? AND status = 'queued'`,
      )
      .run(dispatchedTurnId ?? null, ts, itemId, chatId);
    this.recordLifecycleEvent({
      chatId,
      turnId: dispatchedTurnId ?? null,
      queueItemId: itemId,
      eventType: 'queue_dispatched',
      lifecycleGeneration: this.getChatLifecycleGeneration(chatId),
      details: { dispatched_turn_id: dispatchedTurnId ?? null },
    });
    return this.getQueueItem(chatId, itemId);
  }

  // ---- Monotonic Lifecycle Event Ledger ----
  recordLifecycleEvent({
    chatId,
    turnId = null,
    planId = null,
    effectId = null,
    queueItemId = null,
    eventType,
    lifecycleGeneration = null,
    details = {},
  }) {
    if (!chatId || !eventType) return null;
    const id = newId('lcevt');
    const ts = nowIso();
    const gen = lifecycleGeneration !== null ? Number(lifecycleGeneration) : this.getChatLifecycleGeneration(chatId);
    try {
      this.db
        .prepare(
          `INSERT INTO chat_lifecycle_events (
            id, chat_id, turn_id, plan_id, effect_id, queue_item_id,
            event_type, lifecycle_generation, details_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          chatId,
          turnId ?? null,
          planId ?? null,
          effectId ?? null,
          queueItemId ?? null,
          String(eventType),
          gen,
          JSON.stringify(details || {}),
          ts,
        );
      return this.db.prepare('SELECT * FROM chat_lifecycle_events WHERE id = ?').get(id);
    } catch {
      return null;
    }
  }

  listLifecycleEvents(chatId, { limit = 250 } = {}) {
    const lim = Math.max(1, Math.min(1000, Number(limit) || 250));
    const rows = this.db
      .prepare('SELECT * FROM chat_lifecycle_events WHERE chat_id = ? ORDER BY seq ASC LIMIT ?')
      .all(chatId, lim);
    return rows.map((r) => {
      let details = {};
      try {
        details = r.details_json ? JSON.parse(r.details_json) : {};
      } catch {
        details = {};
      }
      return {
        seq: Number(r.seq),
        id: r.id,
        chat_id: r.chat_id,
        turn_id: r.turn_id,
        plan_id: r.plan_id,
        effect_id: r.effect_id,
        queue_item_id: r.queue_item_id,
        event_type: r.event_type,
        lifecycle_generation: r.lifecycle_generation != null ? Number(r.lifecycle_generation) : null,
        details,
        created_at: r.created_at,
      };
    });
  }

  #hydrateQueueItem(r) {
    const parseArr = (s) => {
      try {
        const v = JSON.parse(s);
        return Array.isArray(v) ? v : [];
      } catch {
        return [];
      }
    };
    const parseObj = (s) => {
      if (!s) return null;
      try {
        const v = JSON.parse(s);
        return v && typeof v === 'object' ? v : null;
      } catch {
        return null;
      }
    };
    return {
      id: r.id,
      chat_id: r.chat_id,
      position: Number(r.position),
      global_seq: r.global_seq !== null && r.global_seq !== undefined ? Number(r.global_seq) : Number(r.position),
      text: r.text || '',
      attachment_ids: parseArr(r.attachment_ids_json),
      attachment_names: parseArr(r.attachment_names_json),
      provider: r.provider || null,
      selected_model: r.selected_model || null,
      tools_enabled: r.tools_enabled === null || r.tools_enabled === undefined ? null : Boolean(r.tools_enabled),
      web_enabled: r.web_enabled === null || r.web_enabled === undefined ? null : Boolean(r.web_enabled),
      settings_snapshot: parseObj(r.settings_snapshot_json),
      auto_dispatch: Boolean(r.auto_dispatch),
      client_request_id: r.client_request_id || null,
      status: r.status,
      owner_turn_id: r.owner_turn_id || null,
      dispatched_turn_id: r.dispatched_turn_id || null,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  #hydrateAttachment(r) {
    return {
      id: r.id,
      chat_id: r.chat_id,
      turn_id: r.turn_id,
      filename: r.filename,
      mime_type: r.mime_type,
      kind: r.kind,
      size_bytes: Number(r.size_bytes),
      sha256: r.sha256,
      storage_path: r.storage_path,
      extracted_text: r.extracted_text,
      extracted_chars: Number(r.extracted_chars || 0),
      total_chars: r.total_chars === null || r.total_chars === undefined ? Number(r.extracted_chars || 0) : Number(r.total_chars),
      total_lines: r.total_lines === null || r.total_lines === undefined ? null : Number(r.total_lines),
      page_count: r.page_count === null || r.page_count === undefined ? null : Number(r.page_count),
      truncated: Boolean(r.truncated),
      status: r.status,
      error_message: r.error_message,
      created_at: r.created_at,
    };
  }

  #hydrateToolCall(r) {
    const parse = (s, fallback) => {
      try {
        return JSON.parse(s);
      } catch {
        return fallback;
      }
    };
    return {
      id: r.id,
      turn_id: r.turn_id,
      chat_id: r.chat_id,
      call_index: Number(r.call_index),
      provider_call_id: r.provider_call_id,
      tool_name: r.tool_name,
      proposal_origin: r.proposal_origin,
      args_digest: r.args_digest,
      args_redacted: parse(r.args_redacted_json, {}),
      target_paths: parse(r.target_paths_json, []),
      permission_decision: r.permission_decision,
      plan_id: r.plan_id,
      effect_id: r.effect_id,
      status: r.status,
      observation: parse(r.observation_json, {}),
      error_code: r.error_code,
      duration_ms: r.duration_ms,
      created_at: r.created_at,
    };
  }

  #hydrateExtension(r) {
    if (!r) return null;
    const parseJson = (s, fb) => {
      if (!s) return fb;
      try {
        return JSON.parse(s);
      } catch {
        return fb;
      }
    };
    return {
      id: r.id,
      kind: r.kind,
      display_name: r.display_name,
      version: r.version || '0.0.0',
      description: r.description || '',
      source_config: parseJson(r.source_config_json, {}),
      enabled: Boolean(r.enabled),
      discovery_status: r.discovery_status || 'undiscovered',
      discovery_error: r.discovery_error || null,
      manifest_sha256: r.manifest_sha256 || null,
      discovered_at: r.discovered_at || null,
      capabilities: parseJson(r.capabilities_json, {}),
      authorizations: parseJson(r.authorizations_json, {}),
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  listExtensions() {
    return this.db
      .prepare('SELECT * FROM extensions ORDER BY id ASC')
      .all()
      .map((r) => this.#hydrateExtension(r));
  }

  getExtension(id) {
    const r = this.db.prepare('SELECT * FROM extensions WHERE id = ?').get(id);
    return this.#hydrateExtension(r);
  }

  createExtension(ext) {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO extensions (
          id, kind, display_name, version, description, source_config_json,
          enabled, discovery_status, discovery_error, manifest_sha256, discovered_at,
          capabilities_json, authorizations_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ext.id,
        ext.kind,
        ext.display_name,
        ext.version || '0.0.0',
        ext.description || '',
        typeof ext.source_config_json === 'string' ? ext.source_config_json : JSON.stringify(ext.source_config_json || {}),
        ext.enabled ? 1 : 0,
        ext.discovery_status || 'undiscovered',
        ext.discovery_error ?? null,
        ext.manifest_sha256 ?? null,
        ext.discovered_at ?? null,
        typeof ext.capabilities_json === 'string' ? ext.capabilities_json : JSON.stringify(ext.capabilities_json || {}),
        typeof ext.authorizations_json === 'string' ? ext.authorizations_json : JSON.stringify(ext.authorizations_json || {}),
        ts,
        ts,
      );
    return this.getExtension(ext.id);
  }

  updateExtension(id, patch) {
    const fields = [];
    const values = [];
    const cols = [
      'display_name',
      'version',
      'description',
      'source_config_json',
      'enabled',
      'discovery_status',
      'discovery_error',
      'manifest_sha256',
      'discovered_at',
      'capabilities_json',
      'authorizations_json',
    ];
    for (const c of cols) {
      if (patch[c] === undefined) continue;
      fields.push(`${c} = ?`);
      if (c === 'enabled') {
        values.push(patch[c] ? 1 : 0);
      } else if (c.endsWith('_json') && typeof patch[c] !== 'string') {
        values.push(JSON.stringify(patch[c] ?? {}));
      } else {
        values.push(patch[c]);
      }
    }
    if (fields.length === 0) return this.getExtension(id);
    fields.push('updated_at = ?');
    values.push(nowIso(), id);
    this.db.prepare(`UPDATE extensions SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    return this.getExtension(id);
  }

  deleteExtension(id) {
    this.db.prepare('DELETE FROM extensions WHERE id = ?').run(id);
  }

  #hydrateChat(row) {
    return {
      id: row.id,
      owner_id: row.owner_id,
      title: row.title,
      title_source: row.title_source,
      provider: row.provider || 'ollama',
      selected_model: row.selected_model,
      tools_enabled: Boolean(row.tools_enabled),
      web_enabled: row.web_enabled === undefined ? true : Boolean(row.web_enabled),
      workspace_root: row.workspace_root,
      archived_at: row.archived_at || null,
      archived: Boolean(row.archived_at),
      scratchpad_auto_revoked: Boolean(row.scratchpad_auto_revoked),
      lifecycle_generation: Number(row.lifecycle_generation || 1),
      queue_paused: Boolean(row.queue_paused),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  #hydrateTurn(row) {
    const parseJson = (s) => {
      if (!s) return null;
      try {
        return JSON.parse(s);
      } catch {
        return null;
      }
    };
    return {
      id: row.id,
      chat_id: row.chat_id,
      seq: Number(row.seq),
      lifecycle_generation: Number(row.lifecycle_generation || 1),
      user_text: row.user_text,
      assistant_text: row.assistant_text,
      thinking_text: row.thinking_text,
      provider: row.provider || 'ollama',
      requested_model: row.requested_model,
      reported_model: row.reported_model,
      model_digest: row.model_digest,
      status: row.status,
      error_code: row.error_code,
      error_message: row.error_message,
      truncated: Boolean(row.truncated),
      budget: parseJson(row.budget_json),
      metrics: parseJson(row.metrics_json),
      disposition: parseJson(row.disposition_json),
      continuation_state: parseJson(row.continuation_state_json),
      feedback: row.feedback || null, feedback_reason: row.feedback_reason || null,
      created_at: row.created_at,
      completed_at: row.completed_at,
    };
  }
}
