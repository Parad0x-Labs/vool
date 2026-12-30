/**
 * Deterministic 1-based UTF-8 line splitting, range slicing, and text search
 * shared by fs_read, fs_compare, and attachment_read.
 * Never mutates source bytes; preserves UTF-16 surrogate pairs and exact line counts.
 */

import { buildSymbolOutlineSlice } from './code_outline.mjs';

function stripBoundaryOrphanSurrogates(str) {
  if (!str) return '';
  let a = 0;
  let b = str.length;
  while (a < b) {
    const c = str.charCodeAt(a);
    if (c >= 0xdc00 && c <= 0xdfff) a += 1;
    else break;
  }
  while (b > a) {
    const c = str.charCodeAt(b - 1);
    if (c >= 0xd800 && c <= 0xdbff) b -= 1;
    else break;
  }
  return a === 0 && b === str.length ? str : str.slice(a, b);
}

export function safeSliceChars(text, maxChars) {
  const s = stripBoundaryOrphanSurrogates(String(text ?? ''));
  if (!(maxChars > 0)) return '';
  if (s.length <= maxChars) return s;
  let cut = maxChars;
  if (cut > 0) {
    const code = s.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return stripBoundaryOrphanSurrogates(s.slice(0, cut));
}

export function safeSliceTailChars(text, tailChars) {
  const s = stripBoundaryOrphanSurrogates(String(text ?? ''));
  if (!(tailChars > 0)) return '';
  if (s.length <= tailChars) return s;
  let start = s.length - tailChars;
  if (start > 0 && start < s.length) {
    const code = s.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return stripBoundaryOrphanSurrogates(s.slice(start));
}

/**
 * Splits UTF-8 text into consistent 1-based logical lines without turning a
 * single trailing LF/CRLF into a phantom extra blank line, while preserving
 * empty files (0 lines) and intentional trailing blank lines.
 */
export function splitTextLines(fullText) {
  const s = String(fullText ?? '');
  if (s.length === 0) {
    return {
      lines: [],
      total_lines: 0,
      ends_with_newline: false,
      line_ending: 'none',
    };
  }
  const hasCrlf = s.includes('\r\n');
  const hasBareLf = /(^|[^\r])\n/.test(s);
  const lineEnding = hasCrlf && hasBareLf ? 'mixed' : hasCrlf ? 'crlf' : hasBareLf ? 'lf' : 'none';
  const endsWithCrlf = s.endsWith('\r\n');
  const endsWithLf = !endsWithCrlf && s.endsWith('\n');
  const endsWithNewline = endsWithCrlf || endsWithLf;
  const body = endsWithCrlf ? s.slice(0, -2) : endsWithLf ? s.slice(0, -1) : s;
  const lines = body.split(/\r?\n/);
  return {
    lines,
    total_lines: lines.length,
    ends_with_newline: endsWithNewline,
    line_ending: lineEnding,
  };
}

export function sliceTextLines(
  fullText,
  { startLine = null, endLine = null, tailLines = null, maxChars = 48_000, includeSymbolOutline = false } = {},
) {
  const s = String(fullText ?? '');
  const { lines, total_lines: totalLines, ends_with_newline: endsWithNewline, line_ending: lineEnding } = splitTextLines(s);
  const hasStart = Number.isInteger(startLine) && startLine >= 1;
  const hasEnd = Number.isInteger(endLine) && endLine >= 1;
  const hasTail = Number.isInteger(tailLines) && tailLines >= 1;
  const clampedTail = hasTail ? Math.min(tailLines, 500) : null;

  if (totalLines === 0) {
    return {
      content: '',
      truncated: false,
      total_lines: 0,
      total_chars: 0,
      returned_lines: 0,
      start_line: null,
      end_line: null,
      ends_with_newline: false,
      line_ending: 'none',
      tail_included: true,
    };
  }

  if (clampedTail !== null) {
    const fromIdx = Math.max(0, totalLines - clampedTail);
    const sliceArr = lines.slice(fromIdx);
    let outText = sliceArr.join('\n');
    let charTruncated = false;
    if (outText.length > maxChars) {
      outText = safeSliceTailChars(outText, maxChars);
      charTruncated = true;
    }
    return {
      content: outText,
      truncated: fromIdx > 0 || charTruncated,
      ...(charTruncated ? { char_truncated: true } : {}),
      start_line: fromIdx + 1,
      end_line: totalLines,
      returned_lines: sliceArr.length,
      total_lines: totalLines,
      total_chars: s.length,
      ends_with_newline: endsWithNewline,
      line_ending: lineEnding,
      tail_included: true,
    };
  }

  if (hasStart || hasEnd) {
    const reqStart = hasStart ? startLine : 1;
    const reqEnd = hasEnd ? endLine : reqStart + 299;
    if (reqStart > totalLines) {
      return {
        content: '',
        truncated: true,
        out_of_range: true,
        start_line: reqStart,
        end_line: totalLines,
        returned_lines: 0,
        total_lines: totalLines,
        total_chars: s.length,
        ends_with_newline: endsWithNewline,
        line_ending: lineEnding,
        tail_included: true,
        note: `Requested start_line (${reqStart}) exceeds total_lines (${totalLines}).`,
      };
    }
    if (reqEnd < reqStart) {
      return {
        content: '',
        truncated: true,
        out_of_range: true,
        start_line: reqStart,
        end_line: reqEnd,
        returned_lines: 0,
        total_lines: totalLines,
        total_chars: s.length,
        ends_with_newline: endsWithNewline,
        line_ending: lineEnding,
        tail_included: false,
        note: `Requested end_line (${reqEnd}) is before start_line (${reqStart}).`,
      };
    }
    const clampedEnd = Math.min(totalLines, reqEnd);
    const sliceArr = lines.slice(reqStart - 1, clampedEnd);
    let outText = sliceArr.join('\n');
    let charTruncated = false;
    if (outText.length > maxChars) {
      outText = `${safeSliceChars(outText, maxChars)}\n…[line range truncated at ${maxChars} chars]`;
      charTruncated = true;
    }
    return {
      content: outText,
      truncated: reqStart > 1 || clampedEnd < totalLines || charTruncated,
      ...(charTruncated ? { char_truncated: true } : {}),
      start_line: reqStart,
      end_line: clampedEnd,
      returned_lines: sliceArr.length,
      total_lines: totalLines,
      total_chars: s.length,
      ends_with_newline: endsWithNewline,
      line_ending: lineEnding,
      tail_included: clampedEnd >= totalLines && !charTruncated,
    };
  }

  if (s.length > maxChars) {
    if (includeSymbolOutline) {
      return buildSymbolOutlineSlice(s, {
        lines,
        totalLines,
        endsWithNewline,
        lineEnding,
        maxChars,
      });
    }
    const headLen = Math.min(20_000, Math.floor(maxChars * 0.6));
    const tailLen = Math.min(8_000, Math.floor(maxChars * 0.25));
    const headPart = safeSliceChars(s, headLen);
    const tailPart = safeSliceTailChars(s, tailLen);
    const omitted = Math.max(0, s.length - headPart.length - tailPart.length);
    return {
      content: `${headPart}\n\n...[middle omitted: ${omitted} chars; total_lines=${totalLines}; use start_line/end_line or tail_lines for specific ranges]...\n\n${tailPart}`,
      truncated: true,
      total_lines: totalLines,
      total_chars: s.length,
      ends_with_newline: endsWithNewline,
      line_ending: lineEnding,
      tail_included: true,
    };
  }

  return {
    content: s,
    truncated: false,
    start_line: 1,
    end_line: totalLines,
    returned_lines: totalLines,
    total_lines: totalLines,
    total_chars: s.length,
    ends_with_newline: endsWithNewline,
    line_ending: lineEnding,
    tail_included: true,
  };
}

/**
 * Bounded case-insensitive line search returning 1-based line numbers + surrounding context.
 */
export function searchTextLines(fullText, needle, { maxMatches = 20, contextLines = 1, maxChars = 12_000 } = {}) {
  const query = String(needle ?? '').trim();
  const { lines, total_lines: totalLines, ends_with_newline: endsWithNewline, line_ending: lineEnding } = splitTextLines(fullText);
  if (!query) {
    return {
      matches: [],
      total_matches: 0,
      content: '',
      total_lines: totalLines,
      total_chars: String(fullText ?? '').length,
      ends_with_newline: endsWithNewline,
      line_ending: lineEnding,
      truncated: false,
    };
  }
  const lowNeedle = query.toLowerCase();
  const matchedLineIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].toLowerCase().includes(lowNeedle)) {
      matchedLineIndices.push(i);
    }
  }
  const capped = matchedLineIndices.slice(0, maxMatches);
  const matches = [];
  const blocks = [];
  let usedChars = 0;
  let charTruncated = false;

  for (const idx of capped) {
    const startIdx = Math.max(0, idx - contextLines);
    const endIdx = Math.min(lines.length - 1, idx + contextLines);
    const snippetLines = [];
    for (let j = startIdx; j <= endIdx; j++) {
      snippetLines.push(`L${j + 1}: ${safeSliceChars(lines[j], 400)}`);
    }
    const block = snippetLines.join('\n');
    if (usedChars + block.length + 6 > maxChars && blocks.length > 0) {
      charTruncated = true;
      break;
    }
    usedChars += block.length + 6;
    blocks.push(block);
    matches.push({
      line: idx + 1,
      text: safeSliceChars(lines[idx], 400),
      context_start_line: startIdx + 1,
      context_end_line: endIdx + 1,
    });
  }

  return {
    query,
    matches,
    total_matches: matchedLineIndices.length,
    returned_matches: matches.length,
    content: blocks.join('\n---\n'),
    total_lines: totalLines,
    total_chars: String(fullText ?? '').length,
    ends_with_newline: endsWithNewline,
    line_ending: lineEnding,
    truncated: matchedLineIndices.length > matches.length || charTruncated,
  };
}
