import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  fetchPublicUrl,
  isPrivateOrReservedIp,
  validatePublicUrl,
  webSearch,
} from '../../src/web.mjs';

test('SSRF guard blocks loopback, RFC1918, link-local/metadata, ULA IPv6, IPv4-mapped IPv6, file://, and credentials', async () => {
  const blockedIps = [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.5.1',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fe80::1',
    'fc00::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ];
  for (const ip of blockedIps) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected IP blocked: ${ip}`);
  }
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
  assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);

  const blockedUrls = [
    'http://127.0.0.1:41817/healthz',
    'http://localhost:11434/api/tags',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.0.1/',
    'http://[::1]:41818/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@example.com/secret',
  ];
  for (const u of blockedUrls) {
    const res = await fetchPublicUrl(u);
    assert.equal(res.ok, false, `Expected URL blocked: ${u}`);
    assert.ok(['ssrf_blocked', 'unsupported_scheme', 'credentials_in_url_blocked'].includes(res.error_code), `Unexpected code ${res.error_code} for ${u}`);
  }
});

test('web_fetch extracts readable HTML text, enforces truncation, detects anti-bot challenges, and custom_json web_search returns sources', async () => {
  const mockWeb = http.createServer((req, res) => {
    if (req.url === '/article') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(
        '<!doctype html><html><head><title>Goblin Spec</title><style>body{color:red}</style></head>' +
          '<body><script>alert("xss")</script><h1>Hello World</h1><p>SQLite WAL mode is fast &amp; reliable.</p>' +
          '<a href="https://example.org/docs">Docs</a></body></html>',
      );
    }
    if (req.url === '/huge') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('A'.repeat(20_000));
    }
    if (req.url === '/captcha') {
      res.writeHead(403, { 'Content-Type': 'text/html' });
      return res.end('<html><body>Just a moment... Verify you are human (Cloudflare Turnstile)</body></html>');
    }
    if (req.url === '/redirect-private') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      return res.end();
    }
    if (req.url.startsWith('/search')) {
      const u = new URL(req.url, 'http://127.0.0.1');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          results: [
            {
              title: `Result for ${u.searchParams.get('q')}`,
              url: 'https://example.org/result-1',
              snippet: 'Verified mock snippet.',
            },
          ],
        }),
      );
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((r) => mockWeb.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${mockWeb.address().port}`;

  try {
    const art = await fetchPublicUrl(`${base}/article`, { allowLoopbackForTest: true });
    assert.equal(art.ok, true);
    assert.equal(art.title, 'Goblin Spec');
    assert.ok(art.text.includes('SQLite WAL mode is fast & reliable.'));
    assert.ok(!art.text.includes('alert("xss")'));
    assert.equal(art.untrusted_web_content, true);
    assert.equal(art.links[0].url, 'https://example.org/docs');

    const huge = await fetchPublicUrl(`${base}/huge`, { maxChars: 1000, allowLoopbackForTest: true });
    assert.equal(huge.ok, true);
    assert.equal(huge.truncated, true);
    assert.equal(huge.text.length, 1000);

    const cap = await fetchPublicUrl(`${base}/captcha`, { allowLoopbackForTest: true });
    assert.equal(cap.ok, false);
    assert.equal(cap.error_code, 'blocked_by_challenge');

    // Redirect to private metadata IP must fail SSRF validation
    await assert.rejects(() => validatePublicUrl('http://169.254.169.254/latest/meta-data/'));

    // Replaceable custom_json search adapter
    const sr = await webSearch({
      query: 'sqlite wal',
      adapter: 'custom_json',
      endpoint: `${base}/search`,
    });
    assert.equal(sr.ok, true);
    assert.equal(sr.results.length, 1);
    assert.equal(sr.results[0].url, 'https://example.org/result-1');
  } finally {
    await new Promise((r) => mockWeb.close(r));
  }
});
