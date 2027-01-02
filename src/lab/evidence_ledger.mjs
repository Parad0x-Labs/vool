/**
 * GOBLIN LAB Prototype 2 — Deterministic Zero-Inference Evidence-Claim Ledger
 * Feature flag: GOBLIN_LAB_EVIDENCE_LEDGER (DEFAULT OFF)
 *
 * Extracts verifiable factual tokens from assistant prose (64-hex SHA-256 hashes,
 * shell exit codes, URLs) and cross-checks them strictly against verified runtime
 * tool receipts from the turn. Runs in <2ms with 0 extra LLM calls and respects
 * secret redaction so redacted values are never copied into ledger output.
 */

const SHA256_RE = /\b[a-f0-9]{64}\b/gi;
const EXIT_CODE_RE = /\bexit(?:\s+code|\s+status)?\s*(?:=|:|of|was|is)?\s*(-?\d{1,3})\b/gi;
const URL_RE = /\bhttps?:\/\/[^\s<>"')\]`]+/gi;
const FILE_MUTATION_CLAIM_RE =
  /\b(?:I(?:'ve|\s+have)?\s+(?:updated|edited|modified|patched|created|wrote|written|saved|deleted)|successfully\s+(?:updated|edited|modified|patched|created|wrote|saved|deleted))\s+[`"']?([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})[`"']?/gi;
const FILE_MUTATION_TOOLS = new Set(['fs_edit', 'fs_write', 'fs_delete', 'fs_restore']);

function collectObservedEvidence(toolCalls = [], plans = []) {
  const hashes = new Set();
  const exitCodes = [];
  const urls = new Set();
  const succeededMutations = new Set();
  const failedOrDeniedMutations = new Set();
  const continuityFailedMutations = [];
  const continuityInspected = [];
  const continuitySucceededMutations = [];

  for (const pl of Array.isArray(plans) ? plans : []) {
    if (!pl || !FILE_MUTATION_TOOLS.has(String(pl.tool_name || ''))) continue;
    const st = String(pl.status || '').toLowerCase();
    if (st === 'denied' || st === 'expired' || st === 'cancelled' || st === 'pending') {
      for (const p of Array.isArray(pl.target_paths) ? pl.target_paths : []) {
        const clean = String(p || '').trim().replace(/^\.\/+/, '');
        if (clean) {
          failedOrDeniedMutations.add(clean);
          failedOrDeniedMutations.add(clean.split('/').pop());
        }
      }
    }
  }

  for (const tc of toolCalls) {
    if (!tc) continue;
    const obs = tc.observation || {};

    if (tc.tool_name === 'continuity_manage') {
      const act = String(tc.args_redacted?.action || obs.action || '');
      if (tc.status !== 'ok' || obs.ok === false) {
        continuityFailedMutations.push({
          call_index: tc.call_index,
          action: act,
          error_code: tc.error_code || obs.error_code || 'continuity_error',
          subject: tc.args_redacted?.subject || null,
          followup_id: tc.args_redacted?.followup_id || null,
        });
      } else if (act === 'inspect_state' || obs.read_only === true) {
        continuityInspected.push(obs);
      } else {
        continuitySucceededMutations.push({
          call_index: tc.call_index,
          action: act,
          obs,
        });
      }
    }

    // Collect SHA-256 digests from successful tool receipts
    if (tc.status === 'ok') {
      const scanForHashes = (val, depth = 0) => {
        if (depth > 4 || val == null) return;
        if (typeof val === 'string') {
          const matches = val.match(SHA256_RE);
          if (matches) {
            for (const h of matches) hashes.add(h.toLowerCase());
          }
        } else if (Array.isArray(val)) {
          for (const item of val) scanForHashes(item, depth + 1);
        } else if (typeof val === 'object') {
          for (const [k, v] of Object.entries(val)) {
            if (/sha256|hash|digest/i.test(k) && typeof v === 'string' && /^[a-f0-9]{64}$/i.test(v)) {
              hashes.add(v.toLowerCase());
            } else if (k !== 'content' && k !== 'text') {
              scanForHashes(v, depth + 1);
            }
          }
        }
      };
      scanForHashes(obs);
    }

    // Collect shell_run / ext_skill_run exit codes (even when exit_code !== 0!)
    if ((tc.tool_name === 'shell_run' || tc.tool_name === 'ext_skill_run') && obs && typeof obs.exit_code === 'number') {
      exitCodes.push({ call_index: tc.call_index, tool_name: tc.tool_name, exit_code: obs.exit_code, command: obs.command || obs.entrypoint || null });
    }

    // Collect observed web URLs
    if (tc.tool_name === 'web_fetch' && obs?.source_url) {
      urls.add(String(obs.source_url).replace(/[.,;:!?)]+$/, ''));
    }
    if (tc.tool_name === 'web_fetch' && obs?.final_url) {
      urls.add(String(obs.final_url).replace(/[.,;:!?)]+$/, ''));
    }
    if (tc.tool_name === 'web_search' && Array.isArray(obs?.results)) {
      for (const r of obs.results) {
        if (r?.url) urls.add(String(r.url).replace(/[.,;:!?)]+$/, ''));
      }
    }
    if (FILE_MUTATION_TOOLS.has(String(tc.tool_name || ''))) {
      const rawPaths = [
        ...(Array.isArray(tc.target_paths) ? tc.target_paths : []),
        tc.args_redacted?.path,
        obs?.path,
      ].filter((x) => typeof x === 'string' && x.trim());
      const okMut = tc.status === 'ok' && obs?.ok !== false;
      for (const rp of rawPaths) {
        const clean = rp.trim().replace(/^\.\/+/, '');
        const base = clean.split('/').pop();
        if (okMut) {
          succeededMutations.add(clean);
          if (base) succeededMutations.add(base);
        } else {
          failedOrDeniedMutations.add(clean);
          if (base) failedOrDeniedMutations.add(base);
        }
      }
    }

    if (Array.isArray(tc.target_paths)) {
      for (const t of tc.target_paths) {
        if (typeof t === 'string' && /^https?:\/\//i.test(t)) {
          urls.add(t.replace(/[.,;:!?)]+$/, ''));
        }
      }
    }
  }

  return {
    hashes,
    exitCodes,
    urls,
    succeededMutations,
    failedOrDeniedMutations,
    continuityFailedMutations,
    continuityInspected,
    continuitySucceededMutations,
  };
}

export function buildEvidenceClaimLedger({
  assistantText = '',
  toolCalls = [],
  plans = [],
  secretStore = null,
  redactFn = null,
} = {}) {
  const t0 = performance.now();
  const safeRedact =
    typeof redactFn === 'function'
      ? redactFn
      : secretStore && typeof secretStore.redactText === 'function'
        ? (s) => secretStore.redactText(s)
        : (s) => s;
  const safeText = safeRedact(String(assistantText || ''));
  const observed = collectObservedEvidence(toolCalls, plans);
  const claims = [];
  const seen = new Set();

  // 1. Check 64-hex SHA-256 claims
  for (const m of safeText.matchAll(SHA256_RE)) {
    const hash = m[0].toLowerCase();
    const key = `sha256:${hash}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let status = 'unverified_prose';
    let detail = 'No 64-hex SHA-256 digest was observed in tool receipts for this turn.';
    if (observed.hashes.has(hash)) {
      status = 'verified_by_receipt';
      detail = 'Exact 64-hex SHA-256 matches verified runtime tool receipt.';
    } else if (observed.hashes.size > 0) {
      status = 'contradicted_by_receipt';
      detail = `Digest not found in observed receipts (${observed.hashes.size} distinct digest(s) were observed).`;
    }
    claims.push({ kind: 'sha256', value: safeRedact(hash), status, detail });
  }

  // 2. Check shell exit-code claims
  for (const m of safeText.matchAll(EXIT_CODE_RE)) {
    const claimedCode = Number(m[1]);
    const key = `exit:${claimedCode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let status = 'unverified_prose';
    let detail = 'No command or skill script executed in this turn.';
    if (observed.exitCodes.length > 0) {
      const matched = observed.exitCodes.find((e) => e.exit_code === claimedCode);
      if (matched) {
        status = 'verified_by_receipt';
        detail = `Matches observed ${matched.tool_name || 'command/skill'} exit_code=${claimedCode}.`;
      } else {
        status = 'contradicted_by_receipt';
        const actuals = observed.exitCodes.map((e) => e.exit_code).join(', ');
        detail = `Prose claimed exit ${claimedCode}, but observed command/skill exit code(s): [${actuals}].`;
      }
    }
    claims.push({ kind: 'exit_code', value: String(claimedCode), status, detail });
  }

  // 3. Check cited HTTP(S) URLs
  for (const m of safeText.matchAll(URL_RE)) {
    const rawUrl = m[0].replace(/[.,;:!?)]+$/, '');
    const key = `url:${rawUrl}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let status = 'unverified_prose';
    let detail = 'URL was not present in web tool receipts for this turn.';
    if (observed.urls.has(rawUrl)) {
      status = 'verified_by_receipt';
      detail = 'Exact URL observed in web tool receipt.';
    } else if (observed.urls.size > 0) {
      // Allow prefix match when trailing slash differs
      const norm = rawUrl.replace(/\/+$/, '');
      const softMatch = [...observed.urls].some((u) => u.replace(/\/+$/, '') === norm);
      if (softMatch) {
        status = 'verified_by_receipt';
        detail = 'URL matches observed web tool receipt (trailing slash normalized).';
      } else {
        status = 'unverified_prose';
        detail = 'URL was not returned by web_search/web_fetch in this turn.';
      }
    }
    claims.push({ kind: 'url', value: safeRedact(rawUrl), status, detail });
  }

  // 4. Typed Continuity State & Denied Mutation Cross-Check (0 LLM calls)
  if (
    observed.continuityFailedMutations.length > 0 ||
    observed.continuityInspected.length > 0 ||
    observed.continuitySucceededMutations.length > 0
  ) {
    const claimedCompleted = /\b(?:follow-?up|reminder|check-?in)[^.\n]{0,60}\b(?:is\s+marked\s+as\s+completed|is\s+completed|marked\s+completed|has\s+been\s+completed)\b/i.test(
      safeText,
    );
    const claimedNotSuppressed = /\bnot\s+(?:active\s+or\s+)?suppressed\b/i.test(safeText);
    const claimedSuppressed = /\b(?:is\s+suppressed|marked\s+as\s+suppressed|status[:*\s]+suppressed|permanently\s+suppressed|has\s+been\s+suppressed)\b/i.test(
      safeText,
    );

    const anyFailedComplete = observed.continuityFailedMutations.some((f) => f.action === 'complete_followup');
    const anySucceededComplete = observed.continuitySucceededMutations.some((s) => s.action === 'complete_followup');
    const inspectedFollowups = observed.continuityInspected.flatMap((ins) =>
      Array.isArray(ins.followups) ? ins.followups : [],
    );
    const inspectedStatuses = new Set(inspectedFollowups.map((f) => f.effective_status || f.status).filter(Boolean));
    const anyInspectedSuppressed =
      inspectedStatuses.has('suppressed') ||
      inspectedFollowups.some((f) => f.suppression_state === 'suppressed_by_boundary');

    if (claimedCompleted) {
      if (inspectedStatuses.has('completed') || anySucceededComplete) {
        claims.push({
          kind: 'continuity_state',
          value: 'follow-up completed',
          status: 'verified_by_receipt',
          detail: 'Matches verified continuity receipt showing completed status.',
        });
      } else if (anyFailedComplete || inspectedFollowups.length > 0) {
        claims.push({
          kind: 'continuity_state',
          value: 'follow-up completed',
          status: 'contradicted_by_receipt',
          detail: anyFailedComplete
            ? 'Prose claimed follow-up is completed, but complete_followup failed/was denied (0 records modified).'
            : `Prose claimed follow-up is completed, but read-only inspection observed status: [${[...inspectedStatuses].join(', ')}].`,
        });
      }
    }

    if (claimedNotSuppressed && anyInspectedSuppressed) {
      claims.push({
        kind: 'continuity_state',
        value: 'not suppressed',
        status: 'contradicted_by_receipt',
        detail: 'Prose claimed follow-up is not suppressed, but read-only inspection observed suppressed state.',
      });
    } else if (claimedSuppressed && (anyInspectedSuppressed || observed.continuitySucceededMutations.some((s) => s.action === 'suppress_topic'))) {
      claims.push({
        kind: 'continuity_state',
        value: 'suppressed',
        status: 'verified_by_receipt',
        detail: 'Matches verified continuity suppression receipt.',
      });
    }
  }

  // 5. File mutation phantom-edit / denied-plan cross-check (0 LLM calls)
  for (const m of safeText.matchAll(FILE_MUTATION_CLAIM_RE)) {
    const rawTarget = String(m[1] || '').trim().replace(/^\.\/+/, '');
    if (!rawTarget) continue;
    const prefixWindow = safeText.slice(Math.max(0, (m.index || 0) - 36), m.index || 0);
    if (/\b(?:not|never|didn'?t|could\s+not|couldn'?t|unable\s+to|failed\s+to|denied|if\s+I)\s*$/i.test(prefixWindow)) {
      continue;
    }
    const key = `file_mutation:${rawTarget}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const base = rawTarget.split('/').pop();
    if (observed.succeededMutations.has(rawTarget) || (base && observed.succeededMutations.has(base))) {
      claims.push({
        kind: 'file_mutation',
        value: safeRedact(rawTarget),
        status: 'verified_by_receipt',
        detail: 'Matches verified runtime file write/edit receipt.',
      });
    } else if (
      observed.failedOrDeniedMutations.has(rawTarget) ||
      (base && observed.failedOrDeniedMutations.has(base)) ||
      observed.succeededMutations.size === 0
    ) {
      claims.push({
        kind: 'file_mutation',
        value: safeRedact(rawTarget),
        status: 'contradicted_by_receipt',
        detail: `Prose claimed file modification on "${safeRedact(rawTarget)}", but 0 verified write/edit receipts succeeded for it.`,
      });
    }
  }

  const verifiedCount = claims.filter((c) => c.status === 'verified_by_receipt').length;
  const contradictedCount = claims.filter((c) => c.status === 'contradicted_by_receipt').length;
  const unverifiedCount = claims.filter((c) => c.status === 'unverified_prose').length;
  const computeMs = Number((performance.now() - t0).toFixed(2));

  return {
    enabled: true,
    zero_inference: true,
    compute_ms: computeMs,
    observed_counts: {
      sha256: observed.hashes.size,
      shell_exit_codes: observed.exitCodes.length,
      urls: observed.urls.size,
    },
    verified_count: verifiedCount,
    contradicted_count: contradictedCount,
    unverified_count: unverifiedCount,
    claims,
  };
}
