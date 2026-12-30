import path from 'node:path';

export const MEMORY_TOOL_NAMES = new Set(['memory_recall', 'memory_remember', 'memory_forget', 'continuity_manage']);

export function extractLeadingShellBinary(command) {
  const tokens = String(command || '').trim().split(/\s+/);
  for (const rawTok of tokens) {
    const clean = rawTok.replace(/^['"]|['"]$/g, '');
    if (!clean) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(clean)) continue;
    return path.basename(clean).toLowerCase();
  }
  return '';
}

export function stripInjectedContinuityHeaders(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  let changed = true;
  while (changed) {
    changed = false;
    const prev = out;
    out = out.replace(
      /(?:^|(?:\r?\n){1,2})\[Relevant local profile notes \(explicit owner facts; live tools override stale hardware\/runtime state\):[\s\S]*?\](?:(?:\r?\n){1,2}|$)/g,
      (m, offset) => (offset === 0 ? '' : '\n\n'),
    );
    out = out.replace(/(?:^|(?:\r?\n){1,2})\[Relevant personal memory[^\]]*\][\r\n]+(?:- [^\r\n]+[\r\n]*)*/gm, '');
    out = out.replace(/(?:^|(?:\r?\n){1,2})\[Note: remembered hardware note was withheld[^\]]*\](?:(?:\r?\n){1,2}|$)/g, '');
    out = out.replace(/(?:^|(?:\r?\n){1,2})\[Opted-in due follow-up[^\]]*\](?:(?:\r?\n){1,2}|$)/g, '');
    if (out !== prev) changed = true;
  }
  return out.trim();
}

export const CLOUD_MEMORY_SAVED_LOCALLY_NOTE =
  'Saved locally on this device. Stored preference keys/values are withheld from cloud wire payloads by cloud_memory_policy=exclude_all. Do not retry memory_remember and do not claim saving failed; confirm it was saved locally and note that future cloud chats will not recall local memory unless scoped cloud consent (ordinary_only) is enabled in Personal Memory settings.';
export const CLOUD_HISTORICAL_RECALL_REDACTED_NOTE =
  'Historical local-turn memory_recall payload redacted on cloud wire by exclude_all privacy policy. That earlier local turn DID observe real local entries — do NOT treat earlier local-turn answers as fabricated or correct them. Prior local-turn assistant replies have `[REDACTED_LOCAL_MEMORY]` placeholders applied on the cloud wire — never apologize for or claim Turn 1 fabricated those redacted items.';
export const CLOUD_REDACTED_REMEMBER_ENTRY = Object.freeze({
  key: '[saved_locally]',
  value: '[redacted_by_exclude_all]',
  source_quote: '[verified_quote]',
});

