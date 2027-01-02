/**
 * Confined Zero-Popup Workspace Search (`fs_list(query, grep)` / `fs_read(find)`)
 * & Cross-OS `CRLF` Offset-Mapped Disjoint Original-Preimage `fs_edit` Engine
 *
 * Security & Correctness Invariants:
 *   - Confined BFS search never follows symlinks, skips heavy build/vendor folders (`.git`, `node_modules`,
 *     `dist`, `target`, `build`), skips binary files (`>512 KB` or null bytes), and caps results to
 *     `<= 600` scanned files, `<= 40` matches, and `<= 8,000` wire chars (`0` shell approval popups!).
 *   - `applyDisjointPreimageEdits` resolves every edit against immutable original `curText`, transparently
 *     bridging `\r\n <-> \n` on Windows CRLF files while preserving target line endings, rejecting overlapping
 *     edit spans with `WorkspaceError('overlapping_edits')`, and giving 1-step line-number hints on misses.
 */
import fs from 'node:fs';
import path from 'node:path';
import { findIndentationNormalizedUniqueSpan } from './local/local_tool_healer.mjs';
import { searchTextLines, splitTextLines } from './text_slicing.mjs';
import { resolveConfinedPath, WorkspaceError } from './workspace.mjs';

function openNoFollowFlags(baseFlags) {
  return typeof fs.constants.O_NOFOLLOW === 'number' ? baseFlags | fs.constants.O_NOFOLLOW : baseFlags;
}

const SKIP_SEARCH_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'target',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'coverage',
]);

const MAX_GREP_FILE_BYTES = 512 * 1024;

