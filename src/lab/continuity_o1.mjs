/**
 * GOBLIN-LAB-002 — Constant-Cost O(1) Tiered Personal Continuity & Indexed Local Retrieval
 * Feature flag: GOBLIN_LAB_CONTINUITY (DEFAULT OFF)
 *
 * Fundamental Architectural Requirement:
 *   "VOOL should become more useful the longer you use VOOL,
 *    not progressively slower and more expensive."
 *
 * How O(1) Scaling Is Guaranteed Even Across Hundreds of Stored Memories:
 *  - Tier 1 (Core Prefix Preferences): Hard cap K_CORE = 5 ultra-compact universal
 *    style/identity preferences (<= 400 chars total), pinned cleanly at chat start so
 *    Turn 1..N KV-cache prefix NEVER invalidates as facts or projects accumulate!
 *  - Tier 2 (SQLite Token-Indexed On-Demand Relevant Facts): All user_fact, project,
 *    hardware_note, and continuity entries live strictly in SQLite + `continuity_token_index`
 *    (0 prompt tokens when irrelevant!). On each turn, a <2ms deterministic SQLite token
 *    lookup retrieves AT MOST K_REL = 3 genuinely relevant permitted facts (<= 480 chars)
 *    ONLY when token overlap crosses threshold, appended to the active turn message.
 *  - Zero background LLMs, zero hidden extractors/rerankers/summarizers, zero surveillance,
 *    zero mascot gauges, zero autonomous cloud transfer, strict sensitivity/secret blocking,
 *    controllable clock expiry, minimal non-sensitive suppression tombstones, and
 *    verified cloud-egress filtering.
 */

import crypto from 'node:crypto';
import { newId } from '../db.mjs';
import { isCloudProvider } from '../config.mjs';
import { containsSensitiveCardOrKey } from '../memory.mjs';

export const MAX_CORE_PREFS = 5;
export const MAX_CORE_CHARS = 400;
export const MAX_RETRIEVED_FACTS = 3;
export const MAX_RETRIEVED_CHARS = 480;

export const VALID_MEMORY_POLICIES = new Set(['off', 'explicit_only', 'opt_in_learning']);
export const VALID_FOLLOWUP_POLICIES = new Set(['off', 'ask_first', 'opted_in_low_risk']);
export const VALID_CLOUD_MEMORY_POLICIES = new Set(['exclude_all', 'ordinary_only']);
export const VALID_CATEGORIES = new Set(['core_preference', 'preference', 'user_fact', 'project', 'hardware_note', 'continuity_plan']);
export const VALID_FOLLOWUP_STATUSES = new Set(['pending', 'surfaced', 'completed', 'cancelled', 'suppressed', 'expired']);

const CORE_PREF_KEY_RE = /^(?:answer_style|response_style|response_feedback_style|tone|format|user_name|owner_name|assistant_name|language|preferred_language|summary_format|concise|verbosity|timezone)$/i;

const SENSITIVE_RE =
  /\b(?:doctor|medical|clinic|hospital|diagnos(?:is|ed)|therap(?:y|ist)|psychiatr|medication|prescription|illness|disease|symptom|surgery|health\s+appointment|oncolog|cardiolog|pregnant|pregnancy|intimate|affair|divorce|salary|income|debt|bank\s+account|credit\s+card|ssn|social\s+security|passport|tax\s+return|password|passphrase|secret\s+key|api\s+key|private\s+key)\b/i;

const SECRET_HARD_BLOCK_RE =
  /\b(?:sk-(?:or-v1-)?[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----|password\s*[:=]\s*\S{4,}|api[_-]?key\s*[:=]\s*\S{6,})\b/i;

const URGENT_OR_TECHNICAL_TASK_RE =
  /\b(?:urgent|emergency|crash(?:ed|ing)?|outage|stack\s*trace|traceback|segfault|syntax\s*error|compile|build\s+failed|fix\s+(?:this|the)\s+(?:bug|error|test)|fs_read|fs_write|fs_edit|shell_run|run\s+tests|debug\s+this|refactor|deploy|sql\s+injection|http\s*500)\b/i;

const HARDWARE_QUERY_RE =
  /\b(?:(?:what|which|how\s+much)\s+(?:\w+\s+){0,2}(?:machine|mac|cpu|chip|ram|memory|hardware|disk|storage|os)|current\s+(?:machine|hardware|mac|ram|cpu|disk)|my\s+(?:current\s+)?(?:computer|laptop|mac|machine)\b[^.?!]{0,60}\b(?:ram|memory|cpu|chip|disk|spec|specs|have))\b/i;

const RETRIEVAL_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'when', 'where',
  'which', 'about', 'into', 'your', 'just', 'like', 'some', 'more', 'very', 'also', 'please',
  'could', 'would', 'should', 'explain', 'tell', 'give', 'show', 'make', 'write', 'short',
  'concise', 'sentence', 'sentences', 'summary', 'summarize', 'answer', 'answers', 'bullet',
  'points', 'using', 'used', 'does', 'did', 'are', 'was', 'were', 'been', 'being', 'will',
  'http', 'status', 'code', 'compare', 'between', 'difference', 'today', 'hello', 'morning',
  'good', 'thanks', 'thank', 'help', 'know', 'remember', 'saved', 'preference', 'preferences',
]);

export function normalizeTopicSlug(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

export function hashTopic(slug) {
  return crypto.createHash('sha256').update(String(slug || '')).digest('hex').slice(0, 24);
}

export function extractIndexTokens(text) {
  const raw = String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g) || [];
  const out = new Set();
  for (const tok of raw) {
    if (RETRIEVAL_STOP_WORDS.has(tok)) continue;
    out.add(tok);
    // Light stem for simple plurals so "deployments" matches "deployment"
    if (tok.length >= 6 && tok.endsWith('s') && !tok.endsWith('ss')) {
      out.add(tok.slice(0, -1));
    }
  }
  return [...out];
}

export function classifySensitivity(text) {
  const s = String(text || '');
  if (SECRET_HARD_BLOCK_RE.test(s)) {
    return { sensitivity: 'secret_blocked', reason: 'Secrets/credentials are strictly prohibited in personal memory.' };
  }
  if (containsSensitiveCardOrKey(s)) {
    return { sensitivity: 'secret_blocked', code: 'secret_value_prohibited', reason: 'Payment cards, CVVs, or private keys are strictly prohibited in personal memory.' };
  }
  if (SENSITIVE_RE.test(s)) {
    return {
      sensitivity: 'sensitive',
      reason: 'Sensitive personal topic (health, financial, intimate, or private third-party detail) requires explicit opt-in.',
    };
  }
  return { sensitivity: 'ordinary', reason: null };
}

export function isUrgentOrTechnicalTurn(userText) {
  const s = String(userText || '').trim();
  if (!s) return false;
  if (s.length > 500) return true;
  return URGENT_OR_TECHNICAL_TASK_RE.test(s);
}

export function isLiveHardwareQuery(userText) {
  return HARDWARE_QUERY_RE.test(String(userText || ''));
}

export function inferCategory(key, value, requestedCat = null) {
  if (requestedCat && VALID_CATEGORIES.has(requestedCat)) return requestedCat;
  const k = String(key || '').trim();
  const combined = `${k} ${value || ''}`;
  if (/\b(?:mac|m[1-5]|laptop|pc|machine|cpu|gpu|ram|desktop)\b/i.test(combined) && /\b(?:hardware|machine|mac|pc|computer|device)\b/i.test(combined)) {
    return 'hardware_note';
  }
  if (CORE_PREF_KEY_RE.test(k)) return 'core_preference';
  if (/project|repo|service|pipeline|milestone|sprint|deadline|client/i.test(k)) return 'project';
  return 'preference';
}

const TOPIC_META_WORDS = new Set([
  'status', 'followup', 'follow', 'check', 'checkin', 'reminder', 'plan', 'note',
  'topic', 'about', 'update', 'task', 'item', 'the', 'my', 'our', 'for', 'with', 'and',
]);

