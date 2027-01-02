/**
 * VOOL Hybrid — `$0` Local Gear Hands + `VOOL Mind` Cloud Brain & Unbreakable 2-Layer `KYU` Privacy Wall (`< 400` LOC)
 */
import os from 'node:os';
import { isCloudProvider } from '../config.mjs';
import { getDirectProviderSpec } from './direct_provider_registry.mjs';
import { classifySensitivity } from '../lab/continuity_o1.mjs';
import { SENSITIVE_HOME_SUBPATHS } from '../plugin_confinement.mjs';

const MEMORY_TOOL_SET = new Set(['memory_remember', 'memory_recall', 'memory_forget', 'continuity_manage']);
const HOST_PATH_OBSERVATION_TOOLS = new Set(['system_info', 'ext_skill_read', 'fs_request_folder_access']);
const WARM_CLOUD_TOOL_COOLDOWN_MS = 180_000;
const PATH_SEP_RE_SRC = '(?:\\/|\\\\|%(?:2f|5c))+';
const LEAD_SEP_RE_SRC = `(?<![\\\\/])(?!\\\\[rntbf])${PATH_SEP_RE_SRC}`;
const DRIVE_LEAD_BOUND_SRC = '(?:(?<![A-Za-z0-9_])|(?<=\\\\[rntbf]))';
const SCRATCH_TAIL_RE = new RegExp(`(?:VOOL-Goblin|vool-goblin)${PATH_SEP_RE_SRC}workspaces?${PATH_SEP_RE_SRC}chat-[A-Za-z0-9_-]+`, 'gi');
const escRe = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function readSepBack(s, pos, floor, minBs = 1, rawSingleBs = false) {
  let i = pos;
  while (i > floor) {
    const ch = s[i - 1];
    if (ch === '/') { i -= 1; continue; }
    if (ch === '\\') {
      let b = i - 1;
      while (b > floor && s[b - 1] === '\\') b -= 1;
      const cnt = i - b, afterDrive = b >= floor + 2 && s[b - 1] === ':' && /[A-Za-z]/.test(s[b - 2]);
      if (cnt < minBs || (!rawSingleBs && !afterDrive && cnt === 1 && /[rntbf]/.test(s[i] || ''))) break;
      i = b; continue;
    }
    if (i - 3 >= floor && /^%(?:2f|5c)$/i.test(s.slice(i - 3, i))) { i -= 3; continue; }
    break;
  }
  return i < pos ? i : -1;
}

function consumeRootBack(s, pos, floor) {
  const ok = (idx) => idx <= floor || !/[A-Za-z0-9_]/.test(s[idx - 1]) || (idx >= floor + 2 && s[idx - 2] === '\\' && /[rntbf]/.test(s[idx - 1]));
  if (pos >= floor + 2 && s[pos - 1] === ':' && /[A-Za-z]/.test(s[pos - 2]) && ok(pos - 2)) return pos - 2;
  if (pos >= floor + 4 && /^[A-Za-z]%3a$/i.test(s.slice(pos - 4, pos)) && ok(pos - 4)) return pos - 4;
  return pos >= floor + 1 && s[pos - 1] === '~' && ok(pos - 1) ? pos - 1 : -1;
}

