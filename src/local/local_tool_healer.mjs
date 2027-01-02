/**
 * VOOL Goblin — Deterministic `< 1 ms` Local Tool-JSON & Relative-Indent `fs_edit` Healer
 *
 * Strictly `<= 400` LOC, `0` external npm dependencies, `0` LLM sub-calls (`0` KV-cache wipes).
 *
 * Responsibilities:
 *   1. `healMalformedToolCallJson`: Repairs common local `4B`/`9B` JSON formatting glitches
 *      (markdown code fences, trailing commas, unescaped raw `\n`/`\r`/`\t` inside string literals,
 *      Python `True`/`False`/`None` literals outside strings) while failing closed on malformed structures.
 *   2. `findIndentationNormalizedUniqueSpan`: When exact + CRLF `fs_edit` matching both miss, searches
 *      multi-line (`>= 2` non-empty lines) candidates preserving exact relative indentation & non-whitespace
 *      tokens, failing closed on `0` matches (`not_found`) or `>= 2` matches (`ambiguous`), and re-indenting
 *      `newText` to match the file's actual base indentation and line endings.
 */

export function healMalformedToolCallJson(rawInput) {
  if (typeof rawInput !== 'string') return { ok: false, value: null, healed: false };
  let s = rawInput.trim();
  if (!s) return { ok: false, value: null, healed: false };

  // Strip optional ```json ... ``` fences emitted by small local GGUF/MLX models
  const fenceMatch = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) s = fenceMatch[1].trim();

  const firstBrace = s.indexOf('{');
  const lastBrace = s.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    return { ok: false, value: null, healed: false };
  }
  s = s.slice(firstBrace, lastBrace + 1);

  try {
    const direct = JSON.parse(s);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return { ok: true, value: direct, healed: true };
    }
  } catch {}

  // Single-pass state machine: escape raw control chars inside strings; outside strings strip trailing commas & fix Python booleans
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        esc = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inStr = false;
        continue;
      }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
    } else {
      if (ch === '"') {
        out += ch;
        inStr = true;
        continue;
      }
      if (ch === ',') {
        let j = i + 1;
        while (j < s.length && (s[j] === ' ' || s[j] === '\t' || s[j] === '\r' || s[j] === '\n')) j += 1;
        if (s[j] === '}' || s[j] === ']') continue;
      }
      out += ch;
    }
  }

  // Replace unquoted Python True / False / None value tokens outside string literals
  const pyFixed = out.replace(/([:,\[][\s]*)\b(True|False|None)\b(?=[\s,}\]])/g, (_m, pfx, lit) => {
    const mapped = lit === 'True' ? 'true' : lit === 'False' ? 'false' : 'null';
    return `${pfx}${mapped}`;
  });

  try {
    const parsed = JSON.parse(pyFixed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, value: parsed, healed: true };
    }
  } catch {}
  return { ok: false, value: null, healed: false };
}

function measureIndentCols(ws, tabWidth = 2) {
  let cols = 0;
  for (let i = 0; i < ws.length; i += 1) {
    cols += ws[i] === '\t' ? tabWidth : 1;
  }
  return cols;
}

function splitLinesWithOffsets(rawText) {
  const lines = [];
  let lineStart = 0;
  for (let i = 0; i < rawText.length; i += 1) {
    if (rawText[i] === '\n') {
      const contentEnd = i > lineStart && rawText[i - 1] === '\r' ? i - 1 : i;
      lines.push({
        start: lineStart,
        contentEnd,
        nextStart: i + 1,
        text: rawText.slice(lineStart, contentEnd),
      });
      lineStart = i + 1;
    }
  }
  lines.push({
    start: lineStart,
    contentEnd: rawText.length,
    nextStart: rawText.length,
    text: rawText.slice(lineStart),
  });
  return lines;
}

function analyzeIndentShape(rawLines) {
  const trimmedRight = rawLines.map((l) => l.replace(/[ \t]+$/, ''));
  let minCols = Infinity;
  let minPrefix = '';
  let nonEmptyCount = 0;
  for (const line of trimmedRight) {
    if (line.length === 0) continue;
    nonEmptyCount += 1;
    const ws = (line.match(/^[ \t]*/) || [''])[0];
    const cols = measureIndentCols(ws);
    if (cols < minCols) {
      minCols = cols;
      minPrefix = ws;
    }
  }
  if (!Number.isFinite(minCols)) minCols = 0;
  const relLines = trimmedRight.map((line) => {
    if (line.length === 0) return { empty: true, relCols: 0, body: '' };
    const ws = (line.match(/^[ \t]*/) || [''])[0];
    return {
      empty: false,
      relCols: measureIndentCols(ws) - minCols,
      body: line.slice(ws.length),
    };
  });
  return { nonEmptyCount, minCols, minPrefix, relLines };
}