function readSmallUtf8NoFollow(absPath, maxBytes = MAX_GREP_FILE_BYTES) {
  let fd;
  try {
    fd = fs.openSync(absPath, openNoFollowFlags(fs.constants.O_RDONLY));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size === 0 || st.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    const slice = off === st.size ? buf : buf.subarray(0, off);
    const probeLen = Math.min(slice.length, 4096);
    for (let i = 0; i < probeLen; i += 1) {
      if (slice[i] === 0) return null; // binary file
    }
    return slice.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function searchWorkspaceDirectoryGrep(
  workspaceRoot,
  rawPath = '.',
  {
    query = '',
    grep = '',
    maxFiles = 600,
    maxMatches = 40,
    maxChars = 8_000,
  } = {},
) {
  const info = resolveConfinedPath(workspaceRoot, rawPath || '.', { allowMissingLeaf: false });
  if (!info.is_dir) {
    throw new WorkspaceError('not_a_directory', `"${info.relative_path}" is not a directory.`);
  }
  const needle = String(grep ?? '').trim();
  const pathFilter = String(query ?? '').trim().toLowerCase();
  const queue = [info.canonical_path];
  let filesScanned = 0;
  let totalMatches = 0;
  let usedChars = 0;
  let truncated = false;
  const matches = [];

  while (queue.length > 0) {
    if (filesScanned >= maxFiles) {
      truncated = true;
      break;
    }
    const dirAbs = queue.shift();
    let dirents;
    try {
      dirents = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (d.name.startsWith('.goblin-tmp-') || d.isSymbolicLink()) continue;
      const childAbs = path.join(dirAbs, d.name);
      if (d.isDirectory()) {
        if (SKIP_SEARCH_DIRS.has(d.name) || SKIP_SEARCH_DIRS.has(d.name.toLowerCase())) continue;
        queue.push(childAbs);
        continue;
      }
      if (!d.isFile()) continue;
      const rel = path.relative(info.workspace_root, childAbs).split(path.sep).join('/');
      if (pathFilter && !rel.toLowerCase().includes(pathFilter)) continue;
      if (filesScanned >= maxFiles) {
        truncated = true;
        break;
      }
      filesScanned += 1;
      const text = readSmallUtf8NoFollow(childAbs, MAX_GREP_FILE_BYTES);
      if (text === null) continue;
      const found = searchTextLines(text, needle, { maxMatches: Math.min(12, maxMatches), contextLines: 0, maxChars: 2_400 });
      if (!found.total_matches) continue;
      totalMatches += found.total_matches;
      for (const m of found.matches) {
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        const entry = {
          relative_path: rel,
          line: m.line,
          text: m.text.slice(0, 240),
        };
        const entryLen = JSON.stringify(entry).length + 2;
        if (matches.length > 0 && usedChars + entryLen > maxChars) {
          truncated = true;
          break;
        }
        matches.push(entry);
        usedChars += entryLen;
      }
      if (found.total_matches > found.matches.length) truncated = true;
    }
  }

  return {
    relative_path: info.relative_path,
    grep: needle,
    ...(pathFilter ? { query: pathFilter } : {}),
    files_scanned: filesScanned,
    total_matches: totalMatches,
    returned_matches: matches.length,
    truncated,
    matches,
  };
}

function buildLfOffsetMap(rawText) {
  const lfChars = [];
  const lfToRaw = [];
  for (let i = 0; i < rawText.length; i += 1) {
    if (rawText[i] === '\r' && rawText[i + 1] === '\n') {
      lfChars.push('\n');
      lfToRaw.push(i);
      i += 1; // skip '\n' in raw; raw end of '\r\n' is i + 1
      continue;
    }
    lfChars.push(rawText[i]);
    lfToRaw.push(i);
  }
  lfToRaw.push(rawText.length);
  return { lfText: lfChars.join(''), lfToRaw };
}

function mapLfEndToRawEnd(rawText, lfToRaw, lfEndIdx) {
  if (lfEndIdx <= 0) return 0;
  if (lfEndIdx >= lfToRaw.length - 1) return rawText.length;
  return lfToRaw[lfEndIdx];
}

function buildNearestMatchHint(curText, oldText) {
  const meta = splitTextLines(curText);
  const firstProbe = String(oldText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length >= 4);
  let nearHint = '';
  if (firstProbe && meta.lines.length > 0) {
    const low = firstProbe.toLowerCase();
    for (let i = 0; i < meta.lines.length; i += 1) {
      if (meta.lines[i].toLowerCase().includes(low)) {
        nearHint = `; nearest match at L${i + 1}: "${meta.lines[i].trim().slice(0, 90)}"`;
        break;
      }
    }
  }
  return `(line_ending=${meta.line_ending}, total_lines=${meta.total_lines}${nearHint})`;
}

function normalizeReplacementLineEndings(newText, replacedRawSlice) {
  const hasCrlfInSlice = replacedRawSlice.includes('\r\n');
  const hasLfInSlice = /(^|[^\r])\n/.test(replacedRawSlice);
  if (hasCrlfInSlice && !hasLfInSlice) {
    return newText.replace(/\r?\n/g, '\r\n');
  }
  if (!hasCrlfInSlice && hasLfInSlice && newText.includes('\r\n')) {
    return newText.replace(/\r\n/g, '\n');
  }
  return newText;
}

export function applyDisjointPreimageEdits({
  curText,
  relativePath,
  edits = [],
  isBatch = false,
  appendText = '',
}) {
  let cachedLfMap = null;
  const getLfMap = () => {
    if (!cachedLfMap) cachedLfMap = buildLfOffsetMap(curText);
    return cachedLfMap;
  };

  const resolvedSpans = [];
  for (let ei = 0; ei < edits.length; ei += 1) {
    const item = edits[ei];
    const oldText = item?.old_text ?? item?.old ?? item?.target ?? item?.search;
    const newText = item?.new_text ?? item?.new ?? item?.replacement ?? item?.replace;
    const label = isBatch ? `edits[${ei}].old_text` : 'old_text';
    if (!item || typeof oldText !== 'string' || typeof newText !== 'string' || oldText.length === 0) {
      throw new WorkspaceError(
        'invalid_arguments',
        isBatch
          ? `fs_edit edits[${ei}] requires non-empty old_text and string new_text.`
          : 'fs_edit requires non-empty old_text and string new_text.',
      );
    }

    let rawStart = curText.indexOf(oldText);
    let rawEnd = -1;
    let normalizedNew = newText;

    if (rawStart !== -1) {
      if (curText.indexOf(oldText, rawStart + 1) !== -1) {
        throw new WorkspaceError(
          'old_text_ambiguous',
          `${label} matches multiple places in "${relativePath}". Provide more surrounding lines of context (0 mutations).`,
        );
      }
      rawEnd = rawStart + oldText.length;
    } else if (curText.includes('\r\n') || oldText.includes('\r\n')) {
      // Lazy 1-pass CRLF <-> LF fallback so LF-trained cloud models edit Windows CRLF files cleanly in 1 step!
      const { lfText, lfToRaw } = getLfMap();
      const lfOld = oldText.replace(/\r\n/g, '\n');
      const lfIdx = lfOld.length > 0 ? lfText.indexOf(lfOld) : -1;
      if (lfIdx !== -1) {
        if (lfText.indexOf(lfOld, lfIdx + 1) !== -1) {
          throw new WorkspaceError(
            'old_text_ambiguous',
            `${label} matches multiple places in "${relativePath}". Provide more surrounding lines of context (0 mutations).`,
          );
        }
        rawStart = lfToRaw[lfIdx];
        rawEnd = mapLfEndToRawEnd(curText, lfToRaw, lfIdx + lfOld.length);
        normalizedNew = normalizeReplacementLineEndings(newText, curText.slice(rawStart, rawEnd));
      }
    }

    if (rawStart === -1 || rawEnd === -1) {
      const healedSpan = findIndentationNormalizedUniqueSpan(curText, oldText, newText);
      if (healedSpan.status === 'ambiguous') {
        throw new WorkspaceError(
          'old_text_ambiguous',
          `${label} matches multiple places in "${relativePath}" under indentation normalization. Provide more surrounding lines of context (0 mutations).`,
        );
      }
      if (healedSpan.status === 'unique') {
        rawStart = healedSpan.rawStart;
        rawEnd = healedSpan.rawEnd;
        normalizedNew = healedSpan.normalizedNew;
      }
    }

    if (rawStart === -1 || rawEnd === -1) {
      const hint = buildNearestMatchHint(curText, oldText);
      throw new WorkspaceError(
        'old_text_not_found',
        `${label} not found in "${relativePath}" ${hint} (0 mutations).`,
      );
    }

    resolvedSpans.push({ ei, rawStart, rawEnd, newText: normalizedNew });
  }

  resolvedSpans.sort((a, b) => a.rawStart - b.rawStart || a.rawEnd - b.rawEnd);
  for (let i = 1; i < resolvedSpans.length; i += 1) {
    const prev = resolvedSpans[i - 1];
    const cur = resolvedSpans[i];
    if (prev.rawEnd > cur.rawStart) {
      throw new WorkspaceError(
        'overlapping_edits',
        `fs_edit edits[${prev.ei}] and edits[${cur.ei}] overlap in "${relativePath}" (0 mutations). Combine overlapping changes into a single edit block.`,
      );
    }
  }

  let nextText = curText;
  for (let i = resolvedSpans.length - 1; i >= 0; i -= 1) {
    const sp = resolvedSpans[i];
    nextText = nextText.slice(0, sp.rawStart) + sp.newText + nextText.slice(sp.rawEnd);
  }
  let editCount = resolvedSpans.length;
  if (typeof appendText === 'string' && appendText.length > 0) {
    nextText += appendText;
    editCount += 1;
  }

  return { nextText, editCount };
}
