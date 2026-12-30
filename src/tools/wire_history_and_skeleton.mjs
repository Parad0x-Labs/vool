/**
 * VOOL Goblin — Immutable Wire Tool History & Zero-Cliff Observation Compaction Engine (`< 400` LOC)
 */
import { scrubHostHomePathsForCloud } from '../cloud/hybrid_mind_router.mjs';
import { safeSliceChars, safeSliceTailChars } from '../text_slicing.mjs';

const MEMORY_TOOL_NAMES = new Set(['memory_remember', 'memory_recall', 'memory_forget', 'continuity_manage']);
const scrubHomePath = (str, workspaceBase = null) => scrubHostHomePathsForCloud(str, { workspaceBase });

function containsKnownHostSecret(val, secretStore, depth = 0) {
  if (!secretStore || val == null || depth > 8) return false;
  if (typeof secretStore.redactText === 'function') {
    if (typeof val === 'string') return secretStore.redactText(val) !== val;
    if (Array.isArray(val)) return val.some((item) => containsKnownHostSecret(item, secretStore, depth + 1));
    if (typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        if (secretStore.redactText(k) !== k || containsKnownHostSecret(v, secretStore, depth + 1)) return true;
      }
    }
    return false;
  }
  if (typeof secretStore.containsKnownSecret === 'function') {
    try { return secretStore.containsKnownSecret(JSON.stringify(val)); } catch { return false; }
  }
  return false;
}

export function compactTextPreservingWords(raw, maxChars) {
  if (typeof raw !== 'string') return { text: '', truncated: false };
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return { text: cleaned, truncated: false };
  const hardSlice = safeSliceChars(cleaned, Math.max(1, maxChars - 1));
  const lastSpace = hardSlice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxChars * 0.7) ? safeSliceChars(hardSlice, lastSpace) : hardSlice;
  return { text: `${cut.trimEnd()}…`, truncated: true };
}

