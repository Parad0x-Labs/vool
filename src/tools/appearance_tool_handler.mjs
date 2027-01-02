/**
 * Static `appearance_set` tool schema and execution handler.
 *
 * Keeps `appearance_set` JSON schema 100% static (zero runtime user state)
 * so prompt-cache tool prefixes remain deterministic across turns.
 */

import {
  APPEARANCE_ACCENT_LIST,
  CUSTOM_ALERT_SLOTS,
  CUSTOM_COLOR_TOP_SLOTS,
  mergeAndValidateCustomColors,
  normalizeCustomColorValue,
} from './appearance_palette.mjs';

export const APPEARANCE_SET_SCHEMA = Object.freeze({
  type: 'function',
  function: {
    name: 'appearance_set',
    description:
      'Set cosmetic UI theme, named accent preset, custom 24-bit #RRGGBB colors (main, secondary, tertiary, non-safety alerts), density, font_scale, ui_language, sound_alerts_enabled, or reset.',
    parameters: {
      type: 'object',
      properties: {
        theme: { type: 'string', enum: ['system', 'light', 'dark'] },
        accent: { type: 'string', enum: ['amber', 'steel', 'emerald', 'violet', 'baby_pink'] },
        main: { type: 'string', description: 'Custom primary accent (#RRGGBB, #RGB, rgb(), hsl(), or "reset").' },
        secondary: { type: 'string', description: 'Custom secondary accent (#RRGGBB, #RGB, rgb(), hsl(), or "reset").' },
        tertiary: { type: 'string', description: 'Custom third accent (#RRGGBB, #RGB, rgb(), hsl(), or "reset").' },
        alerts: {
          type: 'object',
          description: 'Custom non-safety alert colors (#RRGGBB, #RGB, rgb(), hsl(), or "reset").',
          properties: {
            info: { type: 'string' },
            success: { type: 'string' },
            warning: { type: 'string' },
            danger: { type: 'string' },
          },
        },
        density: { type: 'string', enum: ['compact', 'comfortable', 'spacious'] },
        font_scale: { type: 'integer', enum: [95, 100, 110] },
        ui_language: { type: 'string', enum: ['en', 'es', 'zh', 'pt', 'de', 'fr', 'ja', 'ko'] },
        sound_alerts_enabled: { type: 'boolean' },
        reset_to_preset: { type: 'string', enum: ['amber', 'steel', 'emerald', 'violet', 'baby_pink'] },
        reset: { type: 'boolean' },
      },
    },
  },
});

