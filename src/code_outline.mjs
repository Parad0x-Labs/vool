/**
 * Smart Code & Document Symbol-Skeleton Slicer (`<= 10,200` content chars -> `<= 11,200` wire JSON chars)
 *
 * Eliminates single-file Turn-2 `DB_COMPACT_FALLBACK` KV-cache cliffs (`CACHE-04`) when a model calls
 * unsliced `fs_read` on a large file:
 *   - Head: whole lines up to ~5,200 chars (`1..headEndLine`)
 *   - Middle Symbol-Skeleton: compact `L<line>: <declaration>` outline of omitted middle lines (up to ~2,200 chars)
 *   - Tail: trailing whole lines up to ~2,000 chars (`tail_included: true`, preserving EOF assertions like `B06`)
 */

const SYMBOL_DECL_RE =
  /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\b|class\b|interface\b|type\s+[A-Za-z_$][\w$]*\s*=|enum\b|struct\b|impl\b|trait\b|pub\s+(?:async\s+)?(?:fn|struct|enum|trait|mod|type)\b|fn\s+[A-Za-z_]\w*|def\s+[A-Za-z_]\w*|func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|new\s+Class\b|Object\.freeze\b))/;

const METHOD_LIKE_DECL_RE =
  /^(?: {2,4}|\t)(?:static\s+)?(?:async\s+)?(?:#?[A-Za-z_$][\w$]*)\s*\([^;]*\)\s*\{/;

const MD_HEADING_RE = /^#{1,4}\s+\S/;
const CODE_SYNTAX_HINT_RE =
  /^#!|^\s*(?:import\s+|from\s+[\w.]+\s+import\b|export\s+|def\s+|class\s+|function\s+|(?:const|let|var)\s+[A-Za-z_$]|pub\s+(?:fn|struct|mod)|fn\s+[A-Za-z_]|package\s+[A-Za-z_])/;

function sliceHeadSafe(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  let cut = maxChars;
  if (cut > 0) {
    const c = s.charCodeAt(cut - 1);
    if (c >= 0xd800 && c <= 0xdbff) cut -= 1;
  }
  return s.slice(0, cut);
}

function sliceTailSafe(text, tailChars) {
  const s = String(text ?? '');
  if (s.length <= tailChars) return s;
  let start = s.length - tailChars;
  if (start > 0 && start < s.length) {
    const c = s.charCodeAt(start);
    if (c >= 0xdc00 && c <= 0xdfff) start += 1;
  }
  return s.slice(start);
}

function safeTrimLineSignature(line, maxSigChars = 110) {
  const collapsed = String(line || '').replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxSigChars) return collapsed;
  return `${sliceHeadSafe(collapsed, maxSigChars - 1)}…`;
}

function resolveMarkdownMode(lines, { filePath = '', isMarkdown = undefined } = {}) {
  if (typeof isMarkdown === 'boolean') return isMarkdown;
  const fp = String(filePath || '').trim();
  if (fp) return /\.(?:md|mdx)$/i.test(fp);
  for (let i = 0; i < Math.min(lines.length, 240); i += 1) {
    const ln = lines[i];
    if (ln && (SYMBOL_DECL_RE.test(ln) || METHOD_LIKE_DECL_RE.test(ln) || CODE_SYNTAX_HINT_RE.test(ln))) {
      return false;
    }
  }
  return true;
}

export function extractMiddleSymbolOutline(
  lines,
  fromIdxInclusive,
  toIdxExclusive,
  maxOutlineChars = 2_200,
  opts = {},
) {
  if (!Array.isArray(lines) || fromIdxInclusive >= toIdxExclusive) {
    return { outlineLines: [], totalSymbols: 0, truncatedOutline: false };
  }
  const allowMdHeadings = resolveMarkdownMode(lines, opts);
  const outlineLines = [];
  let totalSymbols = 0;
  let usedChars = 0;
  let truncatedOutline = false;

  for (let i = fromIdxInclusive; i < toIdxExclusive; i += 1) {
    const raw = lines[i];
    if (!raw || raw.length > 500) continue;
    const isMatch =
      SYMBOL_DECL_RE.test(raw) ||
      METHOD_LIKE_DECL_RE.test(raw) ||
      (allowMdHeadings && MD_HEADING_RE.test(raw));
    if (!isMatch) continue;
    totalSymbols += 1;
    const entry = `  L${i + 1}: ${safeTrimLineSignature(raw, 110)}`;
    if (usedChars + entry.length + 1 > maxOutlineChars) {
      truncatedOutline = true;
      continue;
    }
    outlineLines.push(entry);
    usedChars += entry.length + 1;
  }

  return { outlineLines, totalSymbols, truncatedOutline };
}