export function compactObservationForWire(toolName, obs, { isCloud = false, workspaceBase = null } = {}) {
  if (!obs || typeof obs !== 'object') return obs;
  const copy = { ...obs };
  delete copy.canonical_path;
  if (toolName !== 'fs_request_folder_access') delete copy.workspace_root;
  if (copy.details && typeof copy.details === 'object' && 'workspace_root' in copy.details) {
    const { workspace_root: _wr, ...restDetails } = copy.details;
    if (Object.keys(restDetails).length > 0) copy.details = restDetails;
    else delete copy.details;
  }
  delete copy.vault_file;
  if (copy.permission_decision && copy.decision) delete copy.decision;
  if (isCloud && toolName === 'system_info') {
    delete copy.chat_workspace_root;
    if (copy.hardware?.disk && typeof copy.hardware.disk === 'object' && 'mount_probe_path' in copy.hardware.disk) {
      const { mount_probe_path: _mp, ...restDisk } = copy.hardware.disk;
      copy.hardware = { ...copy.hardware, disk: restDisk };
    }
    if (copy.runtime && typeof copy.runtime === 'object') {
      const { paths: _p, ...restRuntime } = copy.runtime;
      if (restRuntime.skills_hub && typeof restRuntime.skills_hub === 'object') {
        const { skills_dir: _sd, registered_skills: rs, ...restHub } = restRuntime.skills_hub;
        restRuntime.skills_hub = {
          ...restHub,
          ...(Array.isArray(rs) ? { registered_skills: rs.map(({ skill_dir: _skd, ...sk }) => sk) } : {}),
        };
      }
      copy.runtime = restRuntime;
    }
    if (copy.self?.active_chat?.workspace_root) {
      copy.self = {
        ...copy.self,
        active_chat: {
          ...copy.self.active_chat,
          workspace_root: scrubHomePath(copy.self.active_chat.workspace_root, workspaceBase),
        },
      };
    }
  }
  if (toolName === 'web_search') {
    delete copy.sources_queried;
    if (Array.isArray(copy.adapter_errors) && copy.adapter_errors.length === 0) delete copy.adapter_errors;
    if (Array.isArray(copy.batches)) {
      delete copy.results;
      copy.batches = copy.batches.map((b) => ({
        query: b.query, ok: Boolean(b.ok), ...(b.error_code ? { error_code: b.error_code } : {}),
        results: Array.isArray(b.results) ? b.results.slice(0, 3).map((r) => {
          const title = compactTextPreservingWords(r.title, 160).text, sn = compactTextPreservingWords(r.snippet, 300);
          return {
            ...(r.result_id ? { result_id: r.result_id } : {}), title, url: r.url, snippet: sn.text,
            ...(sn.truncated ? { snippet_truncated: true } : {}), ...(r.publisher ? { publisher: r.publisher } : {}),
            ...(r.published_at ? { published_at: r.published_at } : {}), ...(r.fetchable_directly === false ? { fetchable_directly: false, do_not_fetch: true } : {}),
          };
        }) : [],
      }));
    } else if (copy.ok && Array.isArray(copy.results) && copy.results.length > 0) {
      delete copy.limitation_note;
      copy.results = copy.results.slice(0, 5).map((r) => {
        const title = compactTextPreservingWords(r.title, 180).text, sn = compactTextPreservingWords(r.snippet, 360);
        return {
          ...(r.result_id ? { result_id: r.result_id } : {}), title, url: r.url, snippet: sn.text,
          ...(sn.truncated ? { snippet_truncated: true } : {}), ...(r.publisher ? { publisher: r.publisher } : {}),
          ...(r.publisher_url ? { publisher_url: r.publisher_url } : {}), ...(r.published_at ? { published_at: r.published_at } : {}),
          ...(r.fetchable_directly === false ? { fetchable_directly: false, do_not_fetch: true } : {}),
        };
      });
    }
  }
  if (toolName === 'fs_edit' && copy.previous_sha256 && copy.previous_sha256 === copy.before_sha256) delete copy.previous_sha256;
  if (toolName === 'web_fetch') {
    for (const k of ['safety_note', 'bytes_read', 'source_excerpt', 'usable_content', 'cache_hit', 'text_chars']) delete copy[k];
    if (Array.isArray(copy.redirects) && copy.redirects.length > 0) copy.redirect_count = copy.redirects.length;
    delete copy.redirects;
    if (copy.requested_url === copy.source_url) delete copy.requested_url;
    if (copy.canonical_url === copy.source_url) delete copy.canonical_url;
    for (const k of ['matched_section', 'matched_anchor', 'toc_skipped', 'anchor_verified']) if (!copy[k]) delete copy[k];
    if (copy.published_at || copy.modified_at || !copy.http_date) delete copy.http_date;
    if (typeof copy.text === 'string' && copy.text.length > 3000) {
      copy.text = `${safeSliceChars(copy.text, 3000)}\n…[excerpt trimmed; full text in Activity]`;
      copy.wire_truncated = true;
    }
    if (Array.isArray(copy.links) && copy.links.length > 6) copy.links = copy.links.slice(0, 6);
  }
  if (toolName === 'fs_list' && Array.isArray(copy.entries)) {
    const compacted = [];
    let usedChars = 0, wireTruncated = Boolean(copy.truncated);
    for (const e of copy.entries) {
      if (compacted.length >= 80) { wireTruncated = true; break; }
      const item = {
        name: e.name, ...(e.relative_path && e.relative_path !== e.name ? { relative_path: e.relative_path } : {}),
        type: e.type, ...(typeof e.size_bytes === 'number' ? { size_bytes: e.size_bytes } : {}),
      };
      const itemLen = JSON.stringify(item).length + 1;
      if (compacted.length > 0 && usedChars + itemLen > 9000) { wireTruncated = true; break; }
      compacted.push(item); usedChars += itemLen;
    }
    copy.entries = compacted; copy.returned_count = compacted.length;
    if (wireTruncated) {
      copy.truncated = true; copy.wire_truncated = true;
      copy.pagination_hint = 'Directory listing truncated for context budget. Use fs_list(path=..., sort="size_desc"|"name", limit=50, offset=..., query="...") to inspect more.';
    }
  }
  if (toolName === 'shell_run') {
    if (typeof copy.stdout === 'string' && copy.stdout.length > 3500) {
      const totalChars = copy.stdout.length;
      copy.stdout = `${safeSliceChars(copy.stdout, 2700)}\n…[stdout middle truncated (${totalChars - 3350} chars omitted for model context; full output preserved in Activity)]…\n${safeSliceTailChars(copy.stdout, 650)}`;
      copy.stdout_wire_truncated = true; copy.stdout_total_chars = totalChars;
    }
    if (typeof copy.stderr === 'string' && copy.stderr.length > 1000) {
      copy.stderr = `${safeSliceChars(copy.stderr, 1000)}\n…[stderr truncated for model context]`;
      copy.stderr_wire_truncated = true;
    }
    for (const k of ['cwd', 'shell', 'duration_ms']) delete copy[k];
    for (const k of ['signal', 'timed_out', 'cancelled', 'stdout_truncated', 'stderr_truncated', 'spawn_error', 'stderr']) if (!copy[k]) delete copy[k];
  }
  if (toolName === 'ext_skill_read') {
    for (const k of ['provenance_note', 'extension_kind', 'manifest_sha256', 'content_sha256', 'returned_chars', 'size_bytes', 'duration_ms']) delete copy[k];
    if (!copy.truncated) delete copy.total_chars;
    if (!copy.content_changed_since_discovery) delete copy.content_changed_since_discovery;
    for (const k of ['write_entrypoints', 'pin_entrypoints', 'required_secrets']) if (Array.isArray(copy[k]) && !copy[k].length) delete copy[k];
    if (typeof copy.content === 'string' && copy.content.length > 6000) {
      copy.content = `${safeSliceChars(copy.content, 6000)}\n…[skill text trimmed for model context; full text in Activity]`;
      copy.wire_truncated = true;
    }
  }
  if (typeof toolName === 'string' && toolName.startsWith('mcp__') && typeof copy.content_text === 'string' && copy.content_text.length > 6000) {
    copy.content_text = `${safeSliceChars(copy.content_text, 6000)}\n…[extension output trimmed for model context; full output in Activity]`;
    copy.wire_truncated = true;
  }
  return copy;
}

