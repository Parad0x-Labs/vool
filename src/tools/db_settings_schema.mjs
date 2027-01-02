import crypto from 'node:crypto';
import { VALID_APPEARANCE_ACCENTS } from './appearance_palette.mjs';

export { VALID_APPEARANCE_ACCENTS };

export function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}
export function nowIso() {
  return new Date().toISOString();
}

export const VALID_APPEARANCE_DENSITIES = new Set(['compact', 'comfortable', 'spacious']);
export const VALID_APPEARANCE_FONT_SCALES = new Set([95, 100, 110]);
export const VALID_MEMORY_POLICIES_DB = new Set(['off', 'explicit_only', 'opt_in_learning']);
export const VALID_FOLLOWUP_POLICIES_DB = new Set(['off', 'ask_first', 'opted_in_low_risk']);
export const VALID_CLOUD_MEMORY_POLICIES_DB = new Set(['exclude_all', 'ordinary_only']);
export const VALID_PROVIDER_PROMPT_CACHING_DB = new Set(['auto', 'conversation', 'off']);
export const VALID_PHONE_PUSH_MODES_DB = new Set(['off', 'ntfy', 'telegram']);
export const VALID_PERMISSION_MODES = new Set(['strict', 'standard', 'workspace_auto', 'workspace_yolo', 'host_yolo']);
export const DIRECT_CLOUD_PROVIDERS_DB = Object.freeze(['gemini', 'anthropic', 'openai', 'groq', 'deepseek', 'xai']);
export const VALID_PROVIDERS_DB = new Set(['ollama', 'local_openai', 'openrouter', 'vool_cloud', ...DIRECT_CLOUD_PROVIDERS_DB]);
export const VALID_ROUTING_MODES_DB = new Set(['pinned', 'vool_hybrid']);
export const VALID_UI_LANGUAGES_DB = new Set(['en', 'es', 'zh', 'pt', 'de', 'fr', 'ja', 'ko']);

const MAX_CLOUD_CONSENT_TTL_MS = 365 * 24 * 3600 * 1000;
export function consentBadRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

export const DEFAULT_SETTINGS = Object.freeze({
  default_provider: 'ollama',
  default_routing_mode: 'pinned',
  default_model: null,
  default_tools_enabled: true,
  web_access_enabled: true,
  web_search_adapter: 'public_default',
  web_search_endpoint: '',
  openrouter_base_url: 'https://openrouter.ai/api/v1',
  vool_cloud_base_url: 'https://cloud.vool.dev/v1',
  local_openai_base_url: 'http://127.0.0.1:1234/v1',
  check_updates: true,
  temperature: 0.7,
  max_output_tokens: null,
  context_cap_override: null,
  keep_alive: null,
  theme: 'system',
  appearance_accent: 'amber',
  appearance_custom_colors: null,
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
  sound_alerts_enabled: true,
  phone_push_mode: 'off',
  phone_ntfy_server: 'https://ntfy.sh',
  phone_push_approvals: false,
  onboarding_completed: false,
  default_workspace_dir: '',
  default_permission_mode: 'standard',
  global_rules: [],
  favorite_models: [],
  extension_public_addresses: {},
  text_shortcuts: {},
});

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
  if (!(hasPolicy || hasTtl || hasExpires || hasGrantedAt || hasIndefiniteKey || explicitIndefinite)) return {};
  if (source !== 'consent_endpoint' && (explicitIndefinite || hasIndefiniteKey)) {
    throw consentBadRequest(
      'Indefinite cloud memory consent is only permitted via POST /api/continuity/cloud-consent with explicit indefinite: true.',
    );
  }
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const effectiveNowIso = new Date(effectiveNowMs).toISOString();
  if (hasPolicy && !VALID_CLOUD_MEMORY_POLICIES_DB.has(patch.cloud_memory_policy)) {
    throw consentBadRequest(`Invalid cloud_memory_policy: "${patch.cloud_memory_policy}". Allowed: exclude_all, ordinary_only.`);
  }
  const curPolicy = currentSettings?.cloud_memory_policy === 'ordinary_only' ? 'ordinary_only' : 'exclude_all';
  const targetPolicy = hasPolicy ? patch.cloud_memory_policy : curPolicy;
  if (targetPolicy === 'exclude_all') {
    if (!hasPolicy) throw consentBadRequest('Cannot modify cloud consent expiry or metadata while cloud_memory_policy is exclude_all.');
    if (explicitIndefinite) throw consentBadRequest('Contradictory revoke: indefinite: true cannot be combined with exclude_all.');
    if (hasTtl) throw consentBadRequest('Contradictory revoke: cloud_memory_consent_ttl_ms cannot be combined with exclude_all.');
    if (hasExpires && patch.cloud_memory_consent_expires_at !== null && patch.cloud_memory_consent_expires_at !== '') {
      throw consentBadRequest('Contradictory revoke: non-null cloud_memory_consent_expires_at cannot be combined with exclude_all.');
    }
    return { cloud_memory_policy: 'exclude_all', cloud_memory_consent_granted_at: null, cloud_memory_consent_expires_at: null };
  }
  if (hasTtl && hasExpires) throw consentBadRequest('Specify either cloud_memory_consent_ttl_ms or cloud_memory_consent_expires_at, not both.');
  if (explicitIndefinite && (hasTtl || (hasExpires && patch.cloud_memory_consent_expires_at !== null))) {
    throw consentBadRequest('indefinite: true cannot be combined with ttl_ms or a non-null expires_at.');
  }
  let normalizedGrantedAt = hasGrantedAt ? patch.cloud_memory_consent_granted_at : effectiveNowIso;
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
      throw consentBadRequest('Invalid cloud_memory_consent_ttl_ms: must be a positive finite number of milliseconds (<= 365 days).');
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
      throw consentBadRequest('Invalid cloud_memory_consent_expires_at: empty or non-string expiry cannot clear or extend cloud consent.');
    } else {
      const parsedMs = Date.parse(rawExp);
      if (!Number.isFinite(parsedMs)) {
        throw consentBadRequest(`Invalid cloud_memory_consent_expires_at timestamp: "${rawExp}". Refusing to coerce malformed expiry to indefinite consent.`);
      }
      if (source === 'consent_endpoint' && parsedMs <= effectiveNowMs) throw consentBadRequest('expires_at must be in the future.');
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

export const RULE_SECRET_RE =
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
    const id = item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : newId('rule');
    const enabled = item && typeof item === 'object' && item.enabled === false ? false : true;
    const created_at = item && typeof item === 'object' && typeof item.created_at === 'string' && item.created_at ? item.created_at : nowIso();
    const local_only = Boolean(item && typeof item === 'object' && item.local_only === true);
    out.push(local_only ? { id, text, enabled, created_at, local_only: true } : { id, text, enabled, created_at });
    if (out.length >= 50) break;
  }
  return out;
}

