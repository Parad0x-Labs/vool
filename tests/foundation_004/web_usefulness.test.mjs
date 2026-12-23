import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  classifyExtractedContent,
  extractReadableHtml,
  fetchPublicUrl,
  isOpaqueRedirectStubUrl,
  parseRssAtomItems,
} from '../../src/web.mjs';

test('parseRssAtomItems extracts publisher_url and flags Google News opaque redirect stubs as fetchable_directly=false', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel>
      <item>
        <title>Official Policy Statement - Central Institution</title>
        <link>https://news.google.com/rss/articles/CBMiUkFVX3lxTE5exampleOpaqueToken?oc=5</link>
        <pubDate>Thu, 29 Oct 2026 07:00:00 GMT</pubDate>
        <source url="https://www.example.org">Central Institution</source>
      </item>
      <item>
        <title>Direct Publisher Release</title>
        <link>https://www.bing.com/news/apiclick.aspx?url=https%3A%2F%2Fwww.example.org%2Fpress%2F2026</link>
        <pubDate>Thu, 29 Oct 2026 08:00:00 GMT</pubDate>
      </item>
    </channel></rss>`;

  const items = parseRssAtomItems(xml, { sourceName: 'test_rss' });
  assert.equal(items.length, 2);
  assert.equal(items[0].fetchable_directly, false);
  assert.equal(items[0].redirect_stub, true);
  assert.equal(items[0].publisher_url, 'https://www.example.org/');
  assert.equal(items[0].published_at, '2026-10-29T07:00:00.000Z');

  assert.equal(items[1].fetchable_directly, true);
  assert.equal(items[1].url, 'https://www.example.org/press/2026');
  assert.equal(isOpaqueRedirectStubUrl(items[0].url), true);
  assert.equal(isOpaqueRedirectStubUrl(items[1].url), false);
});

test('fetchPublicUrl distinguishes HTTP 200 transport success from unusable JS shells and redirect stubs', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/js-shell') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<html><head><title>Portal</title></head><body><script>${'var x=1;'.repeat(200)}</script><div>MSN</div></body></html>`);
    }
    if (req.url === '/closure-stub') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('"use strict";this.default_DotsSplashUi_desktop_ms={};/* Copyright The Closure Library Authors */');
    }
    if (req.url === '/readable-doc') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head>
        <title>API Reference</title>
        <link rel="alternate" type="application/rss+xml" title="Release Feed" href="/rss.xml" />
        <meta property="article:published_time" content="2026-11-12T10:00:00Z" />
      </head><body>
        <nav><a href="#top">Skip to content</a><a href="/login">Login</a></nav>
        <main><h1>AbortSignal.timeout()</h1><p>The AbortSignal.timeout() static method returns an AbortSignal that automatically aborts after a specified time in milliseconds. It simplifies timeout management on fetch calls without manual clearTimeout boilerplate.</p><a href="/docs/abort">AbortController Guide</a></main>
      </body></html>`);
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const shell = await fetchPublicUrl(`${base}/js-shell`, { allowLoopbackForTest: true });
    assert.equal(shell.ok, false);
    assert.equal(shell.status, 200);
    assert.equal(shell.usable_content, false);
    assert.equal(shell.error_code, 'empty_or_js_shell');

    const stub = await fetchPublicUrl(`${base}/closure-stub`, { allowLoopbackForTest: true });
    assert.equal(stub.ok, false);
    assert.equal(stub.usable_content, false);
    assert.equal(stub.error_code, 'redirect_only_stub');

    const good = await fetchPublicUrl(`${base}/readable-doc`, { allowLoopbackForTest: true });
    assert.equal(good.ok, true);
    assert.equal(good.usable_content, true);
    assert.equal(good.content_quality, 'readable');
    assert.equal(good.published_at, '2026-11-12T10:00:00.000Z');
    assert.equal(good.feeds.length, 1);
    assert.equal(good.feeds[0].url, `${base}/rss.xml`);
    assert.ok(good.links.some((l) => l.text === 'AbortController Guide'));
    assert.ok(!good.links.some((l) => l.text === 'Skip to content'));

    const missing = await fetchPublicUrl(`${base}/missing`, { allowLoopbackForTest: true });
    assert.equal(missing.ok, false);
    assert.equal(missing.error_code, 'http_error');
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('classifyExtractedContent rejects google news article URLs even if raw text exists', () => {
  const c = classifyExtractedContent({
    url: 'https://news.google.com/rss/articles/CBMiTestToken',
    contentType: 'text/html',
    rawBody: '<html><body>Redirecting...</body></html>',
    extracted: 'Redirecting to publisher...',
  });
  assert.equal(c.usable, false);
  assert.equal(c.error_code, 'redirect_only_stub');
  const htmlRes = extractReadableHtml('<main><p>Readable content here with enough text.</p></main>', 'https://example.org/');
  assert.ok(htmlRes.text.includes('Readable content'));
});