export function findIndentationNormalizedUniqueSpan(curText, oldText, newText) {
  if (typeof curText !== 'string' || typeof oldText !== 'string' || typeof newText !== 'string') {
    return { status: 'not_found' };
  }
  const cleanOld = oldText.replace(/\r\n/g, '\n');
  let oldLines = cleanOld.split('\n');
  const hadTrailingNewline = cleanOld.endsWith('\n') && oldLines[oldLines.length - 1] === '';
  if (hadTrailingNewline) oldLines = oldLines.slice(0, -1);
  if (oldLines.length < 2 || oldLines.length > 400) return { status: 'not_found' };

  const oldShape = analyzeIndentShape(oldLines);
  if (oldShape.nonEmptyCount < 2) return { status: 'not_found' };

  const fileLines = splitLinesWithOffsets(curText);
  if (fileLines.length < oldLines.length) return { status: 'not_found' };

  const firstIdx = oldShape.relLines.findIndex((r) => !r.empty);
  const firstBody = oldShape.relLines[firstIdx].body;
  const matches = [];

  for (let start = 0; start <= fileLines.length - oldLines.length; start += 1) {
    const probeLine = fileLines[start + firstIdx].text.replace(/[ \t]+$/, '').replace(/^[ \t]*/, '');
    if (probeLine !== firstBody) continue;

    const windowTexts = [];
    for (let k = 0; k < oldLines.length; k += 1) windowTexts.push(fileLines[start + k].text);
    const candShape = analyzeIndentShape(windowTexts);
    let ok = true;
    for (let k = 0; k < oldLines.length; k += 1) {
      const a = oldShape.relLines[k];
      const b = candShape.relLines[k];
      if (a.empty !== b.empty) { ok = false; break; }
      if (!a.empty && (a.body !== b.body || a.relCols !== b.relCols)) { ok = false; break; }
    }
    if (ok) {
      matches.push({ start, endLineIdx: start + oldLines.length - 1, candMinPrefix: candShape.minPrefix });
      if (matches.length >= 2) return { status: 'ambiguous' };
    }
  }

  if (matches.length === 0) return { status: 'not_found' };
  const m = matches[0];
  const rawStart = fileLines[m.start].start;
  const rawEnd = hadTrailingNewline ? fileLines[m.endLineIdx].nextStart : fileLines[m.endLineIdx].contentEnd;
  const matchedSlice = curText.slice(rawStart, rawEnd);
  const eol = matchedSlice.includes('\r\n') || (!matchedSlice.includes('\n') && curText.includes('\r\n')) ? '\r\n' : '\n';

  const cleanNew = newText.replace(/\r\n/g, '\n');
  let newLines = cleanNew.split('\n');
  const newHadTrailingNl = cleanNew.endsWith('\n') && newLines[newLines.length - 1] === '';
  if (newHadTrailingNl) newLines = newLines.slice(0, -1);

  const oldPrefixLen = oldShape.minPrefix.length;
  const useTabs = m.candMinPrefix.includes('\t');
  const reindented = newLines.map((line) => {
    if (!line.trim()) return '';
    if (oldPrefixLen > 0 && line.startsWith(oldShape.minPrefix)) {
      return m.candMinPrefix + line.slice(oldPrefixLen);
    }
    const ws = (line.match(/^[ \t]*/) || [''])[0];
    const relCols = Math.max(0, measureIndentCols(ws) - oldShape.minCols);
    const extraWs = useTabs ? '\t'.repeat(Math.floor(relCols / 2)) + ' '.repeat(relCols % 2) : ' '.repeat(relCols);
    return m.candMinPrefix + extraWs + line.slice(ws.length);
  });

  let normalizedNew = reindented.join(eol);
  if (hadTrailingNewline || newHadTrailingNl) {
    if (hadTrailingNewline) normalizedNew += eol;
  }

  return { status: 'unique', rawStart, rawEnd, normalizedNew };
}
