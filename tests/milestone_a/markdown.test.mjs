import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdownToFragment } from '../../public/markdown.js';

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
    createTextNode: (txt) => new Node(3, null, String(txt)),
  };
}

test('markdown renderer builds headings, tables, lists, fenced code with working copy callback, and neutralizes XSS', async () => {
  const doc = createMiniDom();
  let copiedText = null;
  const md = [
    '# Title',
    '',
    'Paragraph with **bold**, *italic*, `code`, [safe](https://example.com), and [evil](javascript:alert(1)).',
    '',
    '<script>alert("xss")</script> <img src=x onerror=alert(2)>',
    '',
    '```js',
    'const x = 42;',
    'console.log(x);',
    '```',
    '',
    '| Key | Val |',
    '| --- | --- |',
    '| a | 1 |',
  ].join('\n');

  const frag = renderMarkdownToFragment(md, {
    doc,
    onCopyCode: async (txt) => {
      copiedText = txt;
    },
  });

  // Zero script or img elements created!
  assert.equal(frag.findAll((n) => n.tagName === 'script').length, 0);
  assert.equal(frag.findAll((n) => n.tagName === 'img').length, 0);
  // Raw script tag preserved safely as literal text
  assert.ok(frag.textContent.includes('<script>alert("xss")</script>'));

  // Only safe https link becomes <a>; javascript: link stays plain text
  const links = frag.findAll((n) => n.tagName === 'a');
  assert.equal(links.length, 1);
  assert.equal(links[0].href, 'https://example.com');

  // Table rendered
  assert.equal(frag.findAll((n) => n.tagName === 'table').length, 1);

  // Code block + working Copy button
  const copyBtns = frag.findAll((n) => n.className === 'md-copy-btn');
  assert.equal(copyBtns.length, 1);
  await copyBtns[0].listeners.click();
  assert.equal(copiedText, 'const x = 42;\nconsole.log(x);');
});