const BROAD_RECALL_META_WORDS = new Set([
  'user', 'assistant', 'communication', 'preference', 'preferences', 'pref', 'prefs',
  'agreement', 'agreements', 'rule', 'rules', 'memory', 'memories', 'profile',
  'saved', 'stored', 'active', 'remember', 'remembered', 'everything', 'all', 'list',
  'about', 'myself', 'yourself', 'what', 'know', 'settings', 'facts', 'notes', 'general',
]);

export function extractTopicTokens(text) {
  const slug = normalizeTopicSlug(text);
  if (!slug) return [];
  return slug
    .split('_')
    .filter((t) => t.length >= 2 && !TOPIC_META_WORDS.has(t));
}

function topicTokenMatches(boundaryTok, candTok) {
  if (boundaryTok === candTok) return true;
  if (boundaryTok.length >= 4 && candTok.length >= 4) {
    if (candTok.startsWith(boundaryTok) || boundaryTok.startsWith(candTok)) {
      return Math.abs(candTok.length - boundaryTok.length) <= 4;
    }
  }
  return false;
}

export function ensureContinuityO1Schema(db) {
  const cols = db.db.prepare('PRAGMA table_info(personal_memory)').all();
  const colNames = new Set(cols.map((c) => c.name));
  const addCol = (name, defSql) => {
    if (!colNames.has(name)) {
      db.db.exec(`ALTER TABLE personal_memory ADD COLUMN ${name} ${defSql}`);
    }
  };
  addCol('category', `TEXT NOT NULL DEFAULT 'preference'`);
  addCol('sensitivity', `TEXT NOT NULL DEFAULT 'ordinary'`);
  addCol('confirmation_state', `TEXT NOT NULL DEFAULT 'explicit'`);
  addCol('scope', `TEXT NOT NULL DEFAULT 'global'`);
  addCol('expires_at', 'TEXT');
  addCol('superseded_by', 'TEXT');

  db.db.exec(`
    CREATE TABLE IF NOT EXISTS continuity_token_index (
      owner_id TEXT NOT NULL,
      mem_key TEXT NOT NULL,
      token TEXT NOT NULL,
      PRIMARY KEY (owner_id, mem_key, token)
    );
    CREATE INDEX IF NOT EXISTS idx_cont_token_lookup ON continuity_token_index(owner_id, token);

    CREATE TABLE IF NOT EXISTS continuity_followups (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      normalized_topic TEXT NOT NULL,
      topic_hash TEXT NOT NULL,
      source_memory_key TEXT,
      source_chat_id TEXT,
      source_turn_id TEXT,
      sensitivity TEXT NOT NULL DEFAULT 'ordinary' CHECK(sensitivity IN ('ordinary','sensitive')),
      permission_state TEXT NOT NULL DEFAULT 'ask_first' CHECK(permission_state IN ('ask_first','authorized','declined')),
      trigger_mode TEXT NOT NULL DEFAULT 'after_time',
      due_after TEXT NOT NULL,
      expires_at TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','surfaced','completed','cancelled','suppressed','expired')),
      last_surfaced_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_followups_owner_due ON continuity_followups(owner_id, status, due_after);

    CREATE TABLE IF NOT EXISTS continuity_suppressions (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      topic_hash TEXT NOT NULL,
      topic_label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(owner_id, topic_hash)
    );
  `);

  // Forward-compatible column upgrade on existing DBs
  const fupCols = db.db.prepare('PRAGMA table_info(continuity_followups)').all();
  if (!fupCols.some((c) => c.name === 'trigger_mode')) {
    db.db.exec(`ALTER TABLE continuity_followups ADD COLUMN trigger_mode TEXT NOT NULL DEFAULT 'after_time'`);
  }
}

