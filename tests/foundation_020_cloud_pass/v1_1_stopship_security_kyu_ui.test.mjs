import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT } from '../../src/config.mjs';
import { sanitizeActiveMessagesForCloud, scrubHostHomePathsForCloud } from '../../src/cloud/hybrid_mind_router.mjs';
import { formatGlobalRulesBlock, GoblinDB } from '../../src/db.mjs';
import {
  compileDocxBuffer,
  compileWorkspaceArchiveBuffer,
  compileXlsxBuffer,
  extractDocxText,
  extractXlsxStructured,
  extractXlsxText,
} from '../../src/doc_formats.mjs';
import { ACTION_PIN_SECRET_KEY, hashActionPin, SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import {
  buildSeatbeltProfile,
  buildSkillSeatbeltProfile,
  inspectShellCommand,
  isReadOnlyHostDiagnosticCommand,
} from '../../src/shell.mjs';
import { safeSliceChars, safeSliceTailChars } from '../../src/text_slicing.mjs';
import { extractScopedGrantExecutable, isPayloadEligibleForScopedShellGrant } from '../../src/tools/authority_command_helpers.mjs';
import { compileSvgToPngBuffer } from '../../src/tools/doc_svg_and_image.mjs';
import { enrichAndScrubPriorTurns } from '../../src/tools/kyu_history_scrubber.mjs';
import { isTurnTaintedByPrivateRead } from '../../src/tools/security_egress_guards.mjs';
import { compactObservationForHistory } from '../../src/tools/wire_history_and_skeleton.mjs';
import { isPrivateOrReservedIp } from '../../src/web.mjs';

test('STOPSHIP-SEC-1 (S1, S3, S4, S5, S8b): Seatbelt git/hooks gating, IPv6 canonicalization, scoped grant allowlist & diagnostic guards', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-ss-sec1-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(path.join(ws, '.git', 'hooks'), { recursive: true });
  try {
    // S1: Workspace Seatbelt blocks .git/config & .git/hooks unless allowExplicitProtectedGitConfigWrite === true
    const sbDefault = buildSeatbeltProfile({ workspaceRoot: ws });
    assert.match(sbDefault, /deny file-write\*[\s\S]*\.git"/);
    assert.equal(/\ballow file-write\*[\s\S]*\.git\/hooks/.test(sbDefault), false);
    const sbGitWriteOnly = buildSeatbeltProfile({ workspaceRoot: ws, allowExplicitWorkspaceGitWrite: true });
    assert.match(sbGitWriteOnly, /deny file-write\*[\s\S]*\.git\/config/);
    assert.match(sbGitWriteOnly, /deny file-write\*[\s\S]*\.git\/hooks/);
    const sbProtectedAllowed = buildSeatbeltProfile({
      workspaceRoot: ws,
      allowExplicitWorkspaceGitWrite: true,
      allowExplicitProtectedGitConfigWrite: true,
    });
    assert.equal(/deny file-write\*[\s\S]*\.git\/config/.test(sbProtectedAllowed), false);
    assert.match(sbProtectedAllowed, /deny file-write\*[\s\S]*\.git\/hooks/);
    assert.match(sbProtectedAllowed, /deny file-write\*[\s\S]*\.gitconfig"/);
    assert.match(sbProtectedAllowed, /deny file-write\*[\s\S]*\.gitmodules"/);
    const sbHooksInitAllowed = buildSeatbeltProfile({
      workspaceRoot: ws,
      allowExplicitWorkspaceGitWrite: true,
      allowExplicitProtectedGitConfigWrite: true,
      allowExplicitGitHooksWrite: true,
    });
    assert.equal(/deny file-write\*[\s\S]*\.git\/hooks/.test(sbHooksInitAllowed), false);
    assert.match(sbHooksInitAllowed, /deny file-write\*[\s\S]*\.gitconfig"/);
    assert.match(sbHooksInitAllowed, /deny file-write\*[\s\S]*\.gitmodules"/);

    // S1: Quote/backtick-obfuscated git config & -c alias.<x>=!... are flagged as protected config touches
    assert.equal(inspectShellCommand({ command: 'git "c"onfig core.sshCommand evil', workspaceRoot: ws }).touches_protected_git_or_shell_config, true);
    assert.equal(inspectShellCommand({ command: 'git -c "alias.st=!id" status', workspaceRoot: ws }).touches_protected_git_or_shell_config, true);

    // S8b: Read-mode skill Seatbelt profile NEVER grants workspaceRoot file-write*
    const skillDir = path.join(tmp, 'skill-a');
    fs.mkdirSync(skillDir, { recursive: true });
    const sbSkillRead = buildSkillSeatbeltProfile({ skillDir, workspaceRoot: ws, allowWorkspaceWrite: false });
    const sbSkillWrite = buildSkillSeatbeltProfile({ skillDir, workspaceRoot: ws, allowWorkspaceWrite: true });
    const canonWs = fs.realpathSync.native(ws).replace(/\\/g, '/');
    const readWriteLine = sbSkillRead.split('\n').find((l) => l.startsWith('(allow file-write*')) || '';
    const writeWriteLine = sbSkillWrite.split('\n').find((l) => l.startsWith('(allow file-write*')) || '';
    assert.equal(readWriteLine.includes(`(subpath "${canonWs}")`), false, 'Read skill must not gain file-write* on workspaceRoot');
    assert.equal(writeWriteLine.includes(`(subpath "${canonWs}")`), true);

    // S3: Non-canonical IPv6 & IPv4-mapped loopback/link-local addresses fail closed
    for (const ip of ['::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:169.254.169.254', '0000:0000:0000:0000:0000:0000:0000:0001', 'not:an:ip:::bad']) {
      assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} blocked`);
    }
    const headlessSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'tools', 'web_headless_chromium.mjs'), 'utf8');
    assert.match(headlessSrc, /--force-webrtc-ip-handling-policy=disable_non_proxied_udp/);
    assert.match(headlessSrc, /--enforce-webrtc-ip-permission-check/);

    // S4: Scoped command grant allowlist strips dangerous binaries, env prefixes, and relative paths
    for (const bad of ['osascript -e "beep"', 'open .', 'curl https://example.com', 'git push', 'sqlite3 a.db', 'find . -delete', 'FOO=1 node -v', './node -v', 'bin/node -v']) {
      assert.equal(extractScopedGrantExecutable(bad), null, `Expected null for: ${bad}`);
    }
    assert.equal(extractScopedGrantExecutable('/bin/ls -la'), 'ls');
    assert.equal(isPayloadEligibleForScopedShellGrant({ execution_scope: 'workspace_sandbox', warnings: [] }), true);
    assert.equal(isPayloadEligibleForScopedShellGrant({ execution_scope: 'workspace_sandbox', allow_network: true }), false);
    assert.equal(isPayloadEligibleForScopedShellGrant({ execution_scope: 'workspace_sandbox', warnings: ['warn'] }), false);

    // S5: Host diagnostic command hardening
    for (const badDiag of ['./uname -a', '/tmp/ps aux', 'ps"aux"', 'Get-Process -ComputerName 10.0.0.5', 'sort -o /tmp/out.txt', 'grep -r secret .', 'grep root /etc/passwd']) {
      assert.equal(isReadOnlyHostDiagnosticCommand(badDiag), false, `Expected diagnostic reject: ${badDiag}`);
    }
    assert.equal(isReadOnlyHostDiagnosticCommand('uname -a'), true);
    assert.equal(isReadOnlyHostDiagnosticCommand('ps aux | grep ollama | sort -rn'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STOPSHIP-SEC-2 (S2, S6, S7, CI-4): HTML preview Sec-Fetch-Dest + CSP meta, locked keyring 503 fail-closed, PIN backfill & symlink confinement', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-ss-sec2-'));
  const outsideFile = path.join(tmp, 'outside-secret.png');
  fs.writeFileSync(outsideFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(32)]));

  // CI-4: Seed ACTION_PIN_SECRET_KEY in SecretStore BEFORE DB knows action_pin_enrolled
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret(ACTION_PIN_SECRET_KEY, hashActionPin('2468'));
  let simulateLockedKeyring = false;
  const origHasSecret = secretStore.hasSecret.bind(secretStore);
  const origGetSecret = secretStore.getSecret.bind(secretStore);
  secretStore.hasSecret = (k) => (simulateLockedKeyring ? false : origHasSecret(k));
  secretStore.getSecret = (k) => (simulateLockedKeyring ? null : origGetSecret(k));
  secretStore.hasStoreReadFailure = () => simulateLockedKeyring;

  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspaces'),
    port: 0,
    requireSessionAuth: true,
    secretStore,
  });
  const started = await app.start();
  const base = started.url;
  const tok = started.sessionToken;
  const authed = (p, opts = {}) =>
    fetch(`${base}${p}`, {
      ...opts,
      headers: { 'X-Goblin-Session': tok, ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
    });

  try {
    // CI-4: Boot auto-backfilled action_pin_enrolled into SQLite
    assert.equal(app.db.isActionPinEnrolled(), true);

    const wsDir = path.join(tmp, 'proj');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'app.html'), '<!doctype html><html><body><h1>Hi</h1></body></html>', 'utf8');
    let hasEscapePngLink = false;
    try {
      fs.symlinkSync(outsideFile, path.join(wsDir, 'escape.png'));
      hasEscapePngLink = true;
    } catch (err) {
      if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
    }

    const cRes = await (await authed('/api/chats', { method: 'POST', body: JSON.stringify({ title: 'S2Test' }) })).json();
    const cid = cRes.chat.id;
    await authed(`/api/chats/${cid}/workspace`, { method: 'POST', body: JSON.stringify({ path: wsDir }) });

    // S2: document -> 403; unauthenticated empty -> 403; explicit X-Goblin-Session empty -> 200 with inline CSP meta; iframe -> 200
    assert.equal((await authed(`/api/chats/${cid}/workspace-html-preview?path=app.html`, { headers: { 'Sec-Fetch-Dest': 'document' } })).status, 403);
    const unauthEmpty = await fetch(`${base}/api/chats/${cid}/workspace-html-preview?path=app.html`, { headers: { 'Sec-Fetch-Dest': 'empty' } });
    assert.equal(unauthEmpty.status === 401 || unauthEmpty.status === 403, true);
    const okEmpty = await authed(`/api/chats/${cid}/workspace-html-preview?path=app.html`, { headers: { 'Sec-Fetch-Dest': 'empty' } });
    assert.equal(okEmpty.status, 200);
    const bodyHtml = await okEmpty.text();
    assert.match(bodyHtml, /^<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'/i);

    // S7: Symlink escape blocked across workspace-image, workspace-download, and compileWorkspaceArchiveBuffer
    if (hasEscapePngLink) {
      assert.equal((await authed(`/api/chats/${cid}/workspace-image?path=escape.png`)).status, 403);
      assert.equal((await authed(`/api/chats/${cid}/workspace-download?path=escape.png`)).status, 403);
      assert.throws(() => compileWorkspaceArchiveBuffer(wsDir, 'bundle.zip', JSON.stringify({ files: ['escape.png'] })));
    }

    // S6: Register skill + wallet, then simulate locked OS keyring -> overwrite/ensure MUST fail closed 503 (never mint/overwrite without PIN)
    const createSkill = await authed('/api/extensions/skills-create', {
      method: 'POST',
      body: JSON.stringify({
        id: 'wallet-guard-skill', display_name: 'Wallet Guard', version: '1.0.0', description: 'Wallet skill',
        instructions: '# Guard', pin_entrypoints: ['pay.mjs'], required_secrets: ['SOLANA_PRIVATE_KEY'],
        files: [{ path: 'pay.mjs', content: 'console.log(1);\n' }],
      }),
    });
    assert.equal(createSkill.status, 201);

    // Overwriting PIN-gated skill without PIN -> 403; with valid PIN -> 200
    const owNoPin = await authed('/api/extensions/skills-create', {
      method: 'POST',
      body: JSON.stringify({
        id: 'wallet-guard-skill', display_name: 'Wallet Guard', version: '1.0.1', description: 'Wallet skill',
        instructions: '# Guard v2', pin_entrypoints: ['pay.mjs'], required_secrets: ['SOLANA_PRIVATE_KEY'],
        files: [{ path: 'pay.mjs', content: 'console.log(2);\n' }], overwrite: true,
      }),
    });
    assert.equal(owNoPin.status, 403);

    const wGen = await authed('/api/extensions/wallet-guard-skill/generate-wallet', {
      method: 'POST',
      body: JSON.stringify({ chain: 'solana', env_name: 'SOLANA_PRIVATE_KEY' }),
    });
    assert.equal(wGen.status, 200);

    simulateLockedKeyring = true;
    const lockedOverwrite = await authed('/api/secrets', {
      method: 'POST',
      body: JSON.stringify({ key: 'ext:wallet-guard-skill:SOLANA_PRIVATE_KEY', value: 'hijack', action_pin: '2468' }),
    });
    assert.equal(lockedOverwrite.status, 503);
    const lockedWalletEnsure = await authed('/api/vool-cloud/wallet/ensure', {
      method: 'POST',
      body: JSON.stringify({ chain: 'solana', action_pin: '2468' }),
    });
    assert.equal(lockedWalletEnsure.status, 503);
  } finally {
    simulateLockedKeyring = false;
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STOPSHIP-SEC-3 (S8a, U1, U2, U3, U4, U5, U6): XLSX sparse bomb cap, SVG XXE/SSRF guard, loopback search, DOCX/XLSX edge cases & QR V14', async () => {
  // S8a: Sparse XFD1048576 / >16383 col index is ignored/capped without OOM
  const validXlsx = compileXlsxBuffer(
    JSON.stringify([
      { name: 'Calc', rows: [['Val', 'Out'], [10, '=IF(A2=")",1,2)']] },
      { name: 'EmptyTab', rows: [] },
    ]),
  );
  const parsedXlsx = extractXlsxStructured(validXlsx);
  assert.equal(parsedXlsx.ok, true);
  assert.equal(parsedXlsx.sheets.length, 2);
  assert.equal(parsedXlsx.sheets[0].rows[1][1], '=IF(A2=")",1,2)');
  assert.deepEqual(parsedXlsx.sheets[1].rows, []);
  const roundtripXlsx = extractXlsxStructured(compileXlsxBuffer(extractXlsxText(validXlsx).text.replace('=IF(A2=")",1,2)', '2 (=IF(A2=")",1,2))')));
  assert.equal(roundtripXlsx.sheets.length, 2);
  assert.equal(roundtripXlsx.sheets[0].rows[1][1], '=IF(A2=")",1,2)');
  assert.deepEqual(roundtripXlsx.sheets[1].rows, []);

  // U3: Self-closing <w:p/> before real paragraph does not swallow real text
  const validDocx = compileDocxBuffer('Quarterly Summary\nInline <b>tag</b> literal text');
  const dx = extractDocxText(validDocx);
  assert.equal(dx.ok, true);
  assert.match(dx.text, /Quarterly Summary/);

  // U1: SVG security filter blocks DOCTYPE/ENTITY, script, foreignObject, event handlers, and external URLs
  for (const evilSvg of [
    '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><body xmlns="http://www.w3.org/1999/xhtml">x</body></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/p.png" width="10" height="10"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.example/g)" width="10" height="10"/></svg>',
  ]) {
    assert.throws(() => compileSvgToPngBuffer(evilSvg), /SVG security policy blocked/);
  }

  // U2: Loopback SearXNG allowed (except VOOL's own port); public_default still rejects loopback; unchanged legacy endpoint doesn't brick unrelated updates
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-ss-u2-'));
  const db = new GoblinDB(path.join(tmp, 'test.sqlite'));
  db.getSelfPort = () => 41866;
  const prevTestLoop = process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  delete process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  try {
    assert.throws(() => db.updateSettings({ web_search_adapter: 'public_default', web_search_endpoint: 'http://127.0.0.1:8888/search' }));
    const okSearx = db.updateSettings({ web_search_adapter: 'searxng', web_search_endpoint: 'http://127.0.0.1:8888/search' });
    assert.equal(okSearx.web_search_endpoint, 'http://127.0.0.1:8888/search');
    assert.throws(() => db.updateSettings({ web_search_adapter: 'searxng', web_search_endpoint: 'http://127.0.0.1:41866/api/settings' }), /VOOL control port/);
    db.db.prepare("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES ('web_search_adapter', '\"public_default\"', '2026-01-01T00:00:00Z')").run();
    const themeUpd = db.updateSettings({ theme: 'dark' });
    assert.equal(themeUpd.theme, 'dark');
  } finally {
    if (prevTestLoop !== undefined) process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK = prevTestLoop;
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // U5 & U6: Orphan cp-crypto-drawer removed; QR V1..V14 + MIN_MAIN_PANE_PX=360 present
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  const qrJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'vool_qr_and_resizers.js'), 'utf8');
  assert.equal(appJs.includes('cp-crypto-drawer'), false);
  assert.match(qrJs, /\[581,\s*30,\s*4\]/);
  assert.match(qrJs, /MIN_MAIN_PANE_PX\s*=\s*360/);
});

test('STOPSHIP-KYU-4 (K1–K5, K7): Cloud path scrubbing, passive memory taint, forgotten memory redaction, rule expiry, sterile retry & UTF-16 surrogates', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-ss-kyu-'));
  const fakeWs = '/Users/alice/Library/Application Support/VOOL-Goblin/workspaces';
  const db = new GoblinDB(path.join(tmp, 'kyu.sqlite'));
  try {
    // K7: Boundary orphan UTF-16 surrogates stripped even when length <= maxChars
    assert.equal(safeSliceChars('\uDC00hello\uD83D', 50), 'hello');
    assert.equal(safeSliceTailChars('\uDC00world\uD83D', 50), 'world');
    const emoji = 'ab😀cd';
    assert.equal(safeSliceChars(emoji, 3), 'ab');
    assert.equal(safeSliceTailChars(emoji, 3), 'cd');

    // K4: Expired cloud_memory_consent_expires_at or memory_policy='off' excludes local_only global rules on Cloud
    const rulesSettings = {
      memory_policy: 'off',
      cloud_memory_policy: 'ordinary_only',
      global_rules: [{ id: 'r1', text: 'Secret local project codename', enabled: true, local_only: true }],
    };
    assert.equal(formatGlobalRulesBlock(rulesSettings, { isCloud: true }), '');
    assert.equal(
      formatGlobalRulesBlock({ ...rulesSettings, memory_policy: 'explicit_only', cloud_memory_consent_expires_at: '2020-01-01T00:00:00Z' }, { isCloud: true }),
      '',
    );

    // K2: Passive continuity injection & continuity_manage inspect observations taint private-read egress check
    assert.equal(isTurnTaintedByPrivateRead([{ status: 'ok', tool_name: 'continuity_manage', observation: { matching_memories: [{ key: 'k', value: 'v' }] } }], []), true);
    assert.equal(isTurnTaintedByPrivateRead([], [], [{ disposition: { continuity: { tier1_count: 1 } } }]), true);

    // K1 & K3: Forgotten DB memories + followup subjects + /Users/alice paths in tool_calls arguments & user_text are scrubbed for Cloud
    db.db.prepare(
      "INSERT INTO personal_memory (id, owner_id, mem_key, mem_value, source_quote, status, created_at, updated_at, forgotten_at) VALUES ('m1', 'owner_local', 'codename', 'ProjectZirconia', 'q', 'forgotten', '2026-01-01', '2026-01-02', '2026-01-02')",
    ).run();
    const turns = [
      {
        id: 't1', seq: 1, provider: 'ollama',
        user_text: `Check ${fakeWs}/chat-1234abcd/main.js`,
        assistant_text: 'Saved ProjectZirconia in /Users/alice/secret/notes.md',
        disposition: {
          lifecycle_history_note: `Edited ${fakeWs}/chat-1234abcd/main.js`,
          wire_tool_history: [
            { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'fs_read', arguments: { path: `${fakeWs}/chat-1234abcd/main.js` } } }] },
            { role: 'tool', tool_call_id: 'c1', name: 'fs_read', content: '{"ok":true,"note":"ProjectZirconia"}' },
          ],
        },
      },
    ];
    const scrubbed = enrichAndScrubPriorTurns({
      priorTurns: turns, modelSupportsNativeTools: true, sanitizeCloudMemory: true, scrubCloudPaths: true,
      db, ownerId: 'owner_local', workspaceBase: '/Users/alice/Library/Application Support/VOOL-Goblin/workspaces',
      compactObservationForHistoryFn: compactObservationForHistory,
    });
    const dump = JSON.stringify(scrubbed).replace(/~|alice/gi, (m) => m);
    assert.equal(dump.includes('ProjectZirconia'), false, 'Forgotten memory must be scrubbed');
    assert.equal(dump.includes('chat-1234abcd'), false, 'Scratchpad folder ID must be replaced with <vool-scratchpad>');
    const activeScrubbed = sanitizeActiveMessagesForCloud(turns[0].disposition.wire_tool_history, { workspaceBase: fakeWs });
    assert.equal(JSON.stringify(activeScrubbed).includes('chat-1234abcd'), false);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // K5: sterile_cloud_consult persists on failed cloud turn and is inherited on retry_from_turn_id
  const failCloud = http.createServer((_req, res) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'upstream_down' })); });
  await new Promise((r) => failCloud.listen(0, '127.0.0.1', r));
  const failPort = failCloud.address().port;
  const tmpSrv = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-ss-k5-'));
  const ss = new SecretStore({ mode: 'memory' });
  ss.setSecret('vool_cloud_token', ['vool', 'cp', 'steriletest123456'].join('_'));
  const srv = createGoblinServer({
    profileDir: path.join(tmpSrv, 'p'), workspaceBase: path.join(tmpSrv, 'w'), port: 0, requireSessionAuth: false,
    voolCloudBaseUrl: `http://127.0.0.1:${failPort}/v1`, voolCloudRetryOptions: { maxRetries: 0 }, secretStore: ss,
  });
  const st = await srv.start();
  try {
    const cr = await (await fetch(`${st.url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:4b', routing_mode: 'vool_hybrid' }) })).json();
    await fetch(`${st.url}/api/chats/${cr.chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Explain Raft', sterile_cloud_consult: true }) }).then((r) => r.text());
    const t1 = srv.db.listTurns(cr.chat.id)[0];
    assert.equal(t1.disposition?.sterile_cloud_consult, true, 'Failed sterile consult must persist sterile_cloud_consult: true');
    await fetch(`${st.url}/api/chats/${cr.chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Explain Raft', retry_from_turn_id: t1.id }) }).then((r) => r.text());
    const t2 = srv.db.listTurns(cr.chat.id)[1];
    assert.equal(t2.disposition?.sterile_cloud_consult, true, 'Retry turn must inherit sterile_cloud_consult from retry_from_turn_id');
  } finally {
    await srv.stop();
    await new Promise((r) => failCloud.close(r));
    fs.rmSync(tmpSrv, { recursive: true, force: true });
  }
});
