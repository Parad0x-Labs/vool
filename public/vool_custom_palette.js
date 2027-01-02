/**
 * Frontend unconstrained 24-bit custom palette token engine and Appearance
 * Settings DOM controller (strict CSP: 0 innerHTML, 0 eval, 0 inline style attributes).
 */

export const CUSTOM_THEME_CSS_VARS = Object.freeze([
  '--accent', '--accent-ink', '--accent-hover', '--accent-active', '--accent-soft', '--accent-border',
  '--focus-ring', '--focus-glow',
  '--accent-secondary', '--accent-secondary-ink', '--accent-secondary-soft', '--accent-secondary-border',
  '--accent-tertiary', '--accent-tertiary-ink', '--accent-tertiary-soft', '--accent-tertiary-border',
  '--alert-info', '--alert-info-ink', '--alert-info-soft', '--alert-info-border',
  '--ok', '--alert-success', '--alert-success-ink', '--alert-success-soft', '--alert-success-border',
  '--warn', '--warn-bg', '--warn-border', '--alert-warning', '--alert-warning-ink',
  '--danger', '--danger-soft', '--danger-border', '--alert-danger', '--alert-danger-ink',
]);

export const PRESET_REFERENCE_COLORS = Object.freeze({
  amber: { dark: { main: '#e58b2c', secondary: '#fbbf24', tertiary: '#d97706' }, light: { main: '#c96a16', secondary: '#b45309', tertiary: '#92400e' } },
  steel: { dark: { main: '#60a5fa', secondary: '#38bdf8', tertiary: '#818cf8' }, light: { main: '#1d4ed8', secondary: '#0284c7', tertiary: '#4338ca' } },
  emerald: { dark: { main: '#34d399', secondary: '#2dd4bf', tertiary: '#a3e635' }, light: { main: '#047857', secondary: '#0f766e', tertiary: '#3f6212' } },
  violet: { dark: { main: '#a78bfa', secondary: '#e879f9', tertiary: '#818cf8' }, light: { main: '#6d28d9', secondary: '#a21caf', tertiary: '#4338ca' } },
  baby_pink: { dark: { main: '#ffb7c5', secondary: '#f9a8d4', tertiary: '#d8b4fe' }, light: { main: '#f4a7b9', secondary: '#ec4899', tertiary: '#a855f7' } },
});

const ALERT_REFERENCE_COLORS = Object.freeze({
  dark: { info: '#38bdf8', success: '#34d399', warning: '#f59e0b', danger: '#f87171' },
  light: { info: '#0284c7', success: '#15803d', warning: '#b45309', danger: '#b91c1c' },
});