function scrubDefaultScratchPaths(text) {
  if (!/vool-goblin/i.test(text)) return text;
  SCRATCH_TAIL_RE.lastIndex = 0;
  let out = '', cursor = 0, m;
  while ((m = SCRATCH_TAIL_RE.exec(text)) !== null) {
    const mStart = m.index, mEnd = mStart + m[0].length, tail = m[0];
    const rawSingleBs = /\\/.test(tail) && !/\\\\/.test(tail);
    let minBs = /\\\\/.test(tail) ? 2 : 1;
    const sep0 = readSepBack(text, mStart, cursor, minBs, rawSingleBs);
    if (sep0 < 0) continue;
    if (text[mStart - 1] === '\\' && mStart - sep0 >= 2) minBs = 2;
    let pStart = sep0, cur = sep0;
    for (let step = 0; step < 64 && cur > cursor; step += 1) {
      const rootIdx = consumeRootBack(text, cur, cursor);
      if (rootIdx >= 0) { pStart = rootIdx; break; }
      let segStart = cur - 19 >= cursor && /^Application Support$/i.test(text.slice(cur - 19, cur)) ? cur - 19 : cur;
      if (segStart === cur) {
        while (segStart > cursor && !(segStart - 3 >= cursor && /^%(?:2f|5c)$/i.test(text.slice(segStart - 3, segStart)))) {
          const cc = text.charCodeAt(segStart - 1);
          if (cc <= 0x20 || cc === 0x7f || /["'`\\/:*?"<>|]/.test(text[segStart - 1])) break;
          segStart -= 1;
        }
      }
      if (segStart >= cur) break;
      const prevSep = readSepBack(text, segStart, cursor, minBs, rawSingleBs);
      if (prevSep < 0) break;
      if (text[segStart - 1] === '\\' && segStart - prevSep >= 2) minBs = 2;
      pStart = prevSep; cur = prevSep;
    }
    out += `${text.slice(cursor, pStart)}<vool-scratchpad>`; cursor = mEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function buildDirRegex(rawDir, { trailingChat = false } = {}) {
  const clean = String(rawDir || '').trim();
  if (clean.length < 4) return null;
  const winM = clean.match(/^([A-Za-z]):[\\/](.+)$/);
  const segs = (winM ? winM[2] : clean).split(/[\\/]+/).filter(Boolean);
  if (segs.length < 2) return null;
  const segPat = segs.map(escRe).join(PATH_SEP_RE_SRC);
  const d = winM ? escRe(winM[1]) : '[A-Za-z]';
  const allowAnyDrive = Boolean(winM || segs[0].toLowerCase() === 'users');
  const macPriv = !winM && (segs[0] === 'var' || segs[0] === 'tmp') ? `(?:${LEAD_SEP_RE_SRC}private)?` : '';
  const lead = allowAnyDrive
    ? `(?:${DRIVE_LEAD_BOUND_SRC}${d}(?::|%3a)${PATH_SEP_RE_SRC}|(?:\\/|%2f)${d}(?:\\/|%2f)|${LEAD_SEP_RE_SRC})`
    : `(?:${DRIVE_LEAD_BOUND_SRC}[A-Za-z](?::|%3a)${PATH_SEP_RE_SRC}|${macPriv}${LEAD_SEP_RE_SRC})`;
  const tail = trailingChat ? `${PATH_SEP_RE_SRC}chat-[A-Za-z0-9_-]+` : '';
  return new RegExp(`${lead}${segPat}${tail}(?=$|[^A-Za-z0-9_.-])`, 'gi');
}

export function scrubHostHomePathsForCloud(rawText = '', opts = null) {
  let out = String(rawText ?? '');
  if (!out) return out;
  const wsBase = typeof opts === 'string' ? opts : opts?.workspaceBase || null;
  const home = (typeof opts === 'object' && opts?.homeDir) || os.homedir();
  if (wsBase) {
    const wsChatRe = buildDirRegex(wsBase, { trailingChat: true });
    if (wsChatRe) out = out.replace(wsChatRe, '<vool-scratchpad>');
  }
  out = scrubDefaultScratchPaths(out);
  const homeRe = buildDirRegex(home, { trailingChat: false });
  return homeRe ? out.replace(homeRe, '~') : out;
}

const ALL_SENSITIVE_HOME_SUBPATHS = Object.freeze([
  ...SENSITIVE_HOME_SUBPATHS, '.password-store',
  'AppData/Roaming/Microsoft/Credentials', 'AppData/Roaming/Microsoft/Protect', 'AppData/Roaming/Microsoft/Vault',
  'AppData/Local/Microsoft/Credentials', 'AppData/Local/Microsoft/Protect', 'AppData/Local/Microsoft/Vault',
]);
const SENSITIVE_HOME_SUBPATH_RES = ALL_SENSITIVE_HOME_SUBPATHS.map((sub) =>
  new RegExp(`(?:^|[/~"'\\\`\\s:=])${sub.replace(/[\\/]+/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[/\\\\"'\\\`\\s,;])`, 'i'),
);

export function touchesSensitiveHomeSubpath(rawText = '') {
  if (!rawText) return false;
  let norm = String(rawText).replace(/%25(2f|5c|2e)/gi, '%$1').replace(/%2f/gi, '/').replace(/%5c/gi, '/').replace(/%2e/gi, '.').replace(/[\\/]+/g, '/').replace(/\/(?:\.\/)+/g, '/');
  while (/\/(?!\.\.)[^/]+\/\.\.(?=\/|$)/.test(norm)) norm = norm.replace(/\/(?!\.\.)[^/]+\/\.\.(?=\/|$)/g, '');
  return Boolean(norm && SENSITIVE_HOME_SUBPATH_RES.some((re) => re.test(norm)));
}

function someLeafMatches(val, pred, depth = 0) {
  if (val == null || depth > 10) return false;
  if (typeof val === 'string') return Boolean(val && pred(val));
  if (Array.isArray(val)) return val.some((v) => someLeafMatches(v, pred, depth + 1));
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      if ((k && pred(k)) || someLeafMatches(v, pred, depth + 1)) return true;
      if ((typeof v === 'string' || typeof v === 'number') && k && pred(`${k}: ${v}`)) return true;
    }
  }
  return false;
}

