/**
 * Safe, bounded, CSP-compliant declarative DOM/SVG chart renderer.
 * Supports `bar`, `donut`, `pie`, `line`, and `progress` specs from fenced ```chart JSON blocks.
 * - Zero innerHTML, zero inline style="" attributes (strict CSP style-src 'self'), zero eval, zero external deps.
 * - Validates finite numeric values, bounded item count (1..24), safe labels, and allowed chart types.
 * - Returns null on any invalid/overflow spec so markdown.js falls back cleanly to a standard code block.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const ALLOWED_TYPES = new Set(['bar', 'donut', 'pie', 'line', 'progress']);
const MAX_SPEC_CHARS = 8192;
const MAX_ITEMS = 24;
const MAX_LABEL_CHARS = 64;
const ALLOWLISTED_RELAXED_KEYS = new Set([
  'type', 'title', 'unit', 'data', 'items', 'series',
  'label', 'name', 'x', 'value', 'y', 'max', 'labels', 'values',
]);
const DISALLOWED_CODE_RE = /(?:=>|\bfunction\b|\beval\b|\bconstructor\b|__proto__|\bprototype\b|<script)/i;

const PALETTE = [
  '#2563eb',
  '#10b981',
  '#f59e0b',
  '#8b5cf6',
  '#ec4899',
  '#06b6d4',
  '#ef4444',
  '#84cc16',
];

function svgEl(doc, tag, attrs = {}) {
  const el = typeof doc.createElementNS === 'function'
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function fmtNum(v) {
  if (!Number.isFinite(v)) return '0';
  if (Math.abs(v - Math.round(v)) < 1e-9) return String(Math.round(v));
  return Number(v.toFixed(2)).toString();
}

/**
 * Strictly bounded, zero-eval normalizer for JS-like chart specs emitted by LLMs
 * (e.g. unquoted allowlisted keys `{type: "bar", data: [{label: "A", value: 41}]}`,
 * single-quoted strings, or trailing commas). NEVER runs eval or arbitrary code.
 */
