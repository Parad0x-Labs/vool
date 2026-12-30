/**
 * VOOL Goblin — KYU Cloud History & Wire Path Scrubber (`K1` + `K3` + `K7`, `< 400` LOC)
 */
import { isCloudProvider } from '../config.mjs';
import { scrubHostHomePathsForCloud } from '../cloud/hybrid_mind_router.mjs';
import { classifySensitivity } from '../lab/continuity_o1.mjs';
import { safeSliceChars } from '../text_slicing.mjs';
import {
  CLOUD_HISTORICAL_RECALL_REDACTED_NOTE,
  CLOUD_MEMORY_SAVED_LOCALLY_NOTE,
  CLOUD_REDACTED_REMEMBER_ENTRY,
  MEMORY_TOOL_NAMES,
  sanitizeMemoryMessagesForCloud,
  stripInjectedContinuityHeaders,
} from './cloud_memory_wire_sanitizer.mjs';

const LOSSLESS_ARG_KEYS = new Set([
  'path', 'source', 'destination', 'path_a', 'path_b', 'deletion_id', 'effect_id',
  'expected_sha256', 'sha256', 'key', 'cwd', 'scope', 'require_approval',
]);

const STOP_WORDS = new Set(
  'the,and,or,for,with,from,into,onto,that,this,have,has,had,were,was,are,been,plus,also,very,only,just,when,where,what,your,user,note,notes,prefer,prefers,preferred,always,never,avoid,keep,use,using,code,file,chat,local,cloud,memory,redacted'.split(','),
);

export function scrubWireValuePathsForCloud(val, { workspaceBase = null, secretStore = null } = {}, depth = 0) {
  if (val == null || depth > 8) return val;
  if (typeof val === 'string') {
    let out = scrubHostHomePathsForCloud(val, { workspaceBase });
    if (secretStore && typeof secretStore.redactText === 'function') out = secretStore.redactText(out);
    return out;
  }
  if (Array.isArray(val)) {
    return val.map((item) => scrubWireValuePathsForCloud(item, { workspaceBase, secretStore }, depth + 1));
  }
  if (typeof val === 'object') {
    const next = {};
    for (const [k, v] of Object.entries(val)) {
      next[k] = scrubWireValuePathsForCloud(v, { workspaceBase, secretStore }, depth + 1);
    }
    return next;
  }
  return val;
}

export function scrubWireMessagePathsForCloud(msg, opts = {}) {
  if (!msg || typeof msg !== 'object') return msg;
  const copy = { ...msg };
  if (typeof copy.content === 'string') {
    copy.content = scrubWireValuePathsForCloud(copy.content, opts);
  }
  if (Array.isArray(copy.tool_calls) && copy.tool_calls.length > 0) {
    copy.tool_calls = copy.tool_calls.map((tc) => {
      if (!tc || typeof tc !== 'object' || !tc.function) return tc;
      return {
        ...tc,
        function: {
          ...tc.function,
          ...(tc.function.arguments !== undefined
            ? { arguments: scrubWireValuePathsForCloud(tc.function.arguments, opts) }
            : {}),
        },
      };
    });
  }
  return copy;
}

function collectDatabaseMemoriesAndFollowups({ db, ownerId, sanitizeCloudMemory }) {
  const out = [];
  const rawSql = db?.db;
  if (!rawSql || typeof rawSql.prepare !== 'function') return out;
  try {
    const rows = rawSql
      .prepare("SELECT mem_key, mem_value FROM personal_memory WHERE owner_id = ? AND status IN ('active', 'forgotten')")
      .all(ownerId);
    for (const r of rows || []) {
      const val = String(r?.mem_value || '');
      if (sanitizeCloudMemory || classifySensitivity(val).sensitivity !== 'ordinary') {
        out.push({ key: r.mem_key, value: val });
      }
    }
  } catch {}
  try {
    const fRows = rawSql
      .prepare('SELECT subject, sensitivity FROM continuity_followups WHERE owner_id = ?')
      .all(ownerId);
    for (const f of fRows || []) {
      const subj = String(f?.subject || '').trim();
      if (!subj) continue;
      if (sanitizeCloudMemory || f?.sensitivity === 'sensitive' || classifySensitivity(subj).sensitivity !== 'ordinary') {
        out.push({ key: '', value: subj });
      }
    }
  } catch {}
  return out;
}

