import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdownToFragment } from '../../public/markdown.js';
import { renderChartBlock, validateChartSpec } from '../../public/charts.js';

function createMiniDom() {
  class Node {
    constructor(nodeType, tagName = null, textContent = '') {
      this.nodeType = nodeType;
      this.tagName = tagName ? tagName.toLowerCase() : null;
      this.children = [];
      this.attrs = {};
      this.dataset = {};
      this.listeners = {};
      this.className = '';
      this._text = textContent;
    }
    set textContent(v) {
      this._text = String(v);
      this.children = [];
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        this.children.push(...child.children);
        child.children = [];
      } else {
        this.children.push(child);
      }
      return child;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.children) c.findAll(pred, out);
      return out;
    }
  }
  return {
    createDocumentFragment: () => new Node(11),
    createElement: (tag) => new Node(1, tag),
    createElementNS: (_ns, tag) => new Node(1, tag),
    createTextNode: (txt) => new Node(3, null, String(txt)),
  };
}

test('markdown renderer fixes nested bold+inline code (**`file`**), escaped punctuation, _italic_, bare URLs, and 1-dash/escaped-pipe tables', () => {
  const doc = createMiniDom();
  const longUrl = 'https://example.org/very/long/path/with/many/segments/2026/12/report-final-v2.html?query=abcdef123456';
  const md = [
    '* **`alpha.txt`**: restored, _verified_, and \\*not italic\\* with `snake_case_name` and plain snake_case_var.',
    '',
    `See ${longUrl} for details.`,
    '',
    '| Item | Expr | Status |',
    '|-|-|-|',
    '| **1. `a.txt`** | `x \\| y` | OK |',
    '| **2. `b.txt`** | plain \\| pipe | Absent | ExtraCol |',
  ].join('\n');

  const frag = renderMarkdownToFragment(md, { doc });

  // Nested bold + inline code renders <strong><code>alpha.txt</code></strong> with NO stray **!
  const strongs = frag.findAll((n) => n.tagName === 'strong');
  assert.ok(strongs.some((s) => s.findAll((c) => c.tagName === 'code' && c.textContent === 'alpha.txt').length === 1));
  assert.ok(!frag.textContent.includes('**'), 'No literal unparsed ** markers should remain');

  // Escaped asterisks render literally without creating an <em>
  const ems = frag.findAll((n) => n.tagName === 'em');
  assert.equal(ems.length, 1);
  assert.equal(ems[0].textContent, 'verified');
  assert.ok(frag.textContent.includes('*not italic*'));
  assert.ok(frag.textContent.includes('snake_case_var'));

  // Long bare URL becomes compact clickable link with full URL in href & title
  const links = frag.findAll((n) => n.tagName === 'a');
  assert.equal(links.length, 1);
  assert.equal(links[0].href, longUrl);
  assert.equal(links[0].title, longUrl);
  assert.ok(links[0].textContent.length <= 64);

  // Table with 1-dash separator, escaped pipes, and ragged extra column renders cleanly
  const tables = frag.findAll((n) => n.tagName === 'table');
  assert.equal(tables.length, 1);
  const tds = frag.findAll((n) => n.tagName === 'td');
  assert.ok(tds.some((td) => td.textContent.includes('plain | pipe')));
  assert.ok(tds.some((td) => td.textContent === 'ExtraCol'));
});