export function executeAppearanceSetTool({ args = {}, db, onSettingsUpdated }) {
  const VALID_THEMES = ['system', 'light', 'dark'];
  const VALID_ACCENTS = [...APPEARANCE_ACCENT_LIST];
  const VALID_DENSITIES = ['compact', 'comfortable', 'spacious'];
  const VALID_FONT_SCALES = [95, 100, 110];
  const VALID_LANGS = ['en', 'es', 'zh', 'pt', 'de', 'fr', 'ja', 'ko'];
  const ALLOWED_KEYS = new Set([
    'theme', 'accent', 'main', 'secondary', 'tertiary', 'alerts',
    'density', 'font_scale', 'ui_language', 'sound_alerts_enabled', 'reset_to_preset', 'reset',
  ]);

  const invalidFields = [];
  const rawArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  for (const k of Object.keys(rawArgs)) {
    if (!ALLOWED_KEYS.has(k)) invalidFields.push({ field: k, value: rawArgs[k], reason: 'unsupported_field' });
  }
  if (rawArgs.ui_language !== undefined && !VALID_LANGS.includes(String(rawArgs.ui_language))) {
    invalidFields.push({ field: 'ui_language', value: rawArgs.ui_language, allowed: VALID_LANGS });
  }
  if (rawArgs.sound_alerts_enabled !== undefined && typeof rawArgs.sound_alerts_enabled !== 'boolean') {
    invalidFields.push({ field: 'sound_alerts_enabled', value: rawArgs.sound_alerts_enabled, allowed: [true, false] });
  }
  if (rawArgs.reset_to_preset !== undefined && !VALID_ACCENTS.includes(String(rawArgs.reset_to_preset))) {
    invalidFields.push({ field: 'reset_to_preset', value: rawArgs.reset_to_preset, allowed: VALID_ACCENTS });
  }

  const before = db.getSettings();
  let nextCustomColors = before.appearance_custom_colors || null;
  let hasCustomColorMutation = false;

  const colorPatch = {};
  for (const slot of CUSTOM_COLOR_TOP_SLOTS) {
    if (rawArgs[slot] !== undefined) {
      hasCustomColorMutation = !rawArgs.reset;
      try {
        colorPatch[slot] = normalizeCustomColorValue(rawArgs[slot], slot, { allowResetKeyword: true });
      } catch (err) {
        invalidFields.push({ field: slot, value: rawArgs[slot], reason: err.message });
      }
    }
  }
  if (rawArgs.alerts !== undefined) {
    hasCustomColorMutation = !rawArgs.reset;
    if (rawArgs.alerts === null) {
      colorPatch.alerts = null;
    } else if (typeof rawArgs.alerts !== 'object' || Array.isArray(rawArgs.alerts)) {
      invalidFields.push({ field: 'alerts', value: rawArgs.alerts, reason: 'expected_object_or_null' });
    } else {
      colorPatch.alerts = {};
      for (const aKey of Object.keys(rawArgs.alerts)) {
        if (!CUSTOM_ALERT_SLOTS.includes(aKey)) {
          invalidFields.push({ field: `alerts.${aKey}`, value: rawArgs.alerts[aKey], allowed: [...CUSTOM_ALERT_SLOTS] });
        } else if (rawArgs.alerts[aKey] !== undefined) {
          try {
            colorPatch.alerts[aKey] = normalizeCustomColorValue(rawArgs.alerts[aKey], `alerts.${aKey}`, {
              allowResetKeyword: true,
            });
          } catch (err) {
            invalidFields.push({ field: `alerts.${aKey}`, value: rawArgs.alerts[aKey], reason: err.message });
          }
        }
      }
    }
  }

  if (!rawArgs.reset) {
    if (rawArgs.theme !== undefined && !VALID_THEMES.includes(String(rawArgs.theme))) {
      invalidFields.push({ field: 'theme', value: rawArgs.theme, allowed: VALID_THEMES });
    }
    if (rawArgs.accent !== undefined && !VALID_ACCENTS.includes(String(rawArgs.accent))) {
      invalidFields.push({ field: 'accent', value: rawArgs.accent, allowed: VALID_ACCENTS });
    }
    if (rawArgs.density !== undefined && !VALID_DENSITIES.includes(String(rawArgs.density))) {
      invalidFields.push({ field: 'density', value: rawArgs.density, allowed: VALID_DENSITIES });
    }
    if (rawArgs.font_scale !== undefined) {
      const fsNum = Number(rawArgs.font_scale);
      if (!Number.isInteger(fsNum) || !VALID_FONT_SCALES.includes(fsNum)) {
        invalidFields.push({ field: 'font_scale', value: rawArgs.font_scale, allowed: VALID_FONT_SCALES });
      }
    }
    if (rawArgs.reset_to_preset !== undefined) {
      nextCustomColors = null;
      hasCustomColorMutation = true;
    }
    if (invalidFields.length === 0 && Object.keys(colorPatch).length > 0 && rawArgs.reset_to_preset === undefined) {
      nextCustomColors = mergeAndValidateCustomColors(nextCustomColors, colorPatch, { allowResetKeyword: true });
    }
  }

  if (invalidFields.length > 0) {
    return {
      permissionDecision: 'denied_invalid_appearance',
      status: 'failed',
      errorCode: 'invalid_appearance_value',
      observation: {
        ok: false,
        db_modified: false,
        error_code: 'invalid_appearance_value',
        error: `Invalid appearance_set parameter(s): ${invalidFields
          .map((f) => `${f.field}=${JSON.stringify(f.value)}${f.allowed ? ` (allowed: ${f.allowed.join(', ')})` : f.reason ? ` (${f.reason})` : ''}`)
          .join('; ')}. Nothing was modified.`,
        invalid_fields: invalidFields,
        valid_options: {
          theme: VALID_THEMES,
          accent: VALID_ACCENTS,
          reset_to_preset: VALID_ACCENTS,
          custom_color_slots: ['main', 'secondary', 'tertiary', 'alerts.info', 'alerts.success', 'alerts.warning', 'alerts.danger'],
          density: VALID_DENSITIES,
          font_scale: VALID_FONT_SCALES,
          ui_language: VALID_LANGS,
          sound_alerts_enabled: [true, false],
        },
        current_appearance: {
          theme: before.theme,
          accent: before.appearance_accent,
          custom_colors: before.appearance_custom_colors || null,
          density: before.appearance_density,
          font_scale: before.appearance_font_scale,
          ui_language: before.ui_language,
          sound_alerts_enabled: before.sound_alerts_enabled,
        },
      },
    };
  }

  const extraCosmetic = {
    ...(rawArgs.ui_language !== undefined ? { ui_language: String(rawArgs.ui_language) } : {}),
    ...(rawArgs.sound_alerts_enabled !== undefined ? { sound_alerts_enabled: Boolean(rawArgs.sound_alerts_enabled) } : {}),
  };
  const targetAccent =
    rawArgs.reset_to_preset !== undefined
      ? String(rawArgs.reset_to_preset)
      : rawArgs.accent !== undefined
        ? String(rawArgs.accent)
        : undefined;
  const patch = rawArgs.reset
    ? {
        theme: 'system',
        appearance_accent: 'amber',
        appearance_custom_colors: null,
        appearance_density: 'comfortable',
        appearance_font_scale: 100,
        ...extraCosmetic,
      }
    : {
        ...(rawArgs.theme !== undefined ? { theme: String(rawArgs.theme) } : {}),
        ...(targetAccent !== undefined ? { appearance_accent: targetAccent } : {}),
        ...(hasCustomColorMutation ? { appearance_custom_colors: nextCustomColors } : {}),
        ...(rawArgs.density !== undefined ? { appearance_density: String(rawArgs.density) } : {}),
        ...(rawArgs.font_scale !== undefined ? { appearance_font_scale: Number(rawArgs.font_scale) } : {}),
        ...extraCosmetic,
      };

  const changedFields = Object.entries(patch)
    .filter(([k, nextVal]) => JSON.stringify(before[k] ?? null) !== JSON.stringify(nextVal ?? null))
    .map(([k]) => k);
  const updated = changedFields.length > 0 ? db.updateSettings(patch) : before;
  if (changedFields.length > 0) onSettingsUpdated?.(updated);

  return {
    permissionDecision: 'allowed_cosmetic_appearance',
    status: 'ok',
    observation: {
      ok: true,
      db_modified: changedFields.length > 0,
      noop: changedFields.length === 0,
      changed_fields: changedFields,
      safety_chrome_modifiable: false,
      applied_appearance: {
        theme: updated.theme,
        accent: updated.appearance_accent,
        custom_colors: updated.appearance_custom_colors || null,
        density: updated.appearance_density,
        font_scale: updated.appearance_font_scale,
        ui_language: updated.ui_language,
        sound_alerts_enabled: updated.sound_alerts_enabled,
      },
    },
  };
}