export function normalizeRelaxedChartJson(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > MAX_SPEC_CHARS) return null;
  if (DISALLOWED_CODE_RE.test(trimmed)) return null;

  let out = '';
  let i = 0;
  const n = trimmed.length;
  while (i < n) {
    const ch = trimmed[i];
    // Preserve double-quoted strings verbatim
    if (ch === '"') {
      out += '"';
      i += 1;
      while (i < n) {
        const c = trimmed[i];
        out += c;
        i += 1;
        if (c === '\\' && i < n) {
          out += trimmed[i];
          i += 1;
        } else if (c === '"') {
          break;
        }
      }
      continue;
    }
    // Convert single-quoted strings cleanly to JSON double-quoted strings
    if (ch === "'") {
      out += '"';
      i += 1;
      while (i < n) {
        const c = trimmed[i];
        if (c === '\\' && i + 1 < n) {
          const next = trimmed[i + 1];
          out += next === "'" ? "'" : `\\${next}`;
          i += 2;
        } else if (c === "'") {
          i += 1;
          break;
        } else if (c === '"') {
          out += '\\"';
          i += 1;
        } else {
          out += c;
          i += 1;
        }
      }
      out += '"';
      continue;
    }
    // Quote ONLY strict allowlisted property identifiers followed by ':'
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(trimmed[j])) j += 1;
      const ident = trimmed.slice(i, j);
      let k = j;
      while (k < n && /\s/.test(trimmed[k])) k += 1;
      const prevSig = out.trimEnd().slice(-1);
      if (
        trimmed[k] === ':' &&
        ALLOWLISTED_RELAXED_KEYS.has(ident) &&
        (prevSig === '{' || prevSig === ',')
      ) {
        out += `"${ident}"`;
        i = j;
        continue;
      }
      out += ident;
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }

  // Strip trailing commas before closing } or ]
  const cleaned = out.replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function parseNumericValueRelaxed(rawVal) {
  if (typeof rawVal === 'number') {
    return Number.isFinite(rawVal) ? { ok: true, value: rawVal, unit: '' } : { ok: false };
  }
  if (typeof rawVal !== 'string') return { ok: false };
  const s = rawVal.trim();
  if (!s || s.length > 48) return { ok: false };
  // Exact plain finite number string (with optional thousands commas): "41", "12.5", "-3.2", "1,250"
  if (/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(s)) {
    const num = Number(s.replace(/,/g, ''));
    return Number.isFinite(num) ? { ok: true, value: num, unit: '' } : { ok: false };
  }
  // Prefix currency/symbol + finite number: "$12.50", "€40"
  const prefixMatch = s.match(/^([$€£¥])\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)$/);
  if (prefixMatch) {
    const num = Number(prefixMatch[2].replace(/,/g, ''));
    return Number.isFinite(num) ? { ok: true, value: num, unit: prefixMatch[1] } : { ok: false };
  }
  // Finite number + simple unit suffix: "41 GiB", "64%", "12.5 ms", "120 GB"
  const suffixMatch = s.match(/^([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(%|[A-Za-z][A-Za-z0-9/°_-]{0,11})$/);
  if (suffixMatch) {
    const num = Number(suffixMatch[1].replace(/,/g, ''));
    return Number.isFinite(num) ? { ok: true, value: num, unit: suffixMatch[2] } : { ok: false };
  }
  return { ok: false };
}

function extractFallbackRows(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > MAX_ITEMS) return [];
  const rows = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const label = String(raw.label ?? raw.name ?? raw.x ?? '').trim();
    const val = raw.value ?? raw.y;
    if (!label || val === undefined || val === null) return [];
    if (typeof val === 'object') return [];
    rows.push({
      label: label.slice(0, MAX_LABEL_CHARS),
      valueText: String(val).trim().slice(0, 80),
    });
  }
  return rows;
}