export const PALETTE_SLOT_I18N = Object.freeze({
  main: 'Main accent|Acento principal|主强调色|Destaque principal|Hauptakzent|Accent principal|メイン|기본 강조색',
  secondary: 'Secondary|Secundario|次强调色|Secundário|Sekundär|Secondaire|セカンダリ|보조 강조색',
  tertiary: 'Third (Tertiary)|Tercero|第三强调色|Terceiro|Tertiär|Tertiaire|第3アクセント|3차 강조색',
  info: 'Alert · Info|Alerta · Info|提示 · 信息|Alerta · Info|Hinweis · Info|Alerte · Info|通知 · 情報|알림 · 정보',
  success: 'Alert · Success|Alerta · Éxito|提示 · 成功|Alerta · Sucesso|Hinweis · Erfolg|Alerte · Succès|通知 · 成功|알림 · 성공',
  warning: 'Alert · Warning|Alerta · Aviso|提示 · 警告|Alerta · Aviso|Hinweis · Warnung|Alerte · Avertissement|通知 · 警告|알림 · 경고',
  danger: 'Alert · Danger|Alerta · Peligro|提示 · 危险|Alerta · Perigo|Hinweis · Gefahr|Alerte · Danger|通知 · 危険|알림 · 위험',
});
const INJECTION_RE = /[;{}<>\\]|url\s*\(|var\s*\(|expression\s*\(|calc\s*\(|env\s*\(|attr\s*\(|@import\b|\/\*/i;
const HEX6_RE = /^#([0-9a-f]{6})$/i;
const HEX3_RE = /^#([0-9a-f]{3})$/i;
const RGB_RE = /^rgb\(\s*(\d{1,3})(?:\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})|\s+(\d{1,3})\s+(\d{1,3}))\s*\)$/i;
const HSL_RE = /^hsl\(\s*(-?\d+(?:\.\d+)?)(?:deg)?(?:\s*,\s*(\d+(?:\.\d+)?)%\s*,\s*(\d+(?:\.\d+)?)%|\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%)\s*\)$/i;
const clampByte = (n) => Math.max(0, Math.min(255, Math.round(n)));
const rgbToHex = (r, g, b) => `#${[r, g, b].map((v) => clampByte(v).toString(16).padStart(2, '0')).join('')}`;
function hexToRgb(hex) {
  const m = HEX6_RE.exec(String(hex || '').trim());
  return m ? { r: Number.parseInt(m[1].slice(0, 2), 16), g: Number.parseInt(m[1].slice(2, 4), 16), b: Number.parseInt(m[1].slice(4, 6), 16) } : null;
}

function hslToHex(hRaw, sPct, lPct) {
  const h = (((hRaw % 360) + 360) % 360) / 360;
  const s = sPct / 100;
  const l = lPct / 100;
  if (s === 0) return rgbToHex(l * 255, l * 255, l * 255);
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const ch = (tVal) => {
    const t = tVal < 0 ? tVal + 1 : tVal > 1 ? tVal - 1 : tVal;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return rgbToHex(ch(h + 1 / 3) * 255, ch(h) * 255, ch(h - 1 / 3) * 255);
}

export function normalizeFrontendColorInput(raw) {
  if (raw == null) return { ok: true, hex: null };
  const s = String(raw).trim();
  if (!s) return { ok: true, hex: null };
  if (s.length > 64 || INJECTION_RE.test(s)) return { ok: false, error: 'Rejected unsafe or malformed color value.' };
  const m6 = HEX6_RE.exec(s);
  if (m6) return { ok: true, hex: `#${m6[1].toLowerCase()}` };
  const m3 = HEX3_RE.exec(s);
  if (m3) {
    const [a, b, c] = m3[1].toLowerCase().split('');
    return { ok: true, hex: `#${a}${a}${b}${b}${c}${c}` };
  }
  const mRgb = RGB_RE.exec(s);
  if (mRgb) {
    const [r, g, b] = [Number(mRgb[1]), Number(mRgb[2] ?? mRgb[4]), Number(mRgb[3] ?? mRgb[5])];
    return r > 255 || g > 255 || b > 255 ? { ok: false, error: 'rgb() channels must be 0..255.' } : { ok: true, hex: rgbToHex(r, g, b) };
  }
  const mHsl = HSL_RE.exec(s);
  if (mHsl) {
    const [h, sat, lig] = [Number(mHsl[1]), Number(mHsl[2] ?? mHsl[4]), Number(mHsl[3] ?? mHsl[5])];
    if (!Number.isFinite(h) || h < -360 || h > 360 || sat < 0 || sat > 100 || lig < 0 || lig > 100) {
      return { ok: false, error: 'hsl() values out of range.' };
    }
    return { ok: true, hex: hslToHex(h, sat, lig) };
  }
  return { ok: false, error: 'Enter #RRGGBB, #RGB, rgb(), or hsl().' };
}

export function computeRelativeLuminance(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
}

export function pickAccessibleInk(fillHex) {
  const lFill = computeRelativeLuminance(fillHex);
  const lDark = computeRelativeLuminance('#0b0d12');
  const darkRatio = (Math.max(lFill, lDark) + 0.05) / (Math.min(lFill, lDark) + 0.05);
  const lightRatio = 1.05 / (lFill + 0.05);
  return darkRatio >= lightRatio ? '#0b0d12' : '#ffffff';
}

function mixHex(aHex, bHex, wA) {
  const a = hexToRgb(aHex);
  const b = hexToRgb(bHex);
  if (!a || !b) return aHex;
  const w = Math.max(0, Math.min(1, wA));
  return rgbToHex(a.r * w + b.r * (1 - w), a.g * w + b.g * (1 - w), a.b * w + b.b * (1 - w));
}

export function resolveEffectiveThemeMode(themeSetting = 'system', matchMediaFn = null) {
  if (themeSetting === 'light' || themeSetting === 'dark') return themeSetting;
  const mm = matchMediaFn || (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia.bind(window) : null);
  try {
    if (mm && mm('(prefers-color-scheme: dark)')?.matches) return 'dark';
  } catch {}
  return 'light';
}

export function deriveCustomThemeCssTokens(customRaw, effectiveMode = 'dark') {
  if (!customRaw || typeof customRaw !== 'object') return {};
  const isLight = effectiveMode === 'light';
  const surfaceBase = isLight ? '#ffffff' : '#12151a';
  const tokens = {};
  const norm = (v) => { const r = normalizeFrontendColorInput(v); return r.ok ? r.hex : null; };
  const shift = (hex, step) => mixHex(isLight ? '#000000' : computeRelativeLuminance(hex) > 0.7 ? '#000000' : '#ffffff', hex, step);
  const rgba = (hex, a) => { const c = hexToRgb(hex); return `rgba(${c.r}, ${c.g}, ${c.b}, ${a})`; };

  const main = norm(customRaw.main);
  if (main) {
    Object.assign(tokens, {
      '--accent': main, '--accent-ink': pickAccessibleInk(main), '--accent-hover': shift(main, 0.11),
      '--accent-active': shift(main, 0.18), '--accent-soft': rgba(main, isLight ? 0.11 : 0.15),
      '--accent-border': rgba(main, isLight ? 0.42 : 0.48), '--focus-ring': main, '--focus-glow': rgba(main, 0.28),
    });
  }
  const sec = norm(customRaw.secondary);
  if (sec) {
    Object.assign(tokens, {
      '--accent-secondary': sec, '--accent-secondary-ink': pickAccessibleInk(sec),
      '--accent-secondary-soft': rgba(sec, isLight ? 0.11 : 0.15), '--accent-secondary-border': rgba(sec, isLight ? 0.4 : 0.46),
    });
  }
  const ter = norm(customRaw.tertiary);
  if (ter) {
    Object.assign(tokens, {
      '--accent-tertiary': ter, '--accent-tertiary-ink': pickAccessibleInk(ter),
      '--accent-tertiary-soft': rgba(ter, isLight ? 0.11 : 0.15), '--accent-tertiary-border': rgba(ter, isLight ? 0.4 : 0.46),
    });
  }
  const al = customRaw.alerts && typeof customRaw.alerts === 'object' ? customRaw.alerts : {};
  const info = norm(al.info);
  if (info) {
    Object.assign(tokens, {
      '--alert-info': info, '--alert-info-ink': pickAccessibleInk(info),
      '--alert-info-soft': rgba(info, isLight ? 0.11 : 0.14), '--alert-info-border': rgba(info, isLight ? 0.4 : 0.45),
    });
  }
  const succ = norm(al.success);
  if (succ) {
    Object.assign(tokens, {
      '--ok': succ, '--alert-success': succ, '--alert-success-ink': pickAccessibleInk(succ),
      '--alert-success-soft': rgba(succ, isLight ? 0.11 : 0.14), '--alert-success-border': rgba(succ, isLight ? 0.4 : 0.45),
    });
  }
  const warn = norm(al.warning);
  if (warn) {
    Object.assign(tokens, {
      '--warn': warn, '--warn-bg': mixHex(warn, surfaceBase, isLight ? 0.12 : 0.16),
      '--warn-border': rgba(warn, isLight ? 0.48 : 0.52), '--alert-warning': warn, '--alert-warning-ink': pickAccessibleInk(warn),
    });
  }
  const dng = norm(al.danger);
  if (dng) {
    Object.assign(tokens, {
      '--danger': dng, '--danger-soft': rgba(dng, isLight ? 0.1 : 0.13),
      '--danger-border': rgba(dng, isLight ? 0.38 : 0.44), '--alert-danger': dng, '--alert-danger-ink': pickAccessibleInk(dng),
    });
  }
  return tokens;
}

export function clearCustomThemeTokens(root = typeof document !== 'undefined' ? document.documentElement : null) {
  if (!root?.style) return;
  for (const k of CUSTOM_THEME_CSS_VARS) root.style.removeProperty(k);
  if (root.dataset) delete root.dataset.customPalette;
}

export function applyCustomPaletteToDocument(settings = {}, { root = null, matchMediaFn = null } = {}) {
  const docRoot = root || (typeof document !== 'undefined' ? document.documentElement : null);
  if (!docRoot?.style) return {};
  clearCustomThemeTokens(docRoot);
  const mode = resolveEffectiveThemeMode(settings?.theme || 'system', matchMediaFn);
  const tokens = deriveCustomThemeCssTokens(settings?.appearance_custom_colors || null, mode);
  const entries = Object.entries(tokens);
  if (entries.length === 0) return {};
  for (const [k, v] of entries) docRoot.style.setProperty(k, v);
  if (docRoot.dataset) docRoot.dataset.customPalette = '1';
  return tokens;
}

export function installSystemThemeMediaListener(onChange) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  let mql;
  try { mql = window.matchMedia('(prefers-color-scheme: dark)'); } catch { return () => {}; }
  if (!mql || typeof mql.addEventListener !== 'function') return () => {};
  const handler = () => { if (typeof onChange === 'function') onChange(); };
  mql.addEventListener('change', handler);
  return () => mql.removeEventListener('change', handler);
}

const SLOT_DEFS = Object.freeze([
  { id: 'main', group: 'top', i18nKey: 'settings.palette_main', fallbackLabel: 'Main accent' },
  { id: 'secondary', group: 'top', i18nKey: 'settings.palette_secondary', fallbackLabel: 'Secondary' },
  { id: 'tertiary', group: 'top', i18nKey: 'settings.palette_tertiary', fallbackLabel: 'Third (Tertiary)' },
  { id: 'info', group: 'alerts', i18nKey: 'settings.palette_alert_info', fallbackLabel: 'Alert · Info' },
  { id: 'success', group: 'alerts', i18nKey: 'settings.palette_alert_success', fallbackLabel: 'Alert · Success' },
  { id: 'warning', group: 'alerts', i18nKey: 'settings.palette_alert_warning', fallbackLabel: 'Alert · Warning' },
  { id: 'danger', group: 'alerts', i18nKey: 'settings.palette_alert_danger', fallbackLabel: 'Alert · Danger' },
]);

const PRESET_DEFS = Object.freeze([
  { id: 'amber', label: 'Warm Orange' }, { id: 'steel', label: 'Steel Blue' },
  { id: 'emerald', label: 'Emerald' }, { id: 'violet', label: 'Violet' }, { id: 'baby_pink', label: 'Baby Pink' },
]);

export function createCustomPaletteSettingsController({ mountEl, accentSelectEl, themeSelectEl, translate, onPreview }) {
  if (!mountEl || typeof document === 'undefined') {
    return { syncFromSettings() {}, readValidatedCustomColors: () => ({ ok: true, value: null }), clearDraft() {} };
  }
  const el = (tag, cls, text = '') => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  };
  const tr = (key, fb) => { const v = typeof translate === 'function' ? translate(key) : ''; return v && v !== key ? v : fb; };

  mountEl.replaceChildren();
  const wrap = el('div', 'custom-palette-section');
  const head = el('div', 'custom-palette-head');
  const titleWrap = el('div', '');
  const title = el('div', 'custom-palette-title', tr('settings.custom_palette_title', 'Custom 24-Bit Palette (Any #RRGGBB Color)'));
  title.setAttribute('data-i18n', 'settings.custom_palette_title');
  const sub = el('p', 'custom-palette-sub', tr('settings.custom_palette_help', 'Pick any hex, rgb(), or hsl() color per slot. Safety approval cards stay locked.'));
  sub.setAttribute('data-i18n', 'settings.custom_palette_help');
  titleWrap.append(title, sub);
  const resetCustomBtn = el('button', 'btn-sm', tr('settings.reset_custom_colors', 'Clear custom colors'));
  resetCustomBtn.type = 'button';
  resetCustomBtn.id = 'reset-custom-palette-btn';
  resetCustomBtn.setAttribute('data-i18n', 'settings.reset_custom_colors');
  head.append(titleWrap, resetCustomBtn);

  const presetStrip = el('div', 'custom-preset-strip');
  const presetBtns = new Map();
  for (const p of PRESET_DEFS) {
    const b = el('button', 'custom-preset-chip', p.label);
    b.type = 'button';
    b.dataset.presetAccent = p.id;
    b.addEventListener('click', () => { if (accentSelectEl) accentSelectEl.value = p.id; clearAllSlots(true); });
    presetBtns.set(p.id, b);
    presetStrip.appendChild(b);
  }

  const grid = el('div', 'custom-palette-grid');
  const errEl = el('p', 'custom-palette-error hidden');
  errEl.id = 'custom-palette-error';
  const controls = new Map();

  const refHexForSlot = (slotDef) => {
    const mode = resolveEffectiveThemeMode(themeSelectEl?.value || 'system');
    const accent = PRESET_REFERENCE_COLORS[accentSelectEl?.value] ? accentSelectEl.value : 'amber';
    return slotDef.group === 'top' ? PRESET_REFERENCE_COLORS[accent][mode][slotDef.id] : ALERT_REFERENCE_COLORS[mode][slotDef.id];
  };

  const refreshVisualState = () => {
    const curAccent = accentSelectEl?.value || 'amber';
    let anyCustom = false;
    let firstErr = '';
    for (const def of SLOT_DEFS) {
      const c = controls.get(def.id);
      const raw = c.hexInput.value.trim();
      const parsed = normalizeFrontendColorInput(raw);
      c.hexInput.setAttribute('aria-invalid', parsed.ok ? 'false' : 'true');
      if (!parsed.ok && !firstErr) firstErr = `${def.fallbackLabel}: ${parsed.error}`;
      c.colorInput.value = parsed.ok && parsed.hex ? parsed.hex : refHexForSlot(def);
      const isSet = Boolean(parsed.ok && parsed.hex);
      if (isSet) anyCustom = true;
      c.card.classList.toggle('is-customized', isSet);
      c.resetBtn.disabled = !raw;
    }
    for (const [pid, btn] of presetBtns.entries()) btn.classList.toggle('is-active', pid === curAccent && !anyCustom);
    errEl.textContent = firstErr;
    errEl.classList.toggle('hidden', !firstErr);
  };

  const emitPreview = () => { refreshVisualState(); if (typeof onPreview === 'function') onPreview(); };

  const LANG_ORDER = ['en', 'es', 'zh', 'pt', 'de', 'fr', 'ja', 'ko'];
  const slotLabel = (def) => {
    const code = String(document.documentElement?.lang || 'en').split(/[-_]/)[0].toLowerCase();
    const idx = Math.max(0, LANG_ORDER.indexOf(code));
    const row = (PALETTE_SLOT_I18N[def.id] || '').split('|');
    return row[idx] || row[0] || def.fallbackLabel;
  };
  for (const def of SLOT_DEFS) {
    const card = el('div', 'custom-slot-card');
    card.dataset.paletteSlot = def.id;
    const top = el('div', 'custom-slot-top');
    const lbl = el('span', 'custom-slot-label', slotLabel(def));
    const rst = el('button', 'btn-sm custom-slot-reset-btn', tr('settings.reset', 'Reset'));
    rst.type = 'button';
    rst.id = `custom-color-reset-${def.id}`;
    rst.setAttribute('data-i18n', 'settings.reset');
    top.append(lbl, rst);

    const row = el('div', 'custom-slot-controls');
    const colorInput = el('input', 'custom-color-well');
    colorInput.type = 'color';
    colorInput.id = `custom-color-picker-${def.id}`;
    colorInput.setAttribute('aria-label', `${def.fallbackLabel} color picker`);
    const hexInput = el('input', 'text-input custom-hex-input');
    hexInput.type = 'text';
    hexInput.id = `custom-color-hex-${def.id}`;
    hexInput.placeholder = 'Preset';
    hexInput.maxLength = 64;
    hexInput.setAttribute('aria-label', `${def.fallbackLabel} hex or rgb/hsl`);

    colorInput.addEventListener('input', () => { hexInput.value = colorInput.value.toLowerCase(); emitPreview(); });
    hexInput.addEventListener('input', emitPreview);
    hexInput.addEventListener('blur', () => {
      const p = normalizeFrontendColorInput(hexInput.value);
      if (p.ok && p.hex) hexInput.value = p.hex;
      refreshVisualState();
    });
    rst.addEventListener('click', () => { hexInput.value = ''; emitPreview(); });

    row.append(colorInput, hexInput);
    card.append(top, row);
    grid.appendChild(card);
    controls.set(def.id, { card, labelEl: lbl, colorInput, hexInput, resetBtn: rst, def });
  }

  function clearAllSlots(triggerPreview = true) {
    for (const c of controls.values()) c.hexInput.value = '';
    if (triggerPreview) emitPreview();
    else refreshVisualState();
  }

  resetCustomBtn.addEventListener('click', () => clearAllSlots(true));
  accentSelectEl?.addEventListener('change', refreshVisualState);
  themeSelectEl?.addEventListener('change', refreshVisualState);
  wrap.append(head, presetStrip, grid, errEl);
  mountEl.appendChild(wrap);

  return {
    syncFromSettings(s = {}) {
      const cc = s?.appearance_custom_colors || null;
      for (const def of SLOT_DEFS) {
        const val = def.group === 'top' ? cc?.[def.id] : cc?.alerts?.[def.id];
        const c = controls.get(def.id);
        c.labelEl.textContent = slotLabel(def);
        c.hexInput.value = typeof val === 'string' ? val : '';
      }
      refreshVisualState();
    },
    readValidatedCustomColors({ allowPartialInvalidForPreview = false } = {}) {
      const out = { main: null, secondary: null, tertiary: null, alerts: { info: null, success: null, warning: null, danger: null } };
      let any = false;
      for (const def of SLOT_DEFS) {
        const raw = controls.get(def.id).hexInput.value.trim();
        const p = normalizeFrontendColorInput(raw);
        if (!p.ok) {
          if (allowPartialInvalidForPreview) continue;
          return { ok: false, error: `Invalid ${def.fallbackLabel} color "${raw}": ${p.error}` };
        }
        if (p.hex) {
          any = true;
          if (def.group === 'top') out[def.id] = p.hex;
          else out.alerts[def.id] = p.hex;
        }
      }
      return { ok: true, value: any ? out : null };
    },
    clearDraft() { clearAllSlots(false); },
  };
}