test('safe SVG chart renderer validates and renders donut (64/37/19 of 120), bar, line, progress, and zero-value fixtures with zero inline JS/styles', () => {
  const doc = createMiniDom();

  // 1. Donut with 64/37/19 = 120
  const donutSpec = JSON.stringify({
    type: 'donut',
    title: 'Quarterly Allocation',
    unit: 'units',
    data: [
      { label: 'Tier A', value: 64 },
      { label: 'Tier B', value: 37 },
      { label: 'Tier C', value: 19 },
    ],
  });
  const donutFig = renderChartBlock(donutSpec, doc);
  assert.ok(donutFig);
  assert.equal(donutFig.dataset.chartType, 'donut');
  assert.ok(donutFig.textContent.includes('120'));
  assert.ok(donutFig.textContent.includes('53.3%'));
  assert.ok(donutFig.textContent.includes('30.8%'));
  assert.ok(donutFig.textContent.includes('15.8%'));
  assert.equal(donutFig.findAll((n) => n.tagName === 'script').length, 0);
  assert.equal(donutFig.findAll((n) => Boolean(n.attrs?.style)).length, 0, 'Must never set inline style="" under strict CSP');

  // 2. Zero values handled safely without NaN
  const zeroDonut = renderChartBlock(
    JSON.stringify({
      type: 'donut',
      title: 'Zero Mix',
      data: [
        { label: 'Empty A', value: 0 },
        { label: 'Empty B', value: 0 },
      ],
    }),
    doc,
  );
  assert.ok(zeroDonut);
  assert.ok(!zeroDonut.textContent.includes('NaN'));
  assert.ok(zeroDonut.textContent.includes('0.0%'));

  // 3. Bar, Line, Progress charts
  const bar = renderChartBlock(
    JSON.stringify({
      type: 'bar',
      title: 'Latency Breakdown',
      unit: 'ms',
      data: [
        { label: 'Load', value: 0 },
        { label: 'Prefill', value: 535 },
        { label: 'Decode', value: 1109 },
      ],
    }),
    doc,
  );
  assert.ok(bar && bar.findAll((n) => n.tagName === 'svg').length >= 1);

  const line = renderChartBlock(
    JSON.stringify({
      type: 'line',
      title: 'Weekly Trend',
      data: [
        { label: 'Mon', value: 12 },
        { label: 'Tue', value: 19 },
        { label: 'Wed', value: 15 },
      ],
    }),
    doc,
  );
  assert.ok(line && line.findAll((n) => n.tagName === 'polyline').length === 1);

  const progress = renderChartBlock(
    JSON.stringify({
      type: 'progress',
      title: 'Quota',
      items: [
        { label: 'Used', value: 64, max: 120 },
        { label: 'Empty', value: 0, max: 120 },
      ],
    }),
    doc,
  );
  assert.ok(progress && progress.textContent.includes('64 / 120 (53.3%)'));
});

test('chart renderer rejects invalid JSON, NaN/negative values, unsupported types, and >24 item overflow with clean Markdown fallback', () => {
  const doc = createMiniDom();

  assert.equal(validateChartSpec('{not valid json').ok, false);
  assert.equal(validateChartSpec(JSON.stringify({ type: 'scatter3d', data: [{ label: 'a', value: 1 }] })).ok, false);
  assert.equal(validateChartSpec(JSON.stringify({ type: 'donut', data: [{ label: 'neg', value: -5 }] })).ok, false);
  assert.equal(validateChartSpec(JSON.stringify({ type: 'bar', data: [{ label: 'bad', value: '50' }] })).ok, false);
  assert.equal(
    validateChartSpec(
      JSON.stringify({
        type: 'bar',
        data: Array.from({ length: 25 }, (_, i) => ({ label: `Item ${i}`, value: i + 1 })),
      }),
    ).ok,
    false,
    'Datasets > 24 items must be rejected cleanly',
  );

  // Markdown fallback renders invalid ```chart block as ordinary safe code block!
  const md = [
    '```chart',
    '{"type":"unknown_type","data":[{"label":"<script>alert(1)</script>","value":10}]}',
    '```',
  ].join('\n');
  const frag = renderMarkdownToFragment(md, { doc, chartRenderer: renderChartBlock });
  assert.equal(frag.findAll((n) => n.tagName === 'figure').length, 0);
  assert.equal(frag.findAll((n) => n.tagName === 'pre').length, 1);
  assert.equal(frag.findAll((n) => n.tagName === 'script').length, 0);
});
