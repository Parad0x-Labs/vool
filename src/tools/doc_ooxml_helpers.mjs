export function recoverExtractedCellFormula(cellText) {
  const clean = String(cellText ?? '').trim();
  if (!clean || clean.startsWith('=') || !clean.endsWith(')')) return clean;
  let depth = 0;
  let inQuotes = false;
  for (let i = clean.length - 1; i >= 0; i -= 1) {
    const ch = clean[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === ')') {
      depth += 1;
    } else if (ch === '(') {
      depth -= 1;
      if (depth === 0) {
        const inner = clean.slice(i + 1, clean.length - 1).trim();
        return inner.startsWith('=') && inner.length > 1 ? inner : clean;
      }
    }
  }
  return clean;
}

export function parseSpreadsheetInputToSheets(rawContent, defaultSheetName = 'Sheet1', { parseCsvOrTsvRowsFn, unescapeXmlFn } = {}) {
  const trimmed = String(rawContent || '').trim();
  if (!trimmed) {
    return [{ name: defaultSheetName, rows: [['']] }];
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const normalizeSheetRows = (rows, { preserveEmpty = false } = {}) => {
        if (!Array.isArray(rows) || rows.length === 0) return preserveEmpty ? [] : [['']];
        if (Array.isArray(rows[0])) return rows.map((r) => (Array.isArray(r) ? r : [r]));
        if (rows[0] && typeof rows[0] === 'object') {
          const keys = Array.from(new Set(rows.flatMap((r) => (r && typeof r === 'object' ? Object.keys(r) : []))));
          return [keys, ...rows.map((r) => keys.map((k) => r?.[k] ?? ''))];
        }
        return rows.map((v) => [v]);
      };
      const sheetsArr = Array.isArray(parsed?.sheets)
        ? parsed.sheets
        : Array.isArray(parsed?.workbook?.sheets)
          ? parsed.workbook.sheets
          : Array.isArray(parsed?.xlsx?.sheets)
            ? parsed.xlsx.sheets
            : null;
      if (sheetsArr && sheetsArr.length > 0) {
        return sheetsArr.map((s, idx) => ({
          name: String(s?.name || s?.title || `Sheet${idx + 1}`).slice(0, 31),
          rows: normalizeSheetRows(s?.rows ?? s?.data ?? [], { preserveEmpty: true }),
        }));
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const mapEntries = Object.entries(parsed).filter(([, v]) => Array.isArray(v));
        if (mapEntries.length > 0) {
          return mapEntries.map(([k, v]) => ({ name: String(k).slice(0, 31), rows: normalizeSheetRows(v, { preserveEmpty: true }) }));
        }
      }
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0] && typeof parsed[0] === 'object' && !Array.isArray(parsed[0]) && Array.isArray(parsed[0].rows)) {
        return parsed.map((s, idx) => ({
          name: String(s?.name || `Sheet${idx + 1}`).slice(0, 31),
          rows: normalizeSheetRows(s.rows, { preserveEmpty: true }),
        }));
      }
      if (Array.isArray(parsed)) {
        return [{ name: defaultSheetName, rows: normalizeSheetRows(parsed) }];
      }
    } catch {}
  }
  const lines = trimmed.replace(/\r\n/g, '\n').split('\n');
  const hasMdTable =
    (lines.some((l) => /^\s*\|.*\|\s*$/.test(l)) && lines.some((l) => /^\s*\|?\s*:?-{2,}:?\s*\|/.test(l))) ||
    lines.some((l) => /^\s*#{1,4}\s+Sheet:\s*.+/i.test(l) || /^\s*_\(empty sheet\)_\s*$/i.test(l));
  if (hasMdTable) {
    const mdSheets = [];
    let currentName = defaultSheetName;
    let currentRows = [];
    let hasExplicitHeading = false;
    let sawEmptyMarker = false;
    const flushMd = () => {
      if (currentRows.length > 0 || hasExplicitHeading || sawEmptyMarker) {
        mdSheets.push({ name: currentName.slice(0, 31) || `Sheet${mdSheets.length + 1}`, rows: currentRows });
        currentRows = [];
        hasExplicitHeading = false;
        sawEmptyMarker = false;
      }
    };
    for (const line of lines) {
      const hMatch = line.match(/^\s*#{1,4}\s+(?:Sheet:\s*)?(.+?)(?:\s*\(\d+\s*rows?\))?\s*$/i);
      if (hMatch) {
        flushMd();
        currentName = hMatch[1].trim();
        hasExplicitHeading = true;
        continue;
      }
      if (/^\s*_\(empty sheet\)_\s*$/i.test(line)) {
        sawEmptyMarker = true;
        continue;
      }
      if (!line.includes('|')) continue;
      if (/^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(line)) continue;
      let s = line.trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
      const cells = s.split(/(?<!\\)\|/).map((c) => recoverExtractedCellFormula(c.replace(/\\\|/g, '|')));
      currentRows.push(cells);
    }
    flushMd();
    if (mdSheets.length > 0) return mdSheets;
  }
  if (/^\s*<(?:\?xml|!DOCTYPE|[A-Za-z][A-Za-z0-9_:-]*[\s>])/i.test(trimmed)) {
    const unesc = typeof unescapeXmlFn === 'function' ? unescapeXmlFn : (x) => x;
    const xmlSheets = [];
    const wsBlocks = [...trimmed.matchAll(/<Worksheet\b([^>]*)>([\s\S]*?)<\/Worksheet>/gi)];
    const extractXmlRows = (chunk) => {
      const outRows = [];
      for (const rm of chunk.matchAll(/<(?:Row|tr|row)\b[^>]*>([\s\S]*?)<\/(?:Row|tr|row)>/gi)) {
        const cells = [];
        for (const cm of rm[1].matchAll(/<(?:Cell|td|th|c)\b[^>]*>([\s\S]*?)<\/(?:Cell|td|th|c)>/gi)) {
          const fM = cm[0].match(/\bss:Formula="([^"]+)"/i) || cm[1].match(/<f\b[^>]*>([\s\S]*?)<\/f>/i);
          if (fM) {
            cells.push(`=${unesc(fM[1]).trim().replace(/^=/, '')}`);
          } else {
            cells.push(unesc(cm[1].replace(/<[^>]+>/g, '')).trim());
          }
        }
        if (cells.length > 0) outRows.push(cells);
      }
      return outRows;
    };
    if (wsBlocks.length > 0) {
      wsBlocks.forEach((wb, idx) => {
        const nm = wb[1].match(/\b(?:ss:Name|name)="([^"]+)"/i);
        const rows = extractXmlRows(wb[2]);
        if (rows.length > 0) xmlSheets.push({ name: (nm ? unesc(nm[1]) : `Sheet${idx + 1}`).slice(0, 31), rows });
      });
    } else {
      const rows = extractXmlRows(trimmed);
      if (rows.length > 0) xmlSheets.push({ name: defaultSheetName, rows });
    }
    if (xmlSheets.length > 0) return xmlSheets;
    throw new Error('Pass Markdown tables ("### Sheet: Name" + "| Col1 | Col2 |"), CSV, or JSON {"sheets":[{"name":"...","rows":[[...]]}]} to fs_write for .xlsx — do NOT pass raw XML.');
  }
  const csvRows = (typeof parseCsvOrTsvRowsFn === 'function' ? parseCsvOrTsvRowsFn(trimmed) : []).map((r) =>
    Array.isArray(r) ? r.map(recoverExtractedCellFormula) : r,
  );
  return [{ name: defaultSheetName, rows: csvRows.length > 0 ? csvRows : [[recoverExtractedCellFormula(trimmed)]] }];
}
