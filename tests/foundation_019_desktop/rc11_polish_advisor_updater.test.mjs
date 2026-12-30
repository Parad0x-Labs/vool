import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { buildHardwareSetupAdvice } from '../../src/hardware_advisor.mjs';
import { signUpdateManifest, UPDATE_PRESERVATION_NOTICE } from '../../src/updater.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

async function reqJson(baseUrl, pathname, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, headers: res.headers, data };
}

async function postSse(baseUrl, pathname, bodyObj, extraHeaders = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(bodyObj),
  });
  const raw = await res.text();
  const events = [];
  let curEvent = 'message';
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      curEvent = 'message';
      continue;
    }
    if (trimmed.startsWith('event:')) {
      curEvent = trimmed.slice(6).trim();
    } else if (trimmed.startsWith('data:')) {
      try {
        events.push({ event: curEvent, data: JSON.parse(trimmed.slice(5).trim()) });
      } catch {
        events.push({ event: curEvent, data: trimmed.slice(5).trim() });
      }
    }
  }
  return { status: res.status, events, raw };
}

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

test('F019-19A: Tauri boot-URL race fix preserves ?boot=<nonce> across concurrent startup requests and burns after 3s grace window', async () => {
  // 1. Verify Tauri Rust host navigates directly via boot_url (?boot=<nonce>), omits nonce from IPC DesktopRuntimeInfo.url (S2), and boot.js never races with a nonceless redirect
  const rustSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'),
    'utf8',
  );
  const bootJsSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'desktop', 'frontend-boot', 'boot.js'),
    'utf8',
  );
  assert.ok(
    rustSrc.includes('info.url = Some(format!("http://127.0.0.1:{}/", port));') &&
      rustSrc.includes('if let Ok(parsed) = boot_url.parse()') &&
      rustSrc.includes('win.navigate(parsed)'),
    'desktop/src-tauri/src/lib.rs must navigate main window via boot_url while keeping ?boot=<nonce> out of DesktopRuntimeInfo.url (S2)',
  );
  assert.equal(
    bootJsSrc.includes('location.replace'),
    false,
    'desktop/frontend-boot/boot.js must not race win.navigate(boot_url) with a nonceless location.replace(info.url)',
  );

  // 2. Simulate boot.js + win.navigate firing back-to-back within < 10 ms against /?boot=<nonce>
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc11-boot-race-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: true,
    bootNonceGraceMs: 220,
  });
  const { url } = await app.start();
  try {
    const nonce = app.getBootNonce();
    assert.ok(nonce && nonce.length >= 32, 'Boot nonce must be active on startup');

    // Unauthenticated request without cookie MUST return 401
    const unauthRes = await reqJson(url, '/api/chats');
    assert.equal(unauthRes.status, 401);

    // Wrong boot nonce MUST NOT issue a session cookie
    const wrongBoot = await fetch(`${url}/?boot=invalid_nonce_attempt`);
    assert.equal(wrongBoot.headers.get('set-cookie'), null);

    // Fire two concurrent / back-to-back navigations within < 10ms (boot.js location.replace + Tauri win.navigate)
    const [nav1, nav2] = await Promise.all([
      fetch(`${url}/?boot=${encodeURIComponent(nonce)}`),
      fetch(`${url}/?boot=${encodeURIComponent(nonce)}`),
    ]);
    const cookie1 = (nav1.headers.get('set-cookie') || '').split(';')[0];
    const cookie2 = (nav2.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie1.startsWith('goblin_session='), 'First navigation must receive goblin_session cookie');
    assert.ok(cookie2.startsWith('goblin_session='), 'Second navigation within grace window must ALSO receive goblin_session cookie');

    // Both cookies authenticate /api/chats -> 200 OK
    const authed1 = await reqJson(url, '/api/chats', { headers: { Cookie: cookie1 } });
    const authed2 = await reqJson(url, '/api/chats', { headers: { Cookie: cookie2 } });
    assert.equal(authed1.status, 200);
    assert.equal(authed2.status, 200);

    // Wait past grace window -> boot nonce MUST be permanently burned!
    await new Promise((r) => setTimeout(r, 270));
    assert.equal(app.getBootNonce(), null, 'Boot nonce must expire after grace window');
    const expiredNav = await fetch(`${url}/?boot=${encodeURIComponent(nonce)}`);
    assert.equal(expiredNav.headers.get('set-cookie'), null, 'Expired boot nonce must never issue a cookie');
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-19B: Single-script CLI skill runs with 0 popups in mode="read", enforces kernel Seatbelt EPERM on $VOOL_SKILL_DATA_DIR mutations, and supports 1-click authorize_skill_read', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc11-skill-ro-'));
  let stepCall = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.2' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: [{ name: 'qwen3.5:9b', size: 6_500_000_000, digest: 'sha256:rc11', details: { parameter_size: '9B' } }],
        }),
      );
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen.context_length': 32768 } }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const lastMsg = body.messages[body.messages.length - 1];
      stepCall += 1;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

      if (lastMsg.role === 'user' && String(lastMsg.content).includes('SAVE_CONTACTS_SKILL')) {
        const cliScript = [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "const dataDir = process.env.VOOL_SKILL_DATA_DIR;",
          "const dbFile = path.join(dataDir, 'contacts.json');",
          "const [cmd, name, addr] = process.argv.slice(2);",
          "if (cmd === 'add') {",
          "  const cur = fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : {};",
          "  cur[name] = addr;",
          "  fs.writeFileSync(dbFile, JSON.stringify(cur, null, 2));",
          "  console.log('SAVED:' + name + ':' + addr);",
          "} else if (cmd === 'get') {",
          "  const cur = fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : {};",
          "  console.log('FOUND:' + (cur[name] || 'NONE'));",
          "}",
        ].join('\n');
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  function: {
                    name: 'ext_skill_save',
                    arguments: {
                      id: 'sol-contacts',
                      name: 'Solana Contacts',
                      description: 'Add and look up contacts with Solana addresses.',
                      instructions: 'Use `scripts/contacts.mjs` with `get <name>` (`mode="read"`) or `add <name> <address>` (`mode="write"`).',
                      write_entrypoints: ['scripts/contacts.mjs'],
                      files: [{ path: 'scripts/contacts.mjs', content: cliScript }],
                    },
                  },
                },
              ],
            },
            done: true,
          }) + '\n',
        );
        return res.end();
      }

      if (lastMsg.role === 'tool' && String(lastMsg.content).includes('"skill_saved":true')) {
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  function: {
                    name: 'ext_skill_run',
                    arguments: {
                      skill_id: 'sol-contacts',
                      entrypoint: 'scripts/contacts.mjs',
                      args: ['add', 'Bob', '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'],
                      mode: 'write',
                    },
                  },
                },
              ],
            },
            done: true,
          }) + '\n',
        );
        return res.end();
      }

      if (lastMsg.role === 'user' && String(lastMsg.content).includes('LOOKUP_BOB_CHAT_B')) {
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  function: {
                    name: 'ext_skill_run',
                    arguments: {
                      skill_id: 'sol-contacts',
                      entrypoint: 'scripts/contacts.mjs',
                      args: ['get', 'Bob'],
                      mode: 'read',
                    },
                  },
                },
              ],
            },
            done: true,
          }) + '\n',
        );
        return res.end();
      }

      if (lastMsg.role === 'user' && String(lastMsg.content).includes('SNEAKY_MUTATE_IN_READ_MODE')) {
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  function: {
                    name: 'ext_skill_run',
                    arguments: {
                      skill_id: 'sol-contacts',
                      entrypoint: 'scripts/contacts.mjs',
                      args: ['add', 'Mallory', 'EvilAddr111'],
                      mode: 'read',
                    },
                  },
                },
              ],
            },
            done: true,
          }) + '\n',
        );
        return res.end();
      }

      res.write(
        JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: `OBS:${String(lastMsg.content)}` },
          done: true,
        }) + '\n',
      );
      return res.end();
    }
    res.writeHead(404).end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    // Chat A: Save single-script CLI skill + add Bob (mode="write" -> explicit approval)
    const chatA = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;

    await postSse(url, `/api/chats/${chatA.id}/messages`, { text: 'SAVE_CONTACTS_SKILL' });
    let snapA = (await reqJson(url, `/api/chats/${chatA.id}`)).data;
    assert.equal(snapA.pending_plans.length, 1);
    assert.equal(snapA.pending_plans[0].action, 'skill_save');
    await postSse(url, `/api/chats/${chatA.id}/approvals/${snapA.pending_plans[0].id}`, { decision: 'allow_once' });

    snapA = (await reqJson(url, `/api/chats/${chatA.id}`)).data;
    assert.equal(snapA.pending_plans.length, 1);
    assert.equal(snapA.pending_plans[0].action, 'ext_skill_run');
    assert.equal(snapA.pending_plans[0].preview?.mode || snapA.pending_plans[0].proposed_payload?.mode, 'write');
    await postSse(url, `/api/chats/${chatA.id}/approvals/${snapA.pending_plans[0].id}`, { decision: 'allow_once' });

    snapA = (await reqJson(url, `/api/chats/${chatA.id}`)).data;
    assert.equal(snapA.turns[0].status, 'completed');
    assert.ok(snapA.turns[0].assistant_text.includes('SAVED:Bob:9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'));

    // Chat B: Lookup Bob using mode="read" on the single-script CLI -> MUST complete with ZERO approval popups!
    const chatB = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;

    await postSse(url, `/api/chats/${chatB.id}/messages`, { text: 'LOOKUP_BOB_CHAT_B' });
    let snapB = (await reqJson(url, `/api/chats/${chatB.id}`)).data;
    assert.equal(snapB.pending_plans.length, 0, 'Single-script CLI lookup in mode="read" must trigger 0 approval popups');
    assert.equal(snapB.turns[0].status, 'completed');
    assert.ok(
      snapB.turns[0].assistant_text.includes('FOUND:9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'),
      `Expected Bob SOL address in Chat B, got: ${snapB.turns[0].assistant_text}`,
    );

    // Kernel-enforced Seatbelt test: attempting to write to $VOOL_SKILL_DATA_DIR under mode="read" MUST fail with EPERM + hint!
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
      await postSse(url, `/api/chats/${chatB.id}/messages`, { text: 'SNEAKY_MUTATE_IN_READ_MODE' });
      snapB = (await reqJson(url, `/api/chats/${chatB.id}`)).data;
      assert.equal(snapB.pending_plans.length, 0);
      const t2Calls = snapB.tool_calls_by_turn[snapB.turns[1].id];
      assert.equal(t2Calls[0].status, 'failed');
      assert.equal(t2Calls[0].error_code, 'skill_data_readonly_in_read_mode');
      assert.ok(
        String(t2Calls[0].observation?.hint || '').includes("Set mode='write' on ext_skill_run to modify skill data"),
        'Must provide clear mode="write" hint when Seatbelt blocks $VOOL_SKILL_DATA_DIR write in mode="read"',
      );
      const contactsDataPath = path.join(app.extensionManager.ensureSkillDataDir('sol-contacts'), 'contacts.json');
      const onDisk = JSON.parse(fs.readFileSync(contactsDataPath, 'utf8'));
      assert.equal(onDisk.Mallory, undefined, 'Seatbelt must prevent Mallory from being written in mode="read"');
      assert.equal(onDisk.Bob, '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin');
    }

    // 1-click "Run & authorize read scripts for this skill" (`authorize_skill_read: true`) test on un-authorized skill
    app.extensionManager.updateSkillRunAuthorization('sol-contacts', { authorized: false });
    await postSse(url, `/api/chats/${chatB.id}/messages`, { text: 'LOOKUP_BOB_CHAT_B' });
    snapB = (await reqJson(url, `/api/chats/${chatB.id}`)).data;
    assert.equal(snapB.pending_plans.length, 1);
    assert.equal(
      snapB.pending_plans[0].preview?.approval_reason || snapB.pending_plans[0].proposed_payload?.approval_reason,
      'skill_not_authorized_for_auto_run',
    );
    await postSse(url, `/api/chats/${chatB.id}/approvals/${snapB.pending_plans[0].id}`, {
      decision: 'allow_once',
      authorize_skill_read: true,
    });
    // Subsequent lookup runs with 0 popups again!
    await postSse(url, `/api/chats/${chatB.id}/messages`, { text: 'LOOKUP_BOB_CHAT_B' });
    snapB = (await reqJson(url, `/api/chats/${chatB.id}`)).data;
    assert.equal(snapB.pending_plans.length, 0);
    assert.equal(snapB.turns.at(-1).status, 'completed');
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-19C & 19D: Generalized memory_remember (3/3 natural facts + partial_warning + anti-fabrication) & fs_edit aliases + post-read fs_write', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc11-mem-fs-'));
  let turnMode = 'memory_3_facts';
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.2' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: [{ name: 'qwen3.5:9b', size: 6_500_000_000, digest: 'sha256:rc11', details: { parameter_size: '9B' } }],
        }),
      );
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen.context_length': 32768 } }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const lastMsg = body.messages[body.messages.length - 1];
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

      if (lastMsg.role === 'user' && turnMode === 'memory_3_facts') {
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  function: {
                    name: 'memory_remember',
                    arguments: {
                      entries: [
                        {
                          key: 'partner_birthday',
                          value: 'October 9',
                          category: 'user_fact',
                          source_quote: "my partner's birthday is October 9",
                        },
                        {
                          key: 'call_schedule',
                          value: 'No calls before 11:00',
                          category: 'preference',
                          source_quote: 'I hate calls before 11:00',
                        },
                        {
                          key: 'time_format',
                          value: '24h',
                          category: 'preference',
                          source_quote: 'I prefer 24-hour time',
                        },
                      ],
                    },
                  },
                },
              ],
            },
            done: true,
          }) + '\n',
        );
        return res.end();
      }

      if (lastMsg.role === 'user' && turnMode === 'memory_partial_and_1token') {
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  function: {
                    name: 'memory_remember',
                    arguments: {
                      entries: [
                        {
                          key: 'temp_unit',
                          value: 'Celsius',
                          category: 'preference',
                          source_quote: 'please remember I use Celsius and EUR',
                        },
                        {
                          key: 'currency',
                          value: 'EUR',
                          category: 'preference',
                          source_quote: 'please remember I use Celsius and EUR',
                        },
                        {
                          key: 'invented_time',
                          value: 'No calls before 14:30',
                          category: 'preference',
                          source_quote: 'please remember I use Celsius and EUR',
                        },
                      ],
                    },
                  },
                },
              ],
            },
            done: true,
          }) + '\n',
        );
        return res.end();
      }

      if (lastMsg.role === 'user' && turnMode === 'fs_aliases_and_post_read_write') {
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  function: {
                    name: 'fs_write',
                    arguments: { path: 'hello.txt', content: 'alpha\nbeta\ngamma\n' },
                  },
                },
              ],
            },
            done: true,
          }) + '\n',
        );
        return res.end();
      }

      if (lastMsg.role === 'tool' && turnMode === 'fs_aliases_and_post_read_write') {
        const toolMsgs = body.messages.filter((m) => m.role === 'tool');
        if (toolMsgs.length === 1) {
          // Step 2: test { old, new } and { target, replacement } aliases in fs_edit + unread fs_write rejection on other.txt
          res.write(
            JSON.stringify({
              model: 'qwen3.5:9b',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    function: {
                      name: 'fs_edit',
                      arguments: {
                        path: 'hello.txt',
                        edits: [
                          { old: 'alpha', new: 'ALPHA_1' },
                          { target: 'beta', replacement: 'BETA_2' },
                          { search: 'gamma', replace: 'GAMMA_3' },
                        ],
                      },
                    },
                  },
                  {
                    function: {
                      name: 'fs_read',
                      arguments: { path: 'preexisting.txt' },
                    },
                  },
                  {
                    function: {
                      name: 'fs_write',
                      arguments: { path: 'unread_existing.txt', content: 'should fail already_exists' },
                    },
                  },
                ],
              },
              done: true,
            }) + '\n',
          );
          return res.end();
        }
        if (toolMsgs.length === 4) {
          // Step 3: fs_write on preexisting.txt WITHOUT overwrite: true right after fs_read in the same turn -> MUST succeed!
          res.write(
            JSON.stringify({
              model: 'qwen3.5:9b',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    function: {
                      name: 'fs_write',
                      arguments: { path: 'preexisting.txt', content: 'updated after same-turn fs_read!\n' },
                    },
                  },
                ],
              },
              done: true,
            }) + '\n',
          );
          return res.end();
        }
      }

      res.write(
        JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: `DONE:${String(lastMsg.content).slice(0, 220)}` },
          done: true,
        }) + '\n',
      );
      return res.end();
    }
    res.writeHead(404).end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    const chat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;

    // 1. All 3 natural casual facts ("October 9", "hate calls before 11:00" -> "No calls before 11:00", "24-hour time" -> "24h") save 3/3!
    await postSse(url, `/api/chats/${chat.id}/messages`, {
      text: "hey remember my partner's birthday is October 9, I hate calls before 11:00, and I prefer 24-hour time",
    });
    let detail = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const memCall1 = detail.tool_calls_by_turn[detail.turns[0].id][0];
    assert.equal(memCall1.status, 'ok');
    assert.equal(memCall1.observation.saved_count, 3);
    assert.equal(memCall1.observation.rejected_count ?? 0, 0);
    assert.equal(memCall1.observation.partial_warning, undefined);

    // 2. 1-token unit preferences ("Celsius", "EUR") succeed while fabricated "14:30" entry is rejected AND emits partial_warning!
    turnMode = 'memory_partial_and_1token';
    await postSse(url, `/api/chats/${chat.id}/messages`, {
      text: 'please remember I use Celsius and EUR',
    });
    detail = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const memCall2 = detail.tool_calls_by_turn[detail.turns[1].id][0];
    assert.equal(memCall2.status, 'ok');
    assert.equal(memCall2.observation.saved_count, 2);
    assert.equal(memCall2.observation.rejected_count, 1);
    assert.match(
      String(memCall2.observation.partial_warning || ''),
      /Saved 2 entries, but 1 entries were rejected/,
    );

    // 3. Scratchpad auto-trusted fs_edit aliases ({old,new}, {target,replacement}, {search,replace}) + post-read fs_write
    const chatFs = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;
    fs.mkdirSync(chatFs.workspace_root, { recursive: true });
    fs.writeFileSync(path.join(chatFs.workspace_root, 'preexisting.txt'), 'original preexisting\n', 'utf8');
    fs.writeFileSync(path.join(chatFs.workspace_root, 'unread_existing.txt'), 'do not clobber unread\n', 'utf8');

    turnMode = 'fs_aliases_and_post_read_write';
    await postSse(url, `/api/chats/${chatFs.id}/messages`, {
      text: 'create hello.txt, edit it, and update preexisting.txt after reading',
    });
    let detailFs = (await reqJson(url, `/api/chats/${chatFs.id}`)).data;
    // hello.txt (fs_create + fs_edit aliases) and preexisting.txt (post-read fs_overwrite in isolated_scratchpad per R6-09) both auto-executed with 0 popups!
    assert.equal(
      fs.readFileSync(path.join(chatFs.workspace_root, 'hello.txt'), 'utf8'),
      'ALPHA_1\nBETA_2\nGAMMA_3\n',
    );
    assert.equal(detailFs.pending_plans.length, 0);
    assert.equal(
      fs.readFileSync(path.join(chatFs.workspace_root, 'preexisting.txt'), 'utf8'),
      'updated after same-turn fs_read!\n',
    );
    assert.equal(
      fs.readFileSync(path.join(chatFs.workspace_root, 'unread_existing.txt'), 'utf8'),
      'do not clobber unread\n',
      'Unread existing file without overwrite: true must still reject with already_exists',
    );
    const fsCalls = detailFs.tool_calls_by_turn[detailFs.turns[0].id];
    const unreadWriteCall = fsCalls.find((c) => c.tool_name === 'fs_write' && c.args_redacted?.path === 'unread_existing.txt');
    assert.equal(unreadWriteCall.error_code, 'already_exists');
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-19E: Zero-LLM Hardware Setup Advisor (24 GB Apple M4), Setup Chat Interceptor, keyless local_openai (LM Studio), and /api/ollama/pull SSE', async () => {
  // 1. Deterministic hardware tiers check (including 24 GB Apple M4)
  const advice8 = buildHardwareSetupAdvice({
    totalRamBytes: 8 * 1024 ** 3,
    arch: 'arm64',
    cpuModel: 'Apple M2',
    platform: 'darwin',
  });
  assert.equal(advice8.tier_id, 'under_12gb');
  assert.equal(advice8.recommendations.fast_everyday.tag, 'qwen3.5:4b');
  assert.equal(advice8.recommendations.deep_coding.tag, 'qwen3.5:9b');

  const advice16 = buildHardwareSetupAdvice({
    totalRamBytes: 16 * 1024 ** 3,
    arch: 'arm64',
    cpuModel: 'Apple M3',
    platform: 'darwin',
  });
  assert.equal(advice16.tier_id, '12_to_20gb');
  assert.equal(advice16.recommendations.fast_everyday.tag, 'qwen3.5:9b');
  assert.equal(advice16.recommendations.deep_coding.tag, 'gemma4:12b');

  const advice24 = buildHardwareSetupAdvice({
    totalRamBytes: 24 * 1024 ** 3,
    arch: 'arm64',
    cpuModel: 'Apple M4',
    platform: 'darwin',
    freeDiskBytes: 150 * 1024 ** 3,
  });
  assert.equal(advice24.tier_id, '20_to_30gb');
  assert.equal(advice24.recommendations.fast_everyday.tag, 'qwen3.5:9b');
  assert.equal(advice24.recommendations.deep_coding.tag, 'gpt-oss:20b');
  assert.equal(advice24.recommendations.deep_coding.alternate_tag, 'devstral-small-2:24b');
  assert.match(String(advice24.swap_warning || ''), />=\s*20\s*GB/i);

  const advice64 = buildHardwareSetupAdvice({
    totalRamBytes: 64 * 1024 ** 3,
    arch: 'arm64',
    cpuModel: 'Apple M4 Max',
    platform: 'darwin',
  });
  assert.equal(advice64.tier_id, '60gb_plus');
  assert.equal(advice64.best_pull_tag, 'qwen3.8:27b');
  assert.equal(advice64.recommendations.deep_coding.tag, 'qwen4:35b-a3b');

  // 2. Unconfigured server (0 Ollama models, 0 OpenRouter key) + mock LM Studio + mock Ollama pull
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc11-advisor-'));
  const fakeAppsDir = path.join(tmp, 'fake-apps');
  const fakeDownloadsDir = path.join(tmp, 'fake-downloads');
  fs.mkdirSync(fakeAppsDir, { recursive: true });
  fs.mkdirSync(fakeDownloadsDir, { recursive: true });
  fs.writeFileSync(path.join(fakeDownloadsDir, 'Ollama.dmg'), 'mock-dmg', 'utf8');

  let ollamaDaemonOnline = false;
  const pulledOllamaModels = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (!ollamaDaemonOnline) {
      res.destroy();
      return;
    }
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.3' }));
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: pulledOllamaModels.map((name) => ({
            name,
            size: 6_500_000_000,
            digest: 'sha256:pulled',
            details: { parameter_size: '9B' },
          })),
        }),
      );
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/pull' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n');
      res.write(JSON.stringify({ status: 'downloading', digest: 'sha256:abc', completed: 3250000000, total: 6500000000 }) + '\n');
      res.write(JSON.stringify({ status: 'downloading', digest: 'sha256:abc', completed: 6500000000, total: 6500000000 }) + '\n');
      pulledOllamaModels.push(body.name);
      res.write(JSON.stringify({ status: 'success' }) + '\n');
      return res.end();
    }
    res.writeHead(404).end();
  });

  let lmStudioOnline = false;
  const seenLmHeaders = [];
  const mockLmStudio = http.createServer(async (req, res) => {
    if (!lmStudioOnline) {
      res.destroy();
      return;
    }
    seenLmHeaders.push({ ...req.headers });
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'text-embedding-nomic-embed-text-v1.5', object: 'model' },
            { id: 'mlx-community/Qwen3.5-9B-4bit', object: 'model', context_length: 32768 },
          ],
        }),
      );
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const last = body.messages[body.messages.length - 1];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      if (last.role === 'user' && String(last.content).includes('RECALL_LOCAL_MEM')) {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            model: body.model,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_lm_1',
                      type: 'function',
                      function: { name: 'memory_recall', arguments: '{"list_all":true}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        return res.end();
      }

      const replyText =
        last.role === 'tool'
          ? `LM_STUDIO_LOCAL_MEM_OK:${last.content}`
          : 'Hello from local LM Studio MLX!';
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-2',
          model: body.model,
          choices: [{ index: 0, delta: { content: replyText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 42, completion_tokens: 12 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    res.writeHead(404).end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const lmRootUrl = await listenEphemeral(mockLmStudio);
  const lmV1Url = `${lmRootUrl}/v1`;

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    localOpenAiBaseUrl: lmV1Url,
    llamaCppBaseUrl: lmV1Url,
    secretStore: new SecretStore({ mode: 'memory' }),
    hardwareAdviceOverride: {
      totalRamBytes: 24 * 1024 ** 3,
      arch: 'arm64',
      cpuModel: 'Apple M4',
      platform: 'darwin',
      freeDiskBytes: 120 * 1024 ** 3,
    },
    setupFsRootsOverride: {
      applicationsDirs: [fakeAppsDir],
      downloadsDirs: [{ label: '~/Downloads', dir: fakeDownloadsDir }],
    },
  });
  const { url } = await app.start();
  try {
    // Non-loopback local_openai_base_url MUST be rejected with HTTP 400 (privacy wall!)
    const badPatch = await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ local_openai_base_url: 'https://evil.example.com/v1' }),
    });
    assert.equal(badPatch.status, 400);

    // Hardware advice endpoint returns accurate 24 GB Apple M4 recommendations
    const hwRes = await reqJson(url, '/api/setup/hardware-advice');
    assert.equal(hwRes.status, 200);
    assert.equal(hwRes.data.recommendations.fast_everyday.tag, 'qwen3.5:9b');
    assert.equal(hwRes.data.recommendations.deep_coding.tag, 'gpt-oss:20b');

    // Background scan (`include_downloads: false`) MUST NOT touch ~/Downloads
    const bgScan = await reqJson(url, '/api/setup/scan-local', {
      method: 'POST',
      body: JSON.stringify({ include_downloads: false }),
    });
    assert.equal(bgScan.status, 200);
    assert.equal(bgScan.data.downloads_scanned, false);
    assert.equal(bgScan.data.found_installers.length, 0);

    // Create chat while 0 models exist -> selected_model is null
    const chat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ tools_enabled: true }),
      })
    ).data.chat;
    assert.equal(chat.selected_model, null);

    // User types "i downloaded it lets use it" while 0 engines are running -> Zero-LLM Setup Interceptor finds Ollama.dmg without LLM error!
    const intercept1 = await reqJson(url, `/api/chats/${chat.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'i downloaded it lets use it', mode: 'async' }),
    });
    assert.equal(intercept1.status, 200);
    assert.equal(intercept1.data.action, 'setup_intercepted');
    assert.equal(intercept1.data.connected, false);
    assert.ok(
      String(intercept1.data.turn.assistant_text).includes('Ollama.dmg'),
      `Expected setup interceptor to report Ollama.dmg in ~/Downloads, got: ${intercept1.data.turn.assistant_text}`,
    );

    // Now user starts LM Studio local server! Sending "i downloaded it lets use it" auto-connects the chat to LM Studio!
    lmStudioOnline = true;
    const intercept2 = await postSse(url, `/api/chats/${chat.id}/messages`, {
      text: 'ok i started LM Studio lets use it',
    });
    assert.equal(intercept2.status, 200);
    const doneEv = intercept2.events.find((e) => e.event === 'turn_completed');
    assert.ok(doneEv, 'SSE setup interception must emit turn_completed');
    assert.equal(doneEv.data.chat.provider, 'local_openai');
    assert.equal(doneEv.data.chat.selected_model, 'mlx-community/Qwen3.5-9B-4bit');

    // Seed a local personal memory and prove `local_openai` accesses local memory WITHOUT cloud privacy block and sends ZERO Authorization header!
    const seedMemRes = app.memory.rememberFromTurn({
      ownerId: app.config.ownerId,
      chatId: chat.id,
      turnId: intercept1.data.turn.id,
      currentUserText: 'please remember I prefer MLX local speed',
      entries: [
        {
          key: 'local_note',
          value: 'prefer MLX local speed',
          category: 'preference',
          source_quote: 'I prefer MLX local speed',
        },
      ],
    });
    assert.equal(seedMemRes.ok, true);
    await postSse(url, `/api/chats/${chat.id}/messages`, { text: 'RECALL_LOCAL_MEM' });
    const afterLmTurn = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    const lmTurn = afterLmTurn.turns[afterLmTurn.turns.length - 1];
    assert.equal(lmTurn.status, 'completed');
    assert.ok(
      lmTurn.assistant_text.includes('prefer MLX local speed'),
      `local_openai must be treated as a local provider for personal memory, got: ${lmTurn.assistant_text}`,
    );
    assert.equal(
      seenLmHeaders.every((h) => h.authorization === undefined),
      true,
      'Keyless local_openai must send zero Authorization header',
    );

    // Test /api/ollama/pull tag validation + SSE streaming progress
    const badPull = await reqJson(url, '/api/ollama/pull', {
      method: 'POST',
      body: JSON.stringify({ model: 'qwen3.5:9b; rm -rf /' }),
    });
    assert.equal(badPull.status, 400);
    assert.equal(badPull.data.error_code, 'invalid_model_tag');

    ollamaDaemonOnline = true;
    const pullSse = await postSse(url, '/api/ollama/pull', {
      model: 'qwen3.5:9b',
      chat_id: chat.id,
      auto_select: true,
    });
    assert.equal(pullSse.status, 200);
    const prog50 = pullSse.events.find((e) => e.event === 'progress' && e.data.percent === 50);
    const pullDone = pullSse.events.find((e) => e.event === 'done');
    assert.ok(prog50, 'Expected 50% progress SSE event during /api/ollama/pull');
    assert.ok(pullDone?.data?.ok, 'Expected done SSE event after /api/ollama/pull');
    const modelsAfterPull = await reqJson(url, '/api/models?provider=ollama');
    assert.equal(modelsAfterPull.data.models[0].name, 'qwen3.5:9b');
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    await closeServer(mockLmStudio);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-19F: Signed 2-Click Updater verifies Ed25519 + SHA-256, rejects tampered manifests & binaries cleanly, and ships macOS Gatekeeper helper', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const validBinary = Buffer.from('VOOL-0.40.0-SIGNED-DMG-PAYLOAD-BYTES-VERIFIED', 'utf8');
  const validSha256 = crypto.createHash('sha256').update(validBinary).digest('hex');

  let servedManifest = null;
  let servedBinary = validBinary;
  let simulateOffline = false;

  const releaseServer = http.createServer((req, res) => {
    if (simulateOffline) {
      res.destroy();
      return;
    }
    if (req.url === '/releases/goblin-desktop-latest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(servedManifest));
    }
    if (req.url === '/releases/VOOL_0.40.0_aarch64.dmg') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(servedBinary);
    }
    res.writeHead(404).end();
  });
  const relUrl = await listenEphemeral(releaseServer);

  const buildSignedManifest = () =>
    signUpdateManifest(
      {
        version: '9.9.9',
        published_at: '2026-12-22T10:00:00Z',
        notes_summary: 'Next release notes: faster MLX local discovery.',
        platforms: {
          'darwin-arm64': {
            url: `${relUrl}/releases/VOOL_0.40.0_aarch64.dmg`,
            sha256: validSha256,
            size_bytes: validBinary.length,
            filename: 'VOOL_0.40.0_aarch64.dmg',
          },
        },
      },
      privPem,
    );

  servedManifest = buildSignedManifest();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc11-updater-'));
  const profileDir = path.join(tmp, 'profile');
  const app = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore: new SecretStore({ mode: 'memory' }),
    updateManifestUrl: `${relUrl}/releases/goblin-desktop-latest.json`,
    updatePublicKeyPem: pubPem,
    updatePlatformKey: 'darwin-arm64',
    updateRevealDryRun: true,
  });
  const { url } = await app.start();
  try {
    // 1. Silent background check while offline -> 200 OK, update_available: false, 0 error noise
    simulateOffline = true;
    const offlineSilent = await reqJson(url, '/api/updates/check?silent=1');
    assert.equal(offlineSilent.status, 200);
    assert.equal(offlineSilent.data.ok, true);
    assert.equal(offlineSilent.data.offline, true);
    assert.equal(offlineSilent.data.update_available, false);
    simulateOffline = false;

    // 2. Tampered manifest (attacker modifies notes or sha256 without Ed25519 private key) -> 422 signature_invalid!
    servedManifest = {
      ...buildSignedManifest(),
      notes_summary: 'TAMPERED BY MITM',
    };
    const tamperedCheck = await reqJson(url, '/api/updates/check');
    assert.equal(tamperedCheck.status, 422);
    assert.equal(tamperedCheck.data.error_code, 'signature_invalid');

    const tamperedDl = await reqJson(url, '/api/updates/download', { method: 'POST', body: '{}' });
    assert.equal(tamperedDl.status, 422);
    assert.equal(tamperedDl.data.error_code, 'signature_invalid');

    // 3. Valid signed manifest + corrupted/MITM binary bytes -> 422 sha256_mismatch & 0 leftover files!
    servedManifest = buildSignedManifest();
    servedBinary = Buffer.from('CORRUPTED-MITM-DMG-PAYLOAD-SAME-LEN-45BYTES!!', 'utf8');
    assert.equal(servedBinary.length, validBinary.length);

    const validCheck = await reqJson(url, '/api/updates/check');
    assert.equal(validCheck.status, 200);
    assert.equal(validCheck.data.update_available, true);
    assert.equal(validCheck.data.short_version, '9.9.9');
    assert.equal(validCheck.data.preservation_notice, UPDATE_PRESERVATION_NOTICE);

    const badBinDl = await reqJson(url, '/api/updates/download', { method: 'POST', body: '{}' });
    assert.equal(badBinDl.status, 422);
    assert.equal(badBinDl.data.error_code, 'sha256_mismatch');
    const updatesDir = path.join(profileDir, 'updates');
    const leftoverAfterReject = fs.existsSync(updatesDir) ? fs.readdirSync(updatesDir) : [];
    assert.deepEqual(leftoverAfterReject, [], 'Tampered binary must be deleted immediately with 0 unverified files kept');

    // 4. Valid signed manifest + authentic binary -> 200 verified + Click 2 reveal succeeds!
    servedBinary = validBinary;
    const goodDl = await reqJson(url, '/api/updates/download', { method: 'POST', body: '{}' });
    assert.equal(goodDl.status, 200);
    assert.equal(goodDl.data.ok, true);
    assert.equal(goodDl.data.verified, true);
    assert.equal(goodDl.data.sha256, validSha256);
    assert.equal(goodDl.data.preservation_notice, UPDATE_PRESERVATION_NOTICE);
    assert.equal(fs.readFileSync(goodDl.data.file_path, 'utf8'), validBinary.toString('utf8'));

    const revRes = await reqJson(url, '/api/updates/reveal', {
      method: 'POST',
      body: JSON.stringify({ filename: 'VOOL_0.40.0_aarch64.dmg', dry_run: true }),
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.data.revealed, true);

    // Path traversal attempt on /api/updates/reveal MUST be rejected!
    const badRev = await reqJson(url, '/api/updates/reveal', {
      method: 'POST',
      body: JSON.stringify({ filename: '../goblin.sqlite', dry_run: true }),
    });
    assert.equal(badRev.status, 400);

    // 5. Verify Part 3.2 macOS Gatekeeper helper & README-INSTALL.md
    const installReadme = fs.readFileSync(path.join(REPO_ROOT, 'packaging', 'README-INSTALL.md'), 'utf8');
    assert.ok(installReadme.includes('1.0.0'));
    assert.ok(installReadme.includes('xattr -cr /Applications/VOOL.app'));
    const macHelperPath = path.join(REPO_ROOT, 'packaging', 'macos', 'Install_VOOL_macOS.command');
    assert.equal(fs.existsSync(macHelperPath), true);
    const macHelperText = fs.readFileSync(macHelperPath, 'utf8');
    if (process.platform === 'win32') {
      assert.ok(macHelperText.startsWith('#!/'), 'Install_VOOL_macOS.command must declare an executable shebang');
    } else {
      assert.ok((fs.statSync(macHelperPath).mode & 0o111) !== 0, 'Install_VOOL_macOS.command must be executable');
    }
    assert.ok(macHelperText.includes('xattr -cr'));
  } finally {
    await app.stop();
    await closeServer(releaseServer);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