export function compactObservationForHistory(toolName, obs, { workspaceBase = null } = {}) {
  if (!obs || typeof obs !== 'object') return '{}';
  const slim = { action: toolName, ok: Boolean(obs.ok) };
  if (obs.error_code) slim.error_code = obs.error_code;
  if (!obs.ok && typeof obs.error === 'string') slim.error = safeSliceChars(obs.error, 160);
  else if (!obs.ok && typeof obs.message === 'string') slim.error = safeSliceChars(obs.message, 160);
  if (obs.denied_by_user) slim.denied_by_user = true;
  for (const k of ['file_modified', 'vault_entry_preserved', 'permanently_deleted']) {
    if (obs[k] !== undefined) slim[k] = Boolean(obs[k]);
  }
  if (obs.permission_decision) slim.permission_decision = obs.permission_decision;
  if (obs.effect_id) slim.effect_id = obs.effect_id;

  if (toolName === 'system_info') {
    if (obs.self?.app?.version) {
      slim.self_version = obs.self.app.version;
      slim.selected_model = obs.self.active_chat?.selected_model ?? null;
      slim.memory_policy = obs.self.policies?.memory_policy ?? null;
    }
    if (obs.time?.local_iso) slim.local_iso = obs.time.local_iso;
    if (obs.hardware?.total_ram_gib != null) {
      slim.ram_gib = {
        total: obs.hardware.total_ram_gib, used_est: obs.hardware.used_ram_gib_estimate,
        avail_est: obs.hardware.estimated_available_ram_gib, pressure: obs.hardware.memory_pressure?.level ?? null,
      };
    }
    if (obs.models?.count != null) slim.models_count = obs.models.count;
  } else if (toolName === 'web_search') {
    if (typeof obs.query === 'string') slim.query = safeSliceChars(obs.query, 120);
    if (obs.retrieved_at) slim.retrieved_at = obs.retrieved_at;
    if (Array.isArray(obs.batches) && obs.batches.length > 0) {
      slim.batches_count = obs.batches.length;
      slim.batches = obs.batches.slice(0, 3).map((b) => ({
        query: typeof b.query === 'string' ? safeSliceChars(b.query, 100) : '', ok: Boolean(b.ok), ...(b.error_code ? { error_code: b.error_code } : {}),
        top_sources: Array.isArray(b.results) ? b.results.slice(0, 2).map((r) => {
          const sn = compactTextPreservingWords(r.snippet, 240);
          return { title: compactTextPreservingWords(r.title, 100).text, url: typeof r.url === 'string' ? safeSliceChars(r.url, 180) : '', ...(sn.text ? { snippet: sn.text } : {}), ...(sn.truncated ? { snippet_truncated: true } : {}), ...(r.published_at ? { published_at: r.published_at } : {}) };
        }) : [],
      }));
    } else {
      slim.results_count = Array.isArray(obs.results) ? obs.results.length : 0;
      if (Array.isArray(obs.results) && obs.results.length > 0) {
        slim.top_sources = obs.results.slice(0, 3).map((r) => {
          const sn = compactTextPreservingWords(r.snippet, 280);
          return { title: compactTextPreservingWords(r.title, 120).text, url: typeof r.url === 'string' ? safeSliceChars(r.url, 200) : '', ...(sn.text ? { snippet: sn.text } : {}), ...(sn.truncated ? { snippet_truncated: true } : {}), ...(r.published_at ? { published_at: r.published_at } : {}) };
        });
      }
    }
  } else if (toolName === 'web_fetch') {
    if (obs.source_url) slim.url = safeSliceChars(String(obs.source_url), 200);
    if (obs.status != null) slim.status = obs.status;
    if (obs.usable_content !== undefined) slim.usable_content = Boolean(obs.usable_content);
    if (obs.content_quality) slim.content_quality = obs.content_quality;
    if (obs.matched_section) slim.matched_section = safeSliceChars(String(obs.matched_section), 120);
    if (obs.matched_anchor) slim.matched_anchor = safeSliceChars(String(obs.matched_anchor), 80);
    if (obs.published_at) slim.published_at = obs.published_at;
    if (obs.text_chars != null) slim.chars = obs.text_chars;
    if (obs.ok && typeof obs.text === 'string' && obs.text.length > 0) {
      slim.content_omitted_in_history = true;
      slim.history_note = 'Fetched text was returned during that turn and omitted from later-turn history replay to save context; prior grounded findings from this fetch remain valid.';
    }
  } else if (toolName === 'attachment_read') {
    for (const k of ['attachment_id', 'filename', 'kind', 'sha256', 'page', 'page_count', 'start_line', 'end_line', 'total_lines', 'total_matches']) {
      if (obs[k] != null) slim[k] = obs[k];
    }
    if (obs.ok && typeof obs.content === 'string' && obs.content.length > 0) {
      slim.content_omitted_in_history = true; slim.content_chars = obs.content.length;
      slim.history_note = 'Attachment content was returned during that turn and omitted from later-turn history replay to save context; prior grounded findings from this read remain valid.';
    }
  } else if (toolName === 'shell_run') {
    if (obs.cwd) slim.cwd = safeSliceChars(scrubHomePath(String(obs.cwd), workspaceBase), 120);
    if (obs.exit_code != null) slim.exit_code = obs.exit_code;
    if (obs.timed_out) slim.timed_out = true;
    if (obs.cancelled) slim.cancelled = true;
    if (typeof obs.stdout === 'string' && obs.stdout.length > 0) {
      if (obs.stdout.length > 360) {
        slim.stdout_preview = `${safeSliceChars(obs.stdout, 120)}\n…[middle omitted in history]…\n${safeSliceTailChars(obs.stdout, 220)}`;
        slim.stdout_omitted_in_history = true; slim.stdout_chars = obs.stdout.length;
      } else slim.stdout_preview = obs.stdout;
    }
    if (typeof obs.stderr === 'string' && obs.stderr.length > 0 && obs.exit_code !== 0) {
      slim.stderr_preview = obs.stderr.length > 220 ? `…${safeSliceTailChars(obs.stderr, 220)}` : obs.stderr;
    }
  } else if (toolName === 'fs_compare') {
    if (obs.file_a?.relative_path) slim.file_a = { path: obs.file_a.relative_path, bytes: obs.file_a.size_bytes ?? null, sha256: obs.file_a.sha256 || null };
    if (obs.file_b?.relative_path) slim.file_b = { path: obs.file_b.relative_path, bytes: obs.file_b.size_bytes ?? null, sha256: obs.file_b.sha256 || null };
    if (obs.byte_identical !== undefined) slim.byte_identical = Boolean(obs.byte_identical);
    if (Array.isArray(obs.line_differences)) slim.diff_lines = obs.line_differences.length;
  } else if (toolName === 'fs_list') {
    if (obs.relative_path) slim.path = obs.relative_path;
    if (Array.isArray(obs.entries)) slim.entries_count = obs.entries.length;
  } else if (MEMORY_TOOL_NAMES.has(toolName)) {
    const storedArr = Array.isArray(obs.stored) ? obs.stored : Array.isArray(obs.saved) ? obs.saved : null;
    if (storedArr) slim.stored_keys = storedArr.map((e) => e.key).filter(Boolean);
    if (Array.isArray(obs.entries)) slim.entries_count = obs.entries.length;
    if (Array.isArray(obs.forgotten_keys)) slim.forgotten_keys = obs.forgotten_keys;
    for (const k of ['forgotten_count', 'key', 'status', 'cloud_memory_policy']) if (obs[k] != null) slim[k] = obs[k];
    if (obs.followup?.id) slim.followup_id = obs.followup.id;
    if (obs.suppression?.id) slim.suppression_id = obs.suppression.id;
    if (obs.saved_locally) slim.saved_locally = true;
    if (obs.policy_withheld) slim.policy_withheld = true;
  } else if (toolName === 'ext_skill_run') {
    for (const k of ['skill_id', 'entrypoint', 'mode', 'exit_code', 'script_sha256', 'manifest_sha256']) if (obs[k] !== undefined) slim[k] = obs[k];
    const rawOut = typeof obs.stdout === 'string' ? obs.stdout.trim() : '';
    if (rawOut) slim.stdout_preview = rawOut.length > 1200 ? `${safeSliceChars(rawOut, 1200)} …[truncated in history; full output reported in that turn remains valid]` : rawOut;
    slim.history_note = 'Full skill output was observed during that turn; prior grounded findings remain valid.';
  } else if (toolName === 'ext_skill_save') {
    for (const k of ['extension_id', 'extension_version', 'mode', 'skill_dir', 'manifest_sha256']) {
      if (obs[k]) slim[k] = k === 'skill_dir' ? scrubHomePath(obs[k], workspaceBase) : obs[k];
    }
    if (Array.isArray(obs.files_written)) slim.files_written = obs.files_written.map((f) => f.path);
    if (Array.isArray(obs.disabled_conflicting_skills) && obs.disabled_conflicting_skills.length > 0) {
      slim.disabled_conflicting_skills = obs.disabled_conflicting_skills.map((s) => s.id);
    }
  } else if (toolName === 'ext_skill_read') {
    for (const k of ['extension_id', 'extension_version', 'file', 'manifest_sha256', 'content_sha256', 'size_bytes']) if (obs[k] != null) slim[k] = obs[k];
    slim.untrusted_extension_content = true;
  } else if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
    for (const k of ['extension_id', 'extension_version', 'server_tool_name', 'manifest_sha256', 'tool_digest']) if (obs[k]) slim[k] = obs[k];
    if (obs.is_error) slim.is_error = true;
    if (typeof obs.content_text === 'string' && obs.content_text.length > 0) slim.content_preview = safeSliceChars(obs.content_text, 240);
    slim.untrusted_extension_output = true;
  } else {
    if (obs.relative_path) slim.path = obs.relative_path;
    if (obs.source_relative_path) slim.source = obs.source_relative_path;
    if (obs.destination_relative_path) slim.dest = obs.destination_relative_path;
    for (const k of ['exists', 'verified_absent', 'verified_absent_from_workspace', 'vault_not_checked', 'recoverable', 'byte_identical', 'separate_content_read_performed']) {
      if (obs[k] !== undefined) slim[k] = Boolean(obs[k]);
    }
    if (obs.size_bytes != null) slim.bytes = obs.size_bytes;
    if (obs.sha256) slim.sha256 = obs.sha256;
    if (obs.before_sha256 || obs.previous_sha256) slim.before_sha256 = obs.before_sha256 || obs.previous_sha256;
    if (obs.deletion_id) slim.deletion_id = obs.deletion_id;
    if (toolName === 'fs_read' && obs.ok) {
      for (const k of ['start_line', 'end_line', 'returned_lines', 'total_lines']) if (obs[k] != null) slim[k] = obs[k];
      if (obs.truncated) slim.truncated = true;
      if (typeof obs.content === 'string' && obs.content.length > 0) {
        slim.content_omitted_in_history = true; slim.content_chars = obs.content.length;
        slim.history_note = 'File content was returned during that turn and omitted from later-turn history replay to save context; prior grounded findings from this read remain valid.';
      }
    }
  }
  return JSON.stringify(slim);
}

