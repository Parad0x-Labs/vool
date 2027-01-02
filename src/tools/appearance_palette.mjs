/**
 * Unconstrained 24-bit custom appearance palette validator and deterministic
 * WCAG 2.1 contrast + CSS custom-property derivation engine.
 *
 * Safety invariant: cosmetic palette tokens never modify VOOL's locked safety
 * chrome (`--safety-*` on approval cards, command cards, cloud egress banner,
 * runtime truth strip, or `.btn-danger-sm`).
 */

export const APPEARANCE_ACCENT_LIST = Object.freeze(['amber', 'steel', 'emerald', 'violet', 'baby_pink']);
export const VALID_APPEARANCE_ACCENTS = new Set(APPEARANCE_ACCENT_LIST);
export const CUSTOM_COLOR_TOP_SLOTS = Object.freeze(['main', 'secondary', 'tertiary']);
export const CUSTOM_ALERT_SLOTS = Object.freeze(['info', 'success', 'warning', 'danger']);

export const DARK_CONTRAST_INK = '#0b0d12';
export const LIGHT_CONTRAST_INK = '#ffffff';

const INJECTION_GUARD_RE =
  /[;{}<>\\]|url\s*\(|var\s*\(|expression\s*\(|calc\s*\(|env\s*\(|attr\s*\(|@import\b|\/\*/i;
const HEX6_RE = /^#([0-9a-f]{6})$/i;
const HEX3_RE = /^#([0-9a-f]{3})$/i;
const RGB_RE = /^rgb\(\s*(\d{1,3})(?:\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})|\s+(\d{1,3})\s+(\d{1,3}))\s*\)$/i;
const HSL_RE =
  /^hsl\(\s*(-?\d+(?:\.\d+)?)(?:deg)?(?:\s*,\s*(\d+(?:\.\d+)?)%\s*,\s*(\d+(?:\.\d+)?)%|\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%)\s*\)$/i;

export function paletteBadRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function rgbToHex(r, g, b) {
  const to2 = (v) => clampByte(v).toString(16).padStart(2, '0');
  return `#${to2(r)}${to2(g)}${to2(b)}`;
}

export function hexToRgb(hex) {
  const m = HEX6_RE.exec(String(hex || '').trim());
  if (!m) return null;
  const v = m[1];
  return {
    r: Number.parseInt(v.slice(0, 2), 16),
    g: Number.parseInt(v.slice(2, 4), 16),
    b: Number.parseInt(v.slice(4, 6), 16),
  };
}

function hslToHex(hRaw, sPct, lPct) {
  const h = (((hRaw % 360) + 360) % 360) / 360;
  const s = sPct / 100;
  const l = lPct / 100;
  if (s === 0) {
    const v = clampByte(l * 255);
    return rgbToHex(v, v, v);
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (tVal) => {
    let t = tVal;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return rgbToHex(hue2rgb(h + 1 / 3) * 255, hue2rgb(h) * 255, hue2rgb(h - 1 / 3) * 255);
}

export function normalizeCustomColorValue(raw, fieldName = 'color', { allowResetKeyword = false } = {}) {
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw paletteBadRequest(`Invalid ${fieldName}: expected "#RRGGBB", "#RGB", "rgb()", "hsl()", or null.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (allowResetKeyword && /^(?:reset|default|inherit|none|clear)$/i.test(trimmed)) return null;
  if (trimmed.length > 64 || INJECTION_GUARD_RE.test(trimmed)) {
    throw paletteBadRequest(`Invalid ${fieldName}: rejected malformed or unsafe CSS color token.`);
  }
  const m6 = HEX6_RE.exec(trimmed);
  if (m6) return `#${m6[1].toLowerCase()}`;
  const m3 = HEX3_RE.exec(trimmed);
  if (m3) {
    const [a, b, c] = m3[1].toLowerCase().split('');
    return `#${a}${a}${b}${b}${c}${c}`;
  }
  const mRgb = RGB_RE.exec(trimmed);
  if (mRgb) {
    const r = Number(mRgb[1]);
    const g = Number(mRgb[2] ?? mRgb[4]);
    const b = Number(mRgb[3] ?? mRgb[5]);
    if (r > 255 || g > 255 || b > 255) {
      throw paletteBadRequest(`Invalid ${fieldName}: rgb() channels must be within 0..255.`);
    }
    return rgbToHex(r, g, b);
  }
  const mHsl = HSL_RE.exec(trimmed);
  if (mHsl) {
    const h = Number(mHsl[1]);
    const s = Number(mHsl[2] ?? mHsl[4]);
    const l = Number(mHsl[3] ?? mHsl[5]);
    if (!Number.isFinite(h) || h < -360 || h > 360 || s < 0 || s > 100 || l < 0 || l > 100) {
      throw paletteBadRequest(`Invalid ${fieldName}: hsl() values out of bounds (h in -360..360, s/l in 0..100%).`);
    }
    return hslToHex(h, s, l);
  }
  throw paletteBadRequest(`Invalid ${fieldName}: "${trimmed}" is not a valid #RRGGBB, #RGB, rgb(), or hsl() color.`);
}

export function createEmptyCustomColors() {
  return {
    main: null,
    secondary: null,
    tertiary: null,
    alerts: { info: null, success: null, warning: null, danger: null },
  };
}

export function hasAnyCustomColorSlot(palette) {
  if (!palette || typeof palette !== 'object') return false;
  for (const k of CUSTOM_COLOR_TOP_SLOTS) {
    if (typeof palette[k] === 'string' && HEX6_RE.test(palette[k])) return true;
  }
  const al = palette.alerts;
  if (al && typeof al === 'object') {
    for (const ak of CUSTOM_ALERT_SLOTS) {
      if (typeof al[ak] === 'string' && HEX6_RE.test(al[ak])) return true;
    }
  }
  return false;
}

export function canonicalizeStoredCustomColors(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = createEmptyCustomColors();
  for (const k of CUSTOM_COLOR_TOP_SLOTS) {
    try {
      out[k] = raw[k] == null ? null : normalizeCustomColorValue(raw[k], k);
    } catch {
      out[k] = null;
    }
  }
  if (raw.alerts && typeof raw.alerts === 'object' && !Array.isArray(raw.alerts)) {
    for (const ak of CUSTOM_ALERT_SLOTS) {
      try {
        out.alerts[ak] = raw.alerts[ak] == null ? null : normalizeCustomColorValue(raw.alerts[ak], `alerts.${ak}`);
      } catch {
        out.alerts[ak] = null;
      }
    }
  }
  return hasAnyCustomColorSlot(out) ? out : null;
}

export function mergeAndValidateCustomColors(currentRaw, patchRaw, { allowResetKeyword = false } = {}) {
  if (patchRaw === null) return null;
  if (!patchRaw || typeof patchRaw !== 'object' || Array.isArray(patchRaw)) {
    throw paletteBadRequest('Invalid appearance_custom_colors: expected an object or null.');
  }
  const base = canonicalizeStoredCustomColors(currentRaw) || createEmptyCustomColors();
  const next = { main: base.main, secondary: base.secondary, tertiary: base.tertiary, alerts: { ...base.alerts } };
  for (const key of Object.keys(patchRaw)) {
    if (CUSTOM_COLOR_TOP_SLOTS.includes(key)) {
      if (patchRaw[key] !== undefined) {
        next[key] = normalizeCustomColorValue(patchRaw[key], key, { allowResetKeyword });
      }
    } else if (key === 'alerts') {
      const al = patchRaw.alerts;
      if (al === null) {
        next.alerts = { info: null, success: null, warning: null, danger: null };
      } else if (!al || typeof al !== 'object' || Array.isArray(al)) {
        throw paletteBadRequest('Invalid alerts palette: expected an object or null.');
      } else {
        for (const aKey of Object.keys(al)) {
          if (!CUSTOM_ALERT_SLOTS.includes(aKey)) {
            throw paletteBadRequest(`Unsupported alerts slot "${aKey}". Allowed: ${CUSTOM_ALERT_SLOTS.join(', ')}.`);
          }
          if (al[aKey] !== undefined) {
            next.alerts[aKey] = normalizeCustomColorValue(al[aKey], `alerts.${aKey}`, { allowResetKeyword });
          }
        }
      }
    } else {
      throw paletteBadRequest(
        `Unsupported appearance_custom_colors slot "${key}". Allowed: main, secondary, tertiary, alerts.`,
      );
    }
  }
  return hasAnyCustomColorSlot(next) ? next : null;
}

export function computeRelativeLuminance(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
}

export function computeContrastRatio(hexA, hexB) {
  const l1 = computeRelativeLuminance(hexA);
  const l2 = computeRelativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function pickAccessibleInk(fillHex) {
  return computeContrastRatio(fillHex, DARK_CONTRAST_INK) >= computeContrastRatio(fillHex, LIGHT_CONTRAST_INK)
    ? DARK_CONTRAST_INK
    : LIGHT_CONTRAST_INK;
}

function mixRgbHex(hexA, hexB, weightA) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  if (!a || !b) return hexA;
  const w = Math.max(0, Math.min(1, weightA));
  return rgbToHex(a.r * w + b.r * (1 - w), a.g * w + b.g * (1 - w), a.b * w + b.b * (1 - w));
}

export function deriveCustomThemeCssTokens(customRaw, effectiveMode = 'dark') {
  const custom = canonicalizeStoredCustomColors(customRaw);
  if (!custom) return {};
  const isLight = effectiveMode === 'light';
  const surfaceBase = isLight ? '#ffffff' : '#12151a';
  const tokens = {};
  const shiftTone = (hex, step) => {
    const lum = computeRelativeLuminance(hex);
    const target = isLight ? '#000000' : lum > 0.7 ? '#000000' : '#ffffff';
    return mixRgbHex(target, hex, step);
  };
  const alphaRgba = (hex, alpha) => {
    const rgb = hexToRgb(hex);
    return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${alpha})`;
  };

  if (custom.main) {
    tokens['--accent'] = custom.main;
    tokens['--accent-ink'] = pickAccessibleInk(custom.main);
    tokens['--accent-hover'] = shiftTone(custom.main, 0.11);
    tokens['--accent-active'] = shiftTone(custom.main, 0.18);
    tokens['--accent-soft'] = alphaRgba(custom.main, isLight ? 0.11 : 0.15);
    tokens['--accent-border'] = alphaRgba(custom.main, isLight ? 0.42 : 0.48);
    tokens['--focus-ring'] = custom.main;
    tokens['--focus-glow'] = alphaRgba(custom.main, 0.28);
  }
  if (custom.secondary) {
    tokens['--accent-secondary'] = custom.secondary;
    tokens['--accent-secondary-ink'] = pickAccessibleInk(custom.secondary);
    tokens['--accent-secondary-soft'] = alphaRgba(custom.secondary, isLight ? 0.11 : 0.15);
    tokens['--accent-secondary-border'] = alphaRgba(custom.secondary, isLight ? 0.4 : 0.46);
  }
  if (custom.tertiary) {
    tokens['--accent-tertiary'] = custom.tertiary;
    tokens['--accent-tertiary-ink'] = pickAccessibleInk(custom.tertiary);
    tokens['--accent-tertiary-soft'] = alphaRgba(custom.tertiary, isLight ? 0.11 : 0.15);
    tokens['--accent-tertiary-border'] = alphaRgba(custom.tertiary, isLight ? 0.4 : 0.46);
  }
  const al = custom.alerts || {};
  if (al.info) {
    tokens['--alert-info'] = al.info;
    tokens['--alert-info-ink'] = pickAccessibleInk(al.info);
    tokens['--alert-info-soft'] = alphaRgba(al.info, isLight ? 0.11 : 0.14);
    tokens['--alert-info-border'] = alphaRgba(al.info, isLight ? 0.4 : 0.45);
  }
  if (al.success) {
    tokens['--ok'] = al.success;
    tokens['--alert-success'] = al.success;
    tokens['--alert-success-ink'] = pickAccessibleInk(al.success);
    tokens['--alert-success-soft'] = alphaRgba(al.success, isLight ? 0.11 : 0.14);
    tokens['--alert-success-border'] = alphaRgba(al.success, isLight ? 0.4 : 0.45);
  }
  if (al.warning) {
    tokens['--warn'] = al.warning;
    tokens['--warn-bg'] = mixRgbHex(al.warning, surfaceBase, isLight ? 0.12 : 0.16);
    tokens['--warn-border'] = alphaRgba(al.warning, isLight ? 0.48 : 0.52);
    tokens['--alert-warning'] = al.warning;
    tokens['--alert-warning-ink'] = pickAccessibleInk(al.warning);
  }
  if (al.danger) {
    tokens['--danger'] = al.danger;
    tokens['--danger-soft'] = alphaRgba(al.danger, isLight ? 0.1 : 0.13);
    tokens['--danger-border'] = alphaRgba(al.danger, isLight ? 0.38 : 0.44);
    tokens['--alert-danger'] = al.danger;
    tokens['--alert-danger-ink'] = pickAccessibleInk(al.danger);
  }
  return tokens;
}