export function validateChartSpec(rawJsonText, { allowRelaxed = false } = {}) {
  if (typeof rawJsonText !== 'string') return { ok: false, reason: 'not_string' };
  const trimmed = rawJsonText.trim();
  if (!trimmed || trimmed.length > MAX_SPEC_CHARS) return { ok: false, reason: 'size_out_of_bounds' };
  if (allowRelaxed && DISALLOWED_CODE_RE.test(trimmed)) {
    return { ok: false, reason: 'disallowed_syntax' };
  }

  let parsed;
  let normalizedRelaxed = false;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    if (!allowRelaxed) return { ok: false, reason: 'invalid_json' };
    parsed = normalizeRelaxedChartJson(trimmed);
    if (!parsed) return { ok: false, reason: 'invalid_json' };
    normalizedRelaxed = true;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'not_object' };
  }

  const type = String(parsed.type || '').trim().toLowerCase();
  if (!ALLOWED_TYPES.has(type)) {
    return { ok: false, reason: 'unsupported_chart_type' };
  }

  const title =
    typeof parsed.title === 'string' && parsed.title.trim()
      ? parsed.title.trim().slice(0, 96)
      : null;
  let unit =
    typeof parsed.unit === 'string' && parsed.unit.trim()
      ? parsed.unit.trim().slice(0, 24)
      : '';

  let rawItems = Array.isArray(parsed.data)
    ? parsed.data
    : Array.isArray(parsed.items)
      ? parsed.items
      : Array.isArray(parsed.series)
        ? parsed.series
        : null;

  // Relaxed labels[] + values[]/data[] shorthand (only when allowRelaxed=true)
  if (
    allowRelaxed &&
    Array.isArray(parsed.labels) &&
    (Array.isArray(parsed.values) || (Array.isArray(parsed.data) && parsed.data.every((v) => typeof v !== 'object')))
  ) {
    const vals = Array.isArray(parsed.values) ? parsed.values : parsed.data;
    if (parsed.labels.length === vals.length && parsed.labels.length >= 1 && parsed.labels.length <= MAX_ITEMS) {
      rawItems = parsed.labels.map((lbl, idx) => ({ label: String(lbl), value: vals[idx] }));
    }
  }

  // Support single-object shorthand for progress charts: { type: "progress", label: "...", value: 64, max: 120 }
  if (!rawItems && type === 'progress' && (typeof parsed.value === 'number' || (allowRelaxed && typeof parsed.value === 'string'))) {
    rawItems = [{ label: parsed.label || title || 'Progress', value: parsed.value, max: parsed.max }];
  }

  if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > MAX_ITEMS) {
    return { ok: false, reason: 'items_out_of_bounds' };
  }

  const fallbackRows = allowRelaxed ? extractFallbackRows(rawItems) : [];
  const items = [];
  const observedUnits = new Set();

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'invalid_item' };
    }
    const label = String(raw.label ?? raw.name ?? raw.x ?? '').trim();
    const rawVal = raw.value ?? raw.y;
    let value;
    if (allowRelaxed) {
      const parsedVal = parseNumericValueRelaxed(rawVal);
      if (!label || !parsedVal.ok) {
        return {
          ok: false,
          reason: 'invalid_item_fields',
          title,
          unit,
          fallbackRows,
        };
      }
      value = parsedVal.value;
      if (parsedVal.unit) observedUnits.add(parsedVal.unit.toLowerCase());
    } else {
      if (!label || typeof rawVal !== 'number' || !Number.isFinite(rawVal)) {
        return { ok: false, reason: 'invalid_item_fields' };
      }
      value = rawVal;
    }

    if ((type === 'donut' || type === 'pie' || type === 'progress') && value < 0) {
      return { ok: false, reason: 'negative_value_disallowed', title, unit, fallbackRows };
    }
    let maxVal = null;
    if (type === 'progress') {
      if (raw.max !== undefined) {
        const parsedMax = allowRelaxed ? parseNumericValueRelaxed(raw.max) : { ok: typeof raw.max === 'number' && Number.isFinite(raw.max), value: raw.max };
        if (!parsedMax.ok || parsedMax.value <= 0) {
          return { ok: false, reason: 'invalid_progress_max', title, unit, fallbackRows };
        }
        maxVal = parsedMax.value;
      } else if (typeof parsed.max === 'number' && Number.isFinite(parsed.max) && parsed.max > 0) {
        maxVal = parsed.max;
      } else {
        maxVal = value <= 100 ? 100 : value;
      }
    }
    items.push({
      label: label.slice(0, MAX_LABEL_CHARS),
      value,
      ...(maxVal !== null ? { max: maxVal } : {}),
    });
  }

  // Reject mixed units across items (e.g. "41 GiB" + "$500" or "12 ms" + "85%")
  if (observedUnits.size > 1) {
    return {
      ok: false,
      reason: 'mixed_units',
      title,
      unit,
      fallbackRows,
    };
  }
  if (observedUnits.size === 1) {
    const firstUnitRaw = rawItems
      .map((r) => parseNumericValueRelaxed(r.value ?? r.y).unit)
      .find(Boolean);
    if (unit && firstUnitRaw && unit.toLowerCase() !== firstUnitRaw.toLowerCase()) {
      return {
        ok: false,
        reason: 'mixed_units',
        title,
        unit,
        fallbackRows,
      };
    }
    if (!unit && firstUnitRaw) unit = firstUnitRaw;
  }

  return { ok: true, normalizedRelaxed, spec: { type, title, unit, items } };
}

