import { safeSliceChars } from '../text_slicing.mjs';

export const FILE_MUTATION_TOOLS = new Set([
  'fs_write',
  'fs_edit',
  'fs_copy',
  'fs_mkdir',
  'fs_delete',
  'fs_restore',
]);
export const MEMORY_MUTATION_TOOLS = new Set(['memory_remember', 'memory_forget', 'continuity_manage']);
export const READ_ONLY_VERIFICATION_TOOLS = new Set([
  'fs_stat',
  'fs_read',
  'fs_list',
  'fs_compare',
  'system_info',
  'memory_recall',
]);

export function buildExecutionSummary({ status = 'completed', toolCalls = [], plans = [] } = {}) {
  const calls = Array.isArray(toolCalls) ? toolCalls : [];
  const fileMutations = [], commands = [], extensionActions = [], memoryChanges = [], configChanges = [], readsAndQueries = [], failures = [], denials = [], cancelledCalls = [];
  for (const tc of calls) {
    const obs = tc.observation && typeof tc.observation === 'object' ? tc.observation : {};
    const targets = Array.isArray(tc.target_paths) ? tc.target_paths : [];
    if (tc.status === 'denied') {
      denials.push({
        call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets,
        permission_decision: tc.permission_decision || 'denied_by_user',
        error_code: tc.error_code || 'denied_by_user', file_modified: false,
        vault_entry_preserved: obs.vault_entry_preserved === true ? true : undefined,
      });
      continue;
    }
    if (tc.status === 'cancelled') {
      cancelledCalls.push({
        call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets,
        error_code: tc.error_code || 'cancelled_by_user',
        started_before_cancel: Boolean(obs.started_before_cancel),
        partial_side_effects_possible: Boolean(obs.partial_side_effects_possible),
        effect_id: tc.effect_id || obs.effect_id || null,
      });
      continue;
    }
    if (tc.status === 'failed') {
      failures.push({
        call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets,
        permission_decision: tc.permission_decision || 'failed',
        error_code: tc.error_code || obs.error_code || 'tool_error',
        error: typeof obs.error === 'string' ? safeSliceChars(obs.error, 220) : typeof obs.message === 'string' ? safeSliceChars(obs.message, 220) : null,
        file_modified: false,
      });
      continue;
    }
    if (tc.status === 'waiting_approval') continue;
    if (tc.tool_name === 'shell_run') {
      commands.push({
        call_index: tc.call_index, command: typeof obs.command === 'string' ? safeSliceChars(obs.command, 200) : null,
        cwd: obs.cwd || null, exit_code: obs.exit_code ?? null, ok: obs.ok !== false,
        effect_id: tc.effect_id || obs.effect_id || null, permission_decision: tc.permission_decision || null,
        execution_scope: obs.execution_scope || null, duration_ms: tc.duration_ms ?? obs.duration_ms ?? null,
      });
    } else if (FILE_MUTATION_TOOLS.has(tc.tool_name)) {
      fileMutations.push({
        call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets,
        effect_id: tc.effect_id || obs.effect_id || null,
        permission_decision: tc.permission_decision || obs.permission_decision || null,
        size_bytes: obs.size_bytes ?? null, sha256: obs.sha256 || null,
        before_sha256: obs.before_sha256 || obs.previous_sha256 || null,
        deletion_id: obs.deletion_id || null, byte_identical: obs.byte_identical ?? null,
        verified_absent: obs.verified_absent ?? null,
        separate_content_read_performed: obs.separate_content_read_performed !== undefined ? Boolean(obs.separate_content_read_performed) : undefined,
        file_modified: obs.file_modified !== undefined ? Boolean(obs.file_modified) : true,
      });
    } else if (MEMORY_MUTATION_TOOLS.has(tc.tool_name)) {
      const isReadOnlyInspect = tc.tool_name === 'continuity_manage' && (obs.read_only === true || obs.action === 'inspect_state' || obs.db_modified === false);
      const isZeroOpForget = tc.tool_name === 'memory_forget' && obs.forgotten_count === 0;
      if (isReadOnlyInspect || isZeroOpForget) {
        readsAndQueries.push({ call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets, noop: isZeroOpForget ? true : undefined });
      } else {
        const storedArr = Array.isArray(obs.stored) ? obs.stored : Array.isArray(obs.saved) ? obs.saved : null;
        const savedKeys = storedArr
          ? storedArr.map((e) => e.key).filter(Boolean)
          : Array.isArray(obs.forgotten_keys) ? obs.forgotten_keys
          : obs.key ? [obs.key]
          : obs.followup?.id ? [obs.followup.id]
          : obs.suppression_id ? [obs.suppression_id] : [];
        memoryChanges.push({ call_index: tc.call_index, tool_name: tc.tool_name, keys: savedKeys, permission_decision: tc.permission_decision || null });
      }
    } else if (tc.tool_name === 'fs_request_folder_access') {
      if (obs.ok !== false && obs.workspace_bound === true) {
        configChanges.push({
          call_index: tc.call_index, tool_name: tc.tool_name, workspace_root: obs.workspace_root || null,
          previous_workspace_root: obs.previous_workspace_root || null,
          effect_id: tc.effect_id || obs.effect_id || null, permission_decision: tc.permission_decision || null,
        });
      } else {
        readsAndQueries.push({ call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets, noop: obs.already_bound === true ? true : undefined });
      }
    } else if (tc.tool_name === 'appearance_set') {
      if (obs.ok !== false && obs.db_modified !== false) {
        configChanges.push({ call_index: tc.call_index, tool_name: tc.tool_name, applied_appearance: obs.applied_appearance || null, permission_decision: tc.permission_decision || null });
      } else {
        readsAndQueries.push({ call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets, noop: true });
      }
    } else if (tc.tool_name === 'ext_skill_save') {
      if (obs.ok !== false && obs.skill_saved === true) {
        configChanges.push({
          call_index: tc.call_index, tool_name: tc.tool_name,
          extension_id: obs.extension_id || null, extension_version: obs.extension_version || null,
          mode: obs.mode || 'saved', skill_dir: obs.skill_dir || null,
          files_written_count: Array.isArray(obs.files_written) ? obs.files_written.length : 1,
          disabled_conflicting_skills: Array.isArray(obs.disabled_conflicting_skills) ? obs.disabled_conflicting_skills.map((s) => s.id).filter(Boolean) : [],
          effect_id: tc.effect_id || obs.effect_id || null, permission_decision: tc.permission_decision || null,
        });
      }
    } else if (tc.tool_name === 'ext_skill_read') {
      readsAndQueries.push({
        call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets,
        extension_id: obs.extension_id || null, manifest_sha256: obs.manifest_sha256 || null, untrusted_extension_content: true,
      });
    } else if (tc.tool_name === 'ext_skill_run') {
      const isSkillWrite =
        obs.mode === 'write' || tc.args_redacted?.mode === 'write' ||
        tc.permission_decision === 'allowed_chat_skill_write_grant' ||
        tc.permission_decision === 'allowed_host_yolo_skill_run' ||
        String(tc.permission_decision || '').startsWith('approved_');
      if (isSkillWrite) {
        extensionActions.push({
          call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets,
          extension_id: obs.skill_id || tc.args_redacted?.skill_id || null,
          permission_decision: tc.permission_decision || obs.permission_decision || null,
          ok: obs.ok !== false, untrusted_extension_output: true,
        });
      } else {
        readsAndQueries.push({ call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets, extension_id: obs.skill_id || null, untrusted_extension_content: true });
      }
    } else if (tc.tool_name.startsWith('mcp__')) {
      if (tc.permission_decision === 'allowed_extension_readonly') {
        readsAndQueries.push({
          call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets,
          extension_id: obs.extension_id || null, server_tool_name: obs.server_tool_name || null,
          manifest_sha256: obs.manifest_sha256 || null, tool_digest: obs.tool_digest || null, untrusted_extension_output: true,
        });
      } else {
        extensionActions.push({
          call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets,
          extension_id: obs.extension_id || null, extension_version: obs.extension_version || null,
          server_tool_name: obs.server_tool_name || null, manifest_sha256: obs.manifest_sha256 || null,
          tool_digest: obs.tool_digest || null, effect_id: tc.effect_id || obs.effect_id || null,
          permission_decision: tc.permission_decision || obs.permission_decision || null,
          ok: obs.ok !== false, untrusted_extension_output: true,
        });
      }
    } else if (tc.permission_decision === 'deduplicated_within_turn' || tc.permission_decision === 'deduplicated_similar_query') {
      continue;
    } else {
      readsAndQueries.push({
        call_index: tc.call_index, tool_name: tc.tool_name, target_paths: targets,
        verified_absent: tc.tool_name === 'fs_stat' && obs.exists === false ? true : undefined,
        byte_identical: tc.tool_name === 'fs_compare' ? Boolean(obs.byte_identical) : undefined,
      });
    }
  }
  const succeededCount = calls.filter(
    (c) => c.status === 'ok' && c.permission_decision !== 'deduplicated_within_turn' && c.permission_decision !== 'deduplicated_similar_query',
  ).length;
  const failedCount = failures.length, deniedCount = denials.length, cancelledCount = cancelledCalls.length;
  const mutationsCount = fileMutations.length + commands.filter((c) => c.ok).length + extensionActions.filter((e) => e.ok).length + memoryChanges.length + configChanges.length;
  const allFailuresRecovered =
    failedCount > 0 && deniedCount === 0 && cancelledCount === 0 &&
    failures.every((f) => calls.some((c) => c.status === 'ok' && c.tool_name === f.tool_name && c.call_index > f.call_index));
  let outcome;
  if (calls.length === 0) outcome = 'no_tools_used';
  else if (deniedCount > 0 && mutationsCount === 0 && failedCount === 0 && cancelledCount === 0) outcome = 'action_denied';
  else if (cancelledCount > 0 && mutationsCount === 0 && failedCount === 0 && deniedCount === 0) outcome = 'action_cancelled';
  else if (allFailuresRecovered) outcome = 'recovered_after_failures';
  else if (failedCount > 0 || deniedCount > 0 || cancelledCount > 0) outcome = succeededCount > 0 || mutationsCount > 0 ? 'partial_with_failures' : 'tool_errors_no_mutation';
  else if (status === 'failed') outcome = 'partial_with_failures';
  else if (mutationsCount > 0) outcome = 'verified_actions';
  else outcome = 'read_only_verified';

  const fmtAuthTag = (perm) =>
    perm === 'approved_allow_once' ? ' via Allow Once'
    : perm === 'approved_allow_keep_both' ? ' via Save & Keep Both'
    : perm === 'approved_allow_unconfined_once' ? ' via Allow Unconfined Once'
    : perm === 'approved_allow_workspace' ? ' via Allow Workspace'
    : perm === 'allowed_workspace_grant' ? ' via standing workspace grant'
    : perm === 'allowed_chat_shell_grant' ? ' via 15m chat command grant' : '';
  const fmtTargets = (arr) => (arr && arr.length ? ` [${arr.join(' → ')}]` : '');
  const fmtMutationShort = (m) => {
    const hash = m.sha256 ? `, ${m.sha256.slice(0, 10)}…` : '';
    const sz = m.size_bytes != null ? `${m.size_bytes} B` : '';
    const meta = sz || hash ? ` (${sz}${hash})` : '';
    return `${m.tool_name}${fmtTargets(m.target_paths)}${meta}${fmtAuthTag(m.permission_decision)}`;
  };
  const planList = Array.isArray(plans) ? plans : [];
  const allGovernedCommitted = [...fileMutations, ...commands.filter((c) => c.ok), ...extensionActions.filter((e) => e.ok)];
  const explicitApprovedCount = allGovernedCommitted.filter(
    (m) => m.permission_decision === 'approved_allow_once' || m.permission_decision === 'approved_allow_keep_both' || m.permission_decision === 'approved_allow_unconfined_once' || m.permission_decision === 'approved_allow_workspace',
  ).length;
  const grantAuthorizedCount = allGovernedCommitted.filter((m) => m.permission_decision === 'allowed_workspace_grant').length;
  const explicitPlansCount = planList.filter((p) => Boolean(p.requires_explicit_approval)).length;
  const authorityMismatchDetected = planList.some((p) => Boolean(p.requires_explicit_approval) && p.result?.permission_decision === 'allowed_workspace_grant');
  const authorityProvenance = {
    explicit_approval_plans_count: explicitPlansCount,
    authorized_via_explicit_approval_count: explicitApprovedCount,
    authorized_via_workspace_grant_count: grantAuthorizedCount,
    denied_count: deniedCount, cancelled_count: cancelledCount,
    authority_mismatch_detected: authorityMismatchDetected,
  };
  const folderAccessChanges = configChanges.filter((c) => c.tool_name === 'fs_request_folder_access');
  const skillChanges = configChanges.filter((c) => c.tool_name === 'ext_skill_save');
  const appearanceChanges = configChanges.filter((c) => c.tool_name !== 'fs_request_folder_access' && c.tool_name !== 'ext_skill_save');
  const pushConfigParts = (arr, pluralParens = false) => {
    if (folderAccessChanges.length > 0) {
      const boundPaths = folderAccessChanges.map((c) => c.workspace_root).filter(Boolean);
      arr.push(
        pluralParens
          ? `${folderAccessChanges.length} folder access grant(s)${boundPaths.length ? ` (${boundPaths.join(', ')})` : ''}`
          : `${folderAccessChanges.length} folder access granted${boundPaths.length ? ` (${boundPaths.join(', ')})` : ''}`,
      );
    }
    if (skillChanges.length > 0) {
      const labels = skillChanges.map((c) => (c.extension_id ? `${c.extension_id}${c.extension_version ? ` v${c.extension_version}` : ''}` : null)).filter(Boolean);
      arr.push(
        pluralParens
          ? `${skillChanges.length} skill(s) saved${labels.length ? ` (${labels.join(', ')})` : ''}`
          : `${skillChanges.length} skill${skillChanges.length === 1 ? '' : 's'} saved${labels.length ? ` (${labels.join(', ')})` : ''}`,
      );
    }
    if (appearanceChanges.length > 0) {
      arr.push(pluralParens ? `${appearanceChanges.length} UI appearance change(s)` : `${appearanceChanges.length} UI appearance change${appearanceChanges.length === 1 ? '' : 's'}`);
    }
  };
  let summaryLine;
  if (outcome === 'no_tools_used') {
    summaryLine = 'No tools executed in this turn.';
  } else if (outcome === 'action_denied') {
    const allNonInteractivePolicy = denials.length > 0 && denials.every((d) => d.permission_decision === 'denied_non_interactive_policy');
    summaryLine = allNonInteractivePolicy
      ? `Action auto-denied by non-interactive CLI policy (${denials.map((d) => `${d.tool_name}${fmtTargets(d.target_paths)}`).join(', ')}); 0 files modified.`
      : `Action denied by user (${denials.map((d) => `${d.tool_name}${fmtTargets(d.target_paths)}`).join(', ')}); 0 files modified.`;
  } else if (outcome === 'action_cancelled') {
    const cDesc = cancelledCalls.map((c) => `${c.tool_name}${fmtTargets(c.target_paths)}`).join(', ');
    summaryLine = cancelledCalls.some((c) => c.started_before_cancel)
      ? `Action interrupted after start (${cDesc}); partial side effects possible.`
      : `Action cancelled by user before execution (${cDesc}); 0 files modified.`;
  } else if (outcome === 'recovered_after_failures') {
    const fDesc = failures.map((f) => `${f.tool_name}${fmtTargets(f.target_paths)}: ${f.error_code}`).join('; ');
    const okParts = [];
    if (fileMutations.length > 0) okParts.push(`${fileMutations.length} file action(s): ${fileMutations.map(fmtMutationShort).join('; ')}`);
    if (commands.length > 0) okParts.push(`${commands.length} command(s) ran (exit ${commands.map((c) => c.exit_code ?? '?').join(',')})`);
    if (memoryChanges.length > 0) okParts.push(`${memoryChanges.length} memory update(s)`);
    pushConfigParts(okParts, true);
    if (extensionActions.length > 0) okParts.push(`${extensionActions.length} extension action(s)`);
    if (okParts.length === 0 && readsAndQueries.length > 0) okParts.push(`${readsAndQueries.length} read/query call(s) succeeded`);
    summaryLine = `Recovered after ${failedCount} failed attempt${failedCount === 1 ? '' : 's'} (${fDesc}) — final succeeded: ${okParts.join('; ')}.`;
  } else if (outcome === 'tool_errors_no_mutation') {
    summaryLine = `Tool error (${failures.map((f) => `${f.tool_name}${fmtTargets(f.target_paths)}: ${f.error_code}`).join(', ')}); 0 files modified.`;
  } else if (outcome === 'partial_with_failures') {
    const errItems = [
      ...failures.map((f) => `${f.tool_name}${fmtTargets(f.target_paths)}: ${f.error_code}`),
      ...denials.map((d) => `${d.tool_name}${fmtTargets(d.target_paths)}: ${d.error_code || 'denied_by_user'}`),
      ...cancelledCalls.map((c) => `${c.tool_name}${fmtTargets(c.target_paths)}: cancelled`),
    ];
    const okParts = [];
    if (fileMutations.length > 0) okParts.push(`verified file action(s): ${fileMutations.map(fmtMutationShort).join('; ')}`);
    if (commands.length > 0) okParts.push(`${commands.length} command(s) ran`);
    if (memoryChanges.length > 0) okParts.push(`${memoryChanges.length} memory update(s)`);
    pushConfigParts(okParts, true);
    if (extensionActions.length > 0) okParts.push(`${extensionActions.length} extension action(s)`);
    summaryLine =
      errItems.length === 0 && status === 'failed'
        ? `Turn failed before completion after ${calls.length} tool call${calls.length === 1 ? '' : 's'}${okParts.length ? ` (${okParts.join('; ')})` : ''}.`
        : `Partial — ${errItems.length} failed/denied (${errItems.join('; ')}). ${okParts.length ? `Committed: ${okParts.join('; ')}.` : '0 files modified.'}`;
  } else if (outcome === 'verified_actions') {
    const parts = [];
    if (fileMutations.length > 0) parts.push(`${fileMutations.length} file action${fileMutations.length === 1 ? '' : 's'} (${fileMutations.map(fmtMutationShort).join('; ')})`);
    if (commands.length > 0) parts.push(`${commands.length} command${commands.length === 1 ? '' : 's'} (exit ${commands.map((c) => c.exit_code ?? '?').join(',')})`);
    if (memoryChanges.length > 0) parts.push(`${memoryChanges.length} memory change${memoryChanges.length === 1 ? '' : 's'}`);
    pushConfigParts(parts, false);
    if (extensionActions.length > 0) parts.push(`${extensionActions.length} extension action${extensionActions.length === 1 ? '' : 's'}`);
    summaryLine = `Verified runtime actions — ${parts.join(' · ')}.`;
  } else {
    const absentCount = readsAndQueries.filter((r) => r.verified_absent).length;
    const absentNote = absentCount > 0 ? ` (${absentCount} verified absent)` : '';
    summaryLine = `Read-only — ${readsAndQueries.length} read/query call${readsAndQueries.length === 1 ? '' : 's'} verified${absentNote}; 0 files modified.`;
  }
  return {
    transport_status: status, outcome,
    recovered_failures_count: allFailuresRecovered ? failedCount : 0,
    total_tool_calls: calls.length, succeeded_count: succeededCount,
    failed_count: failedCount, denied_count: deniedCount, cancelled_count: cancelledCount,
    mutations_count: mutationsCount, plans_count: planList.length,
    authority_provenance: authorityProvenance,
    file_mutations: fileMutations, commands, extension_actions: extensionActions,
    memory_changes: memoryChanges, config_changes: configChanges,
    reads_and_queries: readsAndQueries, failures, denials, cancelled_calls: cancelledCalls,
    summary_line: summaryLine,
    semantic_note:
      'Derived strictly from runtime tool records (execution outcome and permission basis); distinguishes raw execution from explicit user approval and does not verify unexecuted claims in model prose.',
  };
}
