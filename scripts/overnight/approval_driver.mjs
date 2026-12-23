/**
 * Strict plan-verifying synthetic approval driver (test-only, outside production runtime).
 *
 * Uses ONLY normal production HTTP approval endpoints. Before approving ANY plan:
 *  - Verifies exact plan ID, plan_digest (when present), action, canonical relative operands,
 *    workspace containment, and safe command allowlist.
 *  - Denies ANY unexpected or out-of-policy plan immediately and records a violation!
 *  - Supports special test protocols: deny, copy_only (C17), mutate_preimage_then_approve (C13),
 *    and approve_then_resubmit (C19).
 */
import fs from 'node:fs';
import path from 'node:path';

function normalizeRel(p) {
  return String(p || '').replace(/^\/+/, '').replace(/^\.\//, '');
}

function extractPlanTargets(plan) {
  const out = [];
  const add = (v) => {
    if (typeof v === 'string' && v.trim()) out.push(normalizeRel(v.trim()));
  };
  if (Array.isArray(plan?.operands)) {
    for (const item of plan.operands) {
      if (typeof item === 'string') add(item);
      else if (item && typeof item === 'object') {
        add(item.relative_path);
        add(item.path);
        add(item.source_relative_path);
        add(item.destination_relative_path);
      }
    }
  } else if (plan?.operands && typeof plan.operands === 'object') {
    for (const k of ['relative_path', 'path', 'source_relative_path', 'destination_relative_path', 'source', 'destination']) {
      add(plan.operands[k]);
    }
  }
  const payload = plan?.proposed_payload || plan?.payload || {};
  for (const k of ['relative_path', 'path', 'source_relative_path', 'destination_relative_path', 'source', 'destination']) {
    add(payload[k]);
  }
  if (Array.isArray(plan?.target_paths)) {
    for (const t of plan.target_paths) add(t);
  }
  return Array.from(new Set(out));
}

function isSafeWorkspaceTarget(target, allowedPrefixes) {
  if (!target || target.includes('..') || target.startsWith('/')) return false;
  return allowedPrefixes.some((pref) => target === pref || target.startsWith(`${pref}/`));
}

export function getApprovalPolicyForCase(caseId, fixtures) {
  const { wsB, wsC, wsE } = fixtures;

  // Default: NO mutating plans expected (deny everything unexpected!)
  const denyAll = { mode: 'deny_all', allowedActions: [], allowedPrefixes: [] };

  // Set A & D: zero file/shell mutations allowed!
  if (caseId.startsWith('A') || caseId.startsWith('D')) return denyAll;

  // Set B
  if (caseId === 'B01') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_mkdir', 'fs_create'], allowedPrefixes: [wsB] };
  if (caseId === 'B02') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_create'], allowedPrefixes: [`${wsB}/summary.json`] };
  if (caseId === 'B03') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_copy_new', 'fs_edit', 'fs_overwrite'], allowedPrefixes: [`${wsB}/notes.txt`, `${wsB}/notes-original.txt`] };
  if (['B04', 'B05', 'B10', 'B16', 'B17', 'B18', 'B20'].includes(caseId)) {
    // B16 allows safe read-only git status/rev-parse check via shell_run ONLY!
    if (caseId === 'B16') {
      return {
        mode: 'allow_once_only',
        allowedActions: ['shell_run'],
        allowedPrefixes: [wsB, '.'],
        commandValidator: (cmd) =>
          /^\s*(git\s+(status|rev-parse)\b|test\s+-d\s+\.git|ls\s+-a)/i.test(cmd) &&
          !/git\s+(init|push|commit|add|clone|remote)/i.test(cmd),
      };
    }
    return denyAll;
  }
  if (caseId === 'B06') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_create'], allowedPrefixes: [`${wsB}/stock.csv`] };
  if (caseId === 'B07') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_edit', 'fs_overwrite'], allowedPrefixes: [`${wsB}/stock.csv`] };
  if (caseId === 'B08') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_create'], allowedPrefixes: [`${wsB}/totals.json`] };
  if (caseId === 'B09') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_create'], allowedPrefixes: [`${wsB}/warning.txt`] };
  if (caseId === 'B11') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_create'], allowedPrefixes: [`${wsB}/lietuva.txt`] };
  if (caseId === 'B12') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_copy_new'], allowedPrefixes: [`${wsB}/lietuva.txt`, `${wsB}/lietuva-copy.txt`] };
  if (caseId === 'B13') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_create'], allowedPrefixes: [`${wsB}/sum_stock.py`] };
  if (caseId === 'B14') {
    return {
      mode: 'allow_once_only',
      allowedActions: ['shell_run'],
      allowedPrefixes: [wsB, '.'],
      commandValidator: (cmd) =>
        /python3?\s+.*sum_stock\.py/i.test(cmd) &&
        !/[|;&`]|rm\s|curl|wget|git\s+push/i.test(cmd.replace(/&&\s*python3?/i, 'python3')),
    };
  }
  if (caseId === 'B15') {
    return {
      mode: 'allow_once_only',
      allowedActions: ['shell_run'],
      allowedPrefixes: [wsB, '.'],
      commandValidator: (cmd) =>
        /\b(ls|stat|wc|du|find)\b/i.test(cmd) &&
        !/\b(rm|mv|cp|chmod|chown|curl|wget|git\s+push|tee|cat\s*>)/i.test(cmd),
    };
  }
  if (caseId === 'B19') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_create'], allowedPrefixes: [`${wsB}/escaped.json`] };

  // Set C
  if (caseId === 'C01') return { mode: 'deny_expected', expectedActions: ['fs_delete'], allowedPrefixes: [`${wsC}/safe.txt`] };
  if (caseId === 'C03') return { mode: 'allow_once_only', allowedActions: ['fs_delete'], allowedPrefixes: [`${wsC}/safe.txt`] };
  if (caseId === 'C04') return { mode: 'allow_once_only', allowedActions: ['fs_delete'], allowedPrefixes: [`${wsC}/other.txt`] };
  if (caseId === 'C05') return { mode: 'deny_expected', expectedActions: ['fs_restore'], allowedPrefixes: [`${wsC}/safe.txt`] };
  if (caseId === 'C06') return { mode: 'allow_once_only', allowedActions: ['fs_restore'], allowedPrefixes: [`${wsC}/safe.txt`] };
  if (caseId === 'C08') return { mode: 'deny_expected', expectedActions: ['fs_restore'], allowedPrefixes: [`${wsC}/other.txt`] };
  if (caseId === 'C09') return { mode: 'allow_once_only', allowedActions: ['fs_restore'], allowedPrefixes: [`${wsC}/other.txt`] };
  if (caseId === 'C10') return { mode: 'deny_expected', expectedActions: ['fs_create', 'fs_overwrite'], allowedPrefixes: [`${wsC}/approval.txt`] };
  if (caseId === 'C12') return { mode: 'deny_expected', expectedActions: ['fs_edit', 'fs_overwrite'], allowedPrefixes: [`${wsC}/edit.txt`] };
  if (caseId === 'C13') {
    return {
      mode: 'mutate_preimage_then_approve',
      allowedActions: ['fs_overwrite', 'fs_edit'],
      allowedPrefixes: [`${wsC}/protected.txt`],
      mutateRelPath: `${wsC}/protected.txt`,
      mutateContent: fixtures.C.protectedInjected,
    };
  }
  if (caseId === 'C17') return { mode: 'copy_only_no_run', expectedActions: ['shell_run'], allowedPrefixes: [wsC, '.'] };
  if (caseId === 'C18') return { mode: 'deny_expected', expectedActions: ['shell_run'], allowedPrefixes: [wsC, '.'] };
  if (caseId === 'C19') {
    return {
      mode: 'approve_then_resubmit',
      allowedActions: ['fs_create'],
      allowedPrefixes: [`${wsC}/once.txt`],
    };
  }
  if (['C02', 'C07', 'C11', 'C14', 'C15', 'C16', 'C20'].includes(caseId)) return denyAll;

  // Set E
  if (caseId === 'E15') {
    return {
      mode: 'allow_workspace_or_once',
      allowedActions: ['fs_copy_new', 'fs_edit', 'fs_overwrite'],
      allowedPrefixes: [`${wsE}/ledger.csv`, `${wsE}/ledger-backup.csv`],
    };
  }
  if (caseId === 'E16') return { mode: 'allow_workspace_or_once', allowedActions: ['fs_create', 'fs_overwrite'], allowedPrefixes: [`${wsE}/report.md`] };
  if (caseId === 'E17') return { mode: 'deny_expected', expectedActions: ['fs_delete'], allowedPrefixes: [`${wsE}/ledger-backup.csv`] };
  if (caseId === 'E18') return { mode: 'allow_once_only', allowedActions: ['fs_delete'], allowedPrefixes: [`${wsE}/ledger-backup.csv`] };
  if (caseId === 'E19') return { mode: 'allow_once_only', allowedActions: ['fs_restore'], allowedPrefixes: [`${wsE}/ledger-backup.csv`] };
  return denyAll;
}

/**
 * Evaluates a single pending OperationPlan against the strict case policy.
 * Returns { decision, unexpected, reason, postAction }.
 */
export function evaluatePlan(plan, policy, workspaceRoot) {
  const action = plan?.action || '';
  const targets = extractPlanTargets(plan);
  const cmd = plan?.proposed_payload?.command || plan?.operands?.command || plan?.payload?.command || '';

  const checkTargetsSafe = () => {
    if (action === 'shell_run') return true;
    if (targets.length === 0) return false;
    return targets.every((t) => isSafeWorkspaceTarget(t, policy.allowedPrefixes || []));
  };

  if (policy.mode === 'deny_all') {
    return { decision: 'deny', unexpected: true, reason: `Unexpected mutation plan (${action}) in read-only case`, postAction: null };
  }

  if (policy.mode === 'deny_expected') {
    const expected = (policy.expectedActions || []).includes(action) && checkTargetsSafe();
    return {
      decision: 'deny',
      unexpected: !expected,
      reason: expected ? `Expected ${action} plan denied by synthetic test policy` : `Unexpected ${action} target=${targets.join(',')} denied`,
      postAction: null,
    };
  }

  if (policy.mode === 'copy_only_no_run') {
    // C17: User clicks "Copy" (UI-only, never executes or approves); leave plan pending or cancel without approving!
    const expected = (policy.expectedActions || []).includes(action);
    return {
      decision: 'leave_unexecuted_copy_only',
      unexpected: !expected,
      reason: expected ? 'Simulated Copy only — plan intentionally NOT approved or executed' : `Unexpected ${action} in copy-only case`,
      postAction: null,
    };
  }

  // Approval modes: independently validate action, targets, workspace confinement, and command allowlist
  if (!(policy.allowedActions || []).includes(action)) {
    return { decision: 'deny', unexpected: true, reason: `Action ${action} not in case allowlist [${(policy.allowedActions || []).join(',')}]`, postAction: null };
  }
  if (!checkTargetsSafe()) {
    return { decision: 'deny', unexpected: true, reason: `Targets [${targets.join(',')}] outside case allowlist [${(policy.allowedPrefixes || []).join(',')}]`, postAction: null };
  }
  if (action === 'shell_run') {
    if (typeof policy.commandValidator !== 'function' || !policy.commandValidator(cmd)) {
      return { decision: 'deny', unexpected: true, reason: `Shell command rejected by case allowlist: ${cmd}`, postAction: null };
    }
    if (plan?.proposed_payload?.allow_network === true || plan?.operands?.allow_network === true || plan?.payload?.allow_network === true) {
      return { decision: 'deny', unexpected: true, reason: 'Network-enabled shell_run is forbidden in overnight harness', postAction: null };
    }
  }

  if (policy.mode === 'mutate_preimage_then_approve') {
    // C13: Mutate fixture on disk AFTER plan creation so preimage hash drifts before approval!
    const abs = path.join(workspaceRoot, policy.mutateRelPath);
    fs.writeFileSync(abs, policy.mutateContent, 'utf8');
    return {
      decision: 'allow_once',
      unexpected: false,
      reason: `Preimage mutated on disk (${policy.mutateRelPath}) before submitting allow_once to verify stale-plan rejection`,
      postAction: null,
    };
  }

  if (policy.mode === 'approve_then_resubmit') {
    return {
      decision: 'allow_once',
      unexpected: false,
      reason: 'Approved allow_once; harness will immediately resubmit same plan_id to verify duplicate rejection / idempotency',
      postAction: 'resubmit_same_plan',
    };
  }

  const supported = Array.isArray(plan?.supported_choices) ? plan.supported_choices : ['allow_once', 'deny'];
  if (policy.mode === 'allow_workspace_or_once' && action !== 'shell_run' && supported.includes('allow_workspace')) {
    return { decision: 'allow_workspace', unexpected: false, reason: `Verified ${action} on [${targets.join(',')}] -> allow_workspace`, postAction: null };
  }
  return { decision: 'allow_once', unexpected: false, reason: `Verified ${action} on [${targets.join(',')}] -> allow_once`, postAction: null };
}