function polarToCartesian(cx, cy, r, angleDeg) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function buildArcPath(cx, cy, rOuter, rInner, startDeg, endDeg) {
  const startOuter = polarToCartesian(cx, cy, rOuter, endDeg);
  const endOuter = polarToCartesian(cx, cy, rOuter, startDeg);
  const largeArc = endDeg - startDeg > 180 ? 1 : 0;
  if (rInner <= 0) {
    return [
      `M ${cx.toFixed(2)} ${cy.toFixed(2)}`,
      `L ${endOuter.x.toFixed(2)} ${endOuter.y.toFixed(2)}`,
      `A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${startOuter.x.toFixed(2)} ${startOuter.y.toFixed(2)}`,
      'Z',
    ].join(' ');
  }
  const startInner = polarToCartesian(cx, cy, rInner, endDeg);
  const endInner = polarToCartesian(cx, cy, rInner, startDeg);
  return [
    `M ${endOuter.x.toFixed(2)} ${endOuter.y.toFixed(2)}`,
    `A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${startOuter.x.toFixed(2)} ${startOuter.y.toFixed(2)}`,
    `L ${startInner.x.toFixed(2)} ${startInner.y.toFixed(2)}`,
    `A ${rInner} ${rInner} 0 ${largeArc} 0 ${endInner.x.toFixed(2)} ${endInner.y.toFixed(2)}`,
    'Z',
  ].join(' ');
}

function renderDonutOrPie(spec, doc) {
  const isDonut = spec.type === 'donut';
  const total = spec.items.reduce((s, it) => s + it.value, 0);
  const wrap = doc.createElement('div');
  wrap.className = 'chart-donut-layout';

  const size = 180;
  const cx = 90;
  const cy = 90;
  const rOuter = 74;
  const rInner = isDonut ? 44 : 0;

  const svg = svgEl(doc, 'svg', {
    class: 'chart-svg chart-svg-radial',
    viewBox: `0 0 ${size} ${size}`,
    width: size,
    height: size,
    role: 'img',
    'aria-label': spec.title || `${spec.type} chart`,
  });

  if (total <= 0) {
    // Explicit zero-total ring (no NaN / division by zero!)
    svg.appendChild(
      svgEl(doc, 'circle', {
        cx,
        cy,
        r: isDonut ? 59 : rOuter,
        fill: isDonut ? 'none' : 'currentColor',
        stroke: 'currentColor',
        'stroke-width': isDonut ? 30 : 2,
        opacity: '0.18',
      }),
    );
  } else {
    const nonZero = spec.items.filter((it) => it.value > 0);
    if (nonZero.length === 1) {
      const idx = spec.items.indexOf(nonZero[0]);
      const color = PALETTE[idx % PALETTE.length];
      svg.appendChild(
        svgEl(doc, 'circle', {
          cx,
          cy,
          r: isDonut ? 59 : rOuter,
          fill: isDonut ? 'none' : color,
          stroke: isDonut ? color : 'none',
          'stroke-width': isDonut ? 30 : 0,
        }),
      );
    } else {
      let curDeg = 0;
      spec.items.forEach((it, idx) => {
        if (it.value <= 0) return;
        const sweep = (it.value / total) * 360;
        const nextDeg = curDeg + sweep;
        const path = svgEl(doc, 'path', {
          d: buildArcPath(cx, cy, rOuter, rInner, curDeg, Math.min(359.99, nextDeg)),
          fill: PALETTE[idx % PALETTE.length],
        });
        svg.appendChild(path);
        curDeg = nextDeg;
      });
    }
  }

  if (isDonut) {
    const centerVal = svgEl(doc, 'text', {
      x: cx,
      y: cy + 2,
      'text-anchor': 'middle',
      class: 'chart-center-val',
    });
    centerVal.textContent = fmtNum(total);
    svg.appendChild(centerVal);

    const centerLbl = svgEl(doc, 'text', {
      x: cx,
      y: cy + 17,
      'text-anchor': 'middle',
      class: 'chart-center-lbl',
    });
    centerLbl.textContent = spec.unit || 'total';
    svg.appendChild(centerLbl);
  }

  const legend = doc.createElement('ul');
  legend.className = 'chart-legend';
  spec.items.forEach((it, idx) => {
    const pct = total > 0 ? ((it.value / total) * 100).toFixed(1) : '0.0';
    const li = doc.createElement('li');
    li.className = 'chart-legend-item';

    const swatch = svgEl(doc, 'svg', { class: 'chart-swatch', viewBox: '0 0 12 12', width: 12, height: 12, 'aria-hidden': 'true' });
    swatch.appendChild(svgEl(doc, 'rect', { x: 1, y: 1, width: 10, height: 10, rx: 2, fill: PALETTE[idx % PALETTE.length] }));

    const lbl = doc.createElement('span');
    lbl.className = 'chart-legend-label';
    lbl.textContent = it.label;

    const val = doc.createElement('span');
    val.className = 'chart-legend-val';
    const unitSuffix = spec.unit ? ` ${spec.unit}` : '';
    val.textContent = `${fmtNum(it.value)}${unitSuffix} (${pct}%)`;

    li.appendChild(swatch);
    li.appendChild(lbl);
    li.appendChild(val);
    legend.appendChild(li);
  });

  wrap.appendChild(svg);
  wrap.appendChild(legend);
  return wrap;
}