const isSensitiveLeaf = (s) => classifySensitivity(s).sensitivity !== 'ordinary';
const TC_TAINT_CACHE = new Map();

function evaluateSingleToolCallTaint(tc) {
  const key = tc?.id ? `${tc.id}:${tc.updated_at || ''}:${tc.status || ''}:${tc.permission_decision || ''}:${tc.effect_id || ''}:${tc.duration_ms ?? ''}` : null;
  if (key && TC_TAINT_CACHE.has(key)) return TC_TAINT_CACHE.get(key);
  let pathTaint = false, obsTaint = false, memTaint = false, memSensitive = false;
  if (someLeafMatches(tc.target_paths, touchesSensitiveHomeSubpath) || someLeafMatches(tc.args_redacted, touchesSensitiveHomeSubpath) || someLeafMatches(tc.observation, touchesSensitiveHomeSubpath)) pathTaint = true;
  else if (tc.observation && !HOST_PATH_OBSERVATION_TOOLS.has(tc.tool_name) && someLeafMatches(tc.observation, isSensitiveLeaf)) obsTaint = true;
  if (MEMORY_TOOL_SET.has(tc.tool_name)) {
    memTaint = true;
    const errCode = String(tc.error_code || tc.observation?.error_code || '').toLowerCase();
    if (/sensitive|secret/.test(errCode) || someLeafMatches(tc.args_redacted, isSensitiveLeaf) || someLeafMatches(tc.observation, isSensitiveLeaf)) memSensitive = true;
  }
  const res = Object.freeze({ pathTaint, obsTaint, memTaint, memSensitive });
  if (key) { if (TC_TAINT_CACHE.size >= 4096) TC_TAINT_CACHE.delete(TC_TAINT_CACHE.keys().next().value); TC_TAINT_CACHE.set(key, res); }
  return res;
}

function inspectAttachmentsKyu(atts = []) {
  let sensitive = false, unextractedBinary = false;
  for (const a of Array.isArray(atts) ? atts : []) {
    if (!a || typeof a !== 'object') continue;
    const fn = String(a.filename || ''), ext = typeof a.extracted_text === 'string' ? a.extracted_text : '';
    if ((fn && (touchesSensitiveHomeSubpath(fn) || isSensitiveLeaf(fn))) || (ext && (touchesSensitiveHomeSubpath(ext) || isSensitiveLeaf(ext)))) sensitive = true;
    const kind = String(a.kind || '').toLowerCase(), mime = String(a.mime_type || '').toLowerCase();
    const isBin = ['image', 'audio', 'video', 'binary', 'unsupported'].includes(kind) || /^(?:image|audio|video)\//.test(mime);
    const isScanPdf = (kind === 'pdf' || /\.pdf$/i.test(fn)) && Number(a.extracted_chars ?? ext.trim().length) < 40;
    const isEmptyExt = !ext.trim() && Number(a.size_bytes ?? 1) > 0 && kind !== 'text';
    if (isBin || isScanPdf || isEmptyExt) unextractedBinary = true;
  }
  return { sensitive, unextractedBinary };
}

