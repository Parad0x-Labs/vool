import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
const MAX_ARCHIVE_ENTRIES = 128;
const MAX_ARCHIVE_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_ARCHIVE_TOTAL_BYTES = 16 * 1024 * 1024;
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}
export function readZipEntries(
  buf,
  {
    maxEntries = MAX_ARCHIVE_ENTRIES,
    maxEntryBytes = MAX_ARCHIVE_ENTRY_BYTES,
    maxTotalBytes = MAX_ARCHIVE_TOTAL_BYTES,
  } = {},
) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    return { ok: false, invalid_magic: true, error: 'Not a valid ZIP archive (too short).' };
  }
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minEocd; pos--) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) {
    return { ok: false, invalid_magic: true, error: 'Not a valid ZIP archive (missing Central Directory).' };
  }
  const totalCdEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset + 4) {
    return { ok: false, invalid_magic: true, error: 'Corrupt ZIP Central Directory bounds.' };
  }
  const entries = [];
  let ptr = cdOffset;
  let totalUncompressed = 0;
  let truncatedEntries = false;
  for (let idx = 0; idx < totalCdEntries && ptr + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    if (entries.length >= maxEntries) {
      truncatedEntries = true;
      break;
    }
    const flags = buf.readUInt16LE(ptr + 8);
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const rawName = buf
      .subarray(ptr + 46, ptr + 46 + nameLen)
      .toString(flags & 0x0800 ? 'utf8' : 'latin1');
    ptr += 46 + nameLen + extraLen + commentLen;
    const cleanName = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanName || cleanName.includes('\0') || cleanName.split('/').includes('..')) continue;
    const isDir = cleanName.endsWith('/');
    if (isDir) continue;
    let data = null;
    let extractError = null;
    if (uncompSize > maxEntryBytes) {
      extractError = `Entry exceeds ${(maxEntryBytes / 1024 / 1024).toFixed(0)} MiB cap`;
    } else if (totalUncompressed + uncompSize > maxTotalBytes) {
      extractError = `Archive exceeds ${(maxTotalBytes / 1024 / 1024).toFixed(0)} MiB uncompressed safety cap`;
    } else if (localHeaderOffset + 30 <= buf.length && buf.readUInt32LE(localHeaderOffset) === 0x04034b50) {
      const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const dataEnd = dataStart + compSize;
      if (dataEnd <= buf.length) {
        const compSlice = buf.subarray(dataStart, dataEnd);
        try {
          if (method === 0) {
            data = Buffer.from(compSlice);
          } else if (method === 8) {
            data = zlib.inflateRawSync(compSlice, { maxOutputLength: maxEntryBytes });
          } else {
            extractError = `Unsupported ZIP compression method ${method}`;
          }
          if (data) totalUncompressed += data.length;
        } catch (err) {
          extractError = err?.message || 'inflate error';
        }
      }
    }
    entries.push({
      path: cleanName,
      compressed_bytes: compSize,
      size_bytes: data ? data.length : uncompSize,
      method,
      data,
      error: extractError,
    });
  }
  const byPath = new Map(entries.map((e) => [e.path, e]));
  return {
    ok: true,
    total_cd_entries: totalCdEntries,
    truncated_entries: truncatedEntries,
    total_uncompressed_bytes: totalUncompressed,
    entries,
    getBuffer(entryPath) {
      return byPath.get(entryPath)?.data || null;
    },
    getText(entryPath) {
      const b = byPath.get(entryPath)?.data;
      return b ? b.toString('utf8') : null;
    },
  };
}
export function buildZipBuffer(rawEntries = []) {
  const localChunks = [];
  const cdChunks = [];
  let offset = 0;
  for (const item of rawEntries) {
    const cleanName = String(item.path || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (!cleanName || cleanName.includes('..')) continue;
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const rawData = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8');
    const crc = crc32(rawData);
    const deflated = rawData.length > 48 ? zlib.deflateRawSync(rawData, { level: 6 }) : null;
    const useDeflate = Boolean(deflated && deflated.length < rawData.length);
    const method = useDeflate ? 8 : 0;
    const compData = useDeflate ? deflated : rawData;
    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0); localHdr.writeUInt16LE(20, 4); localHdr.writeUInt16LE(0x0800, 6);
    localHdr.writeUInt16LE(method, 8); localHdr.writeUInt16LE(0, 10); localHdr.writeUInt16LE(0x5996, 12);
    localHdr.writeUInt32LE(crc, 14); localHdr.writeUInt32LE(compData.length, 18); localHdr.writeUInt32LE(rawData.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26); localHdr.writeUInt16LE(0, 28);
    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0); cdHdr.writeUInt16LE(20, 4); cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(0x0800, 8); cdHdr.writeUInt16LE(method, 10); cdHdr.writeUInt16LE(0, 12);
    cdHdr.writeUInt16LE(0x5996, 14); cdHdr.writeUInt32LE(crc, 16); cdHdr.writeUInt32LE(compData.length, 20);
    cdHdr.writeUInt32LE(rawData.length, 24); cdHdr.writeUInt16LE(nameBuf.length, 28); cdHdr.writeUInt32LE(offset, 42);
    localChunks.push(localHdr, nameBuf, compData);
    cdChunks.push(cdHdr, nameBuf);
    offset += 30 + nameBuf.length + compData.length;
  }
  const cdBuf = Buffer.concat(cdChunks);
  const entryCount = cdChunks.length / 2;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entryCount, 8); eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, cdBuf, eocd]);
}
function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
function unescapeXml(str) {
  return String(str ?? '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
function excelColToIndex(colLetters) {
  let idx = 0;
  const up = String(colLetters || '').toUpperCase();
  for (let i = 0; i < up.length; i++) {
    idx = idx * 26 + (up.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}
export function indexToExcelCol(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}
export function extractXlsxStructured(buf) {
  const zip = readZipEntries(buf, { maxEntries: 256, maxTotalBytes: 24 * 1024 * 1024 });
  if (!zip.ok) return { ok: false, error: zip.error || 'Invalid XLSX archive.' };
  const sharedStrings = [];
  const ssXml = zip.getText('xl/sharedStrings.xml');
  if (ssXml) {
    for (const siMatch of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const parts = [];
      for (const tMatch of siMatch[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
        parts.push(unescapeXml(tMatch[1]));
      }
      sharedStrings.push(parts.join(''));
    }
  }
  const relMap = new Map();
  const relsXml = zip.getText('xl/_rels/workbook.xml.rels') || '';
  for (const rm of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const idM = rm[1].match(/\bId="([^"]+)"/);
    const tgtM = rm[1].match(/\bTarget="([^"]+)"/);
    if (idM && tgtM) {
      const cleanTgt = tgtM[1].replace(/^\/+/, '');
      relMap.set(idM[1], cleanTgt.startsWith('xl/') ? cleanTgt : `xl/${cleanTgt}`);
    }
  }
  const sheetSpecs = [];
  const wbXml = zip.getText('xl/workbook.xml') || '';
  for (const sm of wbXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const nameM = sm[1].match(/\bname="([^"]+)"/);
    const ridM = sm[1].match(/\br:id="([^"]+)"/);
    const sheetIdM = sm[1].match(/\bsheetId="(\d+)"/);
    const targetPath =
      (ridM && relMap.get(ridM[1])) ||
      `xl/worksheets/sheet${sheetIdM ? sheetIdM[1] : sheetSpecs.length + 1}.xml`;
    sheetSpecs.push({
      name: nameM ? unescapeXml(nameM[1]) : `Sheet${sheetSpecs.length + 1}`,
      path: targetPath,
    });
  }
  if (sheetSpecs.length === 0) {
    for (const e of zip.entries) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(e.path)) {
        sheetSpecs.push({ name: path.basename(e.path, '.xml'), path: e.path });
      }
    }
  }
  if (sheetSpecs.length === 0) {
    return { ok: false, error: 'XLSX archive contains no worksheets.' };
  }
  const sheets = [];
  for (const spec of sheetSpecs) {
    const xml = zip.getText(spec.path);
    if (!xml) continue;
    const rows = [];
    let maxCols = 0;
    for (const rowM of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const rowCells = [];
      let nextCol = 0;
      for (const cellM of rowM[1].matchAll(/<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cellM[1] || '';
        const inner = cellM[2] || '';
        const refM = attrs.match(/\br="([A-Za-z]+)\d+"/);
        const typeM = attrs.match(/\bt="([^"]+)"/);
        const colIdx = refM ? excelColToIndex(refM[1]) : nextCol;
        nextCol = colIdx + 1;
        const fM = inner.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/);
        const vM = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
        const formula = fM ? unescapeXml(fM[1]).trim() : '';
        const rawVal = vM ? unescapeXml(vM[1]) : '';
        const cellType = typeM ? typeM[1] : '';
        let display = '';
        if (cellType === 's') {
          const sIdx = Number(rawVal);
          display = Number.isInteger(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : rawVal;
        } else if (cellType === 'inlineStr') {
          const tParts = [];
          for (const tm of inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) tParts.push(unescapeXml(tm[1]));
          display = tParts.join('');
        } else if (cellType === 'b') {
          display = rawVal === '1' || rawVal.toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
        } else {
          display = rawVal;
        }
        if (formula) {
          display = display !== '' ? `${display} (=${formula.replace(/^=/, '')})` : `=${formula.replace(/^=/, '')}`;
        }
        while (rowCells.length <= colIdx) rowCells.push('');
        rowCells[colIdx] = display;
      }
      while (rowCells.length > 0 && rowCells[rowCells.length - 1] === '') rowCells.pop();
      if (rowCells.length > maxCols) maxCols = rowCells.length;
      rows.push(rowCells);
    }
    sheets.push({ name: spec.name, rows, column_count: maxCols, row_count: rows.length });
  }
  return { ok: true, sheets };
}
function formatRowsAsMarkdownTable(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '_(empty sheet)_';
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  const norm = rows.map((r) => {
    const out = [];
    for (let c = 0; c < colCount; c++) {
      out.push(String(r[c] ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|'));
    }
    return out;
  });
  const header = `| ${norm[0].join(' | ')} |`;
  const sep = `| ${norm[0].map(() => '---').join(' | ')} |`;
  const body = norm.slice(1).map((r) => `| ${r.join(' | ')} |`);
  return [header, sep, ...body].join('\n');
}
export function extractXlsxText(buf) {
  const parsed = extractXlsxStructured(buf);
  if (!parsed.ok) return parsed;
  const sections = parsed.sheets.map(
    (sh) => `### Sheet: ${sh.name} (${sh.row_count} rows)\n${formatRowsAsMarkdownTable(sh.rows)}`,
  );
  return {
    ok: true,
    sheet_count: parsed.sheets.length,
    sheets: parsed.sheets,
    text: sections.join('\n\n'),
  };
}
export function parseCsvOrTsvRows(rawText) {
  const src = String(rawText || '').replace(/\r\n/g, '\n');
  const firstNonEmpty = src.split('\n').find((l) => l.trim().length > 0) || '';
  const delim = firstNonEmpty.split('\t').length > firstNonEmpty.split(',').length ? '\t' : ',';
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' && cur === '') {
      inQuotes = true;
      continue;
    }
    if (ch === delim) {
      row.push(cur);
      cur = '';
      continue;
    }
    if (ch === '\n') {
      row.push(cur);
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur !== '' || row.length > 0) {
    row.push(cur);
    if (row.some((cell) => cell !== '')) rows.push(row);
  }
  return rows;
}
function parseSpreadsheetInputToSheets(rawContent, defaultSheetName = 'Sheet1') {
  const trimmed = String(rawContent || '').trim();
  if (!trimmed) {
    return [{ name: defaultSheetName, rows: [['']] }];
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const normalizeSheetRows = (rows) => {
        if (!Array.isArray(rows) || rows.length === 0) return [['']];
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
          rows: normalizeSheetRows(s?.rows || s?.data || []),
        }));
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const mapEntries = Object.entries(parsed).filter(([, v]) => Array.isArray(v));
        if (mapEntries.length > 0) {
          return mapEntries.map(([k, v]) => ({ name: String(k).slice(0, 31), rows: normalizeSheetRows(v) }));
        }
      }
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0] && typeof parsed[0] === 'object' && !Array.isArray(parsed[0]) && Array.isArray(parsed[0].rows)) {
        return parsed.map((s, idx) => ({
          name: String(s?.name || `Sheet${idx + 1}`).slice(0, 31),
          rows: normalizeSheetRows(s.rows),
        }));
      }
      if (Array.isArray(parsed)) {
        return [{ name: defaultSheetName, rows: normalizeSheetRows(parsed) }];
      }
    } catch {
    }
  }
  const lines = trimmed.replace(/\r\n/g, '\n').split('\n');
  const hasMdTable = lines.some((l) => /^\s*\|.*\|\s*$/.test(l)) && lines.some((l) => /^\s*\|?\s*:?-{2,}:?\s*\|/.test(l));
  if (hasMdTable) {
    const mdSheets = [];
    let currentName = defaultSheetName;
    let currentRows = [];
    const flushMd = () => {
      if (currentRows.length > 0) {
        mdSheets.push({ name: currentName.slice(0, 31) || `Sheet${mdSheets.length + 1}`, rows: currentRows });
        currentRows = [];
      }
    };
    for (const line of lines) {
      const hMatch = line.match(/^\s*#{1,4}\s+(?:Sheet:\s*)?(.+?)(?:\s*\(\d+\s*rows?\))?\s*$/i);
      if (hMatch) {
        flushMd();
        currentName = hMatch[1].trim();
        continue;
      }
      if (!line.includes('|')) continue;
      if (/^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(line)) continue;
      let s = line.trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
      const cells = s.split(/(?<!\\)\|/).map((c) => {
        const clean = c.replace(/\\\|/g, '|').trim();
        const extractedFormulaMatch = clean.match(/^.*\(\s*(=[A-Za-z0-9_:$!+\-*/(),.\s]+)\s*\)$/);
        return extractedFormulaMatch ? extractedFormulaMatch[1].trim() : clean;
      });
      currentRows.push(cells);
    }
    flushMd();
    if (mdSheets.length > 0) return mdSheets;
  }
  if (/^\s*<(?:\?xml|!DOCTYPE|[A-Za-z][A-Za-z0-9_:-]*[\s>])/i.test(trimmed)) {
    const xmlSheets = [];
    const wsBlocks = [...trimmed.matchAll(/<Worksheet\b([^>]*)>([\s\S]*?)<\/Worksheet>/gi)];
    const extractXmlRows = (chunk) => {
      const outRows = [];
      for (const rm of chunk.matchAll(/<(?:Row|tr|row)\b[^>]*>([\s\S]*?)<\/(?:Row|tr|row)>/gi)) {
        const cells = [];
        for (const cm of rm[1].matchAll(/<(?:Cell|td|th|c)\b[^>]*>([\s\S]*?)<\/(?:Cell|td|th|c)>/gi)) {
          const fM = cm[0].match(/\bss:Formula="([^"]+)"/i) || cm[1].match(/<f\b[^>]*>([\s\S]*?)<\/f>/i);
          if (fM) {
            const fTxt = unescapeXml(fM[1]).trim().replace(/^=/, '');
            cells.push(`=${fTxt}`);
          } else {
            cells.push(unescapeXml(cm[1].replace(/<[^>]+>/g, '')).trim());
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
        if (rows.length > 0) xmlSheets.push({ name: (nm ? unescapeXml(nm[1]) : `Sheet${idx + 1}`).slice(0, 31), rows });
      });
    } else {
      const rows = extractXmlRows(trimmed);
      if (rows.length > 0) xmlSheets.push({ name: defaultSheetName, rows });
    }
    if (xmlSheets.length > 0) return xmlSheets;
    throw new Error('Pass Markdown tables ("### Sheet: Name" + "| Col1 | Col2 |"), CSV, or JSON {"sheets":[{"name":"...","rows":[[...]]}]} to fs_write for .xlsx — do NOT pass raw XML.');
  }
  const csvRows = parseCsvOrTsvRows(trimmed);
  return [{ name: defaultSheetName, rows: csvRows.length > 0 ? csvRows : [[trimmed]] }];
}
export function compileXlsxBuffer(rawContent) {
  const sheets = parseSpreadsheetInputToSheets(rawContent);
  const sharedStrings = [];
  const sharedIndex = new Map();
  const internString = (s) => {
    const str = String(s ?? '');
    if (sharedIndex.has(str)) return sharedIndex.get(str);
    const idx = sharedStrings.length;
    sharedStrings.push(str);
    sharedIndex.set(str, idx);
    return idx;
  };
  const usedSheetNames = new Set();
  const zipEntries = [];
  const wbSheetTags = [];
  const wbRelsTags = [];
  const contentTypeOverrides = [];
  sheets.forEach((sheet, idx) => {
    const sheetNum = idx + 1;
    let safeName = String(sheet.name || `Sheet${sheetNum}`)
      .replace(/[\\/*?:[\]]/g, ' ')
      .trim()
      .slice(0, 31) || `Sheet${sheetNum}`;
    if (usedSheetNames.has(safeName.toLowerCase())) {
      safeName = `${safeName.slice(0, 27)}_${sheetNum}`;
    }
    usedSheetNames.add(safeName.toLowerCase());
    const rows = Array.isArray(sheet.rows) && sheet.rows.length > 0 ? sheet.rows : [['']];
    const colWidths = [];
    const rowXmlParts = [];
    for (let r = 0; r < rows.length; r++) {
      const rowArr = Array.isArray(rows[r]) ? rows[r] : [rows[r]];
      const cellXmlParts = [];
      for (let c = 0; c < rowArr.length; c++) {
        const rawCell = rowArr[c];
        if (rawCell === null || rawCell === undefined || rawCell === '') continue;
        const cellRef = `${indexToExcelCol(c)}${r + 1}`;
        const strVal = String(rawCell).trim();
        colWidths[c] = Math.min(48, Math.max(colWidths[c] || 10, strVal.length + 3));
        const isHeader = r === 0 && rows.length > 1;
        const styleAttr = isHeader ? ' s="1"' : '';
        if (typeof rawCell === 'number' && Number.isFinite(rawCell)) {
          cellXmlParts.push(`<c r="${cellRef}"${isHeader ? ' s="1"' : ' s="2"'}><v>${rawCell}</v></c>`);
        } else if (typeof rawCell === 'boolean') {
          cellXmlParts.push(`<c r="${cellRef}" t="b"${styleAttr}><v>${rawCell ? 1 : 0}</v></c>`);
        } else if (strVal.startsWith('=') && strVal.length > 1) {
          const cleanFormula = strVal.slice(1).trim();
          cellXmlParts.push(`<c r="${cellRef}"${isHeader ? ' s="1"' : ' s="2"'}><f>${escapeXml(cleanFormula)}</f></c>`);
        } else if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(strVal)) {
          cellXmlParts.push(`<c r="${cellRef}"${isHeader ? ' s="1"' : ' s="2"'}><v>${strVal}</v></c>`);
        } else {
          const ssIdx = internString(String(rawCell));
          cellXmlParts.push(`<c r="${cellRef}" t="s"${styleAttr}><v>${ssIdx}</v></c>`);
        }
      }
      rowXmlParts.push(`<row r="${r + 1}">${cellXmlParts.join('')}</row>`);
    }
    const colsXml =
      colWidths.length > 0
        ? `<cols>${colWidths
            .map((w, ci) => `<col min="${ci + 1}" max="${ci + 1}" width="${w || 12}" customWidth="1"/>`)
            .join('')}</cols>`
        : '';
    const sheetXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `${colsXml}<sheetData>${rowXmlParts.join('')}</sheetData></worksheet>`;
    zipEntries.push({ path: `xl/worksheets/sheet${sheetNum}.xml`, data: sheetXml });
    wbSheetTags.push(`<sheet name="${escapeXml(safeName)}" sheetId="${sheetNum}" r:id="rId${sheetNum}"/>`);
    wbRelsTags.push(
      `<Relationship Id="rId${sheetNum}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetNum}.xml"/>`,
    );
    contentTypeOverrides.push(
      `<Override PartName="/xl/worksheets/sheet${sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    );
  });
  const stylesRelId = `rId${sheets.length + 1}`;
  const ssRelId = `rId${sheets.length + 2}`;
  wbRelsTags.push(
    `<Relationship Id="${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
    `<Relationship Id="${ssRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`,
  );
  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="2">` +
    `<font><sz val="11"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="11"/><name val="Calibri"/></font>` +
    `</fonts>` +
    `<fills count="3">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/></patternFill></fill>` +
    `</fills>` +
    `<borders count="2">` +
    `<border><left/><right/><top/><bottom/><diagonal/></border>` +
    `<border><left/><right/><top/><bottom style="thin"><color rgb="FF94A3B8"/></bottom><diagonal/></border>` +
    `</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="3">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="right"/></xf>` +
    `</cellXfs>` +
    `</styleSheet>`;
  const ssXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
    `${sharedStrings.map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join('')}</sst>`;
  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>${wbSheetTags.join('')}</sheets>` +
    `<calcPr calcId="191029" fullCalcOnLoad="1"/>` +
    `</workbook>`;
  const wbRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${wbRelsTags.join('')}</Relationships>`;
  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;
  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
    `${contentTypeOverrides.join('')}</Types>`;
  return buildZipBuffer([
    { path: '[Content_Types].xml', data: contentTypesXml },
    { path: '_rels/.rels', data: rootRelsXml },
    { path: 'xl/workbook.xml', data: workbookXml },
    { path: 'xl/_rels/workbook.xml.rels', data: wbRelsXml },
    { path: 'xl/styles.xml', data: stylesXml },
    { path: 'xl/sharedStrings.xml', data: ssXml },
    ...zipEntries,
  ]);
}
function extractParagraphTextFromWordXml(pXml) {
  const styleM = pXml.match(/<w:pStyle\s+w:val="([^"]+)"/);
  const style = styleM ? styleM[1] : '';
  const isBullet = /<w:numPr\b/.test(pXml);
  const runs = [];
  for (const tok of pXml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g)) {
    if (tok[0].startsWith('<w:tab')) runs.push('\t');
    else if (tok[0].startsWith('<w:br')) runs.push('\n');
    else runs.push(unescapeXml(tok[1]));
  }
  const txt = runs.join('').trim();
  if (!txt) return '';
  if (/^(?:Heading1|Title)$/i.test(style)) return `# ${txt}`;
  if (/^Heading2$/i.test(style)) return `## ${txt}`;
  if (/^Heading3$/i.test(style)) return `### ${txt}`;
  if (isBullet) return `- ${txt}`;
  return txt;
}
export function extractDocxText(buf) {
  const zip = readZipEntries(buf, { maxEntries: 128, maxTotalBytes: 24 * 1024 * 1024 });
  if (!zip.ok) return { ok: false, error: zip.error || 'Invalid DOCX archive.' };
  const docXml = zip.getText('word/document.xml');
  if (!docXml) return { ok: false, error: 'DOCX missing word/document.xml.' };
  const blocks = [];
  const tokenRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
  for (const m of docXml.matchAll(tokenRe)) {
    const chunk = m[0];
    if (chunk.startsWith('<w:tbl')) {
      const tblRows = [];
      for (const tr of chunk.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
        const cells = [];
        for (const tc of tr[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)) {
          const cellParas = [];
          for (const cp of tc[0].matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)) {
            const pt = extractParagraphTextFromWordXml(cp[0]).replace(/^#{1,3}\s+/, '').replace(/^-\s+/, '');
            if (pt) cellParas.push(pt);
          }
          cells.push(cellParas.join(' '));
        }
        if (cells.length > 0) tblRows.push(cells);
      }
      if (tblRows.length > 0) blocks.push(formatRowsAsMarkdownTable(tblRows));
    } else {
      const pLine = extractParagraphTextFromWordXml(chunk);
      if (pLine) blocks.push(pLine);
    }
  }
  return { ok: true, text: blocks.join('\n\n') };
}
export function extractPptxText(buf) {
  const zip = readZipEntries(buf, { maxEntries: 180, maxTotalBytes: 24 * 1024 * 1024 });
  if (!zip.ok) return { ok: false, error: zip.error || 'Invalid PPTX archive.' };
  const slideEntries = zip.entries
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/i.test(e.path))
    .sort((a, b) => {
      const na = Number(a.path.match(/slide(\d+)\.xml/i)?.[1] || 0);
      const nb = Number(b.path.match(/slide(\d+)\.xml/i)?.[1] || 0);
      return na - nb;
    });
  if (slideEntries.length === 0) return { ok: false, error: 'PPTX archive contains no slides.' };
  const slidesOut = [];
  slideEntries.forEach((se, idx) => {
    const xml = se.data ? se.data.toString('utf8') : '';
    const paras = [];
    for (const pm of xml.matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)) {
      const runs = [];
      for (const tm of pm[0].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
        runs.push(unescapeXml(tm[1]));
      }
      const line = runs.join('').trim();
      if (line) paras.push(line);
    }
    slidesOut.push(`### Slide ${idx + 1}\n${paras.join('\n') || '_(visual/empty slide)_'}`);
  });
  return { ok: true, slide_count: slideEntries.length, text: slidesOut.join('\n\n') };
}
function parseInlineMarkdownRuns(line) {
  const runs = [];
  const src = String(line || '');
  const re = /(\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`|\*([^*]+)\*)/g;
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) runs.push({ text: src.slice(last, m.index) });
    if (m[2] !== undefined || m[3] !== undefined) {
      runs.push({ text: m[2] ?? m[3], bold: true });
    } else if (m[4] !== undefined) {
      runs.push({ text: m[4], code: true });
    } else if (m[5] !== undefined) {
      runs.push({ text: m[5], italic: true });
    }
    last = re.lastIndex;
  }
  if (last < src.length) runs.push({ text: src.slice(last) });
  return runs.length > 0 ? runs : [{ text: '' }];
}
function parseMarkdownDocumentBlocks(markdownText) {
  const lines = String(markdownText || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = line.match(/^```([^\s`]*)\s*$/);
    if (fence) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: 'code', lines: codeLines });
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      blocks.push({ kind: 'heading', level: Math.min(3, hMatch[1].length), text: hMatch[2].trim() });
      i += 1;
      continue;
    }
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      const parseRow = (rowStr) => {
        let s = rowStr.trim();
        if (s.startsWith('|')) s = s.slice(1);
        if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
        return s.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
      };
      const tblRows = [parseRow(line)];
      i += 2; // skip header + separator
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        tblRows.push(parseRow(lines[i]));
        i += 1;
      }
      blocks.push({ kind: 'table', rows: tblRows });
      continue;
    }
    const ulMatch = line.match(/^(\s*)[-*+•]\s+(.+)$/);
    if (ulMatch) {
      blocks.push({ kind: 'bullet', text: ulMatch[2].trim() });
      i += 1;
      continue;
    }
    const olMatch = line.match(/^(\s*)(\d+)\.\s+(.+)$/);
    if (olMatch) {
      blocks.push({ kind: 'numbered', num: olMatch[2], text: olMatch[3].trim() });
      i += 1;
      continue;
    }
    const bqMatch = line.match(/^>\s?(.*)$/);
    if (bqMatch) {
      blocks.push({ kind: 'quote', text: bqMatch[1].trim() });
      i += 1;
      continue;
    }
    const pLines = [line.trim()];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(?:#{1,4}\s|```|[-*+•]\s|\d+\.\s|>\s|\s*(?:-{3,}|\*{3,})\s*$)/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{1,}:?/.test(lines[i + 1]))
    ) {
      pLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ kind: 'paragraph', text: pLines.join(' ') });
  }
  return blocks;
}
function normalizeRichDocInputToMarkdown(rawContent) {
  const s = String(rawContent ?? '');
  const trimmed = s.trim();
  if (trimmed.startsWith('<') && /<(?:w:document|w:body|w:p|w:tbl|w:table|html|body|table|h[1-6]|p)\b/i.test(trimmed)) {
    const xmlBlocks = [];
    const blockRe = /<w:(?:tbl|table)\b[\s\S]*?<\/w:(?:tbl|table)>|<table\b[\s\S]*?<\/table>|<w:p\b[\s\S]*?<\/w:p>|<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>|<(?:p|li)\b[^>]*>([\s\S]*?)<\/(?:p|li)>/gi;
    for (const m of trimmed.matchAll(blockRe)) {
      const chunk = m[0];
      if (/^<(?:w:tbl|w:table|table)\b/i.test(chunk)) {
        const tblRows = [];
        for (const tr of chunk.matchAll(/<(?:w:tr|tr)\b[\s\S]*?<\/(?:w:tr|tr)>/gi)) {
          const cells = [];
          for (const tc of tr[0].matchAll(/<(?:w:tc|td|th)\b(?:[^>]*\/>|>[\s\S]*?<\/(?:w:tc|td|th)>)/gi)) {
            cells.push(unescapeXml(tc[0].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim());
          }
          if (cells.some(Boolean)) tblRows.push(cells);
        }
        if (tblRows.length > 0) xmlBlocks.push(formatRowsAsMarkdownTable(tblRows));
      } else if (/^<w:p\b/i.test(chunk)) {
        const pLine = extractParagraphTextFromWordXml(chunk) || unescapeXml(chunk.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        if (pLine) xmlBlocks.push(pLine);
      } else if (m[1]) {
        const hTxt = unescapeXml(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        if (hTxt) xmlBlocks.push(`${'#'.repeat(Number(m[1]))} ${hTxt}`);
      } else {
        const isLi = /^<li\b/i.test(chunk);
        const pTxt = unescapeXml((m[3] || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        if (pTxt) xmlBlocks.push(isLi ? `- ${pTxt}` : pTxt);
      }
    }
    if (xmlBlocks.length > 0) return xmlBlocks.join('\n\n');
  }
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return s;
  try {
    const parsed = JSON.parse(trimmed);
    const root = parsed?.docx || parsed?.document || parsed?.rtf || parsed;
    if (typeof root === 'string') return root;
    const lines = [];
    if (typeof root?.title === 'string' && root.title.trim()) lines.push(`# ${root.title.trim()}`);
    const secs = Array.isArray(root?.sections)
      ? root.sections
      : Array.isArray(root?.blocks)
        ? root.blocks
        : Array.isArray(root?.paragraphs)
          ? root.paragraphs
          : Array.isArray(root)
            ? root
            : null;
    if (secs) {
      for (const sec of secs) {
        if (typeof sec === 'string') {
          lines.push(sec);
          continue;
        }
        if (!sec || typeof sec !== 'object') continue;
        const st = String(sec.style || sec.type || sec.kind || '').toLowerCase();
        const txt = String(sec.text ?? sec.content ?? sec.heading ?? '').trim();
        if (Array.isArray(sec.rows) || Array.isArray(sec.table)) {
          lines.push(formatRowsAsMarkdownTable(sec.rows || sec.table));
        } else if (/heading\s*1|^h1$|title/.test(st) && txt) {
          lines.push(`# ${txt}`);
        } else if (/heading\s*2|^h2$|subtitle/.test(st) && txt) {
          lines.push(`## ${txt}`);
        } else if (/heading\s*3|^h3$/.test(st) && txt) {
          lines.push(`### ${txt}`);
        } else if (/bullet|list/.test(st) && Array.isArray(sec.items)) {
          for (const it of sec.items) lines.push(`- ${String(it)}`);
        } else if (/bullet|list/.test(st) && txt) {
          lines.push(`- ${txt}`);
        } else {
          if (sec.heading && sec.content && sec.heading !== sec.content) lines.push(`## ${sec.heading}`);
          if (txt) lines.push(txt);
          if (Array.isArray(sec.items)) for (const it of sec.items) lines.push(`- ${String(it)}`);
        }
      }
    } else if (typeof root?.body === 'string' || typeof root?.content === 'string') {
      lines.push(String(root.body || root.content));
    }
    return lines.length > 0 ? lines.join('\n\n') : s;
  } catch {
    return s;
  }
}
export function compileDocxBuffer(rawContent) {
  const blocks = parseMarkdownDocumentBlocks(normalizeRichDocInputToMarkdown(rawContent));
  const buildWordRunsXml = (text, { forceBold = false, forceItalic = false, forceMono = false } = {}) =>
    parseInlineMarkdownRuns(text)
      .map((r) => {
        const rPr = [];
        if (forceBold || r.bold) rPr.push('<w:b/>');
        if (forceItalic || r.italic) rPr.push('<w:i/>');
        if (forceMono || r.code) {
          rPr.push('<w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/><w:sz w:val="20"/>');
        }
        const rPrXml = rPr.length > 0 ? `<w:rPr>${rPr.join('')}</w:rPr>` : '';
        return `<w:r>${rPrXml}<w:t xml:space="preserve">${escapeXml(r.text)}</w:t></w:r>`;
      })
      .join('');
  const bodyParts = [];
  for (const blk of blocks) {
    if (blk.kind === 'heading') {
      const styleId = `Heading${blk.level}`;
      bodyParts.push(`<w:p><w:pPr><w:pStyle w:val="${styleId}"/></w:pPr>${buildWordRunsXml(blk.text)}</w:p>`);
    } else if (blk.kind === 'bullet') {
      bodyParts.push(
        `<w:p><w:pPr><w:ind w:left="420" w:hanging="240"/><w:spacing w:after="80"/></w:pPr>` +
          `<w:r><w:t xml:space="preserve">• </w:t></w:r>${buildWordRunsXml(blk.text)}</w:p>`,
      );
    } else if (blk.kind === 'numbered') {
      bodyParts.push(
        `<w:p><w:pPr><w:ind w:left="420" w:hanging="260"/><w:spacing w:after="80"/></w:pPr>` +
          `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${escapeXml(blk.num)}. </w:t></w:r>${buildWordRunsXml(blk.text)}</w:p>`,
      );
    } else if (blk.kind === 'quote') {
      bodyParts.push(
        `<w:p><w:pPr><w:ind w:left="480"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="64748B"/></w:pBdr></w:pPr>` +
          `${buildWordRunsXml(blk.text, { forceItalic: true })}</w:p>`,
      );
    } else if (blk.kind === 'code') {
      for (const cl of blk.lines) {
        bodyParts.push(
          `<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/><w:spacing w:after="20"/></w:pPr>` +
            `<w:r><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/><w:sz w:val="19"/></w:rPr>` +
            `<w:t xml:space="preserve">${escapeXml(cl)}</w:t></w:r></w:p>`,
        );
      }
    } else if (blk.kind === 'hr') {
      bodyParts.push(
        `<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="CBD5E1"/></w:pBdr></w:pPr></w:p>`,
      );
    } else if (blk.kind === 'table') {
      const colCount = Math.max(1, ...blk.rows.map((r) => r.length));
      const trXml = blk.rows
        .map((row, rIdx) => {
          const isHdr = rIdx === 0;
          const cells = [];
          for (let c = 0; c < colCount; c++) {
            const shd = isHdr ? '<w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/>' : '';
            cells.push(
              `<w:tc><w:tcPr>${shd}<w:tcMar><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:left w:w="130" w:type="dxa"/><w:right w:w="130" w:type="dxa"/></w:tcMar></w:tcPr>` +
                `<w:p><w:pPr><w:spacing w:after="0"/></w:pPr>${buildWordRunsXml(row[c] ?? '', { forceBold: isHdr })}</w:p></w:tc>`,
            );
          }
          return `<w:tr>${cells.join('')}</w:tr>`;
        })
        .join('');
      bodyParts.push(
        `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/>` +
          `<w:tblBorders>` +
          `<w:top w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/>` +
          `<w:bottom w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/>` +
          `<w:left w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/>` +
          `<w:right w:val="single" w:sz="6" w:space="0" w:color="94A3B8"/>` +
          `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>` +
          `<w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>` +
          `</w:tblBorders></w:tblPr>${trXml}</w:tbl><w:p/>`,
      );
    } else {
      bodyParts.push(`<w:p><w:pPr><w:spacing w:after="140"/></w:pPr>${buildWordRunsXml(blk.text)}</w:p>`);
    }
  }
  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${bodyParts.join('')}` +
    `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>` +
    `</w:body></w:document>`;
  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/><w:color w:val="0F172A"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:spacing w:before="200" w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="1E293B"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:pPr><w:spacing w:before="140" w:after="60"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="334155"/></w:rPr></w:style>` +
    `</w:styles>`;
  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
    `</Types>`;
  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `</Relationships>`;
  const wordRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;
  return buildZipBuffer([
    { path: '[Content_Types].xml', data: contentTypesXml },
    { path: '_rels/.rels', data: rootRelsXml },
    { path: 'word/document.xml', data: documentXml },
    { path: 'word/styles.xml', data: stylesXml },
    { path: 'word/_rels/document.xml.rels', data: wordRelsXml },
  ]);
}
export function compileRtfBuffer(rawContent) {
  rawContent = normalizeRichDocInputToMarkdown(rawContent);
  const escRtf = (str) => {
    let out = '';
    for (const ch of String(str || '')) {
      const cp = ch.codePointAt(0);
      if (ch === '\\' || ch === '{' || ch === '}') out += `\\${ch}`;
      else if (cp >= 32 && cp <= 126) out += ch;
      else if (cp <= 0xffff) out += `\\u${cp > 32767 ? cp - 65536 : cp}?`;
      else out += '?';
    }
    return out;
  };
  const blocks = parseMarkdownDocumentBlocks(rawContent);
  const parts = ['{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Calibri;}{\\f1 Courier New;}}\\fs22 '];
  for (const blk of blocks) {
    if (blk.kind === 'heading') {
      const sz = blk.level === 1 ? 34 : blk.level === 2 ? 28 : 24;
      parts.push(`{\\b\\fs${sz} ${escRtf(blk.text)}\\par}\\par `);
    } else if (blk.kind === 'bullet') {
      parts.push(`\\u8226?  ${escRtf(blk.text)}\\par `);
    } else if (blk.kind === 'numbered') {
      parts.push(`{\\b ${escRtf(blk.num)}.} ${escRtf(blk.text)}\\par `);
    } else if (blk.kind === 'table') {
      for (const row of blk.rows) {
        parts.push(`${row.map((c) => escRtf(c)).join(' \\tab | \\tab ')}\\par `);
      }
      parts.push('\\par ');
    } else if (blk.kind === 'code') {
      for (const cl of blk.lines) parts.push(`{\\f1\\fs19 ${escRtf(cl)}\\par}`);
      parts.push('\\par ');
    } else if (blk.text) {
      parts.push(`${escRtf(blk.text)}\\par\\par `);
    }
  }
  parts.push('}');
  return Buffer.from(parts.join(''), 'ascii');
}
const WIN_ANSI_EXTRAS = new Map([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84], [0x2026, 0x85],
  [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88], [0x2030, 0x89], [0x0160, 0x8a],
  [0x2039, 0x8b], [0x0152, 0x8c], [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92],
  [0x201c, 0x93], [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
  [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b], [0x0153, 0x9c],
  [0x017e, 0x9e], [0x0178, 0x9f],
]);
function toWinAnsiPdfLiteral(str) {
  const normalized = String(str ?? '')
    .replace(/[\u2192]/g, '->')
    .replace(/[\u2190]/g, '<-')
    .replace(/[\u2713\u2714]/g, '[OK]')
    .replace(/[\u2717\u2718]/g, '[X]');
  let out = '(';
  for (const ch of normalized) {
    const cp = ch.codePointAt(0);
    let byte = null;
    if (cp >= 0x20 && cp <= 0x7e) {
      byte = cp;
    } else if (cp >= 0xa0 && cp <= 0xff) {
      byte = cp;
    } else if (WIN_ANSI_EXTRAS.has(cp)) {
      byte = WIN_ANSI_EXTRAS.get(cp);
    } else {
      const stripped = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (stripped && stripped.codePointAt(0) >= 0x20 && stripped.codePointAt(0) <= 0x7e) {
        byte = stripped.codePointAt(0);
      } else {
        byte = 0x3f; // '?'
      }
    }
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) {
      out += `\\${String.fromCharCode(byte)}`;
    } else if (byte >= 0x20 && byte <= 0x7e) {
      out += String.fromCharCode(byte);
    } else {
      out += `\\${byte.toString(8).padStart(3, '0')}`;
    }
  }
  return `${out})`;
}
function estimatePdfStringWidth(text, fontSize, isMono = false) {
  if (isMono) return String(text || '').length * fontSize * 0.6;
  let units = 0;
  for (const ch of String(text || '')) {
    if ('ilI.,:;\'!| '.includes(ch)) units += 0.29;
    else if ('mwMW@%'.includes(ch)) units += 0.82;
    else if (ch >= 'A' && ch <= 'Z') units += 0.67;
    else units += 0.53;
  }
  return units * fontSize;
}
function wrapPdfTextLines(text, maxWidthPt, fontSize, isMono = false) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines = [];
  let cur = '';
  for (const w of words) {
    const candidate = cur ? `${cur} ${w}` : w;
    if (cur && estimatePdfStringWidth(candidate, fontSize, isMono) > maxWidthPt) {
      lines.push(cur);
      cur = w;
    } else {
      cur = candidate;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}
export function compilePdfBuffer(rawContent) {
  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN_X = 54;
  const TOP_Y = PAGE_H - 54;
  const BOTTOM_Y = 56;
  const CONTENT_W = PAGE_W - MARGIN_X * 2;
  const pages = [[]];
  let y = TOP_Y;
  const curStream = () => pages[pages.length - 1];
  const ensureSpace = (neededPt) => {
    if (y - neededPt < BOTTOM_Y) {
      pages.push([]);
      y = TOP_Y;
    }
  };
  const drawText = (x, baselineY, fontKey, size, text, rgb = '0.09 0.11 0.15') => {
    curStream().push(`BT ${rgb} rg /${fontKey} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${baselineY.toFixed(2)} Tm ${toWinAnsiPdfLiteral(text)} Tj ET`);
  };
  const blocks = [];
  const rawPages = String(rawContent || '').split('\f');
  rawPages.forEach((part, pi) => {
    if (pi > 0) blocks.push({ kind: 'page_break' });
    const sub = parseMarkdownDocumentBlocks(part);
    blocks.push(...(sub.length ? sub : [{ kind: 'paragraph', text: part.trim() || ' ' }]));
  });
  for (const blk of blocks) {
    if (blk.kind === 'page_break') { pages.push([]); y = TOP_Y; continue; }
    if (blk.kind === 'heading') {
      const sz = blk.level === 1 ? 19 : blk.level === 2 ? 14 : 11.5;
      const lineH = sz * 1.32;
      const plain = parseInlineMarkdownRuns(blk.text).map((r) => r.text).join('');
      const wrapped = wrapPdfTextLines(plain, CONTENT_W, sz, false);
      ensureSpace(wrapped.length * lineH + (blk.level === 1 ? 16 : 10));
      if (y < TOP_Y - 4) y -= blk.level === 1 ? 8 : 6;
      for (const ln of wrapped) {
        y -= sz;
        drawText(MARGIN_X, y, 'F2', sz, ln, '0.06 0.09 0.16');
        y -= lineH - sz;
      }
      if (blk.level === 1) {
        curStream().push(`0.82 0.85 0.90 RG 1 w ${MARGIN_X} ${(y - 3).toFixed(2)} m ${PAGE_W - MARGIN_X} ${(y - 3).toFixed(2)} l S`);
        y -= 10;
      } else {
        y -= 4;
      }
    } else if (blk.kind === 'hr') {
      ensureSpace(14);
      y -= 6;
      curStream().push(`0.80 0.84 0.88 RG 0.8 w ${MARGIN_X} ${y.toFixed(2)} m ${PAGE_W - MARGIN_X} ${y.toFixed(2)} l S`);
      y -= 8;
    } else if (blk.kind === 'bullet' || blk.kind === 'numbered') {
      const sz = 10.5;
      const lineH = 14.5;
      const prefix = blk.kind === 'bullet' ? '\u2022' : `${blk.num}.`;
      const plain = parseInlineMarkdownRuns(blk.text).map((r) => r.text).join('');
      const indent = 16;
      const wrapped = wrapPdfTextLines(plain, CONTENT_W - indent, sz, false);
      for (let li = 0; li < wrapped.length; li++) {
        ensureSpace(lineH);
        y -= sz;
        if (li === 0) drawText(MARGIN_X + 2, y, 'F2', sz, prefix, '0.15 0.23 0.35');
        drawText(MARGIN_X + indent, y, 'F1', sz, wrapped[li]);
        y -= lineH - sz;
      }
      y -= 3;
    } else if (blk.kind === 'quote') {
      const sz = 10.5;
      const lineH = 14.5;
      const plain = parseInlineMarkdownRuns(blk.text).map((r) => r.text).join('');
      const wrapped = wrapPdfTextLines(plain, CONTENT_W - 18, sz, false);
      ensureSpace(wrapped.length * lineH + 6);
      const topBar = y;
      for (const ln of wrapped) {
        y -= sz;
        drawText(MARGIN_X + 14, y, 'F3', sz, ln, '0.28 0.33 0.41');
        y -= lineH - sz;
      }
      curStream().push(`0.39 0.45 0.55 RG 2.2 w ${MARGIN_X + 4} ${topBar.toFixed(2)} m ${MARGIN_X + 4} ${(y + 2).toFixed(2)} l S`);
      y -= 6;
    } else if (blk.kind === 'code') {
      const sz = 9;
      const lineH = 12.5;
      for (const rawCl of blk.lines) {
        const cl = String(rawCl || '').slice(0, 96);
        ensureSpace(lineH + 4);
        curStream().push(`0.95 0.96 0.98 rg ${MARGIN_X} ${(y - lineH).toFixed(2)} ${CONTENT_W} ${lineH} re f`);
        y -= sz + 1.5;
        drawText(MARGIN_X + 6, y, 'F4', sz, cl, '0.12 0.16 0.23');
        y -= lineH - (sz + 1.5);
      }
      y -= 6;
    } else if (blk.kind === 'table') {
      const colCount = Math.max(1, ...blk.rows.map((r) => r.length));
      const weights = Array.from({ length: colCount }, (_, ci) => {
        const maxChars = Math.max(4, ...blk.rows.map((r) => String(r[ci] ?? '').length));
        return Math.min(36, maxChars);
      });
      const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
      const colWidths = weights.map((w) => (w / weightSum) * CONTENT_W);
      const sz = colCount >= 6 ? 8.5 : 9.5;
      const lineH = sz + 3.5;
      const padX = 5;
      const padY = 4;
      for (let ri = 0; ri < blk.rows.length; ri++) {
        const row = blk.rows[ri];
        const isHdr = ri === 0;
        const wrappedCells = [];
        let maxLines = 1;
        for (let ci = 0; ci < colCount; ci++) {
          const cleanCell = parseInlineMarkdownRuns(row[ci] ?? '').map((r) => r.text).join('');
          const wLines = wrapPdfTextLines(cleanCell, Math.max(24, colWidths[ci] - padX * 2), sz, false);
          wrappedCells.push(wLines);
          if (wLines.length > maxLines) maxLines = wLines.length;
        }
        const rowH = maxLines * lineH + padY * 2;
        ensureSpace(rowH + 4);
        const rowTop = y;
        const rowBottom = y - rowH;
        if (isHdr) {
          curStream().push(`0.90 0.93 0.96 rg ${MARGIN_X} ${rowBottom.toFixed(2)} ${CONTENT_W} ${rowH.toFixed(2)} re f`);
        } else if (ri % 2 === 0) {
          curStream().push(`0.975 0.98 0.99 rg ${MARGIN_X} ${rowBottom.toFixed(2)} ${CONTENT_W} ${rowH.toFixed(2)} re f`);
        }
        let xCursor = MARGIN_X;
        for (let ci = 0; ci < colCount; ci++) {
          const cw = colWidths[ci];
          curStream().push(`0.76 0.80 0.86 RG 0.6 w ${xCursor.toFixed(2)} ${rowBottom.toFixed(2)} ${cw.toFixed(2)} ${rowH.toFixed(2)} re S`);
          const cLines = wrappedCells[ci];
          for (let li = 0; li < cLines.length; li++) {
            const txt = cLines[li];
            const isNumCol =
              !isHdr &&
              ci > 0 &&
              /^[$€£¥+\-(]?\s*\d[\d,.%\s)]*$/.test(txt.trim());
            const tw = estimatePdfStringWidth(txt, sz, false);
            const tx = isNumCol ? Math.max(xCursor + padX, xCursor + cw - padX - tw) : xCursor + padX;
            const ty = rowTop - padY - sz - li * lineH;
            drawText(tx, ty, isHdr ? 'F2' : 'F1', sz, txt);
          }
          xCursor += cw;
        }
        y = rowBottom;
      }
      y -= 10;
    } else {
      const sz = 10.5;
      const lineH = 15;
      const plain = parseInlineMarkdownRuns(blk.text).map((r) => r.text).join('');
      const hasLeadingBold = /^\*\*[^*]+\*\*/.test(String(blk.text || '').trim());
      const wrapped = wrapPdfTextLines(plain, CONTENT_W, sz, false);
      for (let li = 0; li < wrapped.length; li++) {
        ensureSpace(lineH);
        y -= sz;
        drawText(MARGIN_X, y, li === 0 && hasLeadingBold ? 'F2' : 'F1', sz, wrapped[li]);
        y -= lineH - sz;
      }
      y -= 6;
    }
  }
  const totalPages = pages.length;
  pages.forEach((streamLines, idx) => {
    const footerTxt = `Page ${idx + 1} of ${totalPages}`;
    const fw = estimatePdfStringWidth(footerTxt, 8.5, false);
    streamLines.push(
      `BT 0.48 0.53 0.60 rg /F1 8.5 Tf 1 0 0 1 ${(PAGE_W - MARGIN_X - fw).toFixed(2)} 28.00 Tm ${toWinAnsiPdfLiteral(footerTxt)} Tj ET`,
    );
  });
  const objects = new Map();
  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objects.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  objects.set(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  objects.set(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>');
  objects.set(6, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');
  const pageRefs = [];
  let nextId = 7;
  for (const streamLines of pages) {
    const pageId = nextId++;
    const streamId = nextId++;
    pageRefs.push(`${pageId} 0 R`);
    const rawStream = Buffer.from(streamLines.join('\n'), 'latin1');
    const compStream = zlib.deflateSync(rawStream, { level: 6 });
    objects.set(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >> /Contents ${streamId} 0 R >>`,
    );
    objects.set(streamId, { stream: compStream });
  }
  const srcId = nextId++;
  objects.set(1, `<< /Type /Catalog /Pages 2 0 R /VoolSource ${srcId} 0 R >>`);
  objects.set(srcId, { voolSrc: true, stream: zlib.deflateSync(Buffer.from(String(rawContent ?? ''), 'utf8'), { level: 6 }) });
  objects.set(2, `<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pageRefs.length} >>`);
  const maxObjId = nextId - 1;
  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')];
  let byteOffset = chunks[0].length;
  const offsets = new Array(maxObjId + 1).fill(0);
  for (let oid = 1; oid <= maxObjId; oid++) {
    offsets[oid] = byteOffset;
    const entry = objects.get(oid);
    if (entry && typeof entry === 'object' && Buffer.isBuffer(entry.stream)) {
      const hdr = Buffer.from(`${oid} 0 obj\n<< ${entry.voolSrc ? '/Type /VoolSource ' : ''}/Length ${entry.stream.length} /Filter /FlateDecode >>\nstream\n`, 'ascii');
      const ftr = Buffer.from('\nendstream\nendobj\n', 'ascii');
      chunks.push(hdr, entry.stream, ftr);
      byteOffset += hdr.length + entry.stream.length + ftr.length;
    } else {
      const objBuf = Buffer.from(`${oid} 0 obj\n${entry}\nendobj\n`, 'ascii');
      chunks.push(objBuf);
      byteOffset += objBuf.length;
    }
  }
  const xrefOffset = byteOffset;
  const xrefLines = [`xref\n0 ${maxObjId + 1}\n0000000000 65535 f \n`];
  for (let oid = 1; oid <= maxObjId; oid++) {
    xrefLines.push(`${String(offsets[oid]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(`trailer\n<< /Size ${maxObjId + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  chunks.push(Buffer.from(xrefLines.join(''), 'ascii'));
  return Buffer.concat(chunks);
}
/**
 * Pure-Node cross-platform PDF text fallback for non-macOS hosts (decompresses /FlateDecode content streams).
 */
export function extractEmbeddedVoolPdfSource(buf) {
  if (!Buffer.isBuffer(buf) || buf.subarray(0, 5).toString('ascii') !== '%PDF-') return null;
  const latin = buf.toString('latin1');
  const m = latin.match(/<< \/Type \/VoolSource \/Length (\d+) \/Filter \/FlateDecode >>\nstream\n/);
  if (!m) return null;
  try {
    const start = m.index + m[0].length, len = Number(m[1]);
    const text = zlib.inflateSync(buf.subarray(start, start + len), { maxOutputLength: 8 * 1024 * 1024 }).toString('utf8');
    const pages = text.split('\f'), countMatches = [...latin.matchAll(/\/Type\s*\/Page\b(?!s)/g)];
    return { ok: true, page_count: countMatches.length || pages.length || 1, text, pages };
  } catch { return null; }
}
export function extractPdfTextCrossPlatformFallback(buf) {
  if (!Buffer.isBuffer(buf) || buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return { ok: false, error: 'Not a valid %PDF- file.' };
  }
  const embedded = extractEmbeddedVoolPdfSource(buf);
  if (embedded) return embedded;
  const latin = buf.toString('latin1');
  const countMatches = [...latin.matchAll(/\/Type\s*\/Page\b(?!s)/g)];
  const pageCount = countMatches.length || 1;
  const decodePdfStr = (lit) =>
    lit
      .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\');
  const extracted = [];
  const pageStreams = [];
  let idx = 0;
  while (idx < buf.length) {
    const sIdx = latin.indexOf('stream', idx);
    if (sIdx === -1) break;
    const eIdx = latin.indexOf('endstream', sIdx + 6);
    if (eIdx === -1) break;
    const dictBack = latin.slice(Math.max(0, sIdx - 220), sIdx);
    let dataStart = sIdx + 6;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;
    let dataEnd = eIdx;
    if (buf[dataEnd - 2] === 0x0d && buf[dataEnd - 1] === 0x0a) dataEnd -= 2;
    else if (buf[dataEnd - 1] === 0x0a || buf[dataEnd - 1] === 0x0d) dataEnd -= 1;
    if (dataEnd > dataStart && dataEnd - dataStart <= 8 * 1024 * 1024) {
      let decoded = null;
      const rawSlice = buf.subarray(dataStart, dataEnd);
      if (/\/FlateDecode\b/.test(dictBack)) {
        try {
          decoded = zlib.inflateSync(rawSlice, { maxOutputLength: 8 * 1024 * 1024 }).toString('latin1');
        } catch {
          decoded = null;
        }
      } else if (!/\/Filter\b/.test(dictBack)) {
        decoded = rawSlice.toString('latin1');
      }
      if (decoded && decoded.includes('BT')) {
        const streamLines = [];
        for (const bt of decoded.matchAll(/BT([\s\S]*?)ET/g)) {
          const segs = [];
          for (const tj of bt[1].matchAll(/\((?:\\.|[^\\()])*\)\s*Tj|\[([\s\S]*?)\]\s*TJ/g)) {
            if (tj[1] !== undefined) {
              for (const sub of tj[1].matchAll(/\((?:\\.|[^\\()])*\)/g)) {
                segs.push(decodePdfStr(sub[0].slice(1, -1)));
              }
            } else {
              const pEnd = tj[0].lastIndexOf(')');
              segs.push(decodePdfStr(tj[0].slice(1, pEnd)));
            }
          }
          if (segs.length > 0) streamLines.push(segs.join(''));
        }
        if (streamLines.length > 0) {
          extracted.push(...streamLines);
          pageStreams.push(streamLines.join('\n'));
        }
      }
    }
    idx = eIdx + 9;
  }
  const pages = pageStreams.length === pageCount ? pageStreams : Array.from({ length: pageCount }, (_, i) => pageStreams[i] || '');
  return { ok: true, page_count: pageCount, text: extracted.join('\n'), pages };
}
const PDF_PREVIEW_CACHE = new Map();
export function renderPdfPagePreviewPng(filePath, { pageNumber = 1, sha256 = '', scale = 1.6 } = {}) {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return { ok: false, error: 'Native PDF page preview is only available on macOS and Windows.' };
  const reqPage = Math.max(1, Math.floor(Number(pageNumber) || 1)), cacheKey = sha256 ? `${sha256}:${reqPage}` : '';
  if (cacheKey && PDF_PREVIEW_CACHE.has(cacheKey)) return PDF_PREVIEW_CACHE.get(cacheKey);
  const storeCache = (res) => {
    if (cacheKey) { PDF_PREVIEW_CACHE.set(cacheKey, res); while (PDF_PREVIEW_CACHE.size > 24) PDF_PREVIEW_CACHE.delete(PDF_PREVIEW_CACHE.keys().next().value); }
    return res;
  };
  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
      '$m = [System.WindowsRuntimeSystemExtensions].GetMethods()',
      '$g = ($m | Where-Object { $_.Name -eq \'AsTask\' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncOperation`1\' })[0]',
      '$a = ($m | Where-Object { $_.Name -eq \'AsTask\' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncAction\' })[0]',
      'function Aw($o,[Type]$t){ $g.MakeGenericMethod($t).Invoke($null,@($o)).GetAwaiter().GetResult() }',
      '$sf = Aw ([Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]::GetFileFromPathAsync($env:VOOL_PDF_PATH)) ([Windows.Storage.StorageFile])',
      '$pdf = Aw ([Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]::LoadFromFileAsync($sf)) ([Windows.Data.Pdf.PdfDocument])',
      '$cnt = [int]$pdf.PageCount; if ($cnt -lt 1) { Write-Output \'{"ok":false}\'; exit 0 }',
      '$idx = [Math]::Max(0, [Math]::Min($cnt - 1, [int]$env:VOOL_PDF_PAGE - 1)); $sc = [double]$env:VOOL_PDF_SCALE',
      '$pg = $pdf.GetPage([uint32]$idx); $st = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream',
      '$op = New-Object Windows.Data.Pdf.PdfPageRenderOptions',
      '$w = [Math]::Max(64, [int]($pg.Size.Width * $sc)); $h = [Math]::Max(64, [int]($pg.Size.Height * $sc))',
      '$op.DestinationWidth = [uint32]$w; $op.DestinationHeight = [uint32]$h',
      '$a.Invoke($null, @($pg.RenderToStreamAsync($st, $op))).GetAwaiter().GetResult() | Out-Null',
      '$b = New-Object byte[] $st.Size; $ns = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($st); $ns.Position = 0; [void]$ns.Read($b, 0, $b.Length)',
      '@{ ok = $true; page = ($idx + 1); page_count = $cnt; width = $w; height = $h; png_base64 = [Convert]::ToBase64String($b) } | ConvertTo-Json -Compress',
    ].join('\n');
    try {
      const enc = Buffer.from(ps, 'utf16le').toString('base64');
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 12_000, maxBuffer: 24 * 1024 * 1024, windowsHide: true,
        env: { ...process.env, VOOL_PDF_PATH: path.resolve(filePath), VOOL_PDF_PAGE: String(reqPage), VOOL_PDF_SCALE: String(scale) },
      });
      const line = out.trim().split(/\r?\n/).find((l) => l.trim().startsWith('{')) || '{}';
      const p = JSON.parse(line);
      if (!p.ok || !p.png_base64) return { ok: false, error: p.error || 'PDF preview render failed.' };
      return storeCache({ ok: true, page: p.page, page_count: p.page_count, width: p.width, height: p.height, buffer: Buffer.from(p.png_base64, 'base64') });
    } catch (err) { return { ok: false, error: err?.message || 'PDF preview failed.' }; }
  }
  const pyCode = [
    'import sys, base64, json, Quartz, Foundation, AppKit',
    'doc = Quartz.PDFDocument.alloc().initWithURL_(Foundation.NSURL.fileURLWithPath_(sys.argv[1]))',
    'if doc is None or int(doc.pageCount()) < 1: print(json.dumps({"ok": False, "error": "Unable to open PDF"})); sys.exit(0)',
    'count = int(doc.pageCount()); idx = max(0, min(count - 1, int(sys.argv[2]) - 1)); scale = float(sys.argv[3])',
    'page = doc.pageAtIndex_(idx); b = page.boundsForBox_(Quartz.kPDFDisplayBoxMediaBox)',
    'w, h = max(64, int(b.size.width * scale)), max(64, int(b.size.height * scale))',
    'rep = AppKit.NSBitmapImageRep.alloc().initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel_(None, w, h, 8, 4, True, False, AppKit.NSCalibratedRGBColorSpace, 0, 0)',
    'AppKit.NSGraphicsContext.saveGraphicsState(); ns_ctx = AppKit.NSGraphicsContext.graphicsContextWithBitmapImageRep_(rep); AppKit.NSGraphicsContext.setCurrentContext_(ns_ctx)',
    'cg = ns_ctx.CGContext(); Quartz.CGContextSetRGBFillColor(cg, 1.0, 1.0, 1.0, 1.0); Quartz.CGContextFillRect(cg, Quartz.CGRectMake(0, 0, w, h)); Quartz.CGContextScaleCTM(cg, scale, scale)',
    'page.drawWithBox_toContext_(Quartz.kPDFDisplayBoxMediaBox, cg); AppKit.NSGraphicsContext.restoreGraphicsState()',
    'png = bytes(rep.representationUsingType_properties_(AppKit.NSBitmapImageFileTypePNG, {}))',
    'print(json.dumps({"ok": True, "page": idx + 1, "page_count": count, "width": w, "height": h, "png_base64": base64.b64encode(png).decode("ascii")}))',
  ].join('\n');
  try {
    const out = execFileSync('/usr/bin/python3', ['-c', pyCode, filePath, String(reqPage), String(scale)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 24 * 1024 * 1024,
    });
    const p = JSON.parse(out.trim());
    if (!p.ok || !p.png_base64) return { ok: false, error: p.error || 'PDF preview render failed.' };
    return storeCache({ ok: true, page: p.page, page_count: p.page_count, width: p.width, height: p.height, buffer: Buffer.from(p.png_base64, 'base64') });
  } catch (err) {
    if (fs.existsSync('/usr/bin/sips')) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-sips-pdf-'));
      try {
        const outPng = path.join(tmpDir, 'p1.png');
        execFileSync('/usr/bin/sips', ['-s', 'format', 'png', filePath, '--out', outPng], { stdio: 'pipe', timeout: 8000 });
        const buf = fs.readFileSync(outPng);
        const fb = extractPdfTextCrossPlatformFallback(fs.readFileSync(filePath));
        return storeCache({ ok: true, page: 1, page_count: fb.ok ? fb.page_count : 1, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), buffer: buf });
      } catch {} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
    return { ok: false, error: err?.message || 'PDF preview failed.' };
  }
}
const PREVIEWABLE_ARCHIVE_TEXT_RE =
  /\.(?:txt|md|markdown|json|jsonl|csv|tsv|yaml|yml|toml|ini|xml|html|htm|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|c|cpp|h|sql|sh|log|env)$/i;
export function detectArchiveFormat(filename = '') {
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar')) return 'tar';
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.gz')) return 'gz';
  return null;
}
export function readTarEntries(
  tarBuf,
  { maxEntries = MAX_ARCHIVE_ENTRIES, maxTotalBytes = MAX_ARCHIVE_TOTAL_BYTES } = {},
) {
  if (!Buffer.isBuffer(tarBuf) || tarBuf.length < 512) {
    return { ok: false, invalid_magic: true, error: 'Not a valid TAR archive (too short).' };
  }
  const entries = [];
  let pos = 0;
  let totalBytes = 0;
  let sawValidHeader = false;
  while (pos + 512 <= tarBuf.length && entries.length < maxEntries) {
    const hdr = tarBuf.subarray(pos, pos + 512);
    if (hdr.every((b) => b === 0)) {
      if (sawValidHeader) break;
      pos += 512;
      continue;
    }
    const rawName = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const sizeOctal = hdr.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const typeFlag = String.fromCharCode(hdr[156] || 48);
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    if (!Number.isFinite(size) || size < 0 || pos + 512 + size > tarBuf.length + 512) {
      if (!sawValidHeader) return { ok: false, invalid_magic: true, error: 'Invalid TAR header.' };
      break;
    }
    sawValidHeader = true;
    const fullName = (prefix ? `${prefix}/${rawName}` : rawName).replace(/\\/g, '/').replace(/^\/+/, '');
    const dataStart = pos + 512;
    const dataEnd = Math.min(tarBuf.length, dataStart + size);
    if (
      fullName &&
      !fullName.endsWith('/') &&
      !fullName.split('/').includes('..') &&
      (typeFlag === '0' || typeFlag === '\0')
    ) {
      const canRead = size <= MAX_ARCHIVE_ENTRY_BYTES && totalBytes + size <= maxTotalBytes;
      const slice = canRead ? Buffer.from(tarBuf.subarray(dataStart, dataEnd)) : null;
      if (slice) totalBytes += slice.length;
      entries.push({ path: fullName, size_bytes: size, compressed_bytes: size, data: slice });
    }
    pos = dataStart + Math.ceil(size / 512) * 512;
  }
  if (!sawValidHeader) {
    return { ok: false, invalid_magic: true, error: 'No valid TAR headers found.' };
  }
  return { ok: true, entries, total_uncompressed_bytes: totalBytes };
}
export function buildTarBuffer(rawEntries = []) {
  const blocks = [];
  for (const item of rawEntries) {
    const cleanPath = String(item.path || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .slice(0, 99);
    if (!cleanPath || cleanPath.includes('..')) continue;
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8');
    const hdr = Buffer.alloc(512, 0);
    hdr.write(cleanPath, 0, Math.min(99, Buffer.byteLength(cleanPath)), 'utf8');
    hdr.write('0000644\0', 100, 8, 'ascii');
    hdr.write('0001000\0', 108, 8, 'ascii');
    hdr.write('0001000\0', 116, 8, 'ascii');
    hdr.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    hdr.fill(0x20, 148, 156); // spaces for checksum calculation
    hdr[156] = 0x30; // '0' regular file
    hdr.write('ustar\0', 257, 6, 'ascii');
    hdr.write('00', 263, 2, 'ascii');
    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += hdr[i];
    hdr.write(`${chksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(hdr, data);
    const rem = data.length % 512;
    if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}
export function extractArchiveStructured(buf, filename = '') {
  const fmt = detectArchiveFormat(filename);
  if (!fmt) return { ok: false, error: 'Unsupported archive extension.' };
  if (fmt === 'zip') {
    const z = readZipEntries(buf);
    if (!z.ok) return z;
    return formatParsedArchive('zip', z.entries, buf.length, z.total_uncompressed_bytes);
  }
  if (fmt === 'tar') {
    const t = readTarEntries(buf);
    if (!t.ok) return t;
    return formatParsedArchive('tar', t.entries, buf.length, t.total_uncompressed_bytes);
  }
  if (fmt === 'tar.gz' || fmt === 'gz') {
    if (!Buffer.isBuffer(buf) || buf.length < 10 || buf[0] !== 0x1f || buf[1] !== 0x8b) {
      return { ok: false, invalid_magic: true, error: 'Not a valid GZIP file (missing 1f 8b header).' };
    }
    let inflated;
    try {
      inflated = zlib.gunzipSync(buf, { maxOutputLength: MAX_ARCHIVE_TOTAL_BYTES });
    } catch (err) {
      return { ok: false, error: `GZIP decompression failed or exceeded cap: ${err?.message || 'gunzip error'}` };
    }
    if (fmt === 'tar.gz') {
      const t = readTarEntries(inflated);
      if (!t.ok) return t;
      return formatParsedArchive('tar.gz', t.entries, buf.length, t.total_uncompressed_bytes);
    }
    if (inflated.includes(0)) {
      return { ok: true, format: 'gz', entry_count: 1, compressed_bytes: buf.length, uncompressed_bytes: inflated.length, entries: [{ path: path.basename(filename, '.gz') || 'payload.bin', size_bytes: inflated.length }], text: `GZIP compressed binary payload (${inflated.length} bytes uncompressed).` };
    }
    const innerName = path.basename(filename, '.gz') || 'decompressed.txt', txt = inflated.toString('utf8');
    return { ok: true, format: 'gz', entry_count: 1, compressed_bytes: buf.length, uncompressed_bytes: inflated.length, entries: [{ path: innerName, size_bytes: inflated.length }], text: `### GZIP File: ${innerName} (${inflated.length} bytes)\n${txt.slice(0, 32_000)}` };
  }
  return { ok: false, error: 'Unknown archive format.' };
}
function formatParsedArchive(format, entries, compressedBytes, uncompressedBytes) {
  const summaryRows = [['File', 'Size (Bytes)']], previews = [];
  let previewBudget = 24_000;
  for (const e of entries) {
    summaryRows.push([e.path, String(e.size_bytes)]);
    if (e.data && previewBudget > 200 && (PREVIEWABLE_ARCHIVE_TEXT_RE.test(e.path) || path.basename(e.path).toLowerCase() === 'readme') && !e.data.includes(0)) {
      const snippet = e.data.toString('utf8').slice(0, Math.min(4000, previewBudget));
      previewBudget -= snippet.length;
      previews.push(`#### ${e.path}\n\`\`\`\n${snippet}\n\`\`\``);
    }
  }
  const header = `### Archive (${format.toUpperCase()} · ${entries.length} file${entries.length === 1 ? '' : 's'} · ${compressedBytes} B compressed → ${uncompressedBytes} B uncompressed)\n${formatRowsAsMarkdownTable(summaryRows)}`;
  return { ok: true, format, entry_count: entries.length, compressed_bytes: compressedBytes, uncompressed_bytes: uncompressedBytes, entries: entries.map((e) => ({ path: e.path, size_bytes: e.size_bytes, compressed_bytes: e.compressed_bytes })), text: previews.length > 0 ? `${header}\n\n${previews.join('\n\n')}` : header };
}
/**
 * Compiles a confined workspace archive (.zip, .tar.gz, .tgz, .tar, or .gz) from a JSON list/object
 * or newline-separated list of relative workspace paths passed to `fs_write`.
 */
export function compileWorkspaceArchiveBuffer(wsRoot, targetRelPath, rawContent) {
  const fmt = detectArchiveFormat(targetRelPath);
  if (!fmt) return null;
  const wsCanonical = fs.realpathSync.native(path.resolve(wsRoot));
  const targetAbs = path.resolve(wsCanonical, ...String(targetRelPath).replace(/\\/g, '/').split('/').filter(Boolean));
  if (fmt === 'gz') {
    const singleTrim = String(rawContent || '').trim();
    if (singleTrim && !singleTrim.includes('\n') && singleTrim.length < 240) {
      const cand = path.resolve(wsCanonical, singleTrim);
      if (fs.existsSync(cand)) {
        const realCand = fs.realpathSync.native(cand);
        if (realCand.startsWith(`${wsCanonical}${path.sep}`) && fs.statSync(realCand).isFile()) {
          return zlib.gzipSync(fs.readFileSync(realCand));
        }
      }
    }
    return zlib.gzipSync(Buffer.from(String(rawContent || ''), 'utf8'));
  }
  let requestedPaths = [];
  const trimmed = String(rawContent || '').trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) requestedPaths = parsed;
      else if (Array.isArray(parsed?.files)) requestedPaths = parsed.files;
      else if (Array.isArray(parsed?.paths)) requestedPaths = parsed.paths;
      else if (parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
        const inlineEntries = Object.entries(parsed.entries).map(([p, v]) => ({
          path: p,
          data: Buffer.from(String(v ?? ''), 'utf8'),
        }));
        if (fmt === 'zip') return buildZipBuffer(inlineEntries);
        const tarBuf = buildTarBuffer(inlineEntries);
        return fmt === 'tar.gz' ? zlib.gzipSync(tarBuf) : tarBuf;
      }
    } catch {
    }
  }
  if (requestedPaths.length === 0) {
    requestedPaths = trimmed
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*[-*]\s+/, '').trim())
      .filter(Boolean);
  }
  if (requestedPaths.length === 1 && (requestedPaths[0] === '.' || requestedPaths[0] === '*')) {
    requestedPaths = fs.readdirSync(wsCanonical).filter((n) => !n.startsWith('.'));
  }
  const collected = [];
  let totalBytes = 0;
  const walkConfined = (absCandidate) => {
    if (!fs.existsSync(absCandidate) || collected.length >= MAX_ARCHIVE_ENTRIES) return;
    const realP = fs.realpathSync.native(absCandidate);
    if (realP === targetAbs) return; // never pack the archive into itself
    if (realP !== wsCanonical && !realP.startsWith(`${wsCanonical}${path.sep}`)) {
      throw new Error(`Archive member "${path.basename(absCandidate)}" escapes workspace confinement.`);
    }
    const st = fs.statSync(realP);
    if (st.isDirectory()) {
      for (const child of fs.readdirSync(realP).sort()) {
        if (child === '.git' || child === 'node_modules') continue;
        walkConfined(path.join(realP, child));
      }
    } else if (st.isFile()) {
      if (st.size > MAX_ARCHIVE_ENTRY_BYTES || totalBytes + st.size > MAX_ARCHIVE_TOTAL_BYTES) {
        throw new Error(`Archive member exceeds ${(MAX_ARCHIVE_TOTAL_BYTES / 1024 / 1024).toFixed(0)} MiB packing cap.`);
      }
      const relMember = path.relative(wsCanonical, realP).replace(/\\/g, '/');
      const fileBuf = fs.readFileSync(realP);
      totalBytes += fileBuf.length;
      collected.push({ path: relMember, data: fileBuf });
    }
  };
  for (const reqRel of requestedPaths) {
    const cleanRel = String(reqRel || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanRel || cleanRel.startsWith('/') || cleanRel.split('/').includes('..')) {
      throw new Error(`Invalid archive member path "${reqRel}". Pass relative workspace file paths.`);
    }
    const candAbs = path.resolve(wsCanonical, ...cleanRel.split('/').filter(Boolean));
    if (!fs.existsSync(candAbs)) {
      throw new Error(`Archive source "${cleanRel}" does not exist in workspace.`);
    }
    walkConfined(candAbs);
  }
  if (collected.length === 0) {
    throw new Error('No matching workspace files found to pack into archive. Pass a JSON array or newline list of workspace filenames.');
  }
  if (fmt === 'zip') return buildZipBuffer(collected);
  const tarBuf = buildTarBuffer(collected);
  return fmt === 'tar.gz' ? zlib.gzipSync(tarBuf) : tarBuf;
}
/**
 * Checks if `fs_write` targets a rich binary document/archive format and compiles UTF-8 source
 * into valid binary bytes (unless `rawContent` already holds native binary headers).
 */
export function injectPngZtxtChunk(pngBuf, keyword, text) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 24 || pngBuf.readUInt32BE(0) !== 0x89504e47) return pngBuf;
  const iendPos = pngBuf.length - 12;
  if (pngBuf.subarray(iendPos + 4, iendPos + 8).toString('ascii') !== 'IEND') return pngBuf;
  const zData = Buffer.concat([Buffer.from(`${keyword}\0\0`, 'latin1'), zlib.deflateSync(Buffer.from(String(text), 'utf8'))]);
  const typeBuf = Buffer.from('zTXt', 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(zData.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, zData])), 0);
  return Buffer.concat([pngBuf.subarray(0, iendPos), lenBuf, typeBuf, zData, crcBuf, pngBuf.subarray(iendPos)]);
}
export function inspectImageBuffer(buf, ext = '') {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return { ok: false };
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    let svgSource = null;
    let pos = 8;
    while (pos + 12 <= buf.length) {
      const cLen = buf.readUInt32BE(pos);
      const cType = buf.subarray(pos + 4, pos + 8).toString('ascii');
      if (pos + 12 + cLen > buf.length) break;
      if (cType === 'zTXt') {
        const chunk = buf.subarray(pos + 8, pos + 8 + cLen);
        const nul = chunk.indexOf(0);
        if (nul > 0 && chunk.subarray(0, nul).toString('latin1') === 'vool-svg' && chunk[nul + 1] === 0) {
          try {
            svgSource = zlib.inflateSync(chunk.subarray(nul + 2), { maxOutputLength: 2 * 1024 * 1024 }).toString('utf8');
          } catch {}
        }
      }
      if (cType === 'IEND') break;
      pos += 12 + cLen;
    }
    return { ok: true, format: 'png', width, height, svg_source: svgSource };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ok: true, format: 'jpeg', width: null, height: null, svg_source: null };
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return { ok: true, format: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), svg_source: null };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { ok: true, format: 'webp', width: null, height: null, svg_source: null };
  if (/^\.(?:png|jpe?g|gif|webp)$/i.test(ext)) return { ok: false, invalid_magic: true };
  return { ok: false };
}
export function compileSvgToPngBuffer(rawContent) {
  const str = String(rawContent || '').trim(), svgStart = str.indexOf('<svg'), svgEnd = str.lastIndexOf('</svg>');
  if (svgStart === -1 || svgEnd === -1) return null;
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    throw new Error('SVG-to-PNG native rasterization requires macOS or Windows; write .svg directly on this host.');
  }
  const svgXml = str.slice(svgStart, svgEnd + 6);
  const tagEnd = svgXml.indexOf('>');
  const tag = svgXml.slice(0, Math.max(tagEnd, 256));
  const vb = tag.match(/viewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  const mw = tag.match(/\bwidth\s*=\s*["']\s*([\d.]+)/i), mh = tag.match(/\bheight\s*=\s*["']\s*([\d.]+)/i);
  const origW = Number(mw?.[1] || vb?.[1]) || 420, origH = Number(mh?.[1] || vb?.[2]) || 300;
  const w = Math.max(64, Math.min(2400, Math.floor(origW * 2))), h = Math.max(64, Math.min(2400, Math.floor(origH * 2)));
  if (process.platform === 'win32') {
    let openTag = svgXml.slice(0, tagEnd + 1).replace(/\s(?:width|height)\s*=\s*["'][^"']*["']/gi, '');
    if (!/\bviewBox\s*=/i.test(openTag)) openTag = openTag.slice(0, -1) + ` viewBox="0 0 ${origW} ${origH}">`;
    openTag = openTag.slice(0, -1) + ` width="${w}" height="${h}">`;
    const renderHtml = `<!doctype html><html><head><meta http-equiv="X-UA-Compatible" content="IE=11"><style>html,body{margin:0;padding:0;overflow:hidden;background:#fff}svg{display:block}</style></head><body>${openTag}${svgXml.slice(tagEnd + 1)}</body></html>`;
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
      '$html = [Console]::In.ReadToEnd(); $w = [int]$env:VOOL_SVG_W; $h = [int]$env:VOOL_SVG_H',
      '$wb = New-Object System.Windows.Forms.WebBrowser; $wb.ScrollBarsEnabled = $false; $wb.ScriptErrorsSuppressed = $true; $wb.Width = $w; $wb.Height = $h',
      '$wb.DocumentText = $html; $t0 = [Environment]::TickCount',
      'while ($wb.ReadyState -ne [System.Windows.Forms.WebBrowserReadyState]::Complete -and ([Environment]::TickCount - $t0) -lt 5000) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 10 }',
      '[System.Windows.Forms.Application]::DoEvents(); $bmp = New-Object System.Drawing.Bitmap($w, $h)',
      '$wb.DrawToBitmap($bmp, (New-Object System.Drawing.Rectangle(0, 0, $w, $h))); $ms = New-Object System.IO.MemoryStream',
      '$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose(); $wb.Dispose()',
      '[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))',
    ].join('\n');
    const enc = Buffer.from(ps, 'utf16le').toString('base64');
    const b64 = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', enc], {
      input: Buffer.from(renderHtml, 'utf8'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, VOOL_SVG_W: String(w), VOOL_SVG_H: String(h) },
    }).trim();
    const cleanB64 = b64.split(/\r?\n/).pop().trim();
    return injectPngZtxtChunk(Buffer.from(cleanB64, 'base64'), 'vool-svg', svgXml);
  }
  const py = [
    'import sys, base64, AppKit, Foundation',
    'raw = sys.stdin.buffer.read(); img = AppKit.NSImage.alloc().initWithData_(Foundation.NSData.dataWithBytes_length_(raw, len(raw)))',
    'if not img or img.size().width <= 0 or img.size().height <= 0: sys.exit(2)',
    'w, h = max(64, min(3200, int(img.size().width * 2))), max(64, min(3200, int(img.size().height * 2)))',
    'rep = AppKit.NSBitmapImageRep.alloc().initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel_(None, w, h, 8, 4, True, False, AppKit.NSCalibratedRGBColorSpace, 0, 0)',
    'AppKit.NSGraphicsContext.saveGraphicsState(); AppKit.NSGraphicsContext.setCurrentContext_(AppKit.NSGraphicsContext.graphicsContextWithBitmapImageRep_(rep))',
    'img.drawInRect_(Foundation.NSMakeRect(0, 0, w, h)); AppKit.NSGraphicsContext.restoreGraphicsState()',
    'sys.stdout.write(base64.b64encode(bytes(rep.representationUsingType_properties_(AppKit.NSBitmapImageFileTypePNG, {}))).decode("ascii"))',
  ].join('\n');
  try {
    const b64 = execFileSync('/usr/bin/python3', ['-c', py], {
      input: Buffer.from(svgXml, 'utf8'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 8000, maxBuffer: 16 * 1024 * 1024,
    }).trim();
    return injectPngZtxtChunk(Buffer.from(b64, 'base64'), 'vool-svg', svgXml);
  } catch (err) {
    if (!fs.existsSync('/usr/bin/sips')) throw err;
    const tag = svgXml.slice(0, Math.max(svgXml.indexOf('>'), 256));
    const vb = tag.match(/viewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
    const mw = tag.match(/\bwidth\s*=\s*["']\s*([\d.]+)/i);
    const mh = tag.match(/\bheight\s*=\s*["']\s*([\d.]+)/i);
    const w = Math.max(64, Math.min(3200, Math.floor((Number(mw?.[1] || vb?.[1]) || 400) * 2)));
    const h = Math.max(64, Math.min(3200, Math.floor((Number(mh?.[1] || vb?.[2]) || 300) * 2)));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-sips-svg-'));
    try {
      const inSvg = path.join(tmpDir, 'in.svg'), outPng = path.join(tmpDir, 'out.png');
      fs.writeFileSync(inSvg, svgXml, 'utf8');
      execFileSync('/usr/bin/sips', ['-s', 'format', 'png', '-z', String(h), String(w), inSvg, '--out', outPng], { stdio: 'pipe', timeout: 8000 });
      return injectPngZtxtChunk(fs.readFileSync(outPng), 'vool-svg', svgXml);
    } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  }
}
export function maybeCompileStructuredDocumentForWrite({ wsRoot, relativePath, rawContent }) {
  const lower = String(relativePath || '').toLowerCase();
  const archiveFmt = detectArchiveFormat(lower);
  if (archiveFmt) {
    const buf = compileWorkspaceArchiveBuffer(wsRoot, relativePath, rawContent);
    return buf ? { compiled: true, format: archiveFmt, buffer: buf } : null;
  }
  const ext = path.extname(lower);
  if (ext === '.png' && /<svg\b[\s\S]*<\/svg>/i.test(String(rawContent))) {
    const pngBuf = compileSvgToPngBuffer(rawContent);
    if (pngBuf) return { compiled: true, format: 'png', buffer: pngBuf };
  }
  if (ext === '.pdf' && !String(rawContent).startsWith('%PDF-')) {
    return { compiled: true, format: 'pdf', buffer: compilePdfBuffer(normalizeRichDocInputToMarkdown(rawContent)) };
  }
  if (ext === '.xlsx' && !String(rawContent).startsWith('PK\x03\x04')) {
    return { compiled: true, format: 'xlsx', buffer: compileXlsxBuffer(rawContent) };
  }
  if (ext === '.docx' && !String(rawContent).startsWith('PK\x03\x04')) {
    return { compiled: true, format: 'docx', buffer: compileDocxBuffer(rawContent) };
  }
  if (ext === '.rtf' && !String(rawContent).trimStart().startsWith('{\\rtf')) {
    return { compiled: true, format: 'rtf', buffer: compileRtfBuffer(rawContent) };
  }
  return null;
}
