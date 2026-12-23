import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMarkdownToFragment } from '../../public/markdown.js';
import { renderChartOrSafeFallback } from '../../public/charts.js';
import { fitConversationToBudget } from '../../src/budget.mjs';
import { buildCompactToolSchemas } from '../../src/tools.mjs';
import { buildChatMarkdownExport } from '../../src/export.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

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

test('production UI ships Everyday design cleanly with zero lab switcher or gallery files', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
  assert.ok(html.includes('<html lang="en" data-design="everyday">'), 'index.html must default to data-design="everyday"');
  assert.ok(html.includes('<link rel="stylesheet" href="/designs.css" />'), 'index.html must load /designs.css');
  assert.equal(html.includes('lab-statusbar-switcher'), false, 'Production index.html must omit #lab-statusbar-switcher');
  assert.equal(html.includes('/gallery.html'), false, 'Production index.html must not link to lab gallery');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'public/gallery.html')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'public/gallery.js')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'public/gallery.css')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'public/replay-corpus.json')), false);

  const designsCss = fs.readFileSync(path.join(REPO_ROOT, 'public/designs.css'), 'utf8');
  assert.ok(designsCss.includes('#e58b2c'), 'Warm Forge Orange dark accent must be preserved');
  assert.ok(designsCss.includes('#c96a16'), 'Warm Forge Orange light accent must be preserved');
});

test('safe <br> token parses into DOM <br> ONLY outside code when allowSafeBreak=true, and stays literal when false or inside code', () => {
  const doc1 = createMiniDom();
  const raw = [
    '| Category | Details |',
    '|---|---|',
    '| **Storage Mounted** | • Macintosh HD: 460 GiB<br>• ExternalSSD: 953 GiB<br/>• MediaDrive: 232 GiB<br />• VOOL-ROOT-1: 14.9 GiB |',
    '| **Inline Code** | `literal<br>inside_backticks` |',
    '',
    '```html',
    '<div>fenced<br>literal</div>',
    '```',
  ].join('\n');

  const candidateFrag = renderMarkdownToFragment(raw, { doc: doc1, allowSafeBreak: true });
  const tableBrs = candidateFrag
    .findAll((n) => n.tagName === 'td')[1]
    .findAll((n) => n.tagName === 'br');
  assert.equal(tableBrs.length, 3, 'Expected 3 DOM <br> nodes inside storage table cell');

  const inlineCode = candidateFrag.findAll((n) => n.tagName === 'code' && n.className.includes('md-inline-code'))[0];
  assert.equal(inlineCode.textContent, 'literal<br>inside_backticks');
  assert.equal(inlineCode.findAll((n) => n.tagName === 'br').length, 0);

  const fencedPre = candidateFrag.findAll((n) => n.tagName === 'pre')[0];
  assert.equal(fencedPre.textContent, '<div>fenced<br>literal</div>');
  assert.equal(fencedPre.findAll((n) => n.tagName === 'br').length, 0);

  // Strict literal mode (allowSafeBreak: false) keeps literal <br> text
  const docBase = createMiniDom();
  const baseFrag = renderMarkdownToFragment(raw, { doc: docBase, allowSafeBreak: false });
  const baseCell = baseFrag.findAll((n) => n.tagName === 'td')[1];
  assert.equal(baseCell.findAll((n) => n.tagName === 'br').length, 0);
  assert.ok(baseCell.textContent.includes('<br>'));
});

test('table classifier parses GFM alignments, auto-detects numeric metric columns, protects compact key columns, and tags long hashes', () => {
  const doc = createMiniDom();
  const md = [
    '| Volume | Location | Size | Used | Digest |',
    '|---|---|---|---:|---|',
    '| Macintosh HD | internal | 460 GiB | 72% | `866bb592b93475a3c90c4b01b3982b25d79f34bc` |',
    '| ExternalSSD | external | 954 GiB | 92% | `d63f830f28d515fefea546f213fca7a75e9dd5176ef51a6deabc952d1c99a911` |',
  ].join('\n');

  const frag = renderMarkdownToFragment(md, { doc });
  const ths = frag.findAll((n) => n.tagName === 'th');
  assert.equal(ths.length, 5);
  assert.ok(ths[0].className.includes('md-col-key'), 'Col 0 should be tagged md-col-key');
  assert.ok(!ths[1].className.includes('md-col-numeric'), 'Text location column must not be numeric');
  assert.ok(ths[2].className.includes('md-col-numeric') && ths[2].className.includes('md-align-right'), 'Size (GiB) should auto-align right');
  assert.ok(ths[3].className.includes('md-align-right'), 'Explicit ---: column must align right');

  const hashCodes = frag.findAll((n) => n.tagName === 'code' && n.className.includes('md-token-breakable'));
  assert.equal(hashCodes.length, 2, '40/64-char hex hashes should carry md-token-breakable');
});

