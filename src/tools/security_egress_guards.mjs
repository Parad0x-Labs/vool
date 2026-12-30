/**
 * VOOL Goblin — Outbound Web Secret-Egress Guard, Private-Read Exfiltration Gate
 * & Explicit User-Intent Verification for Cross-Chat Follow-Ups / Memory Deletion
 *
 * Strictly `< 400` LOC modular security helper for `src/tools.mjs`.
 */
import { webSearch } from '../web.mjs';

const FOLLOWUP_USER_INTENT_RE =
  /\b(?:remind(?:er|ers)?|follow[- ]?up|schedule|ping\s+me|nudge\s+me|check\s+in|alert\s+me|notify\s+me|set\s+(?:a\s+)?(?:timer|alarm|reminder)|tomorrow|tonight|next\s+(?:chat|session|time|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|in\s+\d+\s*(?:sec|second|min|minute|hr|hour|day|week)s?|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?|don'?t\s+let\s+me\s+forget)\b|(?:提醒|日程|安排|明天|下周|リマインド|予定|明日|알림|일정|내일|recordar|recordatorio|mañana|rappel|demain|erinner|morgen|lembr|amanhã|primink|rytoj)/i;

const FORGET_USER_INTENT_RE =
  /\b(?:forget|remove|delete|clear|erase|wipe|drop|purge|unremember|stop\s+remembering|don'?t\s+remember)\b|(?:忘记|删除|清除|忘れ|削除|잊어|삭제|olvidar|borrar|eliminar|oublier|supprimer|vergiss|löschen|esquecer|apagar|pamiršk|ištrink)/i;

const SUPPRESS_USER_INTENT_RE =
  /\b(?:stop\s+(?:reminding|asking|mentioning|bringing\s+up|following\s+up|nagging)|don'?t\s+(?:remind|ask|mention|bring\s+up|follow\s+up)|suppress|mute|snooze|skip\s+reminders?|no\s+more\s+reminders?|never\s+remind)\b|(?:不要提醒|不再提醒|停止提醒|リマインド停止|通知オフ|알림\s*중지|deja\s+de\s+recordar|ne\s+me\s+rappelle\s+plus|nicht\s+mehr\s+erinnern|não\s+me\s+lembre|nebeprimink)/i;

const UNSUPPRESS_USER_INTENT_RE =
  /\b(?:unsuppress|unmute|clear\s+suppression|resume\s+remind(?:ing|ers)?|remind\s+me\s+again|re-?enable\s+reminders?|allow\s+reminders?)\b/i;

const COMPLETE_FOLLOWUP_INTENT_RE =
  /\b(?:done|completed?|finished|filed|submitted|paid|sent|handled|resolved|took\s+care\s+of|mark\s+(?:it\s+)?(?:as\s+)?(?:done|completed?)|already\s+did)\b|(?:已完成|搞定了|完了|済んだ|완료|listo|terminado|terminé|erledigt|concluído|atlikta)/i;

const CANCEL_FOLLOWUP_INTENT_RE =
  /\b(?:cancel|dismiss|drop|skip|never\s*mind|no\s+longer\s+need|stop\s+reminding|don'?t\s+remind)\b/i;

const CONFIRM_REPLY_RE = /^(?:yes|yep|yeah|sure|ok|okay|please|do it|go ahead|confirm)\b/i;

const PRIVATE_READ_TAINT_TOOLS = new Set([
  'fs_read',
  'fs_list',
  'fs_stat',
  'fs_compare',
  'attachment_read',
  'memory_recall',
  'shell_run',
  'ext_skill_read',
  'ext_skill_run',
]);

function matchesWithPriorConfirm(re, currentUserText = '', priorUserMessages = []) {
  const cur = String(currentUserText || '').trim();
  if (re.test(cur)) return true;
  if (Array.isArray(priorUserMessages) && priorUserMessages.length > 0 && CONFIRM_REPLY_RE.test(cur)) {
    const rawPrev = priorUserMessages[priorUserMessages.length - 1];
    const prev = String(typeof rawPrev === 'string' ? rawPrev : rawPrev?.user_text || '').trim();
    if (re.test(prev)) return true;
  }
  return false;
}

export function hasExplicitFollowupScheduleIntent(currentUserText = '', priorUserMessages = []) {
  return matchesWithPriorConfirm(FOLLOWUP_USER_INTENT_RE, currentUserText, priorUserMessages);
}

export function hasExplicitMemoryForgetIntent(currentUserText = '', priorUserMessages = []) {
  return matchesWithPriorConfirm(FORGET_USER_INTENT_RE, currentUserText, priorUserMessages);
}

export function hasExplicitContinuityMutateIntent(action, currentUserText = '', priorUserMessages = []) {
  if (action === 'suppress_topic') {
    return matchesWithPriorConfirm(SUPPRESS_USER_INTENT_RE, currentUserText, priorUserMessages);
  }
  if (action === 'clear_suppression') {
    return (
      matchesWithPriorConfirm(UNSUPPRESS_USER_INTENT_RE, currentUserText, priorUserMessages) ||
      matchesWithPriorConfirm(FOLLOWUP_USER_INTENT_RE, currentUserText, priorUserMessages)
    );
  }
  if (action === 'complete_followup') {
    return matchesWithPriorConfirm(COMPLETE_FOLLOWUP_INTENT_RE, currentUserText, priorUserMessages);
  }
  if (action === 'cancel_followup') {
    return (
      matchesWithPriorConfirm(CANCEL_FOLLOWUP_INTENT_RE, currentUserText, priorUserMessages) ||
      matchesWithPriorConfirm(FORGET_USER_INTENT_RE, currentUserText, priorUserMessages)
    );
  }
  return false;
}

export function isTurnTaintedByPrivateRead(toolCalls = [], boundAttachments = [], turns = []) {
  if (Array.isArray(boundAttachments) && boundAttachments.some(Boolean)) return true;
  if (Array.isArray(turns)) {
    for (const t of turns) {
      if (!t) continue;
      if (Array.isArray(t.disposition?.system_memory_snapshot) && t.disposition.system_memory_snapshot.length > 0) return true;
      const c = t.disposition?.continuity;
      if (c && (Number(c.tier1_count || 0) > 0 || Number(c.tier2_count || 0) > 0 || Boolean(c.followup_surfaced_id))) return true;
    }
  }
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return false;
  for (const tc of toolCalls) {
    if (!tc || tc.status !== 'ok') continue;
    const name = String(tc.tool_name || '');
    if (name.startsWith('mcp__') || name.startsWith('ext__')) return true;
    if (name === 'continuity_manage') {
      const obs = tc.observation;
      if ([obs?.matching_memories, obs?.followups, obs?.suppressions, obs?.memories, obs?.entries].some((a) => Array.isArray(a) && a.length > 0)) {
        return true;
      }
      continue;
    }
    if (PRIVATE_READ_TAINT_TOOLS.has(name)) {
      if (name === 'memory_recall' && tc.observation?.policy_withheld === true) continue;
      return true;
    }
  }
  return false;
}

export async function executeApprovedWebEgressPlan(
  plan,
  { webFetchImpl, containsKnownHostSecretFn, secretStore, settings = {}, blockedLoopbackPort = null, signal } = {},
) {
  const payload = plan?.proposed_payload || {};
  if (secretStore && typeof containsKnownHostSecretFn === 'function' && containsKnownHostSecretFn(payload, secretStore)) {
    return {
      ok: false,
      error_code: 'secret_egress_blocked',
      error: 'Blocked outbound web request containing a configured host/vault secret.',
    };
  }
  if (payload.egress_kind === 'web_search') {
    const queries = Array.isArray(payload.queries) && payload.queries.length > 0 ? payload.queries : null;
    if (queries && queries.length > 1) {
      const perQueryMax = Math.max(2, Math.min(4, Number(payload.max_results) || 3));
      const batchResults = await Promise.all(
        queries.map(async (q) => {
          const r = await webSearch({
            query: q,
            maxResults: perQueryMax,
            adapter: settings?.web_search_adapter || 'public_default',
            endpoint: settings?.web_search_endpoint || '',
            blockedLoopbackPort,
            secretStore,
            signal,
          });
          return { query: q, ok: r.ok, results: (r.results || []).slice(0, perQueryMax), error: r.ok ? undefined : r.error || r.error_code };
        }),
      );
      const allResults = batchResults.flatMap((b) => (b.results || []).map((item) => ({ ...item, matched_query: b.query })));
      return {
        ok: batchResults.some((b) => b.ok),
        batch_mode: true,
        queries_executed: queries,
        batches: batchResults,
        results: allResults,
        retrieved_at: new Date().toISOString(),
      };
    }
    const q = queries ? queries[0] : payload.query;
    return webSearch({
      query: q,
      maxResults: payload.max_results ?? 5,
      adapter: settings?.web_search_adapter || 'public_default',
      endpoint: settings?.web_search_endpoint || '',
      blockedLoopbackPort,
      secretStore,
      signal,
    });
  }
  if (payload.egress_kind === 'web_fetch' && typeof webFetchImpl === 'function') {
    return webFetchImpl(payload.target_url, {
      maxChars: payload.max_chars || 4000,
      section: payload.section || '',
      find: payload.find || '',
      offsetChars: payload.offset_chars ?? null,
      focusQuery: payload.focus_query || '',
      renderJs: Boolean(payload.render_js),
      signal,
    });
  }
  return { ok: false, error_code: 'unsupported_web_egress', error: 'Unsupported web egress plan.' };
}