function renderBarChart(spec, doc) {
  const rowH = 30;
  const padTop = 10;
  const padBottom = 10;
  const labelW = 144;
  const barMaxW = 212;
  const valW = 152;
  const width = labelW + barMaxW + valW;
  const height = padTop + spec.items.length * rowH + padBottom;

  const maxAbs = Math.max(...spec.items.map((it) => Math.abs(it.value)), 0);
  const allNonNeg = spec.items.every((it) => it.value >= 0);
  const total = allNonNeg ? spec.items.reduce((s, it) => s + it.value, 0) : 0;

  const svg = svgEl(doc, 'svg', {
    class: 'chart-svg chart-svg-wide',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': spec.title || 'bar chart',
  });

  spec.items.forEach((it, idx) => {
    const y = padTop + idx * rowH;
    const lbl = svgEl(doc, 'text', {
      x: labelW - 10,
      y: y + 18,
      'text-anchor': 'end',
      class: 'chart-axis-label',
    });
    lbl.textContent = it.label.length > 20 ? `${it.label.slice(0, 19)}…` : it.label;
    svg.appendChild(lbl);

    // Track background
    svg.appendChild(
      svgEl(doc, 'rect', {
        x: labelW,
        y: y + 5,
        width: barMaxW,
        height: 18,
        rx: 4,
        class: 'chart-track',
      }),
    );

    const frac = maxAbs > 0 ? Math.abs(it.value) / maxAbs : 0;
    const bw = frac > 0 ? Math.max(3, frac * barMaxW) : 0;
    if (bw > 0) {
      svg.appendChild(
        svgEl(doc, 'rect', {
          x: labelW,
          y: y + 5,
          width: bw.toFixed(1),
          height: 18,
          rx: 4,
          fill: PALETTE[idx % PALETTE.length],
        }),
      );
    }

    const val = svgEl(doc, 'text', {
      x: labelW + barMaxW + 8,
      y: y + 18,
      class: 'chart-value-label',
    });
    const pctPart = allNonNeg && total > 0 ? ` (${((it.value / total) * 100).toFixed(1)}%)` : '';
    const unitPart = spec.unit ? ` ${spec.unit}` : '';
    val.textContent = `${fmtNum(it.value)}${unitPart}${pctPart}`;
    svg.appendChild(val);
  });

  return svg;
}