export function buildSymbolOutlineSlice(
  fullText,
  {
    lines = [],
    totalLines = 0,
    endsWithNewline = false,
    lineEnding = 'lf',
    maxChars = 10_200,
    filePath = '',
    isMarkdown = undefined,
  } = {},
) {
  const headBudget = Math.min(5_200, Math.floor(maxChars * 0.51));
  const tailBudget = Math.min(2_000, Math.floor(maxChars * 0.2));
  const outlineBudget = Math.max(800, Math.min(2_200, maxChars - headBudget - tailBudget - 360));

  if (totalLines === 1 && lines[0] && lines[0].length > headBudget) {
    const ln0 = lines[0];
    const headPart = `${sliceHeadSafe(ln0, headBudget)}…`;
    const includeTail = ln0.length > headBudget + tailBudget;
    const tailPart = includeTail ? `…${sliceTailSafe(ln0, tailBudget)}` : '';
    const omittedChars = Math.max(0, ln0.length - headBudget - (includeTail ? tailBudget : 0));
    const banner = `...[middle of single-line file L1 (${omittedChars} chars) summarized for KV cache budget; total_lines=1; pass find="..." to inspect exact spans]...`;
    return {
      content: includeTail ? `${headPart}\n\n${banner}\n\n${tailPart}` : `${headPart}\n\n${banner}`,
      truncated: true,
      symbol_outline_included: false,
      head_end_line: 1,
      tail_start_line: 1,
      total_lines: 1,
      total_chars: String(fullText ?? '').length,
      ends_with_newline: endsWithNewline,
      line_ending: lineEnding,
      tail_included: includeTail,
    };
  }

  const headArr = [];
  let headChars = 0;
  let headEndIdx = 0; // exclusive
  while (headEndIdx < totalLines) {
    const ln = lines[headEndIdx];
    const nextLen = headChars + (headArr.length > 0 ? 1 : 0) + ln.length;
    if (nextLen > headBudget && headArr.length > 0) break;
    if (nextLen > headBudget && headArr.length === 0) {
      headArr.push(`${sliceHeadSafe(ln, headBudget)}…`);
      headChars = headBudget + 1;
      headEndIdx = 1;
      break;
    }
    headArr.push(ln);
    headChars = nextLen;
    headEndIdx += 1;
  }

  const tailArr = [];
  let tailChars = 0;
  let tailStartIdx = totalLines; // inclusive
  while (tailStartIdx > headEndIdx) {
    const ln = lines[tailStartIdx - 1];
    const nextLen = tailChars + (tailArr.length > 0 ? 1 : 0) + ln.length;
    if (nextLen > tailBudget && tailArr.length > 0) break;
    if (nextLen > tailBudget && tailArr.length === 0) {
      tailArr.unshift(`…${sliceTailSafe(ln, tailBudget)}`);
      tailChars = tailBudget + 1;
      tailStartIdx -= 1;
      break;
    }
    tailArr.unshift(ln);
    tailChars = nextLen;
    tailStartIdx -= 1;
  }

  const omittedStartLine = headEndIdx + 1;
  const omittedEndLine = tailStartIdx;
  const omittedLinesSlice = lines.slice(headEndIdx, tailStartIdx);
  const omittedLinesCount = omittedLinesSlice.length;
  const sepLen = lineEnding === 'crlf' ? 2 : 1;
  const omittedChars =
    omittedLinesCount > 0
      ? omittedLinesSlice.reduce((sum, l) => sum + l.length, 0) + Math.max(0, omittedLinesCount - 1) * sepLen
      : 0;
  const { outlineLines, totalSymbols, truncatedOutline } = extractMiddleSymbolOutline(
    lines,
    headEndIdx,
    tailStartIdx,
    outlineBudget,
    { filePath, isMarkdown },
  );

  const headPart = headArr.join('\n');
  const tailPart = tailArr.join('\n');

  const outlineBlock =
    outlineLines.length > 0
      ? `\nSymbol outline across omitted lines L${omittedStartLine}–L${omittedEndLine} (${outlineLines.length}${truncatedOutline ? ` of ${totalSymbols}` : ''} declarations):\n${outlineLines.join('\n')}`
      : '';
  const banner = `...[middle L${omittedStartLine}–L${omittedEndLine} (${omittedLinesCount} lines, ${omittedChars} chars) summarized for KV cache budget; total_lines=${totalLines}; pass start_line/end_line or find="..." to inspect exact lines]...${outlineBlock}`;

  return {
    content: `${headPart}\n\n${banner}\n\n${tailPart}`,
    truncated: true,
    symbol_outline_included: outlineLines.length > 0,
    head_end_line: headEndIdx,
    tail_start_line: tailStartIdx + 1,
    total_lines: totalLines,
    total_chars: String(fullText ?? '').length,
    ends_with_newline: endsWithNewline,
    line_ending: lineEnding,
    tail_included: true,
  };
}