test('hostile untrusted HTML, event handlers, unsafe URI schemes, and Mermaid blocks remain 100% XSS-inert and CSP-clean', () => {
  const doc = createMiniDom();
  const hostile = [
    'Hello <script>window.pwn=1</script> <img src="https://evil.example/x" onerror="alert(1)"> <div onclick="evil()" style="color:red">text<br>break</div>',
    '',
    '[Bad JS](javascript:alert(1)) [Bad Data](data:text/html,<script>alert(1)</script>) [Good](https://developer.mozilla.org/en-US/)',
    '',
    '```chart',
    '{ "type": "bar", "data": () => alert(1) }',
    '```',
    '',
    '```mermaid',
    'flowchart LR',
    '  A["Prompt"] --> B["Ledger"]',
    '```',
  ].join('\n');

  const frag = renderMarkdownToFragment(hostile, { doc, chartRenderer: renderChartOrSafeFallback, allowSafeBreak: true });
  assert.equal(frag.findAll((n) => n.tagName === 'script').length, 0);
  assert.equal(frag.findAll((n) => n.tagName === 'img').length, 0);
  assert.equal(frag.findAll((n) => Boolean(n.attrs?.style)).length, 0, 'Zero inline style attributes allowed under strict CSP');
  assert.equal(frag.findAll((n) => Object.keys(n.attrs || {}).some((k) => k.startsWith('on'))).length, 0);

  const links = frag.findAll((n) => n.tagName === 'a');
  assert.ok(links.length >= 1 && links.every((l) => l.href.startsWith('https://')), 'Only safe https:// links allowed; javascript: and data: must never create <a>');
  assert.ok(links.some((l) => l.href === 'https://developer.mozilla.org/en-US/'));

  const mermaidBlocks = frag.findAll((n) => n.dataset?.diagramFallback === 'mermaid');
  assert.equal(mermaidBlocks.length, 1);
});

test('provider payload budget & Copy All export serialization parity preserved with Everyday UI', () => {
  const schemas = buildCompactToolSchemas({
    webEnabled: true,
    continuityEnabled: true,
    selfAwarenessEnabled: true,
    appearanceToolEnabled: true,
  });
  const sampleChat = {
    id: 'chat_f008_parity',
    title: 'Everyday Readability Parity Check',
    provider: 'ollama',
    selected_model: 'qwen3.5:9b',
    tools_enabled: 1,
    web_enabled: 1,
    workspace_root: '/tmp/ws',
  };
  const sampleTurns = [
    {
      id: 'turn_1',
      seq: 1,
      status: 'completed',
      provider: 'ollama',
      requested_model: 'qwen3.5:9b',
      reported_model: 'qwen3.5:9b',
      user_text: 'Check system info.',
      assistant_text: 'macOS 26.5.1 · 24 GiB RAM.',
      thinking_text: 'Checking system_info.',
      budget: { effective_context: 24576, output_reserve: 4096, total_input_tokens_est: 2100, dropped_turns: 0, capacity_verified: true, ctx_source: 'ollama_practical_cap_24k' },
      metrics: { provider_calls: 2, tool_calls: 1, prompt_eval_count: 2400, eval_count: 85, active_work_ms: 4100 },
      disposition: { execution_summary: { outcome: 'read_only_verified', summary_line: 'Read-only — 1 read/query call verified; 0 files modified.', reads_and_queries: [{ call_index: 1, tool_name: 'system_info' }] } },
    },
  ];

  const budgetCheck = fitConversationToBudget({
    systemPrompt: '',
    historyTurns: sampleTurns,
    activeMessages: [{ role: 'user', content: 'Next turn check.' }],
    tools: schemas,
    effectiveContext: 24576,
    outputReserve: 4096,
    capacityVerified: true,
    ctxSource: 'ollama_practical_cap_24k',
    nativeContextLength: 262144,
  });
  assert.equal(budgetCheck.fit, true);
  assert.equal(budgetCheck.effective_context, 24576);

  const exp = buildChatMarkdownExport({
    chat: sampleChat,
    turns: sampleTurns,
    exportedAt: '2026-12-17T21:45:00.000Z',
  });
  assert.equal(exp.turn_count, 1);
  assert.ok(exp.markdown.includes('macOS 26.5.1'));
  assert.ok(exp.markdown.includes('read_only_verified'));
});