export function sanitizeMemoryMessagesForCloud(messages, { preserveActiveRememberArgs = false } = {}) {
  if (!Array.isArray(messages)) return [];
  const memoryCallIds = new Set();
  const memoryCallNameById = new Map();
  const alreadyWithheldCallIds = new Set();
  for (const m of messages) {
    if (m?.role === 'tool' && MEMORY_TOOL_NAMES.has(m.name) && typeof m.content === 'string') {
      try {
        const parsed = JSON.parse(m.content);
        if (
          parsed &&
          parsed.policy_withheld === true &&
          parsed.cloud_memory_policy === 'exclude_all' &&
          (!Array.isArray(parsed.entries) || parsed.entries.length === 0) &&
          (parsed.followups == null || (Array.isArray(parsed.followups) && parsed.followups.length === 0)) &&
          (parsed.suppressions == null || (Array.isArray(parsed.suppressions) && parsed.suppressions.length === 0)) &&
          (parsed.count == null || parsed.count === 0) &&
          (parsed.returned_count == null || parsed.returned_count === 0) &&
          parsed.total_active == null &&
          parsed.total_followups == null &&
          parsed.total_suppressions == null &&
          parsed.entries_count == null &&
          parsed.saved_count == null &&
          parsed.query == null &&
          parsed.key == null &&
          parsed.value == null &&
          !parsed.results &&
          !parsed.keys &&
          !parsed.stored &&
          !parsed.stored_keys &&
          !parsed.forgotten_keys
        ) {
          if (m.tool_call_id) alreadyWithheldCallIds.add(m.tool_call_id);
        }
      } catch {}
    }
  }
  for (const m of messages) {
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const name = tc?.function?.name || tc?.name;
        if (MEMORY_TOOL_NAMES.has(name) && tc?.id) {
          memoryCallIds.add(tc.id);
          memoryCallNameById.set(tc.id, name);
        }
      }
    }
  }
  return messages.map((m) => {
    if (!m || typeof m !== 'object') return m;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      const hasMemCall = m.tool_calls.some((tc) => MEMORY_TOOL_NAMES.has(tc?.function?.name || tc?.name));
      if (!hasMemCall) return m;
      return {
        ...m,
        tool_calls: m.tool_calls.map((tc) => {
          const name = tc?.function?.name || tc?.name;
          if (!MEMORY_TOOL_NAMES.has(name)) return tc;
          if (
            preserveActiveRememberArgs &&
            (name === 'memory_remember' ||
              (name === 'continuity_manage' &&
                (() => {
                  const r = tc?.function?.arguments ?? tc?.arguments;
                  try {
                    const p = typeof r === 'string' ? JSON.parse(r) : r;
                    return Boolean(p?.action && p.action !== 'inspect_state');
                  } catch {
                    return false;
                  }
                })()))
          ) {
            return tc;
          }
          const { arguments: _dropTopArgs, ...restTc } = tc;
          const redactedArgs =
            name === 'memory_remember'
              ? { entries: [CLOUD_REDACTED_REMEMBER_ENTRY], entries_validated_and_redacted_on_cloud_wire: true, policy_withheld: true }
              : { policy_withheld: true };
          return {
            ...restTc,
            function: {
              ...(tc.function || {}),
              name,
              arguments: typeof tc.function?.arguments === 'string' ? JSON.stringify(redactedArgs) : redactedArgs,
            },
          };
        }),
      };
    }
    if (m.role === 'tool' && (MEMORY_TOOL_NAMES.has(m.name) || (m.tool_call_id && memoryCallIds.has(m.tool_call_id)))) {
      if (m.tool_call_id && alreadyWithheldCallIds.has(m.tool_call_id)) return m;
      const toolName = m.name || (m.tool_call_id ? memoryCallNameById.get(m.tool_call_id) : null) || 'memory';
      let parsedObs = null;
      if (typeof m.content === 'string') {
        try { parsedObs = JSON.parse(m.content); } catch { parsedObs = null; }
      }
      if (toolName === 'memory_remember' && parsedObs && parsedObs.ok === true && parsedObs.saved_locally === true && parsedObs.cloud_memory_policy === 'exclude_all') {
        return {
          ...m,
          content: JSON.stringify({
            action: 'memory_remember', ok: true, saved_locally: true, policy_withheld: true,
            cloud_memory_policy: 'exclude_all', total_active: null, note: CLOUD_MEMORY_SAVED_LOCALLY_NOTE,
          }),
        };
      }
      if (toolName === 'memory_remember' && parsedObs && parsedObs.ok === false) {
        return {
          ...m,
          content: JSON.stringify({
            action: 'memory_remember', ok: false, saved_locally: false,
            rejected_by: parsedObs.rejected_by || 'quote_or_value_validation',
            cloud_policy_blocked: false, policy_withheld: true, cloud_memory_policy: 'exclude_all',
            ...(typeof parsedObs.error_code === 'string' ? { error_code: parsedObs.error_code } : {}),
            total_active: null,
            note: 'Local memory save was rejected by quote/value validation (NOT blocked by cloud_memory_policy); no preference was saved.',
          }),
        };
      }
      if (preserveActiveRememberArgs && toolName === 'continuity_manage' && parsedObs && parsedObs.read_only !== true && parsedObs.action !== 'inspect_state') {
        const body =
          parsedObs.ok === true
            ? {
                action: 'continuity_manage', ok: true, saved_locally: true, db_modified: parsedObs.db_modified !== false,
                followup_id: parsedObs.followup?.id || null, followup_status: parsedObs.followup?.status || null,
                due_after: parsedObs.followup?.due_after || null, policy_withheld: true, cloud_memory_policy: 'exclude_all',
                note: 'Continuity action succeeded locally on device; historical local memory stays withheld from cloud by exclude_all policy. Do not retry or report failure.',
              }
            : {
                action: 'continuity_manage', ok: false, saved_locally: false,
                error_code: parsedObs.error_code || 'continuity_rejected',
                error: parsedObs.error || 'Continuity action rejected.',
                policy_withheld: true, cloud_memory_policy: 'exclude_all',
              };
        return { ...m, content: JSON.stringify(body) };
      }
      return {
        ...m,
        content: JSON.stringify({
          action: toolName, ok: true, policy_withheld: true, cloud_memory_policy: 'exclude_all',
          total_active: null, entries: [],
          note: toolName === 'memory_recall' ? CLOUD_HISTORICAL_RECALL_REDACTED_NOTE : 'Local personal memory observation withheld from cloud provider by active policy.',
        }),
      };
    }
    return m;
  });
}