export function buildImmutableWireToolHistory(
  activeMessages,
  secretStore = null,
  { maxSingleChars = 1800, maxTotalChars = 4800, allowPartialOverflow = false, workspaceBase = null } = {},
) {
  if (!Array.isArray(activeMessages) || activeMessages.length < 2) return null;
  const pairs = [];
  let totalChars = 0;
  for (let i = 1; i < activeMessages.length; i += 1) {
    const m = activeMessages[i];
    if (!m || typeof m !== 'object' || m.role === 'user') continue;
    if (secretStore && containsKnownHostSecret(m, secretStore)) return null;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const cleanAsst = { role: 'assistant', content: typeof m.content === 'string' ? m.content : '', tool_calls: m.tool_calls };
      totalChars += JSON.stringify(cleanAsst).length;
      pairs.push(cleanAsst);
    } else if (m.role === 'tool') {
      if (m.name === 'system_info') return null;
      let contentStr = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
      const singleLimit = MEMORY_TOOL_NAMES.has(m.name) ? 1200 : maxSingleChars;
      let alreadyCompacted = false;
      if (contentStr.length > singleLimit) {
        if (!allowPartialOverflow) return null;
        try { contentStr = compactObservationForHistory(m.name, JSON.parse(contentStr), { workspaceBase }); alreadyCompacted = true; }
        catch { return null; }
        if (contentStr.length > singleLimit) return null;
      }
      pairs.push({ role: 'tool', tool_call_id: m.tool_call_id, name: m.name, content: contentStr, ...(alreadyCompacted ? { __compacted: true } : {}) });
      totalChars += contentStr.length + 48;
    }
  }
  if (pairs.length === 0) return null;
  if (totalChars > maxTotalChars) {
    if (!allowPartialOverflow) return null;
    for (let i = 0; i < pairs.length && totalChars > maxTotalChars; i += 1) {
      const p = pairs[i];
      if (p.role !== 'tool' || p.__compacted || MEMORY_TOOL_NAMES.has(p.name)) continue;
      try {
        const slimStr = compactObservationForHistory(p.name, JSON.parse(p.content), { workspaceBase });
        if (slimStr.length < p.content.length) {
          totalChars -= p.content.length - slimStr.length;
          pairs[i] = { ...p, content: slimStr, __compacted: true };
        }
      } catch {}
    }
    if (totalChars > maxTotalChars) return null;
  }
  const cleanPairs = pairs.map((p) => (p.__compacted ? (({ __compacted: _c, ...rest }) => rest)(p) : p));
  const balanced = [];
  const seenCallIds = new Set();
  for (let i = 0; i < cleanPairs.length; ) {
    const p = cleanPairs[i];
    if (p.role !== 'assistant') { i += 1; continue; }
    const stepTools = [];
    let j = i + 1;
    while (j < cleanPairs.length && cleanPairs[j].role === 'tool') { stepTools.push(cleanPairs[j]); j += 1; }
    const stepToolIds = new Set(stepTools.map((t) => t.tool_call_id).filter(Boolean));
    const keptCalls = [];
    const keptSet = new Set();
    for (const tc of p.tool_calls || []) {
      const id = tc?.id || tc?.function?.id;
      if (id && stepToolIds.has(id) && !seenCallIds.has(id)) {
        seenCallIds.add(id); keptSet.add(id); keptCalls.push(tc);
      }
    }
    if (keptCalls.length > 0) {
      balanced.push(keptCalls.length === p.tool_calls.length ? p : { ...p, tool_calls: keptCalls });
      const emittedSet = new Set();
      for (const st of stepTools) {
        if (st.tool_call_id && keptSet.has(st.tool_call_id) && !emittedSet.has(st.tool_call_id)) {
          emittedSet.add(st.tool_call_id); balanced.push(st);
        }
      }
    }
    i = j;
  }
  return balanced.length > 0 ? balanced : null;
}
