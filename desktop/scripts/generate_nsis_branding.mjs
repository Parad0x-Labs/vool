#!/usr/bin/env node
/**
 * Pure-Node Windows NSIS Branding Generator (0 npm dependencies).
 * Produces valid uncompressed 24-bit BI_RGB Windows DIB bitmaps and NSIS installer hooks:
 *   - desktop/src-tauri/nsis/installer-sidebar.bmp (164x314, dark #141210 obsidian + #f97316 VOOL Goblin emblem)
 *   - desktop/src-tauri/nsis/installer-header.bmp  (150x57, dark #141210 obsidian + gold/orange VOOL mark)
 *   - desktop/src-tauri/nsis/hooks.nsh             (NSIS_HOOK_PREINSTALL & NSIS_HOOK_POSTINSTALL Tips & Wows)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_NSIS_DIR = path.resolve(__dirname, '..', 'src-tauri', 'nsis');

const FONT_5X7 = {
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['10010', '10010', '10010', '11111', '00010', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  '0': ['01110', '10011', '10101', '10101', '11001', '10001', '01110'],
};

const GOBLIN_EMBLEM_16 = [
  '..OO........OO..',
  '.OOOO......OOOO.',
  '.OOggOOOOOOggOO.',
  '..OOOOOOOOOOOO..',
  '..OOOOOOOOOOOO..',
  '.OOOOOOOOOOOOOO.',
  '.OOO..OOOO..OOO.',
  '.OOOggOOOOggOOO.',
  '.OOOOOOOOOOOOOO.',
  '..OOOOggggOOOO..',
  '..OOO.OOOO.OOO..',
  '...OOOOOOOOOO...',
  '....OOOOOOOO....',
  '...OO.OOOO.OO...',
  '..OO........OO..',
  '................',
];

function createBmpCanvas(width, height, bgRgb = [0x14, 0x12, 0x10]) {
  const rowStride = (width * 3 + 3) & ~3;
  const imageSize = rowStride * height;
  const buf = Buffer.alloc(54 + imageSize, 0);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(54 + imageSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(0, 30);
  buf.writeUInt32LE(imageSize, 34);
  buf.writeInt32LE(2835, 38);
  buf.writeInt32LE(2835, 42);

  const setPixel = (x, y, rgb) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const bmpRow = height - 1 - y;
    const off = 54 + bmpRow * rowStride + x * 3;
    buf[off] = rgb[2];
    buf[off + 1] = rgb[1];
    buf[off + 2] = rgb[0];
  };
  const fillRect = (x0, y0, w, h, rgb) => {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) setPixel(x, y, rgb);
    }
  };
  const drawText = (text, x0, y0, scale, rgb) => {
    let cx = x0;
    for (const ch of String(text)) {
      const glyph = FONT_5X7[ch];
      if (glyph) {
        for (let gy = 0; gy < 7; gy++) {
          for (let gx = 0; gx < 5; gx++) {
            if (glyph[gy][gx] === '1') fillRect(cx + gx * scale, y0 + gy * scale, scale, scale, rgb);
          }
        }
      }
      cx += 6 * scale;
    }
  };
  const drawEmblem = (x0, y0, scale, primaryRgb, goldRgb) => {
    for (let ey = 0; ey < 16; ey++) {
      const row = GOBLIN_EMBLEM_16[ey];
      for (let ex = 0; ex < 16; ex++) {
        const c = row[ex];
        if (c === 'O') fillRect(x0 + ex * scale, y0 + ey * scale, scale, scale, primaryRgb);
        else if (c === 'g') fillRect(x0 + ex * scale, y0 + ey * scale, scale, scale, goldRgb);
      }
    }
  };

  fillRect(0, 0, width, height, bgRgb);
  return { buf, setPixel, fillRect, drawText, drawEmblem };
}

export function buildSidebarBmpBuffer() {
  const obsidian = [0x14, 0x12, 0x10];
  const cardBg = [0x1e, 0x1a, 0x16];
  const orange = [0xf9, 0x73, 0x16];
  const gold = [0xfb, 0xbf, 0x24];
  const cream = [0xf5, 0xf1, 0xeb];
  const c = createBmpCanvas(164, 314, obsidian);
  c.fillRect(0, 0, 4, 314, orange);
  c.fillRect(18, 28, 128, 132, orange);
  c.fillRect(20, 30, 124, 128, cardBg);
  c.drawEmblem(42, 46, 5, orange, gold);
  c.drawText('VOOL', 36, 178, 4, cream);
  c.drawText('GOBLIN', 46, 216, 2, gold);
  c.fillRect(36, 240, 92, 2, orange);
  c.drawText('1.1.6', 54, 254, 2, cream);
  return c.buf;
}

export function buildHeaderBmpBuffer() {
  const obsidian = [0x14, 0x12, 0x10];
  const orange = [0xf9, 0x73, 0x16];
  const gold = [0xfb, 0xbf, 0x24];
  const c = createBmpCanvas(150, 57, obsidian);
  c.fillRect(0, 54, 150, 3, orange);
  c.drawEmblem(12, 12, 2, orange, gold);
  c.drawText('VOOL', 52, 18, 3, gold);
  return c.buf;
}

export function buildHooksNshContent() {
  const lines = [
    '\uFEFF; VOOL Goblin v1.1.6 — Windows NSIS Installer Lifecycle Hooks (UTF-8 with BOM for makensis Unicode)',
    '; Tips & Wows cards ($0.00 literal escaped as $$0.00 so NSIS does not expand register $0)',
    '!macro NSIS_HOOK_PREINSTALL',
    '  DetailPrint "★ VOOL Goblin v1.1.6 — Preparing zero-dependency local-first AI workstation..."',
    '  DetailPrint "★ 0 npm deps (~41 MiB) · $$0.00 Local CUDA/Metal GPU or 300+ Cloud Models over Post-Quantum TLS"',
    '  DetailPrint "★ Blind Keychain + Deletion Vault — AI never sees your keys"',
    '!macroend',
    '',
    '!macro NSIS_HOOK_POSTINSTALL',
    '  DetailPrint "★ Registering \'vool\' terminal CLI in user PATH..."',
    '  nsExec::ExecToLog \'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "$$b = \'\'$INSTDIR\\resources\\runtime\\bin\'\'; if (-not (Test-Path $$b)) { $$b = Join-Path $$env:LOCALAPPDATA \'\'VOOL\\resources\\runtime\\bin\'\' }; $$b = $$b.TrimEnd(\'\'\\\'\'); $$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(\'\'Environment\'\', $$true); if ($$k) { $$p = [string]$$k.GetValue(\'\'Path\'\', \'\'\'\', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$arr = @(if ($$p) { $$p -split \'\';\'\' | ForEach-Object { $$_.Trim() } | Where-Object { $$_ -ne \'\'\'\' } }); if (-not ($$arr | Where-Object { ([Environment]::ExpandEnvironmentVariables($$_).Trim(\'\'\\"\'\').TrimEnd(\'\'\\\'\')).ToLowerInvariant() -eq $$b.ToLowerInvariant() })) { $$k.SetValue(\'\'Path\'\', (($$arr + $$b) -join \'\';\'\'), [Microsoft.Win32.RegistryValueKind]::ExpandString) }; $$k.Close() }"\'',
    '  SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=1000',
    '  DetailPrint "★ Tip: Keep local AI models on an SSD drive for 5x faster 14s cold loads"',
    '  DetailPrint "★ VOOL Goblin + \'vool\' CLI installed cleanly — your chats, memory & Windows DPAPI credentials stay 100% local."',
    '!macroend',
    '',
    '!macro NSIS_HOOK_PREUNINSTALL',
    '  nsExec::ExecToLog \'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "if (\'\'$CMDLINE\'\' -match \'\'/UPDATE|/P\'\') { exit 0 }; $$b = \'\'$INSTDIR\\resources\\runtime\\bin\'\'.TrimEnd(\'\'\\\'\'); $$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(\'\'Environment\'\', $$true); if ($$k) { $$p = [string]$$k.GetValue(\'\'Path\'\', \'\'\'\', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($$p) { $$arr = @($$p -split \'\';\'\' | ForEach-Object { $$_.Trim() } | Where-Object { $$_ -ne \'\'\'\' -and ([Environment]::ExpandEnvironmentVariables($$_).Trim(\'\'\\"\'\').TrimEnd(\'\'\\\'\')).ToLowerInvariant() -ne $$b.ToLowerInvariant() }); $$k.SetValue(\'\'Path\'\', ($$arr -join \'\';\'\'), [Microsoft.Win32.RegistryValueKind]::ExpandString) }; $$k.Close() }"\'',
    '  SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=1000',
    '!macroend',
    '',
  ];
  return lines.join('\r\n');
}

export function generateNsisBranding(nsisDir = DEFAULT_NSIS_DIR) {
  fs.mkdirSync(nsisDir, { recursive: true });
  const sidebarPath = path.join(nsisDir, 'installer-sidebar.bmp');
  const headerPath = path.join(nsisDir, 'installer-header.bmp');
  const hooksPath = path.join(nsisDir, 'hooks.nsh');
  fs.writeFileSync(sidebarPath, buildSidebarBmpBuffer());
  fs.writeFileSync(headerPath, buildHeaderBmpBuffer());
  fs.writeFileSync(hooksPath, buildHooksNshContent(), 'utf8');
  return { sidebarPath, headerPath, hooksPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const out = generateNsisBranding();
  console.log('Generated NSIS branding assets:', out);
}