const REL_OFFSET_UNITS_MS = { s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000, h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000, d: 86_400_000, day: 86_400_000, days: 86_400_000 };
export function canonicalizeFollowupIso(raw, fallback = null, baseNowIso = null) {
  if (raw == null || raw === '') return fallback;
  const s = String(raw).trim();
  if (!s) return fallback;
  const rm = s.match(/^(?:in\s+)?(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)(?:\s+from\s+now)?$/i);
  if (rm) {
    const baseMs = Date.parse(baseNowIso || new Date().toISOString());
    return new Date((Number.isFinite(baseMs) ? baseMs : Date.now()) + Number(rm[1]) * REL_OFFSET_UNITS_MS[rm[2].toLowerCase()]).toISOString();
  }
  const dm = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/);
  if (dm) {
    const y = Number(dm[1]), mo = Number(dm[2]), d = Number(dm[3]);
    const maxDay = mo >= 1 && mo <= 12 ? new Date(Date.UTC(y, mo, 0)).getUTCDate() : 0;
    if (d < 1 || d > maxDay) return fallback;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

export class ContinuityO1Manager {
  constructor({ db, memoryStore, nowFn = null }) {
    this.db = db;
    this.memoryStore = memoryStore;
    this._clockOverrideIso = process.env.GOBLIN_LAB_CLOCK_ISO || null;
    this._nowFn = nowFn || (() => this._clockOverrideIso || new Date().toISOString());
    ensureContinuityO1Schema(db);
    for (const r of db.db.prepare("SELECT id, due_after, expires_at FROM continuity_followups WHERE status = 'pending'").all()) {
      const healedDue = canonicalizeFollowupIso(r.due_after, null) || new Date().toISOString();
      const healedExp = r.expires_at ? canonicalizeFollowupIso(r.expires_at, null) : null;
      if (healedDue !== r.due_after || healedExp !== (r.expires_at || null)) {
        db.db.prepare('UPDATE continuity_followups SET due_after = ?, expires_at = ? WHERE id = ?').run(healedDue, healedExp, r.id);
      }
    }
  }

  nowIso() {
    return this._nowFn();
  }

  setClockForTest(isoStringOrNull) {
    this._clockOverrideIso = isoStringOrNull ? String(isoStringOrNull) : null;
  }

  getPolicies(settings = null, { nowIso = null } = {}) {
    const s = settings || this.db.getSettings();
    const now = nowIso || this.nowIso();
    const configuredCloud = VALID_CLOUD_MEMORY_POLICIES.has(s.cloud_memory_policy) ? s.cloud_memory_policy : 'exclude_all';
    const expiresAt =
      typeof s.cloud_memory_consent_expires_at === 'string' && s.cloud_memory_consent_expires_at.trim()
        ? s.cloud_memory_consent_expires_at.trim()
        : null;
    const nowMs = Date.parse(now);
    const expMs = expiresAt ? Date.parse(expiresAt) : NaN;
    const consentExpired = Boolean(
      configuredCloud === 'ordinary_only' && expiresAt && Number.isFinite(expMs) && Number.isFinite(nowMs) && expMs <= nowMs,
    );
    const effectiveCloud = consentExpired ? 'exclude_all' : configuredCloud;
    return {
      memory_policy: VALID_MEMORY_POLICIES.has(s.memory_policy) ? s.memory_policy : 'explicit_only',
      followup_policy: VALID_FOLLOWUP_POLICIES.has(s.followup_policy) ? s.followup_policy : 'ask_first',
      cloud_memory_policy: effectiveCloud,
      configured_cloud_memory_policy: configuredCloud,
      cloud_memory_consent_granted_at: s.cloud_memory_consent_granted_at || null,
      cloud_memory_consent_expires_at: expiresAt,
      cloud_memory_consent_expired: consentExpired,
    };
  }

  #reindexMemoryKey(ownerId, memKey, value) {
    this.db.db.prepare('DELETE FROM continuity_token_index WHERE owner_id = ? AND mem_key = ?').run(ownerId, memKey);
    const tokens = extractIndexTokens(`${memKey.replace(/[_.-]+/g, ' ')} ${value}`);
    const ins = this.db.db.prepare(
      'INSERT OR IGNORE INTO continuity_token_index (owner_id, mem_key, token) VALUES (?, ?, ?)',
    );
    for (const tok of tokens) {
      ins.run(ownerId, memKey, tok);
    }
  }

  #removeIndexForKey(ownerId, memKey) {
    this.db.db.prepare('DELETE FROM continuity_token_index WHERE owner_id = ? AND mem_key = ?').run(ownerId, memKey);
  }

  isTopicSuppressed(ownerId, topicText) {
    const slug = normalizeTopicSlug(topicText);
    if (!slug) return false;
    const h = hashTopic(slug);
    const exact = this.db.db
      .prepare('SELECT id FROM continuity_suppressions WHERE owner_id = ? AND topic_hash = ?')
      .get(ownerId, h);
    if (exact) return true;
    const rows = this.db.db.prepare('SELECT topic_label FROM continuity_suppressions WHERE owner_id = ?').all(ownerId);
    const candTokens = extractTopicTokens(slug);
    const rawSlugTokens = slug.split('_').filter((t) => t.length >= 2);
    const allCand = candTokens.length > 0 ? candTokens : rawSlugTokens;
    for (const r of rows) {
      const lblTokens = extractTopicTokens(r.topic_label);
      const effLbl = lblTokens.length > 0 ? lblTokens : String(r.topic_label || '').split('_').filter((t) => t.length >= 2);
      if (effLbl.length === 0) continue;
      if (effLbl.every((bt) => allCand.some((ct) => topicTokenMatches(bt, ct)))) return true;
      // Also match when candidate is a specific subset >=2 meaningful tokens matching all boundary tokens
      if (allCand.length >= 2 && allCand.every((ct) => effLbl.some((bt) => topicTokenMatches(bt, ct)))) return true;
    }
    return false;
  }

  clearSuppressionByTopic({ ownerId, topicLabel }) {
    const candTokens = extractTopicTokens(topicLabel);
    const slug = normalizeTopicSlug(topicLabel);
    if (!slug) return { ok: false, cleared_count: 0 };
    const rows = this.db.db.prepare('SELECT id, topic_hash, topic_label FROM continuity_suppressions WHERE owner_id = ?').all(ownerId);
    const h = hashTopic(slug);
    let cleared = 0;
    for (const r of rows) {
      const lblTokens = extractTopicTokens(r.topic_label);
      const match =
        r.topic_hash === h ||
        (lblTokens.length > 0 && candTokens.length > 0 && lblTokens.every((bt) => candTokens.some((ct) => topicTokenMatches(bt, ct)))) ||
        (candTokens.length >= 2 && lblTokens.length > 0 && candTokens.every((ct) => lblTokens.some((bt) => topicTokenMatches(bt, ct))));
      if (match) {
        this.db.db.prepare('DELETE FROM continuity_suppressions WHERE id = ? AND owner_id = ?').run(r.id, ownerId);
        cleared += 1;
      }
    }
    return { ok: true, cleared_count: cleared };
  }

  suppressTopic({ ownerId, topicLabel }) {
    const cleanSlug = normalizeTopicSlug(topicLabel).slice(0, 32);
    if (!cleanSlug) throw new Error('Suppression topic label cannot be empty.');
    const tHash = hashTopic(cleanSlug);
    const ts = this.nowIso();

    const existing = this.db.db
      .prepare('SELECT id FROM continuity_suppressions WHERE owner_id = ? AND topic_hash = ?')
      .get(ownerId, tHash);
    const suppressionId = existing ? existing.id : newId('sup');
    if (!existing) {
      this.db.db
        .prepare('INSERT INTO continuity_suppressions (id, owner_id, topic_hash, topic_label, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(suppressionId, ownerId, tHash, cleanSlug, ts);
    }

    const activeFups = this.db.db
      .prepare(`SELECT id, subject, normalized_topic FROM continuity_followups WHERE owner_id = ? AND status IN ('pending', 'surfaced')`)
      .all(ownerId);
    let suppressedCount = 0;
    for (const f of activeFups) {
      if (this.isTopicSuppressed(ownerId, f.normalized_topic) || this.isTopicSuppressed(ownerId, f.subject)) {
        this.db.db.prepare(`UPDATE continuity_followups SET status = 'suppressed', updated_at = ? WHERE id = ?`).run(ts, f.id);
        suppressedCount += 1;
      }
    }
    return {
      ok: true,
      suppression_id: suppressionId,
      topic_label: cleanSlug,
      suppressed_followups: suppressedCount,
      note: 'Minimal non-sensitive boundary saved so this topic will not be asked about again. Clear anytime in Personal Memory.',
    };
  }

  clearSuppression({ ownerId, suppressionId }) {
    const info = this.db.db.prepare('DELETE FROM continuity_suppressions WHERE id = ? AND owner_id = ?').run(suppressionId, ownerId);
    return { cleared: info.changes > 0, id: suppressionId };
  }

  listSuppressions(ownerId) {
    return this.db.db
      .prepare('SELECT id, topic_label, created_at FROM continuity_suppressions WHERE owner_id = ? ORDER BY created_at DESC')
      .all(ownerId);
  }

  listActiveRich(ownerId, { nowIso = null } = {}) {
    const now = nowIso || this.nowIso();
    const rows = this.db.db
      .prepare(
        `SELECT id, mem_key, mem_value, source_quote, source_chat_id, source_turn_id,
                category, sensitivity, confirmation_state, scope, expires_at, created_at, updated_at
         FROM personal_memory
         WHERE owner_id = ? AND status = 'active'
         ORDER BY updated_at DESC`,
      )
      .all(ownerId);
    const active = [];
    for (const r of rows) {
      if (r.expires_at && r.expires_at <= now) {
        this.db.db.prepare(`UPDATE personal_memory SET status = 'forgotten', forgotten_at = ?, updated_at = ? WHERE id = ?`).run(now, now, r.id);
        this.#removeIndexForKey(ownerId, r.mem_key);
        continue;
      }
      active.push({
        id: r.id,
        key: r.mem_key,
        value: r.mem_value,
        source_quote: r.source_quote,
        source_chat_id: r.source_chat_id,
        source_turn_id: r.source_turn_id,
        category: r.category || 'preference',
        sensitivity: r.sensitivity || 'ordinary',
        confirmation_state: r.confirmation_state || 'explicit',
        scope: r.scope || 'global',
        expires_at: r.expires_at || null,
        created_at: r.created_at,
        updated_at: r.updated_at,
      });
    }
    return active;
  }

  /**
   * TIER 1 (O(1) Static Prefix Core):
   * Returns AT MOST MAX_CORE_PREFS (5) compact universal preferences (<= 400 chars total).
   * Strictly bounded regardless of whether total stored memories N = 5, 50, or 500!
   * Enforces cloud egress privacy wall (exclude_all / ordinary_only).
   */
  getTier1CorePrefix({ ownerId, provider = 'ollama', settings = null, nowIso = null }) {
    const now = nowIso || this.nowIso();
    const policies = this.getPolicies(settings, { nowIso: now });
    if (policies.memory_policy === 'off') {
      return { entries: [], total_stored: 0, excluded_count: 0, policy_applied: 'memory_policy=off' };
    }
    const isCloud = isCloudProvider(provider);
    if (isCloud && policies.cloud_memory_policy === 'exclude_all') {
      return {
        entries: [],
        total_stored: this.countActive(ownerId),
        excluded_count: this.countActive(ownerId),
        policy_applied: policies.cloud_memory_consent_expired ? 'cloud:exclude_all(consent_expired)' : 'cloud:exclude_all',
      };
    }

    const rows = this.db.db
      .prepare(
        `SELECT mem_key AS key, mem_value AS value, category, sensitivity, confirmation_state, source_chat_id, expires_at, updated_at
         FROM personal_memory
         WHERE owner_id = ? AND status = 'active' AND confirmation_state = 'explicit'
           AND category IN ('core_preference', 'preference')
         ORDER BY CASE WHEN category = 'core_preference' THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 12`,
      )
      .all(ownerId);

    const core = [];
    let chars = 0;
    for (const r of rows) {
      if (r.expires_at && r.expires_at <= now) continue;
      if (isCloud && r.sensitivity !== 'ordinary') continue;
      if (r.sensitivity !== 'ordinary') continue; // NEVER inject sensitive records passively into static prefix!
      const lineLen = r.key.length + r.value.length + 6;
      if (core.length >= MAX_CORE_PREFS || chars + lineLen > MAX_CORE_CHARS) break;
      core.push({ key: r.key, value: r.value, category: r.category, sensitivity: r.sensitivity, source_chat_id: r.source_chat_id || null });
      chars += lineLen;
    }
    const totalStored = this.countActive(ownerId);
    return {
      entries: core,
      total_stored: totalStored,
      excluded_count: Math.max(0, totalStored - core.length),
      policy_applied: isCloud ? `cloud:${policies.cloud_memory_policy}` : `local:${policies.memory_policy}`,
    };
  }

  countActive(ownerId) {
    const row = this.db.db.prepare(`SELECT COUNT(*) AS cnt FROM personal_memory WHERE owner_id = ? AND status = 'active'`).get(ownerId);
    return Number(row?.cnt || 0);
  }

  /**
   * TIER 2 (O(1)-Bounded Indexed Local Relevant Retrieval — <2ms, 0 LLM calls):
   * Uses SQLite inverted index `continuity_token_index` to retrieve AT MOST MAX_RETRIEVED_FACTS (3)
   * genuinely relevant permitted entries (<= 480 chars) ONLY when the active turn overlaps stored tokens.
   * Returns [] (0 tokens!) for unrelated ordinary chat regardless of whether N = 5 or N = 500!
   */
  retrieveRelevantForTurn({ ownerId, userText = '', provider = 'ollama', settings = null, alreadyInPrefixKeys = new Set(), nowIso = null }) {
    const t0 = performance.now();
    const now = nowIso || this.nowIso();
    const policies = this.getPolicies(settings, { nowIso: now });
    if (policies.memory_policy === 'off') {
      return { entries: [], lookup_ms: 0, candidates_scanned: 0, hardware_note_suppressed_for_live_check: false };
    }
    const isCloud = isCloudProvider(provider);
    if (isCloud && policies.cloud_memory_policy === 'exclude_all') {
      return { entries: [], lookup_ms: 0, candidates_scanned: 0, hardware_note_suppressed_for_live_check: false };
    }

    const isHwQ = isLiveHardwareQuery(userText);
    const hasHwNote = Boolean(
      isHwQ &&
        this.db.db
          .prepare(`SELECT 1 FROM personal_memory WHERE owner_id = ? AND status = 'active' AND category = 'hardware_note' LIMIT 1`)
          .get(ownerId),
    );

    const queryTokens = extractIndexTokens(userText).slice(0, 24);
    if (queryTokens.length === 0) {
      return {
        entries: [],
        lookup_ms: Number((performance.now() - t0).toFixed(2)),
        candidates_scanned: 0,
        hardware_note_suppressed_for_live_check: hasHwNote,
      };
    }

    // Indexed lookup: ONLY scan memories sharing >= 1 indexed token!
    const placeholders = queryTokens.map(() => '?').join(',');
    const hits = this.db.db
      .prepare(
        `SELECT ti.mem_key, COUNT(*) AS hit_count,
                pm.mem_value, pm.category, pm.sensitivity, pm.confirmation_state, pm.expires_at, pm.updated_at
         FROM continuity_token_index ti
         JOIN personal_memory pm ON pm.owner_id = ti.owner_id AND pm.mem_key = ti.mem_key
         WHERE ti.owner_id = ?
           AND ti.token IN (${placeholders})
           AND pm.status = 'active'
           AND pm.confirmation_state = 'explicit'
         GROUP BY ti.mem_key
         ORDER BY hit_count DESC, pm.updated_at DESC
         LIMIT 12`,
      )
      .all(ownerId, ...queryTokens);

    const nowCheck = now;
    const selected = [];
    let totalChars = 0;

    for (const h of hits) {
      if (alreadyInPrefixKeys.has(h.mem_key)) continue;
      if (h.expires_at && h.expires_at <= nowCheck) continue;
      if (isCloud && h.sensitivity !== 'ordinary') continue;
      if (isHwQ && h.category === 'hardware_note') continue; // Live system_info always wins!

      // Require >= 2 matching tokens OR 1 high-specificity token (len >= 6 or alphanumeric ID/code)
      const matchedTokens = queryTokens.filter((t) =>
        `${h.mem_key} ${h.mem_value}`.toLowerCase().includes(t),
      );
      const hasHighSpec = matchedTokens.some((t) => /\d/.test(t) || t.length >= 6);
      if (h.hit_count < 2 && !hasHighSpec) continue;

      const lineLen = h.mem_key.length + h.mem_value.length + 18;
      if (selected.length >= MAX_RETRIEVED_FACTS || totalChars + lineLen > MAX_RETRIEVED_CHARS) break;
      selected.push({
        key: h.mem_key,
        value: h.mem_value,
        category: h.category,
        sensitivity: h.sensitivity,
        hit_count: Number(h.hit_count),
        updated_at: h.updated_at,
      });
      totalChars += lineLen;
    }

    return {
      entries: selected,
      lookup_ms: Number((performance.now() - t0).toFixed(2)),
      candidates_scanned: hits.length,
      hardware_note_suppressed_for_live_check: hasHwNote,
    };
  }

  /**
   * Tokenized, paginated memory recall (solves broad multi-word queries returning partial results
   * while remaining strictly local, deterministic, and bounded — never dumping unbounded memory).
   */
  recallMemories({ ownerId, chatId = null, query = '', listAll = false, limit = 20, offset = 0, provider = 'ollama', settings = null, nowIso = null } = {}) {
    const t0 = performance.now();
    const now = nowIso || this.nowIso();
    const policies = this.getPolicies(settings, { nowIso: now });
    if (policies.memory_policy === 'off') {
      return {
        ok: true,
        policy: 'off',
        recall_mode: 'disabled',
        policy_withheld: true,
        total_active: null,
        returned_count: 0,
        count: 0,
        offset: 0,
        limit: 0,
        has_more: false,
        truncated: false,
        entries: [],
        note: 'Personal memory is turned OFF by owner policy (memory_policy=off). Local memory was not accessed.',
      };
    }

    const boundedLimit = Math.max(1, Math.min(50, Number(limit) || 20));
    const boundedOffset = Math.max(0, Number(offset) || 0);
    const isCloud = isCloudProvider(provider);

    // CRITICAL PRIVACY INVARIANT: When cloud_memory_policy is exclude_all (default or expired consent),
    // NEVER query personal_memory or expose values, keys, existence, or sensitive/total counts!
    // The wire payload MUST be strictly constant whether 0 or 50 local memories exist.
    if (isCloud && policies.cloud_memory_policy === 'exclude_all') {
      const sameChatKeys = chatId ? this.memoryStore.listActiveKeysForChat(ownerId, chatId) : [];
      const sameChatHint = ' To update or remove a preference written earlier in this chat, reuse its exact key from same_chat_active_keys (or pass replaces_key / call memory_forget).';
      return {
        ok: true,
        recall_mode: 'blocked_by_cloud_privacy_policy',
        cloud_memory_policy: 'exclude_all',
        cloud_memory_consent_expired: Boolean(policies.cloud_memory_consent_expired),
        policy_withheld: true,
        total_active: null,
        returned_count: 0,
        count: 0,
        offset: 0,
        limit: 0,
        has_more: false,
        truncated: false,
        entries: [],
        same_chat_active_keys: sameChatKeys,
        note: (policies.cloud_memory_consent_expired
          ? 'Scoped cloud memory consent has expired, so cloud_memory_policy reverted to exclude_all. Local personal memory was not accessed or shared with this cloud provider; saved local preferences may or may not exist. Do not claim nothing is saved — explain that local personal memory is withheld from cloud providers until the user re-enables scoped cloud consent in Personal Memory settings.'
          : 'Personal memory recall is excluded for cloud providers by default (cloud_memory_policy=exclude_all). Local personal memory was not accessed or shared with this cloud provider; saved local preferences may or may not exist. Do not claim nothing is saved — explain that local personal memory is withheld from cloud providers by policy unless the user explicitly enables scoped cloud consent (ordinary_only) in Personal Memory settings.') + sameChatHint,
      };
    }

    const allActive = this.listActiveRich(ownerId, { nowIso: now }).filter((e) => {
      if (!isCloud) return true;
      return e.sensitivity === 'ordinary';
    });

    const cloudMeta = isCloud
      ? {
          cloud_memory_policy: 'ordinary_only',
          cloud_memory_consent_expires_at: policies.cloud_memory_consent_expires_at || null,
          sensitive_excluded_by_policy: true,
        }
      : {};

    const rawQ = String(query || '').trim();
    const qTokens = (rawQ.toLowerCase().match(/[a-z0-9_.-]{2,}/g) || []).filter((t) => t.length >= 2);
    const specificTokens = qTokens.filter((t) => !BROAD_RECALL_META_WORDS.has(t) && !RETRIEVAL_STOP_WORDS.has(t) && !TOPIC_META_WORDS.has(t));
    const isBroadInventory = Boolean(listAll) || !rawQ || specificTokens.length === 0;

    if (isBroadInventory) {
      const slice = allActive.slice(boundedOffset, boundedOffset + boundedLimit);
      return {
        ok: true,
        recall_mode: 'broad_inventory',
        ...cloudMeta,
        lookup_ms: Number((performance.now() - t0).toFixed(2)),
        total_active: allActive.length,
        returned_count: slice.length,
        count: slice.length,
        offset: boundedOffset,
        limit: boundedLimit,
        has_more: boundedOffset + slice.length < allActive.length,
        truncated: boundedOffset + slice.length < allActive.length,
        entries: slice,
      };
    }

    // Multi-term tokenized OR scoring (exact key boost + key/value token hits)
    const scored = [];
    for (const entry of allActive) {
      const keyLow = entry.key.toLowerCase();
      const keyParts = keyLow.split(/[_.-]+/).filter(Boolean);
      const valLow = `${entry.value} ${entry.category}`.toLowerCase();
      const combined = `${keyLow} ${keyParts.join(' ')} ${valLow}`;
      let score = 0;
      let matchedTokens = 0;
      for (const tok of specificTokens) {
        if (keyLow === tok) {
          score += 10;
          matchedTokens += 1;
        } else if (keyParts.includes(tok)) {
          score += 5;
          matchedTokens += 1;
        } else if (combined.includes(tok)) {
          score += 2;
          matchedTokens += 1;
        }
      }
      if (matchedTokens > 0) {
        scored.push({ entry, score, matchedTokens });
      }
    }
    scored.sort((a, b) => b.score - a.score || b.matchedTokens - a.matchedTokens || b.entry.updated_at.localeCompare(a.entry.updated_at));
    const totalMatches = scored.length;
    const slice = scored.slice(boundedOffset, boundedOffset + boundedLimit).map((s) => s.entry);

    return {
      ok: true,
      recall_mode: 'tokenized_search',
      ...cloudMeta,
      lookup_ms: Number((performance.now() - t0).toFixed(2)),
      total_active: allActive.length,
      total_matches: totalMatches,
      returned_count: slice.length,
      count: slice.length,
      offset: boundedOffset,
      limit: boundedLimit,
      has_more: boundedOffset + slice.length < totalMatches,
      truncated: boundedOffset + slice.length < totalMatches,
      entries: slice,
    };
  }

  /**
   * Returns provider-safe continuity scaling/policy metadata for system_info(scope="self").
   * Never exposes total_active_entries, sensitive counts, or indexed_token_rows to cloud providers.
   */
  getCloudSafeContinuitySummary({ ownerId, provider = 'ollama', settings = null, nowIso = null } = {}) {
    const now = nowIso || this.nowIso();
    const policies = this.getPolicies(settings, { nowIso: now });
    const baseCaps = {
      tier1_max_core_prefs: MAX_CORE_PREFS,
      tier1_max_chars: MAX_CORE_CHARS,
      tier2_max_retrieved_facts: MAX_RETRIEVED_FACTS,
      tier2_max_chars: MAX_RETRIEVED_CHARS,
      cloud_memory_policy: policies.cloud_memory_policy,
      cloud_memory_consent_expires_at: policies.cloud_memory_consent_expires_at || null,
      cloud_memory_consent_expired: Boolean(policies.cloud_memory_consent_expired),
    };
    if (isCloudProvider(provider)) {
      if (policies.cloud_memory_policy === 'exclude_all') {
        return {
          ...baseCaps,
          local_counts_withheld_for_cloud: true,
        };
      }
      const ordinaryCount = this.listActiveRich(ownerId, { nowIso: now }).filter((e) => e.sensitivity === 'ordinary').length;
      return {
        ...baseCaps,
        sensitive_excluded_by_policy: true,
        eligible_ordinary_entries: ordinaryCount,
      };
    }
    return this.getProfileOverview({ ownerId, settings, nowIso: now }).scaling_guarantees;
  }

  /**
   * Strictly READ-ONLY continuity state inspection (0 DB writes!).
   * Returns stable IDs, status, effective_status, delivery_state, suppression_state,
   * trigger_mode, timestamps, and linked memory entries without mutating any table.
   */
  inspectState({ ownerId, query = '', followupId = null, nowIso = null, provider = 'ollama', settings = null } = {}) {
    const now = nowIso || this.nowIso();
    if (isCloudProvider(provider)) {
      const policies = this.getPolicies(settings, { nowIso: now });
      return {
        ok: true,
        read_only: true,
        db_modified: false,
        policy_withheld: true,
        cloud_memory_policy: policies.cloud_memory_policy,
        checked_at: now,
        total_followups: null,
        total_suppressions: null,
        followups: [],
        suppressions: [],
        note: 'Follow-ups and suppression boundaries are strictly local-only and are never exposed to cloud providers.',
      };
    }
    const rawFups = this.db.db
      .prepare(
        `SELECT id, subject, normalized_topic, topic_hash, source_memory_key, source_chat_id,
                sensitivity, permission_state, trigger_mode, due_after, expires_at,
                status, last_surfaced_at, created_at, updated_at
         FROM continuity_followups
         WHERE owner_id = ?
         ORDER BY created_at DESC`,
      )
      .all(ownerId);
    const rawSups = this.db.db
      .prepare('SELECT id, topic_hash, topic_label, created_at FROM continuity_suppressions WHERE owner_id = ? ORDER BY created_at DESC')
      .all(ownerId);
    const rawMems = this.db.db
      .prepare(
        `SELECT mem_key AS key, mem_value AS value, category, sensitivity, expires_at, updated_at
         FROM personal_memory
         WHERE owner_id = ? AND status = 'active'
         ORDER BY updated_at DESC`,
      )
      .all(ownerId)
      .filter((m) => !m.expires_at || m.expires_at > now);

    const memByKey = new Map(rawMems.map((m) => [m.key, m]));
    const qTokens = extractTopicTokens(query);

    const hydrateFollowup = (f) => {
      const isExpiredNow = f.status === 'pending' && Boolean(f.expires_at && f.expires_at <= now);
      const suppressedByBoundary = this.isTopicSuppressed(ownerId, f.normalized_topic) || this.isTopicSuppressed(ownerId, f.subject);
      const effectiveStatus = isExpiredNow
        ? 'expired'
        : f.status === 'suppressed' || (f.status === 'pending' && suppressedByBoundary)
          ? 'suppressed'
          : f.status;
      const linkedMem = f.source_memory_key ? memByKey.get(f.source_memory_key) || null : null;
      return {
        followup_id: f.id,
        subject: f.subject,
        normalized_topic: f.normalized_topic,
        status: f.status,
        effective_status: effectiveStatus,
        delivery_state: f.last_surfaced_at ? 'delivered_once' : 'not_yet_delivered',
        suppression_state:
          f.status === 'suppressed' || suppressedByBoundary ? 'suppressed_by_boundary' : 'not_suppressed',
        trigger_mode: f.trigger_mode || 'after_time',
        source_chat_id: f.source_chat_id || null,
        source_memory_key: f.source_memory_key || null,
        linked_memory_value: linkedMem ? linkedMem.value : null,
        due_after: f.due_after,
        expires_at: f.expires_at || null,
        last_surfaced_at: f.last_surfaced_at || null,
        created_at: f.created_at,
        updated_at: f.updated_at,
      };
    };

    let hydrated = rawFups.map(hydrateFollowup);
    if (followupId) {
      hydrated = hydrated.filter((f) => f.followup_id === followupId);
    } else if (qTokens.length > 0) {
      hydrated = hydrated.filter((f) => {
        const candToks = extractTopicTokens(`${f.subject} ${f.normalized_topic} ${f.source_memory_key || ''}`);
        return qTokens.some((qt) => candToks.some((ct) => topicTokenMatches(qt, ct)));
      });
    }

    const matchingSups =
      qTokens.length > 0
        ? rawSups.filter((s) => {
            const st = extractTopicTokens(s.topic_label);
            return qTokens.some((qt) => st.some((ct) => topicTokenMatches(qt, ct)));
          })
        : rawSups;

    const matchingMems =
      qTokens.length > 0
        ? rawMems.filter((m) => {
            const mt = extractTopicTokens(`${m.key} ${m.value}`);
            return qTokens.some((qt) => mt.some((ct) => topicTokenMatches(qt, ct)));
          })
        : rawMems.slice(0, 10);

    const allHydrated = rawFups.map(hydrateFollowup);
    const countBy = (st) => allHydrated.filter((f) => f.effective_status === st).length;

    return {
      ok: true,
      action: 'inspect_state',
      read_only: true,
      db_modified: false,
      inspected_at: now,
      followups: hydrated,
      suppressions: matchingSups.map((s) => ({
        suppression_id: s.id,
        topic_label: s.topic_label,
        created_at: s.created_at,
      })),
      matching_memories: matchingMems,
      summary: {
        total_followups: allHydrated.length,
        active_pending_count: countBy('pending'),
        delivered_count: countBy('surfaced'),
        suppressed_count: countBy('suppressed'),
        completed_count: countBy('completed'),
        cancelled_count: countBy('cancelled'),
        expired_count: countBy('expired'),
        suppression_boundaries_count: rawSups.length,
      },
    };
  }

  rememberWithPolicy({
    ownerId,
    chatId,
    turnId,
    currentUserText,
    priorUserMessages = [],
    entries,
    settings = null,
    explicitSensitiveOptIn = false,
    allowPartial = false,
  }) {
    const policies = this.getPolicies(settings);
    if (policies.memory_policy === 'off') {
      return {
        ok: false,
        error_code: 'memory_policy_off',
        error: 'Personal memory is currently turned OFF by owner policy. No memory was saved.',
        stored: [],
      };
    }

    const list = Array.isArray(entries) ? entries : [];
    const metadataByKey = new Map();
    for (const raw of list) {
      const combined = `${raw?.key || ''} ${raw?.value || ''} ${raw?.source_quote || ''}`;
      const cls = classifySensitivity(combined);
      if (cls.sensitivity === 'secret_blocked') {
        return { ok: false, error_code: cls.code || 'secret_blocked', rejected_by: 'secret_or_card_prohibited', errors: [{ index: 0, code: cls.code || 'secret_rejected', message: cls.reason }], error: cls.reason, stored: [] };
      }
      if (cls.sensitivity === 'sensitive' && !explicitSensitiveOptIn && raw?.sensitive_opt_in !== true) {
        return {
          ok: false,
          error_code: 'sensitive_opt_in_required',
          error: 'Refused durable storage of sensitive personal detail without explicit owner opt-in. Ask the user if they want minimal agreed detail saved.',
          stored: [],
        };
      }
      const normKey = String(raw?.key || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64);
      const cat = inferCategory(normKey, raw?.value, raw?.category);
      metadataByKey.set(normKey, {
        category: cat,
        sensitivity: cls.sensitivity === 'sensitive' ? 'sensitive' : 'ordinary',
        scope: raw?.scope === 'chat' ? 'chat' : 'global',
        expires_at: typeof raw?.expires_at === 'string' && raw.expires_at.trim() ? raw.expires_at.trim() : null,
      });
    }

    const baseRes = this.memoryStore.rememberFromTurn({
      ownerId,
      chatId,
      turnId,
      currentUserText,
      priorUserMessages,
      entries: list,
      allowPartial,
    });
    if (!baseRes.ok) return baseRes;

    const ts = this.nowIso();
    for (const saved of baseRes.stored || []) {
      const meta = metadataByKey.get(saved.key) || { category: 'preference', sensitivity: 'ordinary', scope: 'global', expires_at: null };
      this.db.db
        .prepare(
          `UPDATE personal_memory
           SET category = ?, sensitivity = ?, confirmation_state = 'explicit', scope = ?, expires_at = ?, updated_at = ?
           WHERE owner_id = ? AND mem_key = ? AND status = 'active'`,
        )
        .run(meta.category, meta.sensitivity, meta.scope, meta.expires_at, ts, ownerId, saved.key);
      if (saved.replaces_key) this.#removeIndexForKey(ownerId, saved.replaces_key);
      this.#reindexMemoryKey(ownerId, saved.key, saved.value);
      saved.category = meta.category;
      saved.sensitivity = meta.sensitivity;
      saved.expires_at = meta.expires_at;
    }
    return {
      ...baseRes,
      stored_readback: (baseRes.stored || []).map((s) => `${s.key}="${s.value}"`),
    };
  }

  saveExplicitFromUi({ ownerId, key, value, category = null, sensitivity = 'ordinary', expiresAt = null }) {
    const cls = classifySensitivity(`${key} ${value}`);
    if (cls.sensitivity === 'secret_blocked') throw new Error(cls.reason);
    const finalSens = sensitivity === 'sensitive' || cls.sensitivity === 'sensitive' ? 'sensitive' : 'ordinary';
    const finalCat = inferCategory(key, value, category);
    const res = this.memoryStore.rememberExplicitByOwner({ ownerId, key, value });
    if (!res.ok) throw new Error(res.error || 'Memory save failed.');
    const saved = res.stored?.[0] || { key, value };
    const ts = this.nowIso();
    this.db.db
      .prepare(
        `UPDATE personal_memory
         SET category = ?, sensitivity = ?, confirmation_state = 'explicit', expires_at = ?, updated_at = ?
         WHERE owner_id = ? AND mem_key = ? AND status = 'active'`,
      )
      .run(finalCat, finalSens, expiresAt || null, ts, ownerId, saved.key);
    this.#reindexMemoryKey(ownerId, saved.key, saved.value);
    return { ...saved, category: finalCat, sensitivity: finalSens, expires_at: expiresAt || null };
  }

  scheduleFollowup({
    ownerId,
    subject,
    dueAfter = null,
    expiresAt = null,
    triggerMode = null,
    sourceMemoryKey = null,
    sourceChatId = null,
    sourceTurnId = null,
    authorized = false,
    reauthorizeSuppressed = false,
    settings = null,
  }) {
    const policies = this.getPolicies(settings);
    if (policies.memory_policy === 'off' || policies.followup_policy === 'off') {
      return { ok: false, db_modified: false, error_code: 'followup_policy_off', error: 'Follow-ups are disabled by owner policy.' };
    }
    const cleanSubj = String(subject || '').trim().slice(0, 140);
    if (!cleanSubj) return { ok: false, db_modified: false, error_code: 'invalid_subject', error: 'Follow-up subject is required.' };
    const cls = classifySensitivity(cleanSubj);
    if (cls.sensitivity === 'secret_blocked') return { ok: false, db_modified: false, error_code: 'secret_blocked', error: cls.reason };
    if (this.isTopicSuppressed(ownerId, cleanSubj)) {
      if (reauthorizeSuppressed && authorized) {
        this.clearSuppressionByTopic({ ownerId, topicLabel: cleanSubj });
      } else {
        return {
          ok: false,
          db_modified: false,
          error_code: 'topic_suppressed',
          error: 'Topic is suppressed by owner boundary ("don\'t ask again"). Explicit user re-authorization is required to clear suppression.',
        };
      }
    }
    if (!authorized) {
      return {
        ok: false,
        db_modified: false,
        error_code: 'followup_permission_required',
        error:
          cls.sensitivity === 'sensitive'
            ? 'Sensitive follow-up requires explicit owner permission (pass authorized=true only when user explicitly opted in).'
            : 'Follow-up requires explicit owner opt-in: pass authorized=true ONLY if the user explicitly requested or opted into a follow-up.',
      };
    }

    const ts = this.nowIso();
    const slug = normalizeTopicSlug(cleanSubj);
    const tHash = hashTopic(slug);
    const effTrigger = triggerMode === 'next_new_chat' ? 'next_new_chat' : 'after_time';
    if (dueAfter != null && String(dueAfter).trim() !== '' && canonicalizeFollowupIso(dueAfter, null, ts) === null) {
      return { ok: false, db_modified: false, error_code: 'invalid_due_after_iso', error: 'due_after_iso must be a valid ISO-8601 timestamp (e.g. "2026-12-22T15:00:00Z" or "+02:00") or relative offset (e.g. "in 10 minutes").' };
    }
    if (expiresAt != null && String(expiresAt).trim() !== '' && canonicalizeFollowupIso(expiresAt, null, ts) === null) {
      return { ok: false, db_modified: false, error_code: 'invalid_expires_at_iso', error: 'expires_at_iso must be a valid ISO-8601 timestamp or relative offset.' };
    }
    const dueIso = canonicalizeFollowupIso(dueAfter, canonicalizeFollowupIso(ts, ts), ts);
    const normExp = expiresAt !== undefined ? canonicalizeFollowupIso(expiresAt, null, ts) : undefined;

    // Idempotent topic dedup: never stack duplicate pending follow-ups for the same topic!
    const existingPending = this.db.db
      .prepare(
        `SELECT id, subject, normalized_topic, sensitivity, trigger_mode, due_after, expires_at, source_memory_key
         FROM continuity_followups
         WHERE owner_id = ? AND topic_hash = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(ownerId, tHash);
    if (existingPending) {
      const nextExp = normExp !== undefined ? normExp : canonicalizeFollowupIso(existingPending.expires_at, null);
      this.db.db
        .prepare(
          `UPDATE continuity_followups
           SET subject = ?, trigger_mode = ?, due_after = ?, expires_at = ?, source_memory_key = COALESCE(?, source_memory_key), updated_at = ?
           WHERE id = ?`,
        )
        .run(cleanSubj, effTrigger, dueIso, nextExp, sourceMemoryKey || null, ts, existingPending.id);
      return {
        ok: true,
        db_modified: true,
        deduplicated: true,
        followup: {
          id: existingPending.id,
          subject: cleanSubj,
          normalized_topic: slug,
          sensitivity: existingPending.sensitivity,
          permission_state: 'authorized',
          trigger_mode: effTrigger,
          due_after: dueIso,
          expires_at: nextExp,
          status: 'pending',
          source_memory_key: sourceMemoryKey || existingPending.source_memory_key || null,
          source_chat_id: sourceChatId || null,
        },
      };
    }

    const id = newId('fup');
    this.db.db
      .prepare(
        `INSERT INTO continuity_followups (
          id, owner_id, subject, normalized_topic, topic_hash,
          source_memory_key, source_chat_id, source_turn_id,
          sensitivity, permission_state, trigger_mode, due_after, expires_at,
          status, last_surfaced_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'authorized', ?, ?, ?, 'pending', NULL, ?, ?)`,
      )
      .run(
        id,
        ownerId,
        cleanSubj,
        slug,
        tHash,
        sourceMemoryKey || null,
        sourceChatId || null,
        sourceTurnId || null,
        cls.sensitivity === 'sensitive' ? 'sensitive' : 'ordinary',
        effTrigger,
        dueIso,
        normExp ?? null,
        ts,
        ts,
      );
    return {
      ok: true,
      db_modified: true,
      followup: {
        id,
        subject: cleanSubj,
        normalized_topic: slug,
        sensitivity: cls.sensitivity === 'sensitive' ? 'sensitive' : 'ordinary',
        permission_state: 'authorized',
        trigger_mode: effTrigger,
        due_after: dueIso,
        expires_at: normExp ?? null,
        status: 'pending',
        source_memory_key: sourceMemoryKey || null,
        source_chat_id: sourceChatId || null,
      },
    };
  }

  /**
   * Compact typed compound save_and_schedule: saves memory entry via exact same provenance/policy gate
   * AND schedules opted-in follow-up linked via source_memory_key in 1 tool call (0 new schemas).
   */
  saveAndSchedule({
    ownerId,
    chatId,
    turnId,
    currentUserText,
    priorUserMessages = [],
    memoryEntry = null,
    sourceMemoryKey = null,
    subject,
    triggerMode = 'next_new_chat',
    dueAfter = null,
    expiresAt = null,
    authorized = false,
    reauthorizeSuppressed = false,
    settings = null,
  }) {
    if (!memoryEntry) {
      const fupOnly = this.scheduleFollowup({
        ownerId,
        subject: subject || sourceMemoryKey || '',
        triggerMode,
        dueAfter,
        expiresAt,
        sourceMemoryKey,
        sourceChatId: chatId,
        sourceTurnId: turnId,
        authorized,
        reauthorizeSuppressed,
        settings,
      });
      return { ...fupOnly, action: 'save_and_schedule', memory_saved: false, followup_scheduled: Boolean(fupOnly.ok) };
    }
    const memRes = this.rememberWithPolicy({
      ownerId,
      chatId,
      turnId,
      currentUserText,
      priorUserMessages,
      entries: [memoryEntry],
      settings,
    });
    if (!memRes.ok) {
      return {
        ok: false,
        action: 'save_and_schedule',
        db_modified: false,
        memory_result: memRes,
        followup_result: null,
        error_code: memRes.error_code || memRes.errors?.[0]?.code || 'memory_validation_failed',
        error: memRes.error || 'Memory entry rejected; follow-up was not scheduled.',
      };
    }
    const savedKey = memRes.stored?.[0]?.key || null;
    const fupRes = this.scheduleFollowup({
      ownerId,
      subject: subject || memRes.stored?.[0]?.value || savedKey || '',
      triggerMode,
      dueAfter,
      expiresAt,
      sourceMemoryKey: savedKey,
      sourceChatId: chatId,
      sourceTurnId: turnId,
      authorized,
      reauthorizeSuppressed,
      settings,
    });
    return {
      ok: Boolean(fupRes.ok),
      action: 'save_and_schedule',
      db_modified: true,
      memory_saved: true,
      followup_scheduled: Boolean(fupRes.ok),
      stored: memRes.stored,
      stored_readback: memRes.stored_readback,
      followup: fupRes.followup || null,
      ...(fupRes.ok ? {} : { error_code: fupRes.error_code, error: `Memory "${savedKey}" saved, but follow-up failed: ${fupRes.error}` }),
    };
  }

  updateFollowupStatus({ ownerId, followupId, status }) {
    if (!VALID_FOLLOWUP_STATUSES.has(status)) throw new Error(`Invalid follow-up status: ${status}`);
    const cleanId = String(followupId || '').trim();
    if (!cleanId) {
      return {
        ok: false,
        updated: false,
        db_modified: false,
        error_code: 'missing_followup_id',
        requested_status: status,
        actual_status: null,
        error: 'Missing followup_id; 0 records modified. Use action="inspect_state" to inspect existing follow-up IDs and statuses without modifying anything.',
      };
    }
    const existing = this.db.db
      .prepare('SELECT id, status FROM continuity_followups WHERE id = ? AND owner_id = ?')
      .get(cleanId, ownerId);
    if (!existing) {
      return {
        ok: false,
        updated: false,
        db_modified: false,
        id: cleanId,
        error_code: 'followup_not_found',
        requested_status: status,
        actual_status: null,
        error: `Follow-up "${cleanId}" not found; 0 records modified. Use action="inspect_state" for read-only inspection.`,
      };
    }
    const ts = this.nowIso();
    const info = this.db.db
      .prepare('UPDATE continuity_followups SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?')
      .run(status, ts, cleanId, ownerId);
    return {
      ok: info.changes > 0,
      updated: info.changes > 0,
      db_modified: info.changes > 0,
      id: cleanId,
      previous_status: existing.status,
      status: info.changes > 0 ? status : existing.status,
    };
  }

  listFollowups(ownerId, { nowIso = null } = {}) {
    const now = nowIso || this.nowIso();
    this.db.db
      .prepare(`UPDATE continuity_followups SET status = 'expired', updated_at = ? WHERE owner_id = ? AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`)
      .run(now, ownerId, now);
    return this.db.db
      .prepare(`SELECT id, subject, normalized_topic, source_memory_key, source_chat_id, sensitivity, permission_state, trigger_mode, due_after, expires_at, status, last_surfaced_at, created_at, updated_at FROM continuity_followups WHERE owner_id = ? ORDER BY created_at DESC`)
      .all(ownerId);
  }

  claimEligibleDueFollowup({ ownerId, chatId = null, userText, provider = 'ollama', settings = null, nowIso = null }) {
    const policies = this.getPolicies(settings);
    if (policies.memory_policy === 'off' || policies.followup_policy === 'off') return null;
    if (isCloudProvider(provider)) return null;
    if (isUrgentOrTechnicalTurn(userText)) return null;

    const now = nowIso || this.nowIso();
    // Anti-nag cooldown: never surface another follow-up within 12h of the most recently surfaced follow-up.
    const nowMs = Date.parse(now);
    if (Number.isFinite(nowMs)) {
      const cooldownIso = new Date(nowMs - 12 * 3600 * 1000).toISOString();
      const recent = this.db.db
        .prepare(
          `SELECT id FROM continuity_followups
           WHERE owner_id = ? AND last_surfaced_at IS NOT NULL AND last_surfaced_at > ?
           LIMIT 1`,
        )
        .get(ownerId, cooldownIso);
      if (recent) return null;
    }

    this.db.db
      .prepare(`UPDATE continuity_followups SET status = 'expired', updated_at = ? WHERE owner_id = ? AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`)
      .run(now, ownerId, now);

    const candidates = this.db.db
      .prepare(`SELECT * FROM continuity_followups WHERE owner_id = ? AND status = 'pending' AND permission_state = 'authorized' AND due_after <= ? ORDER BY due_after ASC LIMIT 10`)
      .all(ownerId, now);

    for (const cand of candidates) {
      // Explicit next_new_chat trigger NEVER fires in the same chat where it was scheduled!
      if (cand.trigger_mode === 'next_new_chat' && chatId && cand.source_chat_id && cand.source_chat_id === chatId) {
        continue;
      }
      if (this.isTopicSuppressed(ownerId, cand.normalized_topic) || this.isTopicSuppressed(ownerId, cand.subject)) {
        this.db.db.prepare(`UPDATE continuity_followups SET status = 'suppressed', updated_at = ? WHERE id = ?`).run(now, cand.id);
        continue;
      }
      this.db.db.prepare(`UPDATE continuity_followups SET status = 'surfaced', last_surfaced_at = ?, updated_at = ? WHERE id = ?`).run(now, now, cand.id);
      return {
        id: cand.id,
        subject: cand.subject,
        sensitivity: cand.sensitivity,
        trigger_mode: cand.trigger_mode || 'after_time',
        source_memory_key: cand.source_memory_key || null,
        due_after: cand.due_after,
        created_at: cand.created_at,
      };
    }
    return null;
  }

  forgetMemoryAndDependents({ ownerId, key }) {
    const normKey = String(key || '').trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
    const res = this.memoryStore.forget({ ownerId, key: normKey });
    this.#removeIndexForKey(ownerId, normKey);
    const ts = this.nowIso();
    const dep = this.db.db
      .prepare(`DELETE FROM continuity_followups WHERE owner_id = ? AND (source_memory_key = ? OR normalized_topic = ?)`)
      .run(ownerId, normKey, normalizeTopicSlug(normKey));
    return {
      ...res,
      index_entries_removed: true,
      dependent_followups_removed: dep.changes,
      transcript_and_export_note:
        'Active profile memory, retrieval index entries, and dependent follow-ups were removed. Original chat transcripts and previously exported backup files are separate and may still contain the original text.',
      forgotten_at: ts,
    };
  }

  getProfileOverview({ ownerId, settings = null, nowIso = null }) {
    const now = nowIso || this.nowIso();
    const policies = this.getPolicies(settings, { nowIso: now });
    const entries = this.listActiveRich(ownerId, { nowIso: now });
    const followups = this.listFollowups(ownerId, { nowIso: now });
    const suppressions = this.listSuppressions(ownerId);
    const idxCount = Number(
      this.db.db.prepare('SELECT COUNT(*) AS cnt FROM continuity_token_index WHERE owner_id = ?').get(ownerId)?.cnt || 0,
    );
    return {
      policies,
      scaling_guarantees: {
        tier1_max_core_prefs: MAX_CORE_PREFS,
        tier1_max_chars: MAX_CORE_CHARS,
        tier2_max_retrieved_facts: MAX_RETRIEVED_FACTS,
        tier2_max_chars: MAX_RETRIEVED_CHARS,
        indexed_token_rows: idxCount,
        total_active_entries: entries.length,
      },
      entries,
      followups,
      suppressions,
      storage_disclosure:
        'Stored locally in unencrypted SQLite on this Mac (O(1) bounded prompt injection: <=5 core preferences in prefix, <=3 indexed facts on demand). Exporting creates a separate JSON snapshot; forgetting removes active profile/index rows but cannot securely erase OS backups, prior chat transcripts, or SSD wear-level blocks.',
    };
  }

  resetProfile({ ownerId }) {
    const mDel = this.db.db.prepare('DELETE FROM personal_memory WHERE owner_id = ?').run(ownerId);
    const iDel = this.db.db.prepare('DELETE FROM continuity_token_index WHERE owner_id = ?').run(ownerId);
    const fDel = this.db.db.prepare('DELETE FROM continuity_followups WHERE owner_id = ?').run(ownerId);
    const sDel = this.db.db.prepare('DELETE FROM continuity_suppressions WHERE owner_id = ?').run(ownerId);
    return {
      ok: true,
      memories_deleted: mDel.changes,
      index_rows_deleted: iDel.changes,
      followups_deleted: fDel.changes,
      suppressions_deleted: sDel.changes,
      transcript_and_export_note:
        'Profile memory, retrieval index, follow-ups, and suppression boundaries cleared. Existing chat histories and exported files remain separate.',
    };
  }
}
