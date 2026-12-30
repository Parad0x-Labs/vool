/**
 * VOOL Goblin — Legacy Local LLM Bare-JSON / `<tool_call>` Leak Recovery (`ollama` & `local_openai`)
 *
 * Security & Precision Invariants (`< 400` LOC):
 *   1. Local-only (`ollama`, `local_openai`) when native `response.toolCalls` is empty.
 *   2. Whole-message envelope only (`{...}`, fenced ```json ... ```, or `<tool_call>...</tool_call>`):
 *      rejects mixed prose + JSON without blocking inner Markdown backticks inside JSON string values.
 *   3. Unique turn+step-scoped fallback IDs (`call_${turnId.slice(-6)}_s${step}_${i+1}`) + collision dedup.
 *   4. Structured `unknown_tool` self-correction on explicit tool-call envelopes (`<tool_call>`, `tool_calls`,
 *      `goblin_tool_calls`, `function` wrapper, or ```tool_call), while never hijacking bare user JSON prose.
 */

const DIRECT_CALL_ALLOWED_KEYS = new Set(['name', 'arguments', 'parameters', 'id', 'type', 'tool_call_id']);
const FUNCTION_WRAPPER_ALLOWED_KEYS = new Set(['id', 'type', 'function', 'tool_call_id']);
const TOOL_IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_:-]{1,63}$/;

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

export function unwrapWholeToolEnvelope(rawText) {
  let s = String(rawText || '').trim();
  if (!s) return { inner: null, explicitTag: false };
  let explicitTag = false;
  for (let pass = 0; pass < 2; pass += 1) {
    const xmlMatch = s.match(/^<tool_calls?>[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*<\/tool_calls?>$/i);
    if (xmlMatch) {
      s = xmlMatch[1].trim();
      explicitTag = true;
      continue;
    }
    if (s.startsWith('```') && s.endsWith('```')) {
      const fenceMatch = s.match(/^```(json|tool_call|tool_code)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/i);
      if (!fenceMatch) return { inner: null, explicitTag: false };
      if (/^tool_(?:call|code)$/i.test(fenceMatch[1] || '')) explicitTag = true;
      s = fenceMatch[2].trim();
      continue;
    }
    break;
  }
  return { inner: s, explicitTag };
}

function parseCallArguments(rawArgs) {
  if (isPlainObject(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function mintUniqueRecoveredId(rawId, index, turnSlug, stepNum, usedIds) {
  const base = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : `call_${turnSlug}_s${stepNum}_${index + 1}`;
  let cand = base;
  let dup = 2;
  while (usedIds.has(cand)) {
    cand = `${base}_${turnSlug}_s${stepNum}_${dup++}`;
  }
  usedIds.add(cand);
  return cand;
}

function parseSingleLeakedCallItem(item, index, allowedToolNames, { allowUnknownTool = false, turnSlug, stepNum, usedIds }) {
  if (!isPlainObject(item)) return null;
  const keys = Object.keys(item);
  if (keys.length === 0) return null;

  // Case A: OpenAI function-wrapper item `{"type":"function","function":{"name":"...","arguments":{...}}}`
  if ('function' in item) {
    if (!keys.every((k) => FUNCTION_WRAPPER_ALLOWED_KEYS.has(k))) return null;
    if (item.type !== undefined && item.type !== 'function' && item.type !== 'tool_call') return null;
    const fn = item.function;
    if (!isPlainObject(fn)) return null;
    const fnKeys = Object.keys(fn);
    if (!fnKeys.every((k) => k === 'name' || k === 'arguments' || k === 'parameters')) return null;
    if (typeof fn.name !== 'string' || !TOOL_IDENTIFIER_RE.test(fn.name)) return null;
    if (!('arguments' in fn) && !('parameters' in fn)) return null;
    const args = parseCallArguments('arguments' in fn ? fn.arguments : fn.parameters);
    if (!args) return null;
    return {
      tool_call_id: mintUniqueRecoveredId(item.id || item.tool_call_id, index, turnSlug, stepNum, usedIds),
      name: fn.name,
      arguments: args,
      parseError: null,
      origin: 'recovered_local_text_json',
    };
  }

  // Case B: Direct call object `{"name":"<tool>","arguments":{...}}`
  if (!keys.every((k) => DIRECT_CALL_ALLOWED_KEYS.has(k))) return null;
  if (item.type !== undefined && item.type !== 'function' && item.type !== 'tool_call') return null;
  if (typeof item.name !== 'string' || !TOOL_IDENTIFIER_RE.test(item.name)) return null;
  const explicitCallHint = allowUnknownTool || item.type === 'function' || item.type === 'tool_call' || typeof item.tool_call_id === 'string';
  if (!allowedToolNames.has(item.name) && !explicitCallHint) return null;
  if (!('arguments' in item) && !('parameters' in item)) return null;
  if ('arguments' in item && 'parameters' in item) return null;
  const args = parseCallArguments('arguments' in item ? item.arguments : item.parameters);
  if (!args) return null;
  return {
    tool_call_id: mintUniqueRecoveredId(item.tool_call_id || item.id, index, turnSlug, stepNum, usedIds),
    name: item.name,
    arguments: args,
    parseError: null,
    origin: 'recovered_local_text_json',
  };
}

export function extractLeakedLocalTextToolProposals({
  contentText,
  allowedToolNames,
  turnId = '',
  step = 1,
  seenIds = null,
}) {
  if (!allowedToolNames || typeof allowedToolNames.has !== 'function') return null;
  const { inner: candidate, explicitTag } = unwrapWholeToolEnvelope(contentText);
  if (!candidate || !candidate.startsWith('{') || !candidate.endsWith('}')) return null;

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const turnSlug = String(turnId || '').replace(/[^A-Za-z0-9]/g, '').slice(-6) || 'local';
  const stepNum = Math.max(1, Math.floor(Number(step) || 1));
  const usedIds = seenIds instanceof Set ? seenIds : new Set();

  const topKeys = Object.keys(parsed);
  if (topKeys.length === 1 && (topKeys[0] === 'tool_calls' || topKeys[0] === 'goblin_tool_calls')) {
    const arr = parsed[topKeys[0]];
    if (!Array.isArray(arr) || arr.length === 0 || arr.length > 16) return null;
    const out = [];
    for (let i = 0; i < arr.length; i += 1) {
      const call = parseSingleLeakedCallItem(arr[i], i, allowedToolNames, {
        allowUnknownTool: true,
        turnSlug,
        stepNum,
        usedIds,
      });
      if (!call) return null;
      out.push(call);
    }
    return out;
  }

  const single = parseSingleLeakedCallItem(parsed, 0, allowedToolNames, {
    allowUnknownTool: explicitTag,
    turnSlug,
    stepNum,
    usedIds,
  });
  return single ? [single] : null;
}