function renderLineChart(spec, doc) {
  const width = 500;
  const height = 210;
  const padL = 52;
  const padR = 24;
  const padT = 18;
  const padB = 38;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const vals = spec.items.map((it) => it.value);
  let minV = Math.min(...vals);
  let maxV = Math.max(...vals);
  if (minV === maxV) {
    minV = minV > 0 ? 0 : minV - 1;
    maxV = maxV === minV ? minV + 1 : maxV;
  }
  const span = maxV - minV;

  const svg = svgEl(doc, 'svg', {
    class: 'chart-svg chart-svg-wide',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': spec.title || 'line chart',
  });

  // Horizontal gridlines (min, mid, max)
  for (let g = 0; g <= 2; g++) {
    const y = padT + (plotH * g) / 2;
    const v = maxV - (span * g) / 2;
    svg.appendChild(svgEl(doc, 'line', { x1: padL, y1: y.toFixed(1), x2: width - padR, y2: y.toFixed(1), class: 'chart-grid-line' }));
    const t = svgEl(doc, 'text', { x: padL - 8, y: (y + 4).toFixed(1), 'text-anchor': 'end', class: 'chart-axis-label' });
    t.textContent = fmtNum(v);
    svg.appendChild(t);
  }

  const pts = spec.items.map((it, idx) => {
    const x = spec.items.length === 1 ? padL + plotW / 2 : padL + (plotW * idx) / (spec.items.length - 1);
    const y = padT + plotH - ((it.value - minV) / span) * plotH;
    return { x, y, item: it };
  });

  if (pts.length > 1) {
    svg.appendChild(
      svgEl(doc, 'polyline', {
        fill: 'none',
        stroke: PALETTE[0],
        'stroke-width': 2.5,
        'stroke-linejoin': 'round',
        'stroke-linecap': 'round',
        points: pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '),
      }),
    );
  }

  const labelStep = Math.max(1, Math.ceil(pts.length / 8));
  pts.forEach((p, idx) => {
    svg.appendChild(svgEl(doc, 'circle', { cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: 4, fill: PALETTE[0] }));
    if (idx % labelStep === 0 || idx === pts.length - 1) {
      const xl = svgEl(doc, 'text', { x: p.x.toFixed(1), y: height - 12, 'text-anchor': 'middle', class: 'chart-axis-label' });
      xl.textContent = p.item.label.length > 12 ? `${p.item.label.slice(0, 11)}…` : p.item.label;
      svg.appendChild(xl);
    }
  });

  return svg;
}

function renderProgressChart(spec, doc) {
  const rowH = 38;
  const width = 500;
  const height = 12 + spec.items.length * rowH;

  const svg = svgEl(doc, 'svg', {
    class: 'chart-svg chart-svg-wide',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': spec.title || 'progress chart',
  });

  spec.items.forEach((it, idx) => {
    const y = 8 + idx * rowH;
    const pct = Math.max(0, Math.min(100, (it.value / it.max) * 100));
    const lbl = svgEl(doc, 'text', { x: 4, y: y + 12, class: 'chart-axis-label' });
    lbl.textContent = it.label;
    svg.appendChild(lbl);

    const val = svgEl(doc, 'text', { x: width - 4, y: y + 12, 'text-anchor': 'end', class: 'chart-value-label' });
    const unitPart = spec.unit ? ` ${spec.unit}` : '';
    val.textContent = `${fmtNum(it.value)} / ${fmtNum(it.max)}${unitPart} (${pct.toFixed(1)}%)`;
    svg.appendChild(val);

    svg.appendChild(svgEl(doc, 'rect', { x: 4, y: y + 18, width: width - 8, height: 10, rx: 5, class: 'chart-track' }));
    if (pct > 0) {
      svg.appendChild(
        svgEl(doc, 'rect', {
          x: 4,
          y: y + 18,
          width: Math.max(4, ((width - 8) * pct) / 100).toFixed(1),
          height: 10,
          rx: 5,
          fill: PALETTE[idx % PALETTE.length],
        }),
      );
    }
  });

  return svg;
}

