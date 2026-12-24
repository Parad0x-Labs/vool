/**
 * Pure DOM Markdown renderer (zero innerHTML on untrusted content).
 * Supports headings, paragraphs, fenced code blocks with copy buttons,
 * blockquotes, unordered/ordered lists (with indentation), GFM tables
 * (separator alignment parsing, numeric column auto-detection, lexical label
 * protection, and accessible keyboard scroll region), horizontal rules,
 * inline bold/italic/strikethrough (including nested inline code),
 * backslash escapes, safe http(s) links & bare URLs, explicit safe <br> break
 * tokens in prose/table cells (never in code), and declarative safe SVG charts.
 * Any other raw HTML in input is emitted strictly as text nodes (inert against XSS).
 */

const ESCAPABLE_MD_CHARS = new Set(['\\', '*', '_', '`', '[', ']', '(', ')', '|', '~', '#', '>', '+', '-', '.', '<']);

const NUMERIC_METRIC_CELL_RE =
  /^[+-]?[$€£¥]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*(?:%|B|KiB|MiB|GiB|TiB|KB|MB|GB|TB|ms|s|sec|m|h|K|M|B|tok\/s|tok|calls?|pts|x)?$/i;

export function isSafeHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isLoopbackHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '0.0.0.0' ||
      host === '::1' ||
      /^127(?:\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return false;
  }
}

export function formatCompactUrlLabel(rawUrl, maxChars = 64) {
  try {
    const u = new URL(rawUrl);
    const base = `${u.hostname.replace(/^www\./, '')}${u.pathname === '/' ? '' : u.pathname}${u.search ? '?…' : ''}`;
    if (base.length <= maxChars) return base;
    return `${base.slice(0, maxChars - 1)}…`;
  } catch {
    const s = String(rawUrl || '');
    return s.length <= maxChars ? s : `${s.slice(0, maxChars - 1)}…`;
  }
}

function findMatchingBacktick(text, startIdx) {
  let tickCount = 0;
  while (startIdx + tickCount < text.length && text[startIdx + tickCount] === '`') {
    tickCount += 1;
  }
  const delim = '`'.repeat(tickCount);
  let i = startIdx + tickCount;
  while (i < text.length) {
    if (text[i] === '\n') return null;
    if (text.startsWith(delim, i) && text[i - 1] !== '`' && text[i + tickCount] !== '`') {
      return { endIdx: i + tickCount, inner: text.slice(startIdx + tickCount, i) };
    }
    i += 1;
  }
  return null;
}

function findClosingDelimiter(text, startIdx, delim) {
  const len = delim.length;
  let i = startIdx;
  while (i <= text.length - len) {
    const ch = text[i];
    if (ch === '\n') return -1;
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const codeMatch = findMatchingBacktick(text, i);
      if (codeMatch) {
        i = codeMatch.endIdx;
        continue;
      }
    }
    if (text.startsWith(delim, i)) {
      if (len === 1 && text[i + 1] === delim) {
        i += 2;
        continue;
      }
      if (i > startIdx && !/\s/.test(text[i - 1])) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findMarkdownLink(text, startIdx) {
  if (text[startIdx] !== '[') return null;
  let i = startIdx + 1;
  let depth = 1;
  while (i < text.length && depth > 0) {
    if (text[i] === '\n') return null;
    if (text[i] === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      const codeMatch = findMatchingBacktick(text, i);
      if (codeMatch) {
        i = codeMatch.endIdx;
        continue;
      }
    }
    if (text[i] === '[') depth += 1;
    else if (text[i] === ']') depth -= 1;
    i += 1;
  }
  if (depth !== 0 || text[i] !== '(') return null;
  const labelEnd = i - 1;
  let j = i + 1;
  let pDepth = 1;
  while (j < text.length && pDepth > 0) {
    if (text[j] === '\n' || /\s/.test(text[j])) return null;
    if (text[j] === '(') pDepth += 1;
    else if (text[j] === ')') pDepth -= 1;
    j += 1;
  }
  if (pDepth !== 0) return null;
  const label = text.slice(startIdx + 1, labelEnd);
  const href = text.slice(i + 1, j - 1);
  if (!label || !href) return null;
  return { label, href, endIdx: j };
}

function isWordChar(ch) {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch));
}

