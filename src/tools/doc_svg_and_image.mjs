import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function execFileAsync(bin, args, opts = {}) {
  const { input = null, ...restOpts } = opts;
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, restOpts, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve(stdout);
    });
    if (input !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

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
    const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
    let svgSource = null, pos = 8;
    while (pos + 12 <= buf.length) {
      const cLen = buf.readUInt32BE(pos);
      const cType = buf.subarray(pos + 4, pos + 8).toString('ascii');
      if (pos + 12 + cLen > buf.length) break;
      if (cType === 'zTXt') {
        const chunk = buf.subarray(pos + 8, pos + 8 + cLen);
        const nul = chunk.indexOf(0);
        if (nul > 0 && chunk.subarray(0, nul).toString('latin1') === 'vool-svg' && chunk[nul + 1] === 0) {
          try { svgSource = zlib.inflateSync(chunk.subarray(nul + 2), { maxOutputLength: 2 * 1024 * 1024 }).toString('utf8'); } catch {}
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

const ALLOWED_SVG_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const ALLOWED_SVG_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/;

function assertSafeSvgXml(svgXml) {
  if (/<![ \t]*(?:ENTITY|DOCTYPE)\b/i.test(svgXml)) {
    throw new Error('SVG security policy blocked DTD / <!DOCTYPE> / <!ENTITY> declaration.');
  }
  if (/<(?:script|foreignObject|iframe|embed|object|link|meta)\b|@import\b/i.test(svgXml)) {
    throw new Error('SVG security policy blocked script, foreignObject, or active embedded element.');
  }
  if (/\bon[a-z]+\s*=/i.test(svgXml)) {
    throw new Error('SVG security policy blocked inline event handler attribute.');
  }
  const isAllowedRef = (raw) => {
    const v = String(raw || '').trim();
    if (!v) return true;
    return ALLOWED_SVG_FRAGMENT_RE.test(v) || ALLOWED_SVG_DATA_IMAGE_RE.test(v);
  };
  for (const m of svgXml.matchAll(/\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const refVal = m[1] ?? m[2] ?? m[3] ?? '';
    if (!isAllowedRef(refVal)) {
      throw new Error('SVG security policy blocked external or non-allowlisted href reference.');
    }
  }
  for (const m of svgXml.matchAll(/\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    const urlVal = m[1] ?? m[2] ?? m[3] ?? '';
    if (!isAllowedRef(urlVal)) {
      throw new Error('SVG security policy blocked external CSS url(...) reference.');
    }
  }
}

function parseSvgBoundsAndWinHtml(rawContent) {
  const str = String(rawContent || '').trim(), svgStart = str.indexOf('<svg'), svgEnd = str.lastIndexOf('</svg>');
  if (svgStart === -1 || svgEnd === -1) return null;
  const svgXml = str.slice(svgStart, svgEnd + 6);
  const preSvg = str.slice(0, svgStart);
  assertSafeSvgXml(preSvg);
  assertSafeSvgXml(svgXml);
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    throw new Error('SVG-to-PNG native rasterization requires macOS or Windows; write .svg directly on this host.');
  }
  const tagEnd = svgXml.indexOf('>');
  const tag = svgXml.slice(0, Math.max(tagEnd, 256));
  const vb = tag.match(/viewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  const mw = tag.match(/\bwidth\s*=\s*["']\s*([\d.]+)/i), mh = tag.match(/\bheight\s*=\s*["']\s*([\d.]+)/i);
  const origW = Number(mw?.[1] || vb?.[1]) || 420, origH = Number(mh?.[1] || vb?.[2]) || 300;
  const w = Math.max(64, Math.min(2400, Math.floor(origW * 2))), h = Math.max(64, Math.min(2400, Math.floor(origH * 2)));
  let openTag = svgXml.slice(0, tagEnd + 1).replace(/\s(?:width|height)\s*=\s*["'][^"']*["']/gi, '');
  if (!/\bviewBox\s*=/i.test(openTag)) openTag = openTag.slice(0, -1) + ` viewBox="0 0 ${origW} ${origH}">`;
  openTag = openTag.slice(0, -1) + ` width="${w}" height="${h}">`;
  const renderHtml = `<!doctype html><html><head><meta http-equiv="X-UA-Compatible" content="IE=11"><style>html,body{margin:0;padding:0;overflow:hidden;background:#fff}svg{display:block}</style></head><body>${openTag}${svgXml.slice(tagEnd + 1)}</body></html>`;
  return { svgXml, w, h, renderHtml };
}

const WIN_SVG_PS = [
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

const MAC_SVG_PY = [
  'import sys, base64, AppKit, Foundation',
  'raw = sys.stdin.buffer.read(); img = AppKit.NSImage.alloc().initWithData_(Foundation.NSData.dataWithBytes_length_(raw, len(raw)))',
  'if not img or img.size().width <= 0 or img.size().height <= 0: sys.exit(2)',
  'w, h = max(64, min(3200, int(img.size().width * 2))), max(64, min(3200, int(img.size().height * 2)))',
  'rep = AppKit.NSBitmapImageRep.alloc().initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel_(None, w, h, 8, 4, True, False, AppKit.NSCalibratedRGBColorSpace, 0, 0)',
  'AppKit.NSGraphicsContext.saveGraphicsState(); AppKit.NSGraphicsContext.setCurrentContext_(AppKit.NSGraphicsContext.graphicsContextWithBitmapImageRep_(rep))',
  'img.drawInRect_(Foundation.NSMakeRect(0, 0, w, h)); AppKit.NSGraphicsContext.restoreGraphicsState()',
  'sys.stdout.write(base64.b64encode(bytes(rep.representationUsingType_properties_(AppKit.NSBitmapImageFileTypePNG, {}))).decode("ascii"))',
].join('\n');

export function compileSvgToPngBuffer(rawContent) {
  const parsed = parseSvgBoundsAndWinHtml(rawContent);
  if (!parsed) return null;
  const { svgXml, w, h, renderHtml } = parsed;
  if (process.platform === 'win32') {
    const enc = Buffer.from(WIN_SVG_PS, 'utf16le').toString('base64');
    const b64 = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', enc], {
      input: Buffer.from(renderHtml, 'utf8'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, VOOL_SVG_W: String(w), VOOL_SVG_H: String(h) },
    }).trim();
    return injectPngZtxtChunk(Buffer.from(b64.split(/\r?\n/).pop().trim(), 'base64'), 'vool-svg', svgXml);
  }
  try {
    const b64 = execFileSync('/usr/bin/python3', ['-c', MAC_SVG_PY], {
      input: Buffer.from(svgXml, 'utf8'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 8000, maxBuffer: 16 * 1024 * 1024,
    }).trim();
    return injectPngZtxtChunk(Buffer.from(b64, 'base64'), 'vool-svg', svgXml);
  } catch (err) {
    if (!fs.existsSync('/usr/bin/sips')) throw err;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-sips-svg-'));
    try {
      const inSvg = path.join(tmpDir, 'in.svg'), outPng = path.join(tmpDir, 'out.png');
      fs.writeFileSync(inSvg, svgXml, 'utf8');
      execFileSync('/usr/bin/sips', ['-s', 'format', 'png', '-z', String(h), String(w), inSvg, '--out', outPng], { stdio: 'pipe', timeout: 8000 });
      return injectPngZtxtChunk(fs.readFileSync(outPng), 'vool-svg', svgXml);
    } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  }
}

export async function compileSvgToPngBufferAsync(rawContent) {
  const parsed = parseSvgBoundsAndWinHtml(rawContent);
  if (!parsed) return null;
  const { svgXml, w, h, renderHtml } = parsed;
  if (process.platform === 'win32') {
    const enc = Buffer.from(WIN_SVG_PS, 'utf16le').toString('base64');
    const b64 = (await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', enc], {
      input: Buffer.from(renderHtml, 'utf8'), encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, VOOL_SVG_W: String(w), VOOL_SVG_H: String(h) },
    })).trim();
    return injectPngZtxtChunk(Buffer.from(b64.split(/\r?\n/).pop().trim(), 'base64'), 'vool-svg', svgXml);
  }
  try {
    const b64 = (await execFileAsync('/usr/bin/python3', ['-c', MAC_SVG_PY], {
      input: Buffer.from(svgXml, 'utf8'), encoding: 'utf8', timeout: 8000, maxBuffer: 16 * 1024 * 1024,
    })).trim();
    return injectPngZtxtChunk(Buffer.from(b64, 'base64'), 'vool-svg', svgXml);
  } catch (err) {
    if (!fs.existsSync('/usr/bin/sips')) throw err;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-sips-svg-'));
    try {
      const inSvg = path.join(tmpDir, 'in.svg'), outPng = path.join(tmpDir, 'out.png');
      await fs.promises.writeFile(inSvg, svgXml, 'utf8');
      await execFileAsync('/usr/bin/sips', ['-s', 'format', 'png', '-z', String(h), String(w), inSvg, '--out', outPng], { timeout: 8000 });
      return injectPngZtxtChunk(await fs.promises.readFile(outPng), 'vool-svg', svgXml);
    } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  }
}