export function formatGlobalRulesBlock(settings, { isCloud = false, nowMs = Date.now() } = {}) {
  const expMs = settings?.cloud_memory_consent_expires_at ? Date.parse(settings.cloud_memory_consent_expires_at) : NaN;
  const allowLocalOnCloud =
    settings?.memory_policy !== 'off' &&
    settings?.cloud_memory_policy === 'ordinary_only' &&
    !(Number.isFinite(expMs) && expMs <= nowMs);
  const rules = normalizeGlobalRules(settings?.global_rules).filter(
    (r) => r.enabled && (!isCloud || !r.local_only || allowLocalOnCloud),
  );
  if (rules.length === 0) return '';
  return `MANDATORY USER GLOBAL RULES (already active automatically in every chat — no memory_recall needed; strictly follow every rule in EVERY response and convert units, temperatures, measurements, and currencies from any tool/web output before answering):\n${rules.map((r) => `- ${r.text}`).join('\n')}`;
}

export function buildRestartLifecycleDispositionJson(rawDispJson, planRows = [], reason = 'interrupted_on_restart', allowedStatuses = ['committed', 'approved_once', 'approved_workspace', 'denied', 'cancelled']) {
  const matched = (Array.isArray(planRows) ? planRows : []).filter((p) => allowedStatuses.includes(p.status));
  if (matched.length === 0 && reason === 'server_restarted') return null;
  const parts = matched.map((p) => {
    let targetDesc = '(unspecified target)';
    try {
      if (p.action === 'shell_run') {
        targetDesc = String((p.proposed_payload_json ? JSON.parse(p.proposed_payload_json) : {})?.command || '').slice(0, 120) || targetDesc;
      } else {
        const ops = p.operands_json ? JSON.parse(p.operands_json) : [];
        const rels = Array.isArray(ops) ? ops.map((o) => o?.relative_path).filter(Boolean) : [];
        if (rels.length > 0) targetDesc = rels.join(' -> ');
      }
    } catch {}
    const normSt = p.status === 'executing' ? 'uncertain' : p.status;
    return `Plan ${p.id} (${p.action} target="${targetDesc}") status=${normSt}${p.effect_id ? ` effect_id=${p.effect_id}` : ''}.`;
  });
  let disp = {};
  try {
    const parsed = rawDispJson ? JSON.parse(rawDispJson) : {};
    if (parsed && typeof parsed === 'object') disp = parsed;
  } catch {}
  const tailMsg =
    reason === 'execution_uncertain_on_restart'
      ? 'Application restarted while an approved operation was executing — side effects may have partially or fully committed; inspect workspace state and do not blindly replay uncertain mutations.'
      : 'Application restarted before post-approval synthesis completed — check workspace state and do not blindly repeat already-committed mutations.';
  const lifecycleNote =
    typeof disp.lifecycle_history_note === 'string' && disp.lifecycle_history_note.trim()
      ? disp.lifecycle_history_note
      : `[System lifecycle receipt: previous turn status=failed (${reason}). ${parts.join(' ')} ${tailMsg}]`;
  return JSON.stringify({ record_integrity: disp.record_integrity || 'intact', fulfillment: 'failed', reason, ...disp, lifecycle_history_note: lifecycleNote });
}