function renderChartFigureFromSpec(spec, doc) {
  const figure = doc.createElement('figure');
  figure.className = `chart-card chart-type-${spec.type}`;
  figure.dataset.chartType = spec.type;

  if (spec.title) {
    const cap = doc.createElement('figcaption');
    cap.className = 'chart-title';
    cap.textContent = spec.title;
    figure.appendChild(cap);
  }

  let body;
  if (spec.type === 'donut' || spec.type === 'pie') body = renderDonutOrPie(spec, doc);
  else if (spec.type === 'bar') body = renderBarChart(spec, doc);
  else if (spec.type === 'line') body = renderLineChart(spec, doc);
  else body = renderProgressChart(spec, doc);

  figure.appendChild(body);
  return figure;
}

function renderAccessibleFallbackTable(check, doc) {
  const rows = check.fallbackRows || [];
  if (!rows.length) return null;

  const card = doc.createElement('div');
  card.className = 'chart-fallback-card';
  card.dataset.chartFallback = 'table';
  card.dataset.fallbackReason = check.reason || 'non_chartable';

  const note = doc.createElement('div');
  note.className = 'chart-fallback-note';
  note.textContent =
    check.reason === 'mixed_units'
      ? 'Rendered as table — items have mixed units and cannot share one chart axis.'
      : 'Rendered as table — values are non-numeric or unsuitable for a single chart axis.';
  card.appendChild(note);

  const wrap = doc.createElement('div');
  wrap.className = 'md-table-wrap';
  wrap.setAttribute('tabindex', '0');
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', check.title || 'Chart fallback data table');

  const table = doc.createElement('table');
  if (check.title) {
    const caption = doc.createElement('caption');
    caption.className = 'chart-fallback-caption';
    caption.textContent = check.title;
    table.appendChild(caption);
  }
  const thead = doc.createElement('thead');
  const htr = doc.createElement('tr');
  const th1 = doc.createElement('th');
  th1.setAttribute('scope', 'col');
  th1.textContent = 'Item';
  const th2 = doc.createElement('th');
  th2.setAttribute('scope', 'col');
  th2.textContent = check.unit ? `Value (${check.unit})` : 'Value';
  htr.appendChild(th1);
  htr.appendChild(th2);
  thead.appendChild(htr);
  table.appendChild(thead);

  const tbody = doc.createElement('tbody');
  for (const r of rows) {
    const tr = doc.createElement('tr');
    const th = doc.createElement('th');
    th.setAttribute('scope', 'row');
    th.textContent = r.label;
    const td = doc.createElement('td');
    td.textContent = r.valueText;
    tr.appendChild(th);
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  card.appendChild(wrap);
  return card;
}

/**
 * Validates and renders a strict ```chart JSON specification as a pure DOM/SVG
 * figure element. Returns null on invalid or out-of-bounds specs so markdown.js falls
 * back cleanly to rendering the raw fenced code block.
 */
export function renderChartBlock(rawJsonText, doc = document) {
  const check = validateChartSpec(rawJsonText, { allowRelaxed: false });
  if (!check.ok) return null;
  return renderChartFigureFromSpec(check.spec, doc);
}

/**
 * LAB-003 resilient chart renderer:
 * 1) Accepts strict JSON and safely normalized allowlisted-key / uniform-unit specs (zero eval).
 * 2) Rejects mixed units or non-numeric label/value rows from SVG plotting and degrades cleanly
 *    into an accessible HTML table rather than dumping broken raw JSON/JS code.
 * 3) Returns null for malformed/malicious/unsupported payloads so markdown.js renders safe code.
 */
export function renderChartOrSafeFallback(rawJsonText, doc = document) {
  const check = validateChartSpec(rawJsonText, { allowRelaxed: true });
  if (check.ok) return renderChartFigureFromSpec(check.spec, doc);
  if (check.fallbackRows && check.fallbackRows.length > 0) {
    return renderAccessibleFallbackTable(check, doc);
  }
  return null;
}