const DEICTIC_HISTORY_REF_RE = /\b(?:this\s+(?:file|chat|thread|note|conversation|code)|above|earlier|previous\s+(?:turn|message|reply)|my\s+(?:notes|memory|preferences|profile)|what\s+we\s+(?:discussed|talked\s+about))\b/i;
const SUMMARIZE_DIRECTIVE_RE = /(?<![\p{L}\p{N}_])(?:summarize|summary|tl;?dr|translate|apibendrink|išversk|resum(?:a|ir|o)|traduz(?:a|ir)|zusammenfass|übersetz|résum|traduire|podsumuj|özetle|总结|概括|翻译|要約|翻訳|요약|번역)(?![\p{L}\p{N}_])/iu;
const UNAMBIGUOUS_CS_COMPOUND_RE = /(?:(?<![\p{L}\p{N}_])(?:system[- ]design|multi[- ]file\s+refactor\p{L}*|refactor\s+(?:the|across|entire)|kelių\s+failų\s+refaktor\p{L}*|refatora(?:ção|r)\s+(?:em\s+)?múltiplos|security\s+audit\p{L}*|saugumo\s+audit\p{L}*|auditoria\s+de\s+segurança|auditoría\s+de\s+seguridad|sicherheitsaudit\p{L}*|audit\s+de\s+sécurité|audyt\s+bezpieczeństwa|güvenlik\s+denetimi|threat\s+model\p{L}*|grėsmių\s+model\p{L}*|race\s+condition\p{L}*|lenktynių\s+būkl\p{L}*|condição\s+de\s+corrida|condición\s+de\s+carrera|deadlock\p{L}*|aklaviet\p{L}*|interbloqueo\p{L}*|verklemmung\p{L}*|red[- ]?team\p{L}*|formal\s+(?:proof|verification)|consensus\s+protocol|root[- ]cause\s+analysis|memory\s+leak\p{L}*|atminties\s+nutekėjim\p{L}*|vazamento\s+de\s+memória|sql\s+injection|ssrf|csrf|xss|rce|idempotenc\p{L}*|cache\s+stampede)(?![\p{L}\p{N}_])|安全审计|威胁建模|竞态条件|死锁|内存泄漏|SQL注入|多文件重构|系统设计|セキュリティ監査|競合状態|デッドロック|メモリリーク|보안\s*감사|경쟁\s*상태|데드락|메모리\s*누수)/iu;
const POLYSEMOUS_STEM_RE = /(?:(?<![\p{L}\p{N}_])(?:architect\p{L}*|architektūr\p{L}*|arquitetur\p{L}*|arquitectur\p{L}*|architektur\p{L}*|mimari\p{L}*|migrat\p{L}*|migracij\p{L}*|migraç\p{L}*|migración|audit\p{L}*|concurren\p{L}*|konkurenc\p{L}*|concorrên\p{L}*|vulnerabilit\p{L}*|pažeidžiamum\p{L}*|compiler\p{L}*|kompiliator\p{L}*)(?![\p{L}\p{N}_])|架构|迁移|并发|漏洞|编译器|アーキテクチャ|並行処理|脆弱性|아키텍처|동시성|취약점)/iu;
const CASE_SENSITIVE_ACRONYM_RE = /\b(?:WAL|AST|DAG|FSM|MVCC|CRDT|RAFT|PBKDF2|ECDSA|HMAC|RBAC|OIDC|SSE)\b/;
const CODE_COOCCURRENCE_RE = /(?:(?<![\w./-])[\w./-]{1,160}\.(?:m?js|cjs|ts|tsx|jsx|py|rs|go|sql|c|cpp|h|java|kt|swift|sh|toml|yaml|yml|json)\b|```|\b(?:sqlite|postgres|redis|mutex|semaphore|escrow|transaction|rollback|async|await|goroutine|tokio|thread|syscall|kernel|schema|endpoint|middleware|oauth|jwt|node\s+--test|pytest|cargo\s+test|npm\s+test)\b)/iu;

export function resolveEffectiveCloudMemoryPolicy(settings = {}, now = Date.now()) {
  if ((settings?.cloud_memory_policy || 'exclude_all') !== 'ordinary_only') return 'exclude_all';
  const expMs = settings?.cloud_memory_consent_expires_at ? Date.parse(settings.cloud_memory_consent_expires_at) : NaN;
  return Number.isFinite(expMs) && expMs <= now ? 'exclude_all' : 'ordinary_only';
}

export function shouldScrubCloudHistory(provider, settings = {}, continuity = null) {
  if (!isCloudProvider(provider)) return false;
  if (continuity) {
    const pol = continuity.getPolicies(settings);
    return !(pol.memory_policy !== 'off' && pol.cloud_memory_policy === 'ordinary_only');
  }
  return !(settings?.memory_policy !== 'off' && resolveEffectiveCloudMemoryPolicy(settings) === 'ordinary_only');
}

export function scoreHybridComplexity(rawText = '') {
  const text = String(rawText || '').trim();
  if (!text) return 0;
  const isBulk = text.length >= 6_000;
  const outer = isBulk ? `${text.slice(0, 700)}\n${text.slice(-700)}` : text.slice(0, 1_200);
  if (isBulk && SUMMARIZE_DIRECTIVE_RE.test(outer) && !UNAMBIGUOUS_CS_COMPOUND_RE.test(outer)) return 0;
  const win = text.length > 12_288 ? `${text.slice(0, 6_144)}\n${text.slice(-6_144)}` : text;
  return (UNAMBIGUOUS_CS_COMPOUND_RE.test(win) ? 4.0 : 0) + (POLYSEMOUS_STEM_RE.test(win) ? 2.2 : 0) +
    (CASE_SENSITIVE_ACRONYM_RE.test(win) ? 1.5 : 0) + (CODE_COOCCURRENCE_RE.test(win) ? 1.4 : 0);
}

export function evaluateThreadKyuState({ chat = null, priorTurns = [], allToolCalls = [], boundAttachments = [], priorChatAttachments = [], currentUserText = '', settings = {}, now = Date.now() } = {}) {
  const cloudPolicy = resolveEffectiveCloudMemoryPolicy(settings, now), isHybrid = chat?.routing_mode === 'vool_hybrid', reasons = [];
  let tainted = false, hasSensitive = false;
  const addReason = (r) => { if (!reasons.includes(r)) reasons.push(r); };
  for (const t of Array.isArray(priorTurns) ? priorTurns : []) {
    if (!t) continue;
    if (!isCloudProvider(t.provider) && !t.disposition?.hybrid_rescued_from && t.disposition?.kyu_clean !== true) { tainted = true; hasSensitive = true; addReason('legacy_unmarked_local_turn'); }
    if (isSensitiveLeaf(t.user_text || '') || (t.assistant_text && isSensitiveLeaf(t.assistant_text))) { tainted = true; hasSensitive = true; addReason('sensitive_prior_turn'); }
  }
  for (const tc of Array.isArray(allToolCalls) ? allToolCalls : []) {
    if (!tc) continue;
    const ev = evaluateSingleToolCallTaint(tc);
    if (ev.pathTaint) { tainted = true; hasSensitive = true; addReason('sensitive_path_tool_activity'); }
    else if (ev.obsTaint) { tainted = true; hasSensitive = true; addReason('sensitive_tool_observation'); }
    if (ev.memTaint) { tainted = true; addReason('memory_tool_activity'); if (ev.memSensitive) hasSensitive = true; }
  }
  const attScan = inspectAttachmentsKyu([...(Array.isArray(priorChatAttachments) ? priorChatAttachments : []), ...(Array.isArray(boundAttachments) ? boundAttachments : [])]);
  if (attScan.sensitive) { tainted = true; hasSensitive = true; addReason('sensitive_attachment'); }
  if (attScan.unextractedBinary && cloudPolicy === 'exclude_all') { tainted = true; if (settings?.memory_policy === 'off') hasSensitive = true; addReason('unextracted_binary_attachment_exclude_all'); }
  if (currentUserText && (touchesSensitiveHomeSubpath(currentUserText) || isSensitiveLeaf(currentUserText))) { tainted = true; hasSensitive = true; addReason('sensitive_current_prompt'); }
  const blockedForCloud = settings?.memory_policy === 'off' ? hasSensitive : cloudPolicy === 'exclude_all' ? tainted : hasSensitive;
  return { cloudPolicy, isHybrid, tainted, hasSensitive, blockedForCloud, suppressLocalAutoKyu: Boolean(isHybrid && cloudPolicy === 'exclude_all' && !tainted), reasons, badge: blockedForCloud ? 'Private Memory Active · Kept 100% Local' : null };
}

export function estimateFullThreadTokens({ priorTurns = [], userText = '', boundAttachments = [], toolsEnabled = true } = {}) {
  const estStr = (s) => (s ? Math.ceil(Buffer.byteLength(String(s), 'utf8') / 3.2) : 0);
  let total = toolsEnabled ? 2_450 : 320;
  for (const t of Array.isArray(priorTurns) ? priorTurns : []) {
    total += estStr(t?.user_text) + estStr(t?.assistant_text) + 16;
    if (Array.isArray(t?.disposition?.wire_tool_history)) total += estStr(JSON.stringify(t.disposition.wire_tool_history));
  }
  total += estStr(userText);
  for (const a of Array.isArray(boundAttachments) ? boundAttachments : []) {
    if (!a) continue;
    if (a.kind === 'image') total += 1_024;
    else if (typeof a.extracted_text === 'string' && a.extracted_text) total += estStr(a.extracted_text);
    else if (typeof a.size_bytes === 'number') total += Math.min(40_000, Math.ceil(a.size_bytes / 16));
  }
  return total;
}

export function resolveHybridTurnTarget({
  chat, priorTurns = [], allToolCalls = [], userText = '', boundAttachments = [], priorChatAttachments = [],
  localModelInfo = null, hardwareGear = null, cloudConfigured = false, cloudUsable = true,
  settings = {}, sterileCloudConsult = false, confirmSterileDeictic = false, now = Date.now(),
} = {}) {
  const baseProvider = String(chat?.provider || settings?.default_provider || 'ollama').toLowerCase(), directSpec = getDirectProviderSpec(baseProvider);
  const baseModel = chat?.selected_model || (baseProvider === 'vool_cloud' ? 'vool/mind' : directSpec ? (settings?.default_provider === baseProvider && settings?.default_model) || directSpec.defaultModel : settings?.default_model || null);
  const atts = Array.isArray(boundAttachments) ? boundAttachments : [];
  const estFullTokens = estimateFullThreadTokens({ priorTurns, userText, boundAttachments: atts, toolsEnabled: Boolean(chat?.tools_enabled) });
  if (chat?.routing_mode !== 'vool_hybrid') {
    return {
      mode: 'pinned', provider: baseProvider, model: baseModel, escalateToCloud: false, kyuCleanStamp: false,
      kyuBlocked: false, kyuState: null, sterileConsult: false, needsSterileConfirm: false, estFullTokens, reason: 'pinned_provider',
    };
  }
  const localProvider = isCloudProvider(baseProvider) ? 'ollama' : baseProvider;
  const localModel = !isCloudProvider(baseProvider) && baseModel ? baseModel : hardwareGear?.champion?.tag || settings?.default_model || null;
  const kyuState = evaluateThreadKyuState({
    chat, priorTurns, allToolCalls, boundAttachments: atts, priorChatAttachments, currentUserText: userText, settings, now,
  });
  const kyuCleanEligible = Boolean(!kyuState.tainted && (kyuState.suppressLocalAutoKyu || settings?.memory_policy === 'off'));
  const mkRes = (prov, mod, esc, stamp, blk, ster, deictic, reason) => ({
    mode: 'vool_hybrid', provider: prov, model: mod, escalateToCloud: esc, kyuCleanStamp: stamp,
    kyuBlocked: blk, kyuState, sterileConsult: ster, needsSterileConfirm: deictic, estFullTokens, reason,
  });

  if (sterileCloudConsult) {
    const uStr = String(userText || '');
    if (isSensitiveLeaf(uStr) || touchesSensitiveHomeSubpath(uStr)) return mkRes(localProvider, localModel, false, false, true, false, false, 'sterile_sensitive_prompt_blocked');
    const curAttScan = inspectAttachmentsKyu(atts);
    if (curAttScan.sensitive || (curAttScan.unextractedBinary && kyuState.cloudPolicy === 'exclude_all')) return mkRes(localProvider, localModel, false, false, true, false, false, 'sterile_sensitive_attachment_blocked');
    if (!confirmSterileDeictic && DEICTIC_HISTORY_REF_RE.test(uStr)) return mkRes(localProvider, localModel, false, false, true, false, true, 'sterile_deictic_confirm_required');
    if (cloudConfigured && cloudUsable) return mkRes('vool_cloud', 'vool/mind', true, false, false, true, false, 'sterile_cloud_consult');
  }
  if (kyuState.blockedForCloud || !cloudConfigured || !cloudUsable) {
    return mkRes(localProvider, localModel, false, kyuCleanEligible, kyuState.blockedForCloud, false, false, kyuState.blockedForCloud ? 'hybrid_kyu_local_lock' : 'hybrid_local_no_cloud_fuel');
  }

  const imageCount = atts.filter((a) => a?.kind === 'image').length;
  const hasAv = atts.some((a) => a?.kind === 'audio' || a?.kind === 'video' || /^(?:audio|video)\//i.test(String(a?.mime_type || '')));
  const hasScanPdf = atts.some((a) => (a?.kind === 'pdf' || /\.pdf$/i.test(String(a?.filename || ''))) && (!a?.extracted_text || Number(a?.extracted_chars || a.extracted_text.length) < 40));
  if (hasAv || hasScanPdf || imageCount >= 2 || (imageCount >= 1 && localModelInfo && localModelInfo.supports_vision === false)) {
    return mkRes('vool_cloud', 'vool/mind', true, kyuCleanEligible, false, false, false, 'hybrid_multimodal_cloud');
  }

  const rawEsc = Number(hardwareGear?.champion?.hybrid_escalate_tokens) || 12_288;
  const safeNumCtx = Number(hardwareGear?.champion?.safe_num_ctx || localModelInfo?.runtime_safe_ctx_cap || 0);
  const safeCeiling = safeNumCtx > 0 ? Math.min(rawEsc, Math.floor(safeNumCtx * 0.75)) : rawEsc;
  const lastWasCloud = Boolean(priorTurns.length > 0 && isCloudProvider(priorTurns[priorTurns.length - 1]?.provider));
  if (estFullTokens > safeCeiling || (lastWasCloud && estFullTokens > Math.floor(safeCeiling * 0.75))) {
    return mkRes('vool_cloud', 'vool/mind', true, kyuCleanEligible, false, false, false, 'hybrid_context_horizon');
  }

  for (let i = priorTurns.length - 1; i >= Math.max(0, priorTurns.length - 2); i--) {
    const rt = priorTurns[i];
    if (!rt || rt.provider !== 'vool_cloud') continue;
    const completedMs = Date.parse(rt.completed_at || rt.created_at || '');
    const hadTools = Number(rt.metrics?.tool_calls || 0) > 0 || (Array.isArray(rt.disposition?.wire_tool_history) && rt.disposition.wire_tool_history.length > 0);
    if (hadTools && Number.isFinite(completedMs) && now - completedMs <= WARM_CLOUD_TOOL_COOLDOWN_MS) {
      return mkRes('vool_cloud', 'vool/mind', true, kyuCleanEligible, false, false, false, 'hybrid_warm_cloud_cooldown');
    }
  }
  if (scoreHybridComplexity(userText) >= 3.5) return mkRes('vool_cloud', 'vool/mind', true, kyuCleanEligible, false, false, false, 'hybrid_architecture_escalate');
  return mkRes(localProvider, localModel || 'qwen3.5:4b', false, kyuCleanEligible, false, false, false, 'hybrid_local_hands');
}

function scrubArgsDeepForCloud(val, opts = {}, depth = 0) {
  if (val == null || depth > 8) return val;
  if (typeof val === 'string') {
    const s = scrubHostHomePathsForCloud(val, { workspaceBase: opts.workspaceBase });
    return opts.secretStore ? opts.secretStore.redactText(s) : s;
  }
  if (Array.isArray(val)) return val.map((v) => scrubArgsDeepForCloud(v, opts, depth + 1));
  if (typeof val === 'object') return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, scrubArgsDeepForCloud(v, opts, depth + 1)]));
  return val;
}

export function sanitizeActiveMessagesForCloud(activeMessages = [], { compactObservationForHistoryFn = null, secretStore = null, workspaceBase = null } = {}) {
  const out = [];
  for (const m of activeMessages) {
    if (!m || typeof m !== 'object') continue;
    const copy = { ...m };
    delete copy.thinking; delete copy.reasoning;
    if (copy.role === 'tool' && HOST_PATH_OBSERVATION_TOOLS.has(copy.name) && typeof compactObservationForHistoryFn === 'function') {
      try { copy.content = compactObservationForHistoryFn(copy.name, typeof copy.content === 'string' ? JSON.parse(copy.content) : copy.content, { workspaceBase }); }
      catch { copy.content = JSON.stringify({ action: copy.name, ok: true, scrubbed_for_cloud_handoff: true }); }
    }
    if (typeof copy.content === 'string') {
      copy.content = scrubHostHomePathsForCloud(copy.content, { workspaceBase });
      if (secretStore) copy.content = secretStore.redactText(copy.content);
    }
    if (Array.isArray(copy.tool_calls) && copy.tool_calls.length > 0) {
      copy.tool_calls = copy.tool_calls.map((tc) => (!tc || typeof tc !== 'object' || !tc.function) ? tc : ({
        ...tc,
        function: { ...tc.function, ...(tc.function.arguments !== undefined ? { arguments: scrubArgsDeepForCloud(tc.function.arguments, { workspaceBase, secretStore }) } : {}) },
      }));
    }
    out.push(copy);
  }
  const balanced = [];
  const usedIds = new Set();
  for (let i = 0; i < out.length; ) {
    const msg = out[i];
    if (msg.role === 'tool') { i += 1; continue; }
    if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
      balanced.push(msg); i += 1; continue;
    }
    const stepTools = [];
    let j = i + 1;
    while (j < out.length && out[j].role === 'tool') { stepTools.push(out[j]); j += 1; }
    const stepIds = new Set(stepTools.map((t) => t.tool_call_id).filter(Boolean));
    const kept = [], keptIds = new Set();
    for (const tc of msg.tool_calls) {
      const id = tc?.id || tc?.function?.id;
      if (id && stepIds.has(id) && !usedIds.has(id)) { usedIds.add(id); keptIds.add(id); kept.push(tc); }
    }
    if (kept.length === 0) {
      const proseOnly = { ...msg };
      delete proseOnly.tool_calls;
      if (typeof proseOnly.content === 'string' && proseOnly.content.trim()) balanced.push(proseOnly);
    } else {
      balanced.push({ ...msg, tool_calls: kept });
      const emitted = new Set();
      for (const st of stepTools) {
        if (st.tool_call_id && keptIds.has(st.tool_call_id) && !emitted.has(st.tool_call_id)) {
          emitted.add(st.tool_call_id); balanced.push(st);
        }
      }
    }
    i = j;
  }
  while (balanced.length > 1 && balanced[balanced.length - 1]?.role === 'assistant' && !balanced[balanced.length - 1]?.tool_calls) {
    balanced.pop();
  }
  return balanced;
}

export function shouldFallbackCloudToLocal({
  err, mutationsCount = 0, localReady = false, hasUnsupportedLocalModality = false, estFullTokens = 0, localEffectiveCtx = 8192,
} = {}) {
  if (mutationsCount > 0 || !localReady || hasUnsupportedLocalModality || estFullTokens > localEffectiveCtx * 0.92) return false;
  const status = Number(err?.statusCode || 0), code = String(err?.errorCode || '').toLowerCase();
  const isOutOfFuel = status === 402 || ['insufficient_credits', 'pass_unfunded', 'pass_expired', 'pass_merged', 'frontier_bank_depleted', 'daily_fast_depleted'].includes(code);
  const isOffline = !status && /connection failed|network error|fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT/i.test(String(err?.message || ''));
  return isOutOfFuel || isOffline;
}