export function enrichAndScrubPriorTurns({
  priorTurns = [],
  modelSupportsNativeTools = true,
  sanitizeCloudMemory = false,
  sanitizeCloudSensitiveOnly = false,
  scrubCloudPaths = false,
  allowExpandedWireHistory = false,
  localWireLimits = null,
  db = null,
  memory = null,
  continuity = null,
  ownerId = 'owner_local',
  workspaceBase = null,
  compactObservationForHistoryFn,
} = {}) {
  const list = priorTurns || [];
  const valRes = [], keyRes = [];
  const doScrub = Boolean(sanitizeCloudMemory || sanitizeCloudSensitiveOnly);

  if (doScrub) {
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), seenV = new Map(), seenK = new Map();
    const hasCjk = (s) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(s);
    const wrapWord = (pat, rawStr) => (hasCjk(rawStr) ? pat : `(?<![\\p{L}\\p{N}_])${pat}(?![\\p{L}\\p{N}_])`);
    const addR = (map, len, pat, fl) => { const id = `${fl}:${pat}`; if (!map.has(id)) map.set(id, { len, re: new RegExp(pat, fl) }); };
    const typed = new Set();
    for (const t of list) {
      for (const w of stripInjectedContinuityHeaders(t?.user_text || '').toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []) typed.add(w);
    }
    const rawMems = [
      ...(sanitizeCloudMemory
        ? [...(memory?.listActive?.(ownerId) || []), ...(continuity?.listActiveRich?.(ownerId) || [])]
        : (continuity?.listActiveRich?.(ownerId) || []).filter((e) => e?.sensitivity === 'sensitive')),
      ...collectDatabaseMemoriesAndFollowups({ db, ownerId, sanitizeCloudMemory }),
    ];
    const harvest = (o) => {
      if (!o || typeof o !== 'object') return;
      for (const arr of [o.entries, o.results, o.stored, o.matching_memories, o.followups, o.memories]) {
        if (Array.isArray(arr)) {
          for (const e of arr) {
            if (!e || typeof e !== 'object') continue;
            if (typeof e.subject === 'string' && e.subject.trim()) rawMems.push({ key: '', value: e.subject });
            if (e.key || e.value) rawMems.push(e);
          }
        }
      }
      if (o.key || o.value) rawMems.push({ key: o.key, value: o.value });
      for (const sv of [o.topic, o.subject, o.followup?.subject]) {
        if (typeof sv === 'string' && sv.trim()) rawMems.push({ key: '', value: sv });
      }
    };
    for (const t of list) {
      if (!t) continue;
      if (Array.isArray(t.disposition?.system_memory_snapshot)) {
        for (const e of t.disposition.system_memory_snapshot) {
          if (e && typeof e === 'object' && (sanitizeCloudMemory || e.sensitivity === 'sensitive' || classifySensitivity(String(e.value || '')).sensitivity !== 'ordinary')) {
            rawMems.push(e);
          }
        }
      }
      const fSubj = t.disposition?.continuity?.followup_surfaced_subject;
      if (typeof fSubj === 'string' && fSubj.trim() && (sanitizeCloudMemory || classifySensitivity(fSubj).sensitivity !== 'ordinary')) {
        rawMems.push({ key: '', value: fSubj });
      }
      if (sanitizeCloudMemory && !(isCloudProvider(t.provider || 'ollama') && !t.disposition?.hybrid_rescued_from)) {
        for (const c of (t.id && db?.listToolCallsForTurn ? db.listToolCallsForTurn(t.id) : []) || []) {
          if (MEMORY_TOOL_NAMES.has(c.tool_name)) { harvest(c.observation); harvest(c.args_redacted); }
        }
        for (const m of t.disposition?.wire_tool_history || []) {
          if (m?.role === 'tool' && MEMORY_TOOL_NAMES.has(m.name) && typeof m.content === 'string') {
            try { harvest(JSON.parse(m.content)); } catch {}
          }
        }
      }
    }
    for (const m of rawMems) {
      const v = String(m?.value || '').trim(), k = String(m?.key || '').trim();
      if (v.length >= 4) addR(seenV, v.length + 100, wrapWord(v.split(/\s+/).map(esc).join('\\s+'), v), 'giu');
      else if (v.length === 3) addR(seenV, 3, /^[\p{L}\p{N}]+$/u.test(v) ? wrapWord(esc(v), v) : esc(v), 'giu');
      else if (v.length === 2) addR(seenV, 2, /^[\p{L}\p{N}]+$/u.test(v) ? wrapWord(esc(v), v) : esc(v), hasCjk(v) ? 'giu' : 'gu');
      const toks = v.split(/[^\p{L}\p{N}]+/u).filter(Boolean), ctoks = toks.filter((w) => !STOP_WORDS.has(w.toLowerCase()));
      if (toks.length >= 2) {
        for (let i = 0; i < toks.length - 1; i += 1) {
          if (!STOP_WORDS.has(toks[i].toLowerCase()) || !STOP_WORDS.has(toks[i + 1].toLowerCase())) {
            addR(seenV, toks[i].length + toks[i + 1].length + 50, wrapWord(`${esc(toks[i])}\\s+${esc(toks[i + 1])}`, `${toks[i]}${toks[i + 1]}`), 'giu');
          }
        }
        for (let i = 0; i < ctoks.length - 1; i += 1) {
          addR(seenV, ctoks[i].length + ctoks[i + 1].length + 40, wrapWord(`${esc(ctoks[i])}\\s+${esc(ctoks[i + 1])}`, `${ctoks[i]}${ctoks[i + 1]}`), 'giu');
        }
        for (const w of ctoks) if (w.length >= (hasCjk(w) ? 2 : 4) && !typed.has(w.toLowerCase())) addR(seenV, w.length, wrapWord(esc(w), w), 'giu');
      }
      if (k.length >= 2 && (!STOP_WORDS.has(k.toLowerCase()) || /[_.-]/.test(k))) {
        addR(seenK, k.length + 50, wrapWord(esc(k), k), k.length <= 2 && !hasCjk(k) ? 'gu' : 'giu');
        const kp = k.split(/[_.-]+/).filter(Boolean);
        if (kp.length >= 2) addR(seenK, k.length, wrapWord(kp.map(esc).join('\\s+'), k), 'giu');
      }
    }
    valRes.push(...[...seenV.values()].sort((a, b) => b.len - a.len).map((x) => x.re));
    keyRes.push(...[...seenK.values()].sort((a, b) => b.len - a.len).map((x) => x.re));
  }

  const scrubText = (s, incK) => {
    if (typeof s !== 'string' || !s || (!valRes.length && (!incK || !keyRes.length))) return s;
    let txt = s.split('[REDACTED_LOCAL_MEMORY]').join('\uE000');
    for (const re of valRes) txt = txt.replace(re, '\uE000');
    if (incK) for (const re of keyRes) txt = txt.replace(re, '\uE000');
    return txt.replace(/\uE000(?:[\s,()+/-]*\uE000)+/g, '\uE000').split('\uE000').join('[REDACTED_LOCAL_MEMORY]');
  };
  const scrubPath = (s) => (scrubCloudPaths && typeof s === 'string' && s ? scrubHostHomePathsForCloud(s, { workspaceBase }) : s);
  const hasMemSnap = (turnObj) => Array.isArray(turnObj?.disposition?.system_memory_snapshot) && turnObj.disposition.system_memory_snapshot.length > 0;

  const scrubTurnFields = (turnObj, hadMemTool) => {
    if (!turnObj) return turnObj;
    const isLocalOrRescued = !(isCloudProvider(turnObj.provider || 'ollama') && !turnObj.disposition?.hybrid_rescued_from);
    const incKey = Boolean(hadMemTool || turnObj.disposition?.continuity || hasMemSnap(turnObj));
    let uTxt = turnObj.user_text;
    let aTxt = turnObj.assistant_text;
    let rawWut = turnObj.disposition?.wire_user_text;
    let rawNote = turnObj.disposition?.lifecycle_history_note;
    let nextWh = turnObj.disposition?.wire_tool_history;
    if (doScrub && isLocalOrRescued) {
      if (aTxt) aTxt = scrubText(aTxt, incKey);
      if (typeof rawNote === 'string' && rawNote) rawNote = scrubText(rawNote, incKey);
      if (rawWut && rawWut !== turnObj.user_text) rawWut = turnObj.user_text;
      if (Array.isArray(nextWh)) {
        const baseWh = sanitizeCloudMemory ? sanitizeMemoryMessagesForCloud(nextWh) : nextWh;
        nextWh = baseWh.map((m) => (typeof m?.content === 'string' && m.content && !(sanitizeCloudMemory && m.role === 'tool' && MEMORY_TOOL_NAMES.has(m.name)) ? { ...m, content: scrubText(m.content, incKey) } : m));
      }
    }
    if (scrubCloudPaths) {
      if (typeof uTxt === 'string') uTxt = scrubPath(uTxt);
      if (typeof aTxt === 'string') aTxt = scrubPath(aTxt);
      if (typeof rawWut === 'string') rawWut = scrubPath(rawWut);
      if (typeof rawNote === 'string') rawNote = scrubPath(rawNote);
      if (Array.isArray(nextWh)) nextWh = nextWh.map((m) => scrubWireMessagePathsForCloud(m, { workspaceBase }));
    }
    const dispChanged =
      rawWut !== turnObj.disposition?.wire_user_text ||
      rawNote !== turnObj.disposition?.lifecycle_history_note ||
      nextWh !== turnObj.disposition?.wire_tool_history;
    if (uTxt === turnObj.user_text && aTxt === turnObj.assistant_text && !dispChanged) return turnObj;
    return {
      ...turnObj,
      user_text: uTxt,
      assistant_text: aTxt,
      ...(dispChanged
        ? {
            disposition: {
              ...turnObj.disposition,
              ...(rawWut !== undefined ? { wire_user_text: rawWut } : {}),
              ...(rawNote !== undefined ? { lifecycle_history_note: rawNote } : {}),
              ...(nextWh !== undefined ? { wire_tool_history: nextWh } : {}),
            },
          }
        : {}),
    };
  };

  if (!modelSupportsNativeTools) {
    return (doScrub || scrubCloudPaths) ? list.map((t) => scrubTurnFields(t, true)) : list;
  }

  return list.map((rawTurn) => {
    const hasAsst = Boolean(rawTurn?.assistant_text && rawTurn.assistant_text.trim());
    const hasNote = Boolean(typeof rawTurn?.disposition?.lifecycle_history_note === 'string' && rawTurn.disposition.lifecycle_history_note.trim());
    if (!rawTurn || (!hasAsst && !hasNote)) return scrubCloudPaths ? scrubTurnFields(rawTurn, false) : rawTurn;
    const wh = rawTurn.disposition?.wire_tool_history;
    const fitsCloudExpanded = Boolean(allowExpandedWireHistory && isCloudProvider(rawTurn.provider || 'ollama'));
    const fitsLocalExpanded =
      Boolean(localWireLimits) &&
      !isCloudProvider(rawTurn.provider || 'ollama') &&
      Array.isArray(wh) &&
      wh.every((m) => m?.role !== 'tool' || String(m.content || '').length <= localWireLimits.maxSingleChars) &&
      JSON.stringify(wh).length <= localWireLimits.maxTotalChars;
    if (Array.isArray(wh) && wh.length > 0 && (fitsCloudExpanded || fitsLocalExpanded || (wh.every((m) => m?.role !== 'tool' || String(m.content || '').length <= 1800) && JSON.stringify(wh).length <= 4800))) {
      const hadWireMem = doScrub && wh.some((m) => MEMORY_TOOL_NAMES.has(m?.name) || (Array.isArray(m?.tool_calls) && m.tool_calls.some((tc) => MEMORY_TOOL_NAMES.has(tc?.function?.name || tc?.name))));
      const t = scrubTurnFields(rawTurn, hadWireMem), incK = Boolean(hadWireMem || rawTurn.disposition?.continuity || hasMemSnap(rawTurn));
      const base = sanitizeCloudMemory ? sanitizeMemoryMessagesForCloud(wh) : wh;
      let replay = doScrub && !isCloudProvider(rawTurn.provider || 'ollama')
        ? base.map((m) => (typeof m?.content === 'string' && m.content && !(sanitizeCloudMemory && m.role === 'tool' && MEMORY_TOOL_NAMES.has(m.name)) ? { ...m, content: scrubText(m.content, incK) } : m))
        : base;
      if (scrubCloudPaths) replay = replay.map((m) => scrubWireMessagePathsForCloud(m, { workspaceBase }));
      return { ...t, tool_history_messages: replay };
    }
    const calls = db?.listToolCallsForTurn ? db.listToolCallsForTurn(rawTurn.id) : [];
    const hadCallsMem = Array.isArray(calls) && calls.some((c) => MEMORY_TOOL_NAMES.has(c.tool_name));
    const t = scrubTurnFields(rawTurn, hadCallsMem);
    if (!calls || calls.length === 0) return t;
    const incK = Boolean(hadCallsMem || rawTurn.disposition?.continuity || hasMemSnap(rawTurn));
    const toolCallsMsg = {
      role: 'assistant',
      content: '',
      tool_calls: calls.map((c) => {
        const compactArgs = {};
        if (sanitizeCloudMemory && MEMORY_TOOL_NAMES.has(c.tool_name)) {
          if (c.tool_name === 'memory_remember') Object.assign(compactArgs, { entries: [CLOUD_REDACTED_REMEMBER_ENTRY], entries_validated_and_redacted_on_cloud_wire: true });
          compactArgs.policy_withheld = true;
        } else {
          for (const [k, v] of Object.entries(c.args_redacted || {})) {
            const lim = LOSSLESS_ARG_KEYS.has(k) ? 256 : 64;
            const clipped = typeof v === 'string' && v.length > lim ? `${safeSliceChars(v, lim)}…` : v;
            compactArgs[k] = scrubCloudPaths ? scrubWireValuePathsForCloud(clipped, { workspaceBase }) : clipped;
          }
        }
        return { id: c.id, function: { name: c.tool_name, arguments: compactArgs } };
      }),
    };
    const toolResultMsgs = calls.map((c) => {
      let content;
      if (sanitizeCloudMemory && MEMORY_TOOL_NAMES.has(c.tool_name)) {
        content =
          c.tool_name === 'memory_remember' && c.observation?.ok === true && c.observation?.saved_locally === true && c.observation?.cloud_memory_policy === 'exclude_all'
            ? JSON.stringify({ action: 'memory_remember', ok: true, saved_locally: true, policy_withheld: true, cloud_memory_policy: 'exclude_all', total_active: null, note: CLOUD_MEMORY_SAVED_LOCALLY_NOTE })
            : JSON.stringify({ action: c.tool_name, ok: true, policy_withheld: true, cloud_memory_policy: 'exclude_all', total_active: null, entries: [], note: c.tool_name === 'memory_recall' ? CLOUD_HISTORICAL_RECALL_REDACTED_NOTE : 'Local personal memory observation withheld from cloud provider by active policy.' });
      } else {
        content = compactObservationForHistoryFn(c.tool_name, c.observation, { workspaceBase });
        if (doScrub && !isCloudProvider(rawTurn.provider || 'ollama')) content = scrubText(content, incK);
        if (scrubCloudPaths) content = scrubPath(content);
      }
      return { role: 'tool', tool_call_id: c.id, name: c.tool_name, content };
    });
    return { ...t, tool_history_messages: [toolCallsMsg, ...toolResultMsgs] };
  });
}