function isBreakableOpaqueToken(inner) {
  if (!inner || inner.length < 28 || /\s/.test(inner)) return false;
  if (/^[0-9a-f]{28,}$/i.test(inner)) return true;
  if ((inner.includes('/') || inner.includes('\\') || inner.includes('_')) && inner.length >= 32) return true;
  return false;
}

export function renderInlineNodes(text, doc = document, depth = 0, options = {}) {
  const allowSafeBreak = options.allowSafeBreak !== false;
  const frag = doc.createDocumentFragment();
  if (!text) return frag;
  const s = String(text);
  if (depth > 8) {
    frag.appendChild(doc.createTextNode(s));
    return frag;
  }

  let buf = '';
  const flushBuf = () => {
    if (buf) {
      frag.appendChild(doc.createTextNode(buf));
      buf = '';
    }
  };

  let i = 0;
  while (i < s.length) {
    const ch = s[i];

    // 1. Backslash escape of Markdown punctuation
    if (ch === '\\' && i + 1 < s.length && ESCAPABLE_MD_CHARS.has(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }

    // 2. Inline code span (`...`) — literal tokens preserved untouched (never parses <br>)
    if (ch === '`') {
      const codeMatch = findMatchingBacktick(s, i);
      if (codeMatch) {
        flushBuf();
        const code = doc.createElement('code');
        code.className = isBreakableOpaqueToken(codeMatch.inner)
          ? 'md-inline-code md-token-breakable'
          : 'md-inline-code';
        code.textContent = codeMatch.inner;
        const cleanCode = codeMatch.inner.trim();
        if (options?.autoLinkSolanaCluster && /^[1-9A-HJ-NP-Za-km-z]{86,88}$/.test(cleanCode)) {
          const q = options.autoLinkSolanaCluster === 'devnet' ? '?cluster=devnet' : options.autoLinkSolanaCluster === 'testnet' ? '?cluster=testnet' : '';
          const txUrl = `https://solscan.io/tx/${cleanCode}${q}`;
          const a = doc.createElement('a');
          a.href = txUrl;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.title = txUrl;
          a.className = 'md-tx-autolink';
          a.appendChild(code);
          frag.appendChild(a);
        } else {
          frag.appendChild(code);
        }
        i = codeMatch.endIdx;
        continue;
      }
    }

    // 2.5 Explicitly allowed safe break token (<br>, <br/>, <br />) in prose & table cells ONLY.
    // All other HTML tags (<script>, <img onerror=...>, <div>, etc.) fall through to inert text nodes.
    if (allowSafeBreak && ch === '<') {
      const brMatch = s.slice(i, i + 10).match(/^<br\s*\/?>/i);
      if (brMatch) {
        flushBuf();
        frag.appendChild(doc.createElement('br'));
        i += brMatch[0].length;
        continue;
      }
    }

    // 2.8 Markdown image ![alt](src) — renders governed same-origin workspace raster images inline,
    // while keeping external https:// image URLs as safe links (0 remote tracking pixels, strict CSP img-src 'self' data:)
    if (ch === '!' && s[i + 1] === '[') {
      const imgLinkMatch = findMarkdownLink(s, i + 1);
      if (imgLinkMatch) {
        flushBuf();
        const rawHref = String(imgLinkMatch.href || '').trim();
        const altText = String(imgLinkMatch.label || '').trim() || rawHref;
        const resolvedWs =
          typeof options?.resolveWorkspaceImage === 'function'
            ? options.resolveWorkspaceImage(rawHref, altText)
            : null;
        if (resolvedWs && resolvedWs.srcUrl) {
          const fig = doc.createElement('figure');
          fig.className = 'md-ws-figure';
          const img = doc.createElement('img');
          img.className = 'md-ws-img';
          img.loading = 'lazy';
          img.alt = altText;
          img.src = resolvedWs.srcUrl;
          if (resolvedWs.relPath) img.dataset.wsRelPath = resolvedWs.relPath;
          if (typeof resolvedWs.onZoom === 'function') {
            img.classList.add('is-zoomable');
            img.title = 'Click to zoom full preview';
            img.addEventListener('click', () => resolvedWs.onZoom());
          }
          fig.appendChild(img);
          const cap = doc.createElement('figcaption');
          cap.className = 'md-ws-caption';
          const nameSpan = doc.createElement('span');
          nameSpan.className = 'md-ws-filename';
          nameSpan.textContent = resolvedWs.displayPath || resolvedWs.relPath || altText;
          cap.appendChild(nameSpan);
          const actWrap = doc.createElement('div');
          actWrap.className = 'md-ws-actions';
          if (typeof resolvedWs.onHotEdit === 'function') {
            const editBtn = doc.createElement('button');
            editBtn.type = 'button';
            editBtn.className = 'btn btn-xs md-ws-edit-btn';
            editBtn.textContent = '✏️ Hot-Edit';
            editBtn.addEventListener('click', () => resolvedWs.onHotEdit());
            actWrap.appendChild(editBtn);
          }
          if (resolvedWs.downloadUrl) {
            const dlLink = doc.createElement('a');
            dlLink.href = resolvedWs.downloadUrl;
            dlLink.download = resolvedWs.filename || resolvedWs.relPath || 'image';
            dlLink.className = 'btn btn-xs md-ws-dl-btn';
            dlLink.textContent = '⬇ Save';
            actWrap.appendChild(dlLink);
          }
          if (typeof resolvedWs.onReveal === 'function') {
            const revBtn = doc.createElement('button');
            revBtn.type = 'button';
            revBtn.className = 'btn btn-xs md-ws-reveal-btn';
            revBtn.textContent = resolvedWs.revealLabel || 'Reveal';
            revBtn.addEventListener('click', () => resolvedWs.onReveal());
            actWrap.appendChild(revBtn);
          }
          cap.appendChild(actWrap);
          fig.appendChild(cap);
          frag.appendChild(fig);
        } else if (isSafeHttpUrl(rawHref) && !isLoopbackHttpUrl(rawHref)) {
          const a = doc.createElement('a');
          a.href = rawHref;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.title = rawHref;
          a.textContent = `🖼 ${altText}`;
          frag.appendChild(a);
        } else {
          const code = doc.createElement('code');
          code.className = 'md-inline-code';
          code.textContent = rawHref || altText;
          frag.appendChild(code);
        }
        i = imgLinkMatch.endIdx;
        continue;
      }
    }

    // 3. Markdown link [label](url)
    if (ch === '[') {
      const linkMatch = findMarkdownLink(s, i);
      if (linkMatch) {
        flushBuf();
        if (isSafeHttpUrl(linkMatch.href) && !isLoopbackHttpUrl(linkMatch.href)) {
          const a = doc.createElement('a');
          a.href = linkMatch.href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.title = linkMatch.href;
          const rawLabel = linkMatch.label.trim();
          if (rawLabel === linkMatch.href && rawLabel.length > 64) {
            a.className = 'md-compact-url';
            a.textContent = formatCompactUrlLabel(linkMatch.href, 64);
          } else {
            a.appendChild(renderInlineNodes(linkMatch.label, doc, depth + 1, options));
          }
          frag.appendChild(a);
        } else if (isLoopbackHttpUrl(linkMatch.href)) {
          const rawLabel = linkMatch.label.trim();
          if (rawLabel && rawLabel !== linkMatch.href) {
            frag.appendChild(renderInlineNodes(linkMatch.label, doc, depth + 1, options));
            frag.appendChild(doc.createTextNode(' ('));
          }
          const code = doc.createElement('code');
          code.className = 'md-inline-code';
          code.textContent = linkMatch.href;
          frag.appendChild(code);
          if (rawLabel && rawLabel !== linkMatch.href) {
            frag.appendChild(doc.createTextNode(')'));
          }
        } else {
          frag.appendChild(renderInlineNodes(linkMatch.label, doc, depth + 1, options));
        }
        i = linkMatch.endIdx;
        continue;
      }
    }

    // 4. Bare http(s):// URL auto-link
    if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(s.slice(i, i + 8))) {
      const prev = i > 0 ? s[i - 1] : '';
      if (!isWordChar(prev)) {
        const rest = s.slice(i);
        const m = rest.match(/^https?:\/\/[^\s<>()]+/i);
        if (m) {
          let rawUrl = m[0];
          while (/[.,;:!?'"\]]$/.test(rawUrl)) {
            rawUrl = rawUrl.slice(0, -1);
          }
          if (isLoopbackHttpUrl(rawUrl)) {
            flushBuf();
            const code = doc.createElement('code');
            code.className = 'md-inline-code';
            code.textContent = rawUrl;
            frag.appendChild(code);
            i += rawUrl.length;
            continue;
          }
          if (isSafeHttpUrl(rawUrl)) {
            flushBuf();
            const a = doc.createElement('a');
            a.href = rawUrl;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.title = rawUrl;
            if (rawUrl.length > 64) {
              a.className = 'md-compact-url';
              a.textContent = formatCompactUrlLabel(rawUrl, 64);
            } else {
              a.textContent = rawUrl;
            }
            frag.appendChild(a);
            i += rawUrl.length;
            continue;
          }
        }
      }
    }

    // 4b. Standalone 86–88 char Base58 Solana transaction signature auto-link (when on-chain context active)
    if (options?.autoLinkSolanaCluster && /[1-9A-HJ-NP-Za-km-z]/.test(ch)) {
      const prev = i > 0 ? s[i - 1] : '';
      if (!isWordChar(prev) && prev !== '/' && prev !== '=' && prev !== ':') {
        const m = s.slice(i).match(/^[1-9A-HJ-NP-Za-km-z]{86,88}(?![A-Za-z0-9])/);
        if (m) {
          const sig = m[0];
          const q = options.autoLinkSolanaCluster === 'devnet' ? '?cluster=devnet' : options.autoLinkSolanaCluster === 'testnet' ? '?cluster=testnet' : '';
          const txUrl = `https://solscan.io/tx/${sig}${q}`;
          flushBuf();
          const a = doc.createElement('a');
          a.href = txUrl;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.title = txUrl;
          a.className = 'md-compact-url md-tx-autolink';
          a.textContent = sig;
          frag.appendChild(a);
          i += sig.length;
          continue;
        }
      }
    }

    // 5. Bold (**...** or __...__)
    if ((ch === '*' && s[i + 1] === '*') || (ch === '_' && s[i + 1] === '_')) {
      const delim = ch + ch;
      const canOpen = i + 2 < s.length && !/\s/.test(s[i + 2]);
      const intrawordUnderscore = ch === '_' && isWordChar(s[i - 1]);
      if (canOpen && !intrawordUnderscore) {
        const closeIdx = findClosingDelimiter(s, i + 2, delim);
        if (closeIdx !== -1 && closeIdx > i + 2) {
          flushBuf();
          const strong = doc.createElement('strong');
          strong.appendChild(renderInlineNodes(s.slice(i + 2, closeIdx), doc, depth + 1, options));
          frag.appendChild(strong);
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 6. Strikethrough (~~...~~)
    if (ch === '~' && s[i + 1] === '~') {
      const canOpen = i + 2 < s.length && !/\s/.test(s[i + 2]);
      if (canOpen) {
        const closeIdx = findClosingDelimiter(s, i + 2, '~~');
        if (closeIdx !== -1 && closeIdx > i + 2) {
          flushBuf();
          const del = doc.createElement('del');
          del.appendChild(renderInlineNodes(s.slice(i + 2, closeIdx), doc, depth + 1, options));
          frag.appendChild(del);
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 7. Italic (*...* or word-boundary _..._)
    if (ch === '*' || ch === '_') {
      const canOpen = i + 1 < s.length && !/\s/.test(s[i + 1]) && s[i + 1] !== ch;
      const intrawordUnderscore = ch === '_' && isWordChar(s[i - 1]);
      if (canOpen && !intrawordUnderscore) {
        const closeIdx = findClosingDelimiter(s, i + 1, ch);
        const validClose =
          closeIdx !== -1 &&
          closeIdx > i + 1 &&
          !(ch === '_' && isWordChar(s[closeIdx + 1]));
        if (validClose) {
          flushBuf();
          const em = doc.createElement('em');
          em.appendChild(renderInlineNodes(s.slice(i + 1, closeIdx), doc, depth + 1, options));
          frag.appendChild(em);
          i = closeIdx + 1;
          continue;
        }
      }
    }

    buf += ch;
    i += 1;
  }

  flushBuf();
  return frag;
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  return /^\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?$/.test(trimmed) || /^\|\s*:?-{1,}:?\s*\|$/.test(trimmed);
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);

  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseSeparatorAlignments(sepLine) {
  return splitTableRow(sepLine).map((raw) => {
    const t = raw.trim();
    const left = t.startsWith(':');
    const right = t.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return null;
  });
}

function stripInlineDecorators(rawCell) {
  return String(rawCell || '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .trim();
}

function classifyTableColumns(headers, sepAlignments, bodyRows, colCount) {
  const meta = [];
  for (let c = 0; c < colCount; c++) {
    const explicit = sepAlignments[c] || null;
    const nonEmptyCells = bodyRows
      .map((r) => stripInlineDecorators(r[c] ?? ''))
      .filter((txt) => txt.length > 0 && txt !== '—' && txt !== '-' && txt !== 'n/a');

    const isNumeric =
      c > 0 &&
      nonEmptyCells.length > 0 &&
      nonEmptyCells.every((txt) => NUMERIC_METRIC_CELL_RE.test(txt));

    const headerPlain = stripInlineDecorators(headers[c] ?? '');
    const maxCol0Len =
      c === 0
        ? Math.max(
            headerPlain.length,
            ...bodyRows.map((r) => stripInlineDecorators(r[0] ?? '').length),
          )
        : 0;

    const isCompactKeyCol = c === 0 && maxCol0Len > 0 && maxCol0Len <= 28;
    const align = explicit || (isNumeric ? 'right' : 'left');

    const classes = [];
    if (align === 'right') classes.push('md-align-right');
    else if (align === 'center') classes.push('md-align-center');
    if (isNumeric || explicit === 'right') classes.push('md-col-numeric');
    if (isCompactKeyCol) classes.push('md-col-key');

    meta.push({
      align,
      isNumeric: isNumeric || explicit === 'right',
      isCompactKeyCol,
      className: classes.join(' '),
    });
  }
  return meta;
}

function copyTextFallback(doc, text) {
  const ta = doc.createElement('textarea');
  ta.className = 'sr-only';
  ta.value = text;
  doc.body.appendChild(ta);
  ta.select();
  doc.execCommand('copy');
  ta.remove();
}

export function renderMarkdownToFragment(
  markdown,
  { doc = document, onCopyCode = null, chartRenderer = null, cardsRenderer = null, allowSafeBreak = true, autoLinkSolanaCluster = 'auto', resolveWorkspaceImage = null } = {},
) {
  const rawStr = String(markdown || '');
  const solCluster =
    autoLinkSolanaCluster === 'auto'
      ? /\b(?:solana|devnet|mainnet(?:-beta)?|testnet|lamports|solscan|helius)\b/i.test(rawStr) || /\bSOL\b/.test(rawStr)
        ? /\bdevnet\b/i.test(rawStr)
          ? 'devnet'
          : /\btestnet\b/i.test(rawStr)
            ? 'testnet'
            : 'mainnet'
        : null
      : autoLinkSolanaCluster;
  const inlineOpts = { allowSafeBreak, autoLinkSolanaCluster: solCluster, resolveWorkspaceImage };
  const frag = doc.createDocumentFragment();
  const lines = rawStr.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }

    // Fenced code block (``` or ~~~) — CommonMark allows multi-word info strings (no backticks in ` fences)
    const fenceMatch = line.match(/^(\s*)(`{3,})([^`]*)$/) || line.match(/^(\s*)(~{3,})(.*)$/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[2][0];
      const fenceLen = fenceMatch[2].length;
      const lang = ((fenceMatch[3] || '').trim().split(/\s+/)[0] || '').trim();
      const codeLines = [];
      i += 1;
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;

      const codeText = codeLines.join('\n');

      // Optional safe declarative SVG chart block (`chart` / `goblin-chart`)
      if (chartRenderer && /^(?:chart|goblin-chart)$/i.test(lang)) {
        const renderedChart = chartRenderer(codeText, doc);
        if (renderedChart) {
          frag.appendChild(renderedChart);
          continue;
        }
      }

      // Optional native interactive in-chat cutout action cards (`vool-cards` / `vool-card` / `goblin-cards`)
      if (cardsRenderer && /^(?:vool-cards?|goblin-cards?)$/i.test(lang)) {
        const renderedCards = cardsRenderer(codeText, doc);
        if (renderedCards) {
          frag.appendChild(renderedCards);
          continue;
        }
      }

      const isMermaid = /^mermaid$/i.test(lang);
      const wrapper = doc.createElement('div');
      wrapper.className = isMermaid ? 'md-code-block md-mermaid-fallback' : 'md-code-block';
      if (isMermaid) wrapper.dataset.diagramFallback = 'mermaid';

      const bar = doc.createElement('div');
      bar.className = 'md-code-bar';

      const langEl = doc.createElement('span');
      langEl.className = 'md-code-lang';
      langEl.textContent = isMermaid ? 'mermaid · diagram source' : lang || 'text';

      const copyBtn = doc.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'md-copy-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.setAttribute('aria-label', `Copy ${lang || 'code'} block`);
      copyBtn.addEventListener('click', async () => {
        try {
          if (onCopyCode) {
            await onCopyCode(codeText, copyBtn);
          } else if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(codeText);
          } else {
            copyTextFallback(doc, codeText);
          }
          copyBtn.textContent = 'Copied';
          copyBtn.dataset.copied = 'true';
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
            delete copyBtn.dataset.copied;
          }, 1600);
        } catch {
          copyBtn.textContent = 'Copy failed';
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 1600);
        }
      });

      bar.appendChild(langEl);
      bar.appendChild(copyBtn);

      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      code.textContent = codeText;
      pre.appendChild(code);

      wrapper.appendChild(bar);
      wrapper.appendChild(pre);
      frag.appendChild(wrapper);
      continue;
    }

    // Heading (# .. ######)
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, headingMatch[1].length));
      const tag = `h${Math.min(6, level + 1)}`;
      const h = doc.createElement(tag);
      h.className = `md-h md-h${level}`;
      h.appendChild(renderInlineNodes(headingMatch[2].trim(), doc, 0, inlineOpts));
      frag.appendChild(h);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      frag.appendChild(doc.createElement('hr'));
      i += 1;
      continue;
    }

    // GFM Table (header + separator)
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      const sepAlignments = parseSeparatorAlignments(lines[i + 1]);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const colCount = Math.max(headers.length, ...bodyRows.map((r) => r.length));
      const colMeta = classifyTableColumns(headers, sepAlignments, bodyRows, colCount);

      const wrap = doc.createElement('div');
      wrap.className = colCount >= 5 ? 'md-table-wrap md-table-wrap-wide' : 'md-table-wrap';
      wrap.setAttribute('tabindex', '0');
      wrap.setAttribute('role', 'region');
      const ariaTitle = stripInlineDecorators(headers[0] || '')
        ? `Data table (${headers.map(stripInlineDecorators).filter(Boolean).slice(0, 4).join(', ')})`
        : 'Data table';
      wrap.setAttribute('aria-label', ariaTitle);

      const table = doc.createElement('table');
      table.className =
        colCount === 2
          ? 'md-table md-table-kv'
          : colCount >= 5
            ? 'md-table md-table-wide'
            : 'md-table';
      table.dataset.colCount = String(colCount);

      const thead = doc.createElement('thead');
      const htr = doc.createElement('tr');
      for (let c = 0; c < colCount; c++) {
        const th = doc.createElement('th');
        th.setAttribute('scope', 'col');
        if (colMeta[c]?.className) th.className = colMeta[c].className;
        th.appendChild(renderInlineNodes(headers[c] ?? '', doc, 0, inlineOpts));
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      table.appendChild(thead);

      if (bodyRows.length > 0) {
        const tbody = doc.createElement('tbody');
        for (const r of bodyRows) {
          const tr = doc.createElement('tr');
          for (let c = 0; c < colCount; c++) {
            const td = doc.createElement('td');
            if (colMeta[c]?.className) td.className = colMeta[c].className;
            td.appendChild(renderInlineNodes(r[c] ?? '', doc, 0, inlineOpts));
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
      }
      wrap.appendChild(table);
      frag.appendChild(wrap);
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const bq = doc.createElement('blockquote');
      bq.className = 'md-blockquote';
      bq.appendChild(
        renderMarkdownToFragment(quoteLines.join('\n'), { doc, onCopyCode, chartRenderer, cardsRenderer, allowSafeBreak, autoLinkSolanaCluster: solCluster, resolveWorkspaceImage }),
      );
      frag.appendChild(bq);
      continue;
    }

    // Unordered list (preserving nested bullet indentation)
    if (/^\s*[-*+]\s+/.test(line)) {
      const rootUl = doc.createElement('ul');
      const stack = [{ indent: line.match(/^(\s*)/)[1].length, ul: rootUl }];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const indent = lines[i].match(/^(\s*)/)[1].length;
        const itemText = lines[i].replace(/^\s*[-*+]\s+/, '');
        while (stack.length > 1 && indent < stack[stack.length - 1].indent) {
          stack.pop();
        }
        if (indent > stack[stack.length - 1].indent && stack[stack.length - 1].ul.children?.length > 0) {
          const subUl = doc.createElement('ul');
          const parentLi = stack[stack.length - 1].ul.children[stack[stack.length - 1].ul.children.length - 1];
          parentLi.appendChild(subUl);
          stack.push({ indent, ul: subUl });
        }
        const li = doc.createElement('li');
        li.appendChild(renderInlineNodes(itemText, doc, 0, inlineOpts));
        stack[stack.length - 1].ul.appendChild(li);
        i += 1;
      }
      frag.appendChild(rootUl);
      continue;
    }

    // Ordered list (preserving numbering across nested bullet/sub-ordered lists & explicit start)
    if (/^\s*\d+\.\s+/.test(line)) {
      const baseIndent = line.match(/^(\s*)/)[1].length;
      const startNum = Number(line.match(/^\s*(\d+)\.\s+/)[1]) || 1;
      const ol = doc.createElement('ol');
      if (startNum !== 1) ol.setAttribute('start', String(startNum));
      let currentLi = null;

      while (i < lines.length) {
        const cur = lines[i];
        const olMatch = cur.match(/^(\s*)(\d+)\.\s+(.*)$/);
        if (olMatch && olMatch[1].length <= baseIndent + 1) {
          currentLi = doc.createElement('li');
          currentLi.appendChild(renderInlineNodes(olMatch[3], doc, 0, inlineOpts));
          ol.appendChild(currentLi);
          i += 1;
          continue;
        }
        // Nested unordered or ordered list items indented under the current <ol> item
        const ulMatch = cur.match(/^(\s*)[-*+]\s+(.*)$/);
        const subOlMatch = cur.match(/^(\s*)(\d+)\.\s+(.*)$/);
        if (currentLi && ((ulMatch && ulMatch[1].length > baseIndent) || (subOlMatch && subOlMatch[1].length > baseIndent + 1))) {
          const subLines = [];
          const subBase = ulMatch ? ulMatch[1].length : subOlMatch[1].length;
          while (i < lines.length) {
            const sl = lines[i];
            if (/^\s*$/.test(sl)) {
              // Keep blank line only if followed by another indented nested line or next ordered item
              const nextLine = lines[i + 1] ?? '';
              const nextIndent = (nextLine.match(/^(\s*)/)?.[1] || '').length;
              if (nextIndent >= subBase && (/^\s*[-*+]\s+/.test(nextLine) || /^\s*\d+\.\s+/.test(nextLine))) {
                subLines.push('');
                i += 1;
                continue;
              }
              break;
            }
            const ind = (sl.match(/^(\s*)/)?.[1] || '').length;
            if (ind < subBase) break;
            subLines.push(sl.slice(Math.min(ind, subBase)));
            i += 1;
          }
          if (subLines.length > 0) {
            currentLi.appendChild(
              renderMarkdownToFragment(subLines.join('\n'), { doc, onCopyCode, chartRenderer, cardsRenderer, allowSafeBreak, autoLinkSolanaCluster: solCluster, resolveWorkspaceImage }),
            );
          }
          continue;
        }
        // Single blank line between loose ordered list items (e.g. "1. First\n\n2. Second")
        if (/^\s*$/.test(cur) && i + 1 < lines.length) {
          const nextOl = lines[i + 1].match(/^(\s*)(\d+)\.\s+/);
          if (nextOl && nextOl[1].length <= baseIndent + 1) {
            i += 1;
            continue;
          }
        }
        break;
      }
      frag.appendChild(ol);
      continue;
    }

    // Paragraph (collect until blank line or block starter)
    const paraLines = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]) &&
      !/^(\s*)(`{3,}|~{3,})/.test(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const p = doc.createElement('p');
    paraLines.forEach((pl, idx) => {
      if (idx > 0) p.appendChild(doc.createElement('br'));
      p.appendChild(renderInlineNodes(pl, doc, 0, inlineOpts));
    });
    frag.appendChild(p);
  }

  return frag;
}
