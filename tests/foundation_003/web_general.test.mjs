import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  extractReadableHtml,
  fetchPublicUrl,
  parseRssAtomItems,
} from '../../src/web.mjs';

test('Package D: parseRssAtomItems extracts UTC published_at, unwraps Bing News redirect URLs, and cleans double-encoded entities', () => {
  const sampleRss = `<?xml version="1.0" encoding="utf-8"?>
  <rss version="2.0" xmlns:News="http://www.bing.com/news">
    <channel>
      <item>
        <title>Central Bank Holds Rates Steady - Reuters</title>
        <link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=https%3A%2F%2Fwww.reuters.com%2Fmarkets%2Frates-2026</link>
        <description>&lt;a href="https://example.com"&gt;Headline&lt;/a&gt; &amp;nbsp;&amp;nbsp; Policy rate unchanged at 4.50%.</description>
        <pubDate>Wed, 16 Dec 2026 14:30:00 GMT</pubDate>
        <News:Source>Reuters</News:Source>
      </item>
      <item>
        <title>Second Item Without Date</title>
        <link>https://example.org/post-2</link>
        <description>Plain summary text.</description>
      </item>
    </channel>
  </rss>`;

  const items = parseRssAtomItems(sampleRss, { sourceName: 'bing_news_rss', maxItems: 5 });
  assert.equal(items.length, 2);
  assert.equal(items[0].url, 'https://www.reuters.com/markets/rates-2026');
  assert.equal(items[0].published_at, '2026-12-16T14:30:00.000Z');
  assert.equal(items[0].publisher, 'Reuters');
  assert.ok(!items[0].snippet.includes('&nbsp;'), 'Double-encoded HTML entities must be decoded cleanly');
  assert.match(items[0].snippet, /4\.50%/);
  assert.equal(items[1].published_at, null, 'Missing dates must stay null, never invented');
});

test('Package D: extractReadableHtml prefers main/article content, strips nav/footer chrome, and extracts publication timestamps', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <title>Market Report 2026</title>
      <meta property="article:published_time" content="2026-12-16T12:00:00Z" />
      <meta property="article:modified_time" content="2026-12-16T13:15:00Z" />
    </head>
    <body>
      <nav>HOME MENU SIDEBAR LOGIN SUBSCRIBE</nav>
      <main>
        <article>
          <h1>Quarterly Benchmark Update</h1>
          <p>${'Verified benchmark metrics reported by the independent committee in December 2026. '.repeat(6)}</p>
        </article>
      </main>
      <footer>Copyright sidebar links</footer>
    </body>
  </html>`;

  const out = extractReadableHtml(html, 'https://example.org/report');
  assert.equal(out.title, 'Market Report 2026');
  assert.equal(out.publishedAt, '2026-12-16T12:00:00.000Z');
  assert.equal(out.modifiedAt, '2026-12-16T13:15:00.000Z');
  assert.ok(out.text.includes('Quarterly Benchmark Update'));
  assert.ok(!out.text.includes('HOME MENU SIDEBAR'), 'Navigation chrome should be stripped');
  assert.ok(!out.text.includes('Copyright sidebar links'), 'Footer chrome should be stripped');
});

test('Package D: fetchPublicUrl parses RSS XML feeds cleanly with timestamps and preserves strict SSRF refusal', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/feed.xml') {
      res.writeHead(200, {
        'Content-Type': 'application/rss+xml; charset=utf-8',
        'Last-Modified': 'Wed, 16 Dec 2026 15:00:00 GMT',
      });
      return res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Local News Feed</title><item><title>Release 26.1</title><link>https://example.org/r26</link><description>Security patch released.</description><pubDate>Wed, 16 Dec 2026 14:00:00 GMT</pubDate></item></channel></rss>`);
    }
    res.writeHead(403, { 'Content-Type': 'text/html' });
    res.end('<html><body>Just a moment... Cloudflare Turnstile verify you are human</body></html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    // SSRF guard must still block loopback when allowLoopbackForTest is NOT set!
    const blocked = await fetchPublicUrl(`${base}/feed.xml`);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error_code, 'ssrf_blocked');

    // Feed extraction with loopback explicitly allowed for local unit test
    const feed = await fetchPublicUrl(`${base}/feed.xml`, { allowLoopbackForTest: true });
    assert.equal(feed.ok, true);
    assert.equal(feed.title, 'Local News Feed');
    assert.equal(feed.published_at, '2026-12-16T14:00:00.000Z');
    assert.equal(feed.modified_at, '2026-12-16T15:00:00.000Z');
    assert.match(feed.text, /Release 26\.1/);
    assert.equal(feed.untrusted_web_content, true);

    // Anti-bot challenge reported transparently without bypass
    const chall = await fetchPublicUrl(`${base}/gated`, { allowLoopbackForTest: true });
    assert.equal(chall.ok, false);
    assert.equal(chall.error_code, 'blocked_by_challenge');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
