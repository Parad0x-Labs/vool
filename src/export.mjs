/**
 * Structured chronological Markdown / plain-text export for active chats ("Copy All").
 * Built strictly from persisted SQLite records (turns, provider_calls, tool_calls,
 * operation_plans, attachments) + build provenance — never from collapsed DOM text.
 *
 * Redaction invariants:
 * - Passes full output through SecretStore.redactText() + generic credential scrubbers.
 * - NEVER includes provider API keys, Authorization headers, hidden system prompts,
 *   unrelated chats, or unsent composer drafts.
 * - Preserves full safe IDs (chat_id, turn_id, plan_id, effect_id, deletion_id) and
 *   full 64-hex SHA-256 hashes.
 */

function redactExtraCredentials(text) {
  let out = String(text || '');
  out = out.replace(/(authorization\s*:\s*)(?:bearer\s+)?[^\s\r\n"']+/gi, '$1[REDACTED_SECRET]');
  out = out.replace(/(x-api-key\s*:\s*)[^\s\r\n"']+/gi, '$1[REDACTED_SECRET]');
  out = out.replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{10,}/gi, 'Bearer [REDACTED_SECRET]');
  out = out.replace(/\bsk-or-v1-[A-Za-z0-9_\-]{10,}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\bsk-[A-Za-z0-9_\-]{16,}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\bvool_c[ps]_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\bVOOL-GIFT-[A-Za-z0-9-]{6,}\b/gi, '[REDACTED_SECRET]');
  out = out.replace(/\bghp_[A-Za-z0-9]{20,}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_SECRET]');
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  return out;
}

function fmtMs(v) {
  return typeof v === 'number' && Number.isFinite(v) ? `${v}ms` : 'unavailable';
}

function fmtCompactValue(val, maxLen = 280) {
  if (val === null || val === undefined) return String(val);
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (typeof val === 'string') {
    const clean = val.replace(/\r?\n/g, '\\n');
    return clean.length > maxLen ? `${clean.slice(0, maxLen)}… (${val.length} chars)` : clean;
  }
  const s = JSON.stringify(val);
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function formatArgsReadable(args) {
  if (!args || typeof args !== 'object') return '(none)';
  const entries = Object.entries(args);
  if (entries.length === 0) return '(none)';
  return entries
    .map(([k, v]) => {
      // Never truncate opaque IDs, paths, URLs, or hashes!
      const preserveFull =
        /^(path|source|destination|path_a|path_b|url|deletion_id|effect_id|plan_id|expected_sha256|sha256|key|cwd|command|query)$/i.test(
          k,
        );
      return `${k}=${fmtCompactValue(v, preserveFull ? 2000 : 240)}`;
    })
    .join(', ');
}

function formatObservationLines(tc) {
  const obs = tc.observation && typeof tc.observation === 'object' ? tc.observation : null;
  if (!obs) return [];
  const lines = [];
  const kv = [];

  if (obs.ok !== undefined) kv.push(`ok=${Boolean(obs.ok)}`);
  if (obs.error_code) kv.push(`error_code=${obs.error_code}`);
  if (obs.denied_by_user) kv.push('denied_by_user=true');
  if (obs.file_modified !== undefined) kv.push(`file_modified=${Boolean(obs.file_modified)}`);
  if (obs.vault_entry_preserved !== undefined) kv.push(`vault_entry_preserved=${Boolean(obs.vault_entry_preserved)}`);
  if (obs.permanently_deleted !== undefined) kv.push(`permanently_deleted=${Boolean(obs.permanently_deleted)}`);
  if (obs.relative_path) kv.push(`path=${obs.relative_path}`);
  if (obs.source_relative_path) kv.push(`source=${obs.source_relative_path}`);
  if (obs.destination_relative_path) kv.push(`dest=${obs.destination_relative_path}`);
  if (obs.exists !== undefined) kv.push(`exists=${Boolean(obs.exists)}`);
  if (obs.verified_absent !== undefined) kv.push(`verified_absent=${Boolean(obs.verified_absent)}`);
  if (obs.verified_absent_from_workspace !== undefined) {
    kv.push(`verified_absent_from_workspace=${Boolean(obs.verified_absent_from_workspace)}`);
  }
  if (obs.vault_not_checked !== undefined) kv.push(`vault_not_checked=${Boolean(obs.vault_not_checked)}`);
  if (obs.size_bytes != null) kv.push(`size_bytes=${obs.size_bytes}`);
  if (obs.sha256) kv.push(`sha256=${obs.sha256}`);
  if (obs.before_sha256 || obs.previous_sha256) kv.push(`before_sha256=${obs.before_sha256 || obs.previous_sha256}`);
  if (obs.deletion_id) kv.push(`deletion_id=${obs.deletion_id}`);
  if (obs.effect_id) kv.push(`effect_id=${obs.effect_id}`);
  if (obs.byte_identical !== undefined) kv.push(`byte_identical=${Boolean(obs.byte_identical)}`);
  if (obs.separate_content_read_performed !== undefined) {
    kv.push(`separate_content_read_performed=${Boolean(obs.separate_content_read_performed)}`);
  }
  if (obs.restored_at) kv.push(`restored_at=${obs.restored_at}`);
  if (obs.deleted_at) kv.push(`deleted_at=${obs.deleted_at}`);
  if (obs.ends_with_newline !== undefined) kv.push(`ends_with_newline=${Boolean(obs.ends_with_newline)}`);

  if (tc.tool_name === 'shell_run') {
    if (obs.exit_code != null) kv.push(`exit_code=${obs.exit_code}`);
    if (obs.execution_scope) kv.push(`scope=${obs.execution_scope}`);
    if (obs.timed_out) kv.push('timed_out=true');
    if (obs.cancelled) kv.push('cancelled=true');
  }

  if (tc.tool_name === 'memory_remember') {
    const stored = Array.isArray(obs.stored) ? obs.stored : Array.isArray(obs.saved) ? obs.saved : [];
    if (stored.length > 0) {
      kv.push(`stored=[${stored.map((e) => `${e.key}=${JSON.stringify(e.value)}`).join('; ')}]`);
    }
    if (Array.isArray(obs.errors) && obs.errors.length > 0) {
      kv.push(`errors=[${obs.errors.map((e) => `${e.key || e.index}:${e.code}`).join('; ')}]`);
    }
  } else if (tc.tool_name === 'memory_recall' && Array.isArray(obs.entries)) {
    kv.push(`recalled_keys=[${obs.entries.map((e) => `${e.key}=${JSON.stringify(e.value)}`).join('; ')}]`);
  } else if (tc.tool_name === 'memory_forget') {
    if (obs.forgotten_count != null) kv.push(`forgotten_count=${obs.forgotten_count}`);
  }

  if (tc.tool_name === 'fs_compare' && obs.file_a && obs.file_b) {
    kv.push(`file_a=${obs.file_a.relative_path} (${obs.file_a.size_bytes} B, sha256=${obs.file_a.sha256})`);
    kv.push(`file_b=${obs.file_b.relative_path} (${obs.file_b.size_bytes} B, sha256=${obs.file_b.sha256})`);
  }

  if (tc.tool_name === 'system_info') {
    if (obs.time?.local_iso) kv.push(`local_time=${obs.time.local_iso} (${obs.time.timezone || '?'})`);
    if (obs.hardware?.total_ram_gib != null) {
      const availStr =
        typeof obs.hardware.estimated_available_ram_gib === 'number' && Number.isFinite(obs.hardware.estimated_available_ram_gib)
          ? `~${obs.hardware.estimated_available_ram_gib} GiB avail`
          : 'avail unavailable';
      kv.push(
        `ram=${obs.hardware.total_ram_gib} GiB total, ${availStr}, pressure=${obs.hardware.memory_pressure?.level ?? 'unknown'}`,
      );
    }
  }

  if (tc.tool_name === 'web_fetch') {
    if (obs.status != null) kv.push(`http_status=${obs.status}`);
    if (obs.usable_content !== undefined) kv.push(`usable_content=${Boolean(obs.usable_content)}`);
    if (obs.content_quality) kv.push(`content_quality=${obs.content_quality}`);
    if (obs.source_url) kv.push(`source_url=${obs.source_url}`);
    if (obs.title) kv.push(`title=${JSON.stringify(obs.title)}`);
    if (obs.match_mode) kv.push(`match_mode=${obs.match_mode}`);
    if (obs.matched_section) kv.push(`matched_section=${JSON.stringify(obs.matched_section)}`);
    if (obs.matched_anchor) kv.push(`matched_anchor=${obs.matched_anchor}`);
    if (obs.toc_skipped) kv.push('toc_skipped=true');
    if (obs.cache_hit) kv.push('cache_hit=true');
    if (obs.published_at) kv.push(`published_at=${obs.published_at}`);
    if (obs.retrieved_at) kv.push(`retrieved_at=${obs.retrieved_at}`);
    if (obs.text_chars != null) kv.push(`text_chars=${obs.text_chars}`);
    if (obs.total_extracted_chars != null) kv.push(`total_extracted_chars=${obs.total_extracted_chars}`);
    if (Array.isArray(obs.links)) kv.push(`links_observed=${obs.links.length}`);
  }

  if (tc.tool_name === 'attachment_read') {
    if (obs.attachment_id) kv.push(`attachment_id=${obs.attachment_id}`);
    if (obs.filename) kv.push(`filename=${JSON.stringify(obs.filename)}`);
    if (obs.kind) kv.push(`kind=${obs.kind}`);
    if (obs.page != null) kv.push(`page=${obs.page}/${obs.page_count ?? '?'}`);
    if (obs.start_line != null && obs.end_line != null) kv.push(`lines=${obs.start_line}-${obs.end_line}/${obs.total_lines ?? '?'}`);
    if (obs.total_matches != null) kv.push(`matches=${obs.total_matches}`);
  }

  if (tc.tool_name === 'web_search') {
    if (obs.adapter) kv.push(`adapter=${obs.adapter}`);
    if (obs.retrieved_at) kv.push(`retrieved_at=${obs.retrieved_at}`);
    kv.push(`results=${Array.isArray(obs.results) ? obs.results.length : 0}`);
  }

  if (tc.tool_name === 'ext_skill_save') {
    for (const [k, v] of [['extension_id', obs.extension_id], ['version', obs.extension_version], ['mode', obs.mode], ['manifest_sha256', obs.manifest_sha256]]) if (v) kv.push(`${k}=${v}`);
    if (Array.isArray(obs.files_written) && obs.files_written.length) {
      kv.push(`files_written=[${obs.files_written.map((f) => (typeof f === 'string' ? f : f?.path || '')).filter(Boolean).join(', ')}]`);
    }
  }
  if (tc.tool_name === 'ext_skill_run') {
    for (const [k, v] of [['skill_id', obs.skill_id], ['skill_version', obs.skill_version], ['entrypoint', obs.entrypoint], ['mode', obs.mode], ['execution_scope', obs.execution_scope], ['script_sha256', obs.script_sha256]]) if (v) kv.push(`${k}=${v}`);
    if (obs.exit_code != null) kv.push(`exit_code=${obs.exit_code}`);
    if (obs.hash_verified !== undefined) kv.push(`hash_verified=${Boolean(obs.hash_verified)}`);
  }

  if (tc.tool_name === 'ext_skill_read') {
    if (obs.extension_id) kv.push(`extension_id=${obs.extension_id}`);
    if (obs.extension_version) kv.push(`version=${obs.extension_version}`);
    if (obs.manifest_sha256) kv.push(`manifest_sha256=${obs.manifest_sha256}`);
    if (obs.content_sha256) kv.push(`content_sha256=${obs.content_sha256}`);
    if (obs.truncated) kv.push(`truncated=true (${obs.returned_chars ?? '?'}/${obs.total_chars ?? '?'} chars)`);
    kv.push('untrusted_extension_content=true');
  }

  if (typeof tc.tool_name === 'string' && tc.tool_name.startsWith('mcp__')) {
    if (obs.extension_id) kv.push(`extension_id=${obs.extension_id}`);
    if (obs.extension_version) kv.push(`version=${obs.extension_version}`);
    if (obs.server_tool_name) kv.push(`server_tool=${obs.server_tool_name}`);
    if (obs.manifest_sha256) kv.push(`manifest_sha256=${obs.manifest_sha256}`);
    if (obs.tool_digest) kv.push(`tool_digest=${obs.tool_digest}`);
    if (obs.extension_executed !== undefined) kv.push(`extension_executed=${Boolean(obs.extension_executed)}`);
    if (obs.exit_code != null) kv.push(`exit_code=${obs.exit_code}`);
    if (obs.signal) kv.push(`signal=${obs.signal}`);
    if (obs.untrusted_extension_output) kv.push('untrusted_extension_output=true');
  }

  if (kv.length > 0) {
    lines.push(`    - Result: ${kv.join(' | ')}`);
  }

  if (typeof obs.error === 'string' && obs.error.trim()) {
    lines.push(`    - Error: ${obs.error.trim()}`);
  } else if (typeof obs.message === 'string' && obs.message.trim() && !obs.ok) {
    lines.push(`    - Message: ${obs.message.trim()}`);
  }

  if (tc.tool_name === 'web_fetch' && obs.ok) {
    const rawExcerpt =
      typeof obs.source_excerpt === 'string' && obs.source_excerpt.trim()
        ? obs.source_excerpt.trim()
        : typeof obs.text === 'string' && obs.text.trim()
          ? obs.text.replace(/\s+/g, ' ').trim().slice(0, 420) + (obs.text.length > 420 ? '…' : '')
          : '';
    if (rawExcerpt) {
      lines.push(`    - Source excerpt: ${JSON.stringify(rawExcerpt)}`);
    }
    if (Array.isArray(obs.links) && obs.links.length > 0) {
      lines.push('    - Observed page links (sample):');
      for (const l of obs.links.slice(0, 6)) {
        lines.push(`      - ${l.text || '(link)'}: ${l.url}`);
      }
    }
  }

  if (tc.tool_name === 'web_search' && Array.isArray(obs.results) && obs.results.length > 0) {
    lines.push('    - Search results:');
    for (const r of obs.results) {
      const datePart = r.published_at ? ` [${r.published_at}]` : '';
      const srcPart = r.source ? ` (${r.source})` : '';
      lines.push(`      - ${r.title || '(untitled)'}${datePart}${srcPart}: ${r.url}`);
    }
  }

  if (tc.tool_name === 'shell_run' || tc.tool_name === 'ext_skill_run') {
    const stderrCap = tc.tool_name === 'ext_skill_run' ? 3000 : 1500;
    if (typeof obs.stdout === 'string' && obs.stdout.length > 0) {
      const clip = obs.stdout.length > 3000 ? `${obs.stdout.slice(0, 3000)}\n…[stdout truncated at 3000 chars]` : obs.stdout;
      lines.push('    - stdout:', '      ```text', ...clip.split('\n').map((l) => `      ${l}`), '      ```');
    }
    if (typeof obs.stderr === 'string' && obs.stderr.length > 0) {
      const clip = obs.stderr.length > stderrCap ? `${obs.stderr.slice(0, stderrCap)}\n…[stderr truncated at ${stderrCap} chars]` : obs.stderr;
      lines.push('    - stderr:', '      ```text', ...clip.split('\n').map((l) => `      ${l}`), '      ```');
    }
  }

  if (typeof tc.tool_name === 'string' && tc.tool_name.startsWith('mcp__')) {
    if (typeof obs.content_text === 'string' && obs.content_text.length > 0) {
      const clip =
        obs.content_text.length > 1500
          ? `${obs.content_text.slice(0, 1500)}\n…[extension output truncated at 1500 chars]`
          : obs.content_text;
      lines.push('    - Extension output (untrusted data):');
      lines.push('      ```text');
      for (const l of clip.split('\n')) lines.push(`      ${l}`);
      lines.push('      ```');
    }
  }

  return lines;
}

function formatPlanBlock(plan) {
  const lines = [];
  const wasAutoGrant = plan.result?.permission_decision === 'allowed_workspace_grant';
  const genBit = plan.lifecycle_generation != null ? ` | Lifecycle gen: ${plan.lifecycle_generation}` : '';
  lines.push(`### Permission Proposal — \`${plan.action}\` (\`${plan.id}\`)`);
  lines.push(
    `- Status: **${plan.status}** | User confirmation prompt: ${wasAutoGrant ? 'no (standing workspace grant)' : 'yes'} | Workspace-grant eligible: ${plan.requires_explicit_approval ? 'no (per-action only)' : 'yes'}${genBit}${
      plan.decision_at ? ` | Decided at: ${plan.decision_at}` : ''
    }${plan.committed_at ? ` | Committed at: ${plan.committed_at}` : ''}`,
  );
  if (plan.effect_id) lines.push(`- Effect ID: \`${plan.effect_id}\``);
  if (plan.preview_summary) lines.push(`- Summary: ${plan.preview_summary}`);
  if (Array.isArray(plan.operands) && plan.operands.length > 0) {
    for (const o of plan.operands) {
      lines.push(`- Operand (${o.role || 'target'}): \`${o.relative_path}\` (\`${o.canonical_path}\`)`);
    }
  }
  if (plan.proposed_content_sha256) lines.push(`- Proposed SHA-256: \`${plan.proposed_content_sha256}\``);
  if (plan.plan_digest) lines.push(`- Plan Digest: \`${plan.plan_digest}\``);
  if (plan.action === 'shell_run' && plan.proposed_payload) {
    const p = plan.proposed_payload;
    lines.push(`- Shell: \`${p.shell || 'unavailable'}\` | cwd: \`${p.cwd_relative || '.'}\` | scope: \`${p.execution_scope || 'unavailable'}\``);
    if (p.command) {
      lines.push('```sh');
      lines.push(p.command);
      lines.push('```');
    }
  }
  if (plan.action === 'ext_mcp_call' && plan.proposed_payload) {
    const p = plan.proposed_payload;
    lines.push(
      `- MCP Extension: \`${p.extension_id || 'unknown'}\` v\`${p.extension_version || '0.0.0'}\` | Tool: \`${p.server_tool_name || p.canonical_tool_name || 'unknown'}\` | scope: \`${p.execution_scope || 'host_process_unconfined'}\``,
    );
    if (p.manifest_sha256) lines.push(`- Manifest SHA-256: \`${p.manifest_sha256}\``);
    if (p.tool_digest) lines.push(`- Tool Schema Digest: \`${p.tool_digest}\``);
    if (p.arguments_redacted && Object.keys(p.arguments_redacted).length > 0) {
      lines.push('```json');
      lines.push(JSON.stringify(p.arguments_redacted, null, 2));
      lines.push('```');
    }
  }
  if (plan.result && typeof plan.result === 'object') {
    const bits = [];
    if (plan.result.decision) bits.push(`decision=${plan.result.decision}`);
    if (plan.result.permission_decision) bits.push(`permission=${plan.result.permission_decision}`);
    if (plan.result.ok !== undefined) bits.push(`ok=${Boolean(plan.result.ok)}`);
    if (plan.result.extension_executed !== undefined) bits.push(`extension_executed=${Boolean(plan.result.extension_executed)}`);
    if (plan.result.file_modified !== undefined) bits.push(`file_modified=${Boolean(plan.result.file_modified)}`);
    if (plan.result.vault_entry_preserved !== undefined) {
      bits.push(`vault_entry_preserved=${Boolean(plan.result.vault_entry_preserved)}`);
    }
    if (plan.result.deletion_id) bits.push(`deletion_id=${plan.result.deletion_id}`);
    if (plan.result.sha256) bits.push(`sha256=${plan.result.sha256}`);
    if (plan.result.size_bytes != null) bits.push(`size_bytes=${plan.result.size_bytes}`);
    if (plan.result.exit_code != null) bits.push(`exit_code=${plan.result.exit_code}`);
    if (plan.result.error_code) bits.push(`error_code=${plan.result.error_code}`);
    if (plan.result.message && !plan.result.ok) bits.push(`message=${plan.result.message}`);
    if (bits.length > 0) lines.push(`- Decision outcome: ${bits.join(' | ')}`);
  }
  return lines;
}

export function buildChatMarkdownExport({
  chat,
  turns = [],
  providerCallsByTurn = {},
  toolCallsByTurn = {},
  plansByTurn = {},
  attachmentsByTurn = {},
  workspaceGrant = null,
  isRunning = false,
  activeOwner = null,
  queueItems = [],
  lifecycleEvents = [],
  provenance = null,
  secretStore = null,
  exportedAt = new Date().toISOString(),
}) {
  const anyTurnStreaming = Boolean(isRunning || turns.some((t) => t.status === 'streaming'));
  const out = [];

  out.push('# VOOL GOBLIN Conversation Export');
  out.push('');
  out.push(`- Exported at: ${exportedAt}`);
  if (provenance) {
    out.push(
      `- Build: ${provenance.app_name || 'VOOL GOBLIN'} ${provenance.version || ''} (commit: ${provenance.git_commit || 'unavailable'}, branch: ${provenance.git_branch || 'unavailable'}, dirty: ${provenance.git_dirty ?? 'unknown'})`,
    );
  }
  out.push(`- Chat ID: \`${chat.id}\``);
  out.push(`- Title: ${chat.title || 'New chat'}`);
  out.push(`- Provider / Model: ${chat.provider || 'ollama'} / ${chat.selected_model || '(none)'}`);
  out.push(`- Tools: ${chat.tools_enabled ? 'enabled' : 'disabled'} | Web: ${chat.web_enabled !== false ? 'enabled' : 'disabled'}`);
  out.push(`- Workspace: ${chat.workspace_root || '(none)'}`);
  if (workspaceGrant) {
    out.push(`- Standing workspace grant: active until ${workspaceGrant.expires_at} (${(workspaceGrant.allowed_actions || []).join(', ')})`);
  }
  if (activeOwner && activeOwner.active) {
    out.push(
      `- Active lifecycle owner: phase=${activeOwner.phase} | turn=\`${activeOwner.turn_id || 'none'}\` | gen=${activeOwner.lifecycle_generation ?? '?'} | pending_plans=${(activeOwner.pending_plan_ids || []).length}`,
    );
  }
  out.push(
    `- Snapshot status: ${
      anyTurnStreaming
        ? 'INCOMPLETE SNAPSHOT (response currently streaming; includes only records persisted at export time)'
        : 'Complete'
    }`,
  );
  if (anyTurnStreaming) {
    out.push('');
    out.push('> Note: A turn is currently streaming. Re-copy after generation finishes for the complete final record.');
  }

  if (turns.length === 0) {
    out.push('');
    out.push('---');
    out.push('');
    out.push('_(No messages in this conversation yet.)_');
  }

  for (const turn of turns) {
    const turnPlans = plansByTurn[turn.id] || [];
    const turnToolCalls = toolCallsByTurn[turn.id] || [];
    const turnProviderCalls = providerCallsByTurn[turn.id] || [];
    const turnAtts = attachmentsByTurn[turn.id] || [];

    out.push('');
    out.push('---');
    out.push('');
    out.push(`## Turn ${turn.seq} (\`${turn.id}\`) — ${turn.status}`);
    out.push(
      `- Timestamps: created=${turn.created_at}${turn.completed_at ? ` | completed=${turn.completed_at}` : ' | in-progress'}`,
    );
    out.push(
      `- Model: provider=${turn.provider || 'ollama'} | requested=\`${turn.requested_model}\` | reported=\`${turn.reported_model || 'unavailable'}\` | digest=\`${turn.model_digest || 'unavailable'}\``,
    );
    if (turn.error_code || turn.error_message) {
      out.push(`- Turn status detail: ${turn.error_code || 'error'}${turn.error_message ? ` — ${turn.error_message}` : ''}`);
    }
    if (turn.truncated) {
      out.push(`- History trimmed: dropped ${turn.budget?.dropped_turns ?? '?'} older turn(s)`);
    }
    if (turnAtts.length > 0) {
      out.push(
        `- Attachments: ${turnAtts
          .map((a) => `${a.filename} (${a.kind}, ${a.size_bytes} B, sha256=${a.sha256}, status=${a.status})`)
          .join('; ')}`,
      );
    }

    out.push('');
    out.push('### User');
    out.push(turn.user_text || '');

    // Chronological reasoning segments interleaved with visible permission proposals
    const rawSegments =
      Array.isArray(turn.disposition?.thinking_segments) && turn.disposition.thinking_segments.length > 0
        ? turn.disposition.thinking_segments
        : turn.thinking_text
          ? [{ segment_index: 1, label: 'Initial reasoning', after_plan_id: null, text: turn.thinking_text }]
          : [];

    for (const seg of rawSegments.filter((s) => !s.after_plan_id && s.text)) {
      out.push('');
      out.push(`### Reasoning — ${seg.label || 'Initial reasoning'} (${seg.text.length} chars)`);
      out.push(seg.text);
    }

    for (const plan of turnPlans) {
      out.push('');
      out.push(...formatPlanBlock(plan));
      for (const seg of rawSegments.filter((s) => s.after_plan_id === plan.id && s.text)) {
        out.push('');
        out.push(`### Reasoning — ${seg.label || 'Resumed reasoning'} (after \`${plan.id}\`, ${seg.text.length} chars)`);
        out.push(seg.text);
      }
    }

    const shownPlanIds = new Set(turnPlans.map((p) => p.id));
    for (const seg of rawSegments.filter((s) => s.after_plan_id && !shownPlanIds.has(s.after_plan_id) && s.text)) {
      out.push('');
      out.push(`### Reasoning — ${seg.label || 'Reasoning'} (${seg.text.length} chars)`);
      out.push(seg.text);
    }

    out.push('');
    out.push('### Assistant');
    if (turn.assistant_text && turn.assistant_text.trim()) {
      out.push(turn.assistant_text);
    } else if (turn.status === 'streaming') {
      out.push('_(Still streaming — response not yet finalized.)_');
    } else if (turn.status === 'waiting_approval') {
      out.push('_(Waiting for user approval decision.)_');
    } else {
      out.push('_(No visible assistant text.)_');
    }

    // Trusted Runtime Record
    const es = turn.disposition?.execution_summary;
    if (es) {
      out.push('');
      out.push('### Trusted Runtime Record');
      out.push(`- Outcome: **${es.outcome}** — ${es.summary_line}`);
      if (es.authority_provenance) {
        const ap = es.authority_provenance;
        out.push(
          `- Authority provenance: explicit_approval_plans=${ap.explicit_approval_plans_count ?? 0} | authorized_via_explicit_approval=${ap.authorized_via_explicit_approval_count ?? 0} | authorized_via_workspace_grant=${ap.authorized_via_workspace_grant_count ?? 0} | denied=${ap.denied_count ?? 0} | cancelled=${ap.cancelled_count ?? 0} | authority_mismatch_detected=${Boolean(ap.authority_mismatch_detected)}`,
        );
      }
      for (const m of es.file_mutations || []) {
        const bits = [`tool=${m.tool_name}`];
        if (m.target_paths?.length) bits.push(`paths=[${m.target_paths.join(' -> ')}]`);
        if (m.size_bytes != null) bits.push(`size_bytes=${m.size_bytes}`);
        if (m.sha256) bits.push(`sha256=${m.sha256}`);
        if (m.before_sha256) bits.push(`before_sha256=${m.before_sha256}`);
        if (m.deletion_id) bits.push(`deletion_id=${m.deletion_id}`);
        if (m.effect_id) bits.push(`effect_id=${m.effect_id}`);
        if (m.permission_decision) bits.push(`permission=${m.permission_decision}`);
        if (m.byte_identical !== null && m.byte_identical !== undefined) bits.push(`byte_identical=${m.byte_identical}`);
        out.push(`- Verified file action: ${bits.join(' | ')}`);
      }
      for (const cmd of es.commands || []) {
        out.push(
          `- Command: ok=${Boolean(cmd.ok)} | exit_code=${cmd.exit_code ?? '?'} | scope=${cmd.execution_scope || '?'} | effect_id=${cmd.effect_id || 'none'} | command=\`${cmd.command || ''}\``,
        );
      }
      for (const mem of es.memory_changes || []) {
        out.push(`- Memory change: ${mem.tool_name} keys=[${(mem.keys || []).join(', ')}] (${mem.permission_decision || 'allowed'})`);
      }
      for (const cfg of es.config_changes || []) {
        if (cfg.tool_name === 'fs_request_folder_access') {
          out.push(
            `- Folder access granted: ${cfg.workspace_root || 'applied'}${cfg.effect_id ? ` (${cfg.effect_id})` : ''}`,
          );
        } else {
          const ap = cfg.applied_appearance
            ? `theme=${cfg.applied_appearance.theme}, accent=${cfg.applied_appearance.accent}${cfg.applied_appearance.custom_colors ? `, custom_colors=${JSON.stringify(cfg.applied_appearance.custom_colors)}` : ''}, density=${cfg.applied_appearance.density}, font_scale=${cfg.applied_appearance.font_scale}`
            : 'applied';
          out.push(`- UI appearance change: ${cfg.tool_name} (${ap})`);
        }
      }
      for (const f of es.failures || []) {
        out.push(
          `- Failed tool attempt: #${f.call_index} ${f.tool_name}${f.target_paths?.length ? ` [${f.target_paths.join(' -> ')}]` : ''} | error_code=${f.error_code} | file_modified=${Boolean(f.file_modified)}${f.error ? ` | detail=${f.error}` : ''}`,
        );
      }
      for (const d of es.denials || []) {
        out.push(
          `- Denied action: #${d.call_index} ${d.tool_name}${d.target_paths?.length ? ` [${d.target_paths.join(' -> ')}]` : ''} | decision=${d.permission_decision} | file_modified=false`,
        );
      }
      for (const c of es.cancelled_calls || []) {
        out.push(`- Cancelled action: #${c.call_index} ${c.tool_name} | error_code=${c.error_code}`);
      }
    }

    // Activity, Timing, Tokens, Provider Calls & Tool Execution Ledger
    const m = turn.metrics;
    const b = turn.budget;
    if (m || b || turnProviderCalls.length > 0 || turnToolCalls.length > 0) {
      out.push('');
      out.push('### Activity & Metrics');
      if (m) {
        out.push(
          `- Timing: active=${fmtMs(m.active_work_ms ?? m.wall_ms)} | approval_wait=${fmtMs(m.approval_wait_ms ?? 0)} | end_to_end=${fmtMs(m.end_to_end_wall_ms ?? m.wall_ms)} | first_TTFT=${fmtMs(m.first_segment_ttft_ms ?? m.ttft_ms)}`,
        );
        out.push(
          `- Compute: provider=${fmtMs(m.provider_total_ms ?? m.ollama_total_ms)} (load=${fmtMs(m.provider_load_ms ?? m.ollama_load_ms)}, prompt_eval=${fmtMs(m.provider_prompt_eval_ms)}, eval=${fmtMs(m.provider_eval_ms)}) | tools=${fmtMs(m.tool_execution_ms)} | overhead=${fmtMs(m.orchestration_overhead_ms)}`,
        );
        const retryParts = [];
        if (m.transport_retries != null || m.semantic_continuations != null) {
          retryParts.push(`transport_retries=${m.transport_retries ?? 0}`);
          if (m.tool_continuations != null) retryParts.push(`tool_continuations=${m.tool_continuations}`);
          retryParts.push(`special_continuations=${m.semantic_continuations ?? 0}`);
        } else {
          retryParts.push(`retries=${m.retries ?? 0}`);
        }
        const retrySummary = retryParts.join(' | ');
        const cacheCov = m.cache_usage_coverage;
        const cacheSummary =
          m.prompt_eval_cached_count != null
            ? `, cached=${m.prompt_eval_cached_count}, derived_uncached=${m.prompt_eval_uncached_count ?? 'unavailable'}${m.cache_write_tokens != null ? `, cache_write=${m.cache_write_tokens}` : ''}`
            : cacheCov?.status === 'partial'
              ? `, cached=partial (${cacheCov.reported_calls}/${cacheCov.total_calls} calls: ${cacheCov.partial_cached_tokens} cached, ${cacheCov.partial_uncached_tokens ?? 'unavailable'} derived_uncached${cacheCov.partial_cache_write_tokens != null ? `, write=${cacheCov.partial_cache_write_tokens}` : ''})`
              : ', cached=unavailable, derived_uncached=unavailable';
        const estPrefixBit =
          m.estimated_reusable_prefix_tokens != null
            ? ` | est_reusable_prefix=${m.estimated_reusable_prefix_tokens}`
            : '';
        const costCov = m.provider_cost_coverage;
        const costBit =
          m.provider_cost_usd != null
            ? ` | provider_cost=$${m.provider_cost_usd}`
            : costCov?.status === 'partial'
              ? ` | provider_cost=partial (${costCov.reported_calls}/${costCov.total_calls} calls: $${costCov.partial_cost_usd})`
              : '';
        const anomBit =
          Array.isArray(m.usage_anomalies) && m.usage_anomalies.length > 0
            ? ` | usage_anomalies=${m.usage_anomalies.map((a) => `call#${a.call_index ?? '?'}:${a.reason}`).join(',')}`
            : '';
        out.push(
          `- Totals: provider_calls=${m.provider_calls ?? turnProviderCalls.length} | tool_calls=${m.tool_calls ?? turnToolCalls.length} | ${retrySummary} | cumulative_tokens: prompt=${m.prompt_eval_count ?? 'unavailable'}${cacheSummary}, output=${m.eval_count ?? 'unavailable'}${estPrefixBit}${costBit}${anomBit}`,
        );
      }
      if (turn.feedback) {
        out.push(`- Feedback: ${turn.feedback}${turn.feedback_reason ? ` (${turn.feedback_reason})` : ''}`);
      }
      if (b) {
        const a = b.attribution || {};
        out.push(
          `- Context budget: ${b.total_input_tokens_est} est input + ${b.output_reserve} output (${b.output_budget_source || 'auto'}) / ${b.effective_context} (${b.capacity_verified ? 'verified' : 'unverified'}, ${b.ctx_source}; dropped_turns=${b.dropped_turns})`,
        );
        if (b.attribution) {
          out.push(
            `- Prompt attribution (last call est): system=${a.system_tokens}, schemas=${a.schema_tokens}, history=${a.history_tokens}, user/att=${a.active_user_tokens}, tool_obs=${a.active_tool_tokens}, framing=${a.framing_tokens}`,
          );
        }
      }

      // Per-call provider breakdown (prefer live provider_calls table so even streaming/waiting turns include calls!)
      const callRows =
        turnProviderCalls.length > 0
          ? turnProviderCalls.map((c) => ({
              call_index: c.call_index,
              role: c.role,
              retry_reason: c.retry_reason,
              status: c.status,
              tools_offered_count: c.tools_offered_count,
              schema_tokens_est: c.schema_tokens_est,
              prompt_eval_count: c.prompt_eval_count,
              prompt_eval_cached_count: c.prompt_eval_cached_count ?? null,
              prompt_eval_uncached_count: c.prompt_eval_uncached_count ?? null,
              cache_write_tokens: c.cache_write_tokens ?? null,
              provider_cost_usd: c.provider_cost_usd ?? null,
              usage_anomaly: c.usage_anomaly ?? null,
              cache_strategy: c.cache_strategy ?? null,
              continuation_reason: c.continuation_reason ?? null,
              transport_retry_count: c.transport_retry_count ?? null,
              eval_count: c.eval_count,
              load_ms: c.load_duration_ns != null ? Math.round(c.load_duration_ns / 1e6) : null,
              prompt_eval_ms: c.prompt_eval_duration_ns != null ? Math.round(c.prompt_eval_duration_ns / 1e6) : null,
              eval_ms: c.eval_duration_ns != null ? Math.round(c.eval_duration_ns / 1e6) : null,
              ttft_ms: c.ttft_ms,
              wall_ms: c.wall_ms,
              finish_reason: c.finish_reason,
              error_message: c.error_message,
            }))
          : Array.isArray(m?.provider_call_breakdown)
            ? m.provider_call_breakdown
            : [];

      if (callRows.length > 0) {
        out.push('- Provider calls:');
        for (const c of callRows) {
          const reasonTags = [];
          if (c.transport_retry_count > 0) {
            reasonTags.push(`transport_retries=${c.transport_retry_count}`);
          } else if (c.retry_reason && !c.continuation_reason) {
            reasonTags.push(`retry=${c.retry_reason}`);
          }
          if (c.continuation_reason) {
            reasonTags.push(`cont=${c.continuation_reason}`);
          }
          const reasonLabel = reasonTags.length > 0 ? `, ${reasonTags.join(', ')}` : '';
          const cachePart =
            c.prompt_eval_cached_count != null
              ? ` (cached=${c.prompt_eval_cached_count}, derived_uncached=${c.prompt_eval_uncached_count ?? '?'}${c.cache_write_tokens != null ? `, write=${c.cache_write_tokens}` : ''})`
              : c.usage_anomaly
                ? ` (usage_anomaly=${c.usage_anomaly.reason})`
                : '';
          const err = c.error_message ? `, error=${c.error_message}` : '';
          out.push(
            `  - Call #${c.call_index} (${c.role}${reasonLabel}, status=${c.status || 'completed'}): ${c.prompt_eval_count ?? '?'}${cachePart}->${c.eval_count ?? '?'} tok | tools=${c.tools_offered_count ?? 0} (schemas~${c.schema_tokens_est ?? 0}) | load=${fmtMs(c.load_ms)} | peval=${fmtMs(c.prompt_eval_ms)} | eval=${fmtMs(c.eval_ms)} | ttft=${fmtMs(c.ttft_ms)} | wall=${fmtMs(c.wall_ms)}${c.finish_reason ? ` | finish=${c.finish_reason}` : ''}${err}`,
          );
        }
      }

      if (turnToolCalls.length > 0) {
        out.push('- Tool execution record:');
        for (const tc of turnToolCalls) {
          const targets = Array.isArray(tc.target_paths) && tc.target_paths.length ? ` [${tc.target_paths.join(' -> ')}]` : '';
          const planBit = tc.plan_id ? ` | plan=${tc.plan_id}` : '';
          const effBit = tc.effect_id ? ` | effect=${tc.effect_id}` : '';
          const errBit = tc.error_code ? ` | error_code=${tc.error_code}` : '';
          out.push(
            `  - #${tc.call_index} \`${tc.tool_name}\`${targets} | decision=${tc.permission_decision} | status=${tc.status}${planBit}${effBit}${errBit} | duration=${fmtMs(tc.duration_ms)}`,
          );
          out.push(`    - Args: ${formatArgsReadable(tc.args_redacted)}`);
          out.push(...formatObservationLines(tc));
        }
      }
    }
  }

  if ((Array.isArray(queueItems) && queueItems.length > 0) || (Array.isArray(lifecycleEvents) && lifecycleEvents.length > 0)) {
    out.push('');
    out.push('---');
    out.push('');
    out.push('## Lifecycle & Queue Ledger');
    if (Array.isArray(queueItems) && queueItems.length > 0) {
      out.push('### Queue Entries');
      for (const q of queueItems) {
        const preview = fmtCompactValue(q.text || '(attachment only)', 120);
        out.push(
          `- \`${q.id}\` | status=${q.status} | pos=${q.position} | owner_turn=${q.owner_turn_id || 'none'} | dispatched_turn=${q.dispatched_turn_id || 'none'} | created=${q.created_at} | text=${JSON.stringify(preview)}`,
        );
      }
    }
    if (Array.isArray(lifecycleEvents) && lifecycleEvents.length > 0) {
      out.push('### Monotonic Lifecycle Transitions');
      for (const ev of lifecycleEvents) {
        const refs = [];
        if (ev.turn_id) refs.push(`turn=${ev.turn_id}`);
        if (ev.plan_id) refs.push(`plan=${ev.plan_id}`);
        if (ev.effect_id) refs.push(`effect=${ev.effect_id}`);
        if (ev.queue_item_id) refs.push(`queue=${ev.queue_item_id}`);
        if (ev.lifecycle_generation != null) refs.push(`gen=${ev.lifecycle_generation}`);
        const detailBit = ev.details && Object.keys(ev.details).length > 0 ? ` | ${fmtCompactValue(ev.details, 220)}` : '';
        out.push(`- #${ev.seq} [${ev.created_at}] \`${ev.event_type}\`${refs.length ? ` (${refs.join(', ')})` : ''}${detailBit}`);
      }
    }
  }

  let markdown = `${out.join('\n')}\n`;
  if (secretStore && typeof secretStore.redactText === 'function') {
    markdown = secretStore.redactText(markdown);
  }
  markdown = redactExtraCredentials(markdown);

  return {
    chat_id: chat.id,
    exported_at: exportedAt,
    incomplete_snapshot: anyTurnStreaming,
    turn_count: turns.length,
    char_count: markdown.length,
    markdown,
  };
}

export function buildChatAuditJsonExport({
  chat, turns = [], providerCallsByTurn = {}, toolCallsByTurn = {}, plansByTurn = {}, attachmentsByTurn = {},
  workspaceGrant = null, isRunning = false, activeOwner = null, queueItems = [], lifecycleEvents = [],
  modelChanges = [], provenance = null, secretStore = null, exportedAt = new Date().toISOString(),
}) {
  let toolCallCount = 0, approvalCount = 0, promptTokens = 0, cachedTokens = 0, outputTokens = 0, totalCostUsd = 0;
  const turnItems = turns.map((turn) => {
    const tcs = toolCallsByTurn[turn.id] || [], pls = plansByTurn[turn.id] || [], pcs = providerCallsByTurn[turn.id] || [];
    toolCallCount += tcs.length; approvalCount += pls.length;
    const m = turn.metrics || {};
    promptTokens += Number(m.prompt_eval_count) || 0;
    cachedTokens += Number(m.prompt_eval_cached_count) || 0;
    outputTokens += Number(m.eval_count) || 0;
    if (typeof m.provider_cost_usd === 'number' && Number.isFinite(m.provider_cost_usd)) totalCostUsd += m.provider_cost_usd;
    const thinkingSegments = Array.isArray(turn.disposition?.thinking_segments) && turn.disposition.thinking_segments.length > 0
      ? turn.disposition.thinking_segments
      : turn.thinking_text ? [{ segment_index: 1, label: 'Initial reasoning', after_plan_id: null, text: turn.thinking_text }] : [];
    return {
      id: turn.id, seq: turn.seq, status: turn.status, created_at: turn.created_at, completed_at: turn.completed_at || null,
      provider: turn.provider || chat.provider || 'ollama', requested_model: turn.requested_model || null,
      reported_model: turn.reported_model || null, model_digest: turn.model_digest || null,
      error_code: turn.error_code || null, error_message: turn.error_message || null,
      user_text: turn.user_text || '', assistant_text: turn.assistant_text || '',
      feedback: turn.feedback || null, feedback_reason: turn.feedback_reason || null,
      thinking_segments: thinkingSegments, metrics: turn.metrics || null, budget: turn.budget || null,
      execution_summary: turn.disposition?.execution_summary || null,
      attachments: attachmentsByTurn[turn.id] || [], provider_calls: pcs, tool_calls: tcs, plans: pls,
    };
  });
  const rawAudit = {
    schema_version: 'vool-chat-audit-v1', exported_at: exportedAt,
    incomplete_snapshot: Boolean(isRunning || turns.some((t) => t.status === 'streaming')),
    privacy_notice: 'This audit file contains ALL details of this chat — full prompts, AI reasoning traces, tool arguments, skill & terminal outputs, file paths, approval decisions, token cache metrics, and costs. Known Keychain API keys are automatically redacted ([REDACTED_SECRET]), but personal text, paths, and outputs remain visible. Handle with care before sharing with an external AI auditor.',
    build_provenance: provenance || null,
    chat: { id: chat.id, title: chat.title || 'New chat', provider: chat.provider || 'ollama', selected_model: chat.selected_model || null, tools_enabled: Boolean(chat.tools_enabled), web_enabled: chat.web_enabled !== false, workspace_root: chat.workspace_root || null, workspace_grant: workspaceGrant || null, active_owner: activeOwner || null },
    totals: { turn_count: turns.length, tool_call_count: toolCallCount, approval_count: approvalCount, prompt_tokens: promptTokens, cached_tokens: cachedTokens, output_tokens: outputTokens, total_cost_usd: Number(totalCostUsd.toFixed(6)) },
    turns: turnItems, model_changes: Array.isArray(modelChanges) ? modelChanges : [], queue_items: queueItems || [], lifecycle_events: lifecycleEvents || [],
  };
  let serialized = JSON.stringify(rawAudit, null, 2);
  if (secretStore && typeof secretStore.redactText === 'function') serialized = secretStore.redactText(serialized);
  const audit = JSON.parse(redactExtraCredentials(serialized));
  return { audit, json: JSON.stringify(audit, null, 2) };
}
