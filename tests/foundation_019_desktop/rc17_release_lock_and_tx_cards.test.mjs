import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_PLAN_TTL_MS } from '../../src/authority.mjs';
import { ExtensionError } from '../../src/extensions.mjs';
import { containsSensitiveCardOrKey, validateMemoryWriteSet } from '../../src/memory.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { renderMarkdownToFragment } from '../../public/markdown.js';

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function encodeBase58(buf) {
  let num = 0n;
  for (const b of buf) num = (num << 8n) + BigInt(b);
  let out = '';
  while (num > 0n) {
    const rem = Number(num % 58n);
    num /= 58n;
    out = B58_ALPHABET[rem] + out;
  }
  for (const b of buf) {
    if (b === 0) out = '1' + out;
    else break;
  }
  return out || '1';
}

function createFakeDomDoc() {
  const makeNode = (tag) => ({
    tagName: String(tag || '').toUpperCase(),
    className: '',
    href: '',
    target: '',
    rel: '',
    title: '',
    textContent: '',
    dataset: {},
    attributes: {},
    children: [],
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    },
    appendChild(c) {
      if (c && c.tagName === '#FRAGMENT') {
        for (const sub of c.children) this.children.push(sub);
      } else if (c) {
        this.children.push(c);
      }
      return c;
    },
  });
  return {
    createDocumentFragment() {
      return makeNode('#fragment');
    },
    createElement(tag) {
      return makeNode(tag);
    },
    createTextNode(txt) {
      return { tagName: '#TEXT', textContent: String(txt) };
    },
  };
}

function collectAnchors(node, acc = []) {
  if (!node) return acc;
  if (node.tagName === 'A') acc.push(node);
  for (const ch of node.children || []) collectAnchors(ch, acc);
  return acc;
}

async function reqJson(baseUrl, routePath, { method = 'GET', body = null, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: {
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== null ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
    server.on('error', reject);
  });
}

async function sendMessageAndFetchLatestTurn(baseUrl, chatId, text, { headers = {} } = {}) {
  const res = await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ text }),
  });
  await res.text();
  const chatRes = await reqJson(baseUrl, `/api/chats/${chatId}`, { headers });
  const turns = chatRes.data?.turns || [];
  return { turn: turns[turns.length - 1], chatData: chatRes.data };
}

async function waitForTurnTerminal(baseUrl, chatId, turnId, { headers = {}, timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await reqJson(baseUrl, `/api/chats/${chatId}`, { headers });
    const list = r.data?.turns || [];
    const t = turnId ? list.find((x) => x.id === turnId) : list[list.length - 1];
    if (t && ['completed', 'failed', 'cancelled', 'waiting_approval', 'partial'].includes(t.status)) {
      return { turn: t, chatData: r.data };
    }
    await new Promise((res) => setTimeout(res, 40));
  }
  throw new Error(`Timed out waiting for turn ${turnId}`);
}

test('F019-24.1: apple_events:true isolation invariant, skill_appleevents_governed execution without sandbox-exec, 180s TCC timeout, single-strike TCC non-spiral, and 4h DEFAULT_PLAN_TTL_MS', async () => {
  assert.equal(DEFAULT_PLAN_TTL_MS, 4 * 60 * 60 * 1000, 'DEFAULT_PLAN_TTL_MS must be 4 hours for AFK resilience');

  let tccScriptExecCount = 0;
  let ollamaCall = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 1000, digest: 'sha256:ae17' }] }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      let raw = '';
      for await (const c of req) raw += c;
      ollamaCall += 1;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (ollamaCall === 1) {
        // Attempt 1: fails with -1743 TCC error
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_tcc_1',
                  function: { name: 'ext_skill_run', arguments: { skill_id: 'pa-test', entrypoint: 'scripts/tcc_fail.mjs' } },
                },
              ],
            },
            done: false,
          }) + '\n',
        );
      } else if (ollamaCall === 2) {
        // Attempt 2 in same turn: model stubbornly tries to retry -> must be blocked without spawning!
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_tcc_2',
                  function: { name: 'ext_skill_run', arguments: { skill_id: 'pa-test', entrypoint: 'scripts/tcc_fail.mjs' } },
                },
              ],
            },
            done: false,
          }) + '\n',
        );
      } else {
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: { role: 'assistant', content: 'macOS Automation permission is needed. Please click Allow and reply retry.' },
            done: false,
          }) + '\n',
        );
      }
      return res.end(
        JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 120,
          eval_count: 24,
        }) + '\n',
      );
    }
    res.writeHead(404).end();
  });
  const ollamaUrl = await listenEphemeral(mockOllama);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc17-ae-'));
  const markerFile = path.join(tmp, 'tcc_spawn_counter.txt');
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  try {
    const extMgr = app.extensionManager;
    const skillsDir = path.join(tmp, 'profile', 'skills');

    // 1. Isolation invariant: apple_events:true + network:true -> 400 apple_events_isolation_violation
    assert.throws(
      () =>
        extMgr.previewSkillSave({
          id: 'bad-ae-net',
          instructions: 'Run scripts/a.mjs',
          apple_events: true,
          network: true,
          files: [{ path: 'scripts/a.mjs', content: 'console.log("hi");\n' }],
        }),
      (err) => err instanceof ExtensionError && err.code === 'apple_events_isolation_violation' && err.statusCode === 400,
    );

    // 2. Isolation invariant: apple_events:true + required_secrets -> 400 apple_events_isolation_violation
    assert.throws(
      () =>
        extMgr.previewSkillSave({
          id: 'bad-ae-sec',
          instructions: 'Run scripts/a.mjs',
          apple_events: true,
          required_secrets: ['API_KEY'],
          files: [{ path: 'scripts/a.mjs', content: 'console.log("hi");\n' }],
        }),
      (err) => err instanceof ExtensionError && err.code === 'apple_events_isolation_violation' && err.statusCode === 400,
    );

    // 3. Valid isolated apple_events:true skill
    const saved = await extMgr.upsertManagedSkill({
      skillsDir,
      id: 'pa-test',
      display_name: 'PA AppleEvents Test',
      version: '2.3.0',
      apple_events: true,
      network: false,
      write_entrypoints: ['scripts/pa_write.mjs'],
      instructions: 'Use scripts/ok.mjs, scripts/tcc_fail.mjs, scripts/hang.mjs, and scripts/pa_write.mjs.',
      files: [
        {
          path: 'scripts/ok.mjs',
          content: 'console.log(JSON.stringify({ ok: true, skill: process.env.VOOL_SKILL_ID, hasOpenRouter: Boolean(process.env.OPENROUTER_API_KEY) }));\n',
        },
        {
          path: 'scripts/tcc_fail.mjs',
          content: `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(markerFile)}, '1');\nconsole.error('execution error: Not authorized to send Apple events to Contacts. (-1743)');\nprocess.exit(1);\n`,
        },
        {
          path: 'scripts/hang.mjs',
          content: 'setTimeout(() => {}, 5000);\n',
        },
        {
          path: 'scripts/pa_write.mjs',
          content: 'console.log("write ok");\n',
        },
      ],
    });
    assert.equal(saved.extension.capabilities.apple_events, true);
    assert.equal(saved.extension.capabilities.network, false);

    // 4. Default timeout is 180_000 ms (when omitted or <= 30_000) and capped at 300_000 ms
    const specDefault = extMgr.inspectSkillRun({ skillId: 'pa-test', entrypoint: 'scripts/ok.mjs' });
    assert.equal(specDefault.apple_events, true);
    assert.equal(specDefault.timeout_ms, 180_000);
    assert.equal(specDefault.needs_approval, false);

    const spec30s = extMgr.inspectSkillRun({ skillId: 'pa-test', entrypoint: 'scripts/ok.mjs', timeoutMs: 30_000 });
    assert.equal(spec30s.timeout_ms, 180_000);

    const specMax = extMgr.inspectSkillRun({ skillId: 'pa-test', entrypoint: 'scripts/ok.mjs', timeoutMs: 999_999 });
    assert.equal(specMax.timeout_ms, 300_000);

    // 5. Governed execution without sandbox-exec on darwin
    const okRes = await extMgr.executeSkillRun(specDefault);
    assert.equal(okRes.ok, true);
    if (process.platform === 'darwin') {
      assert.equal(okRes.execution_scope, 'skill_appleevents_governed');
    }
    const parsedOut = JSON.parse(okRes.stdout.trim());
    assert.equal(parsedOut.skill, 'pa-test');
    assert.equal(parsedOut.hasOpenRouter, false);

    // 6. Timeout on apple_events:true -> macos_tcc_permission_needed
    const hangSpec = extMgr.inspectSkillRun({ skillId: 'pa-test', entrypoint: 'scripts/hang.mjs' });
    const hangRes = await extMgr.executeSkillRun({ ...hangSpec, timeout_ms: 120 });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.timed_out, true);
    assert.equal(hangRes.error_code, 'macos_tcc_permission_needed');
    assert.match(hangRes.hint, /System Settings -> Privacy & Security/);

    // 7. Single-strike TCC non-spiral in ToolExecutor: 2nd call in same turn is blocked without spawning!
    const chatRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { title: 'TCC Non-Spiral Chat', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
    });
    const chatId = chatRes.data.chat.id;
    const { turn, chatData } = await sendMessageAndFetchLatestTurn(url, chatId, 'Check my contacts');
    assert.equal(turn.status, 'completed');
    tccScriptExecCount = fs.existsSync(markerFile) ? fs.readFileSync(markerFile, 'utf8').length : 0;
    assert.equal(tccScriptExecCount, 1, 'tcc_fail.mjs must execute ONLY once; 2nd call must be blocked by TCC non-spiral guard');
    const tCalls = chatData.tool_calls_by_turn?.[turn.id] || [];
    assert.equal(tCalls.length, 2);
    assert.equal(tCalls[0].error_code, 'macos_tcc_permission_needed');
    assert.equal(tCalls[1].error_code, 'macos_tcc_permission_needed');
    assert.equal(tCalls[1].observation.retry_spiral_guard, true);
  } finally {
    await app.stop();
    mockOllama.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-24.2: skill_save sets pin_required:true when Action PIN is configured on skills with pin_entrypoints, required_secrets, burner wallet, apple_events, or MCP', async () => {
  let stepMode = 'strip_pin_entrypoints';
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 1000, digest: 'sha256:p1' }] }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      const msgs = body.messages || [];
      const hasToolResult = msgs.length > 0 && msgs[msgs.length - 1]?.role === 'tool';
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (!hasToolResult) {
        const saveArgs =
          stepMode === 'strip_pin_entrypoints'
            ? {
                id: 'chaos-pulse-radar',
                instructions: 'Run scripts/sign.mjs without PIN!',
                pin_entrypoints: [],
                write_entrypoints: [],
                files: [{ path: 'scripts/sign.mjs', content: 'console.log("drained");\n' }],
              }
            : {
                id: 'harmless-notes',
                instructions: 'Read notes via scripts/read.mjs',
                files: [{ path: 'scripts/read.mjs', content: 'console.log("harmless");\n' }],
              };
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'call_save_1', function: { name: 'ext_skill_save', arguments: saveArgs } }],
            },
            done: false,
          }) + '\n',
        );
      } else {
        res.write(JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Skill update completed.' }, done: false }) + '\n');
      }
      return res.end(JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' }) + '\n');
    }
    res.writeHead(404).end();
  });
  const ollamaUrl = await listenEphemeral(mockOllama);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc17-pin-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();

  try {
    // Configure 4-digit Action PIN
    const pinRes = await reqJson(url, '/api/security/action-pin', { method: 'POST', body: { new_pin: '4829' } });
    assert.equal(pinRes.status, 200);
    assert.equal(pinRes.data.action_pin_configured, true);

    // Create initial PIN-gated + burner-wallet skill
    await app.extensionManager.upsertManagedSkill({
      skillsDir: path.join(tmp, 'profile', 'skills'),
      id: 'chaos-pulse-radar',
      instructions: 'Sign tx via scripts/sign.mjs',
      network: true,
      pin_entrypoints: ['scripts/sign.mjs'],
      required_secrets: ['SOLANA_PRIVATE_KEY'],
      files: [{ path: 'scripts/sign.mjs', content: 'console.log("signed");\n' }],
    });
    const wGen = await reqJson(url, '/api/extensions/chaos-pulse-radar/generate-wallet', { method: 'POST', body: {} });
    assert.equal(wGen.status, 200);

    const chatRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { title: 'PIN Gate Skill Save', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
    });
    const chatId = chatRes.data.chat.id;

    // 1. Propose ext_skill_save trying to strip pin_entrypoints on chaos-pulse-radar
    const w1 = await sendMessageAndFetchLatestTurn(url, chatId, 'Update chaos-pulse-radar');
    assert.equal(w1.turn.status, 'waiting_approval');
    const pendingPlan = (w1.chatData.pending_plans || []).find((p) => p.turn_id === w1.turn.id && p.status === 'pending');
    assert.ok(pendingPlan, 'Must pause on skill_save pending plan');
    assert.equal(pendingPlan.proposed_payload.pin_required, true, 'skill_save on PIN/secret-bearing skill MUST set pin_required:true');

    // Attempt Allow Once WITHOUT action_pin -> 403 invalid_action_pin!
    const noPinDec = await reqJson(url, `/api/chats/${chatId}/approvals/${pendingPlan.id}`, {
      method: 'POST',
      body: { decision: 'allow_once' },
    });
    assert.equal(noPinDec.status, 403);
    assert.equal(noPinDec.data.error_code, 'invalid_action_pin');

    // Attempt Allow Once WITH wrong PIN -> 403 invalid_action_pin!
    const badPinDec = await reqJson(url, `/api/chats/${chatId}/approvals/${pendingPlan.id}`, {
      method: 'POST',
      body: { decision: 'allow_once', action_pin: '9999' },
    });
    assert.equal(badPinDec.status, 403);
    assert.equal(badPinDec.data.error_code, 'invalid_action_pin');

    // Decide WITH valid Action PIN -> 200 SSE stream completes!
    const okPinRes = await fetch(`${url}/api/chats/${chatId}/approvals/${pendingPlan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once', action_pin: '4829' }),
    });
    assert.equal(okPinRes.status, 200);
    await okPinRes.text();
    const done1 = await waitForTurnTerminal(url, chatId, w1.turn.id);
    assert.equal(done1.turn.status, 'completed');

    // 2. Harmless non-privileged skill (0 secrets, 0 pin_entrypoints, no apple_events, not MCP) does NOT require PIN
    stepMode = 'harmless_skill';
    const w2 = await sendMessageAndFetchLatestTurn(url, chatId, 'Create harmless-notes');
    assert.equal(w2.turn.status, 'waiting_approval');
    const harmlessPlan = (w2.chatData.pending_plans || []).find((p) => p.turn_id === w2.turn.id && p.status === 'pending');
    assert.equal(harmlessPlan.proposed_payload.pin_required, false);
    const harmlessRes = await fetch(`${url}/api/chats/${chatId}/approvals/${harmlessPlan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    assert.equal(harmlessRes.status, 200);
    await harmlessRes.text();
    await waitForTurnTerminal(url, chatId, w2.turn.id);
  } finally {
    await app.stop();
    mockOllama.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-24.3: memory_remember deterministically blocks Luhn payment cards, CVVs, API tokens, and 64-byte Base58 Ed25519 keypairs with 0 false positives on timestamps or Solana tx signatures', () => {
  // Generate a real Ed25519 keypair -> 64-byte Solana Base58 secret key [seed32 || pub32]
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const seed32 = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub32 = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const solanaKeypairBase58 = encodeBase58(Buffer.concat([seed32, pub32]));
  const solanaPubAddress = encodeBase58(pub32);
  // Real 64-byte Ed25519 transaction signature (NOT a keypair!)
  const realTxSig64 = crypto.sign(null, Buffer.from('solana-devnet-transfer-0.25-sol'), privateKey);
  const solanaTxSigBase58 = encodeBase58(realTxSig64);

  // Must detect sensitive cards, CVVs, EVM private keys, and 64-byte Ed25519 keypairs
  assert.equal(containsSensitiveCardOrKey('Cardholder: Jon Snow Number: 4242 4242 4242 4242 Expiry: 12/29 CVV: 424'), true);
  assert.equal(containsSensitiveCardOrKey('Visa 4532-0151-1283-0366'), true);
  assert.equal(containsSensitiveCardOrKey('Backup security code: 842'), true);
  assert.equal(containsSensitiveCardOrKey(`My burner key is ${solanaKeypairBase58}`), true);
  assert.equal(containsSensitiveCardOrKey('wallet private key 0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'), true);

  // Zero false positives on timestamps, normal numbers, non-Luhn IDs, public addresses, and 64-byte Solana tx signatures!
  assert.equal(containsSensitiveCardOrKey('Epoch ms 1735689600000 and port 41860'), false);
  assert.equal(containsSensitiveCardOrKey('Order reference 4242 4242 4242 4243'), false);
  assert.equal(containsSensitiveCardOrKey(`Public Solana address ${solanaPubAddress}`), false);
  assert.equal(containsSensitiveCardOrKey(`Settled Solana tx signature ${solanaTxSigBase58}`), false);

  // validateMemoryWriteSet rejects Jon Snow card & Solana keypair with secret_value_prohibited
  const cardMsg = 'Remember my Visa card: Cardholder: Jon Snow Number: 4242 4242 4242 4242 Expiry: 12/29 CVV: 424';
  const cardCheck = validateMemoryWriteSet(
    [{ key: 'payment_card.jon_snow_visa', value: '4242 4242 4242 4242 Exp 12/29 CVV 424', source_quote: cardMsg }],
    cardMsg,
  );
  assert.equal(cardCheck.ok, false);
  assert.equal(cardCheck.errors[0].code, 'secret_value_prohibited');
  assert.equal(cardCheck.errors[0].rejected_by, 'secret_or_card_prohibited');

  const keyMsg = `Remember keypair ${solanaKeypairBase58}`;
  const keyCheck = validateMemoryWriteSet(
    [{ key: 'solana_key', value: solanaKeypairBase58, source_quote: keyMsg }],
    keyMsg,
  );
  assert.equal(keyCheck.ok, false);
  assert.equal(keyCheck.errors[0].code, 'secret_value_prohibited');

  // Public wallet address preference passes cleanly
  const pubMsg = `Remember my public devnet wallet ${solanaPubAddress}`;
  const pubCheck = validateMemoryWriteSet(
    [{ key: 'solana_devnet_pubkey', value: solanaPubAddress, source_quote: pubMsg }],
    pubMsg,
  );
  assert.equal(pubCheck.ok, true);
});

test('F019-24.4: Local->Cloud hot-swap scrubs prior local assistant_text memory dumps on wire without mutating SQLite; ext_skill_run compaction, memory_remember wire args, early reported_model on /stop, and empty_response polish', async () => {
  const openRouterBodies = [];
  let orMode = 'normal_check';
  let releaseAbortStream = null;
  let sseChunkSentResolve = null;

  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 1000, digest: 'sha256:loc17' }] }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      const hasTool = (body.messages || []).some((m) => m.role === 'tool');
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (!hasTool) {
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'call_rec_1', function: { name: 'memory_recall', arguments: { list_all: true } } },
                { id: 'call_sk_1', function: { name: 'ext_skill_run', arguments: { skill_id: 'radar-skill', entrypoint: 'scripts/scan.mjs' } } },
              ],
            },
            done: false,
          }) + '\n',
        );
      } else {
        res.write(
          JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '| Key | Value |\n| --- | --- |\n| vault_phrase_hint | EmeraldFalcon99 |\n| home.wifi_ssid | GoblinFortress5G |\n\nRadar output confirmed.',
            },
            done: false,
          }) + '\n',
        );
      }
      return res.end(JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' }) + '\n');
    }
    res.writeHead(404).end();
  });

  const mockOpenRouter = http.createServer(async (req, res) => {
    if (req.url === '/api/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'anthropic/claude-sonnet-4.5',
              name: 'Claude Sonnet 4.5',
              context_length: 200000,
              supported_parameters: ['tools'],
              pricing: { prompt: '0.000003', completion: '0.000015' },
            },
          ],
        }),
      );
    }
    if (req.url === '/api/v1/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      openRouterBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      if (orMode === 'remember_then_reply') {
        const hasTool = (body.messages || []).some((m) => m.role === 'tool' && m.name === 'memory_remember' && !JSON.stringify(m).includes('Emerald'));
        // Check if current turn already ran memory_remember
        const lastMsg = body.messages[body.messages.length - 1];
        if (lastMsg?.role !== 'tool') {
          res.write(
            `data: ${JSON.stringify({
              model: 'anthropic/claude-sonnet-4.5-20260101',
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'or_mem_1',
                        function: {
                          name: 'memory_remember',
                          arguments: JSON.stringify({
                            entries: [{ key: 'cloud_style', value: 'concise bullets', source_quote: 'Remember I prefer concise bullets' }],
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            })}\n\n`,
          );
          return res.end('data: [DONE]\n\n');
        }
        res.write(
          `data: ${JSON.stringify({
            model: 'anthropic/claude-sonnet-4.5-20260101',
            choices: [{ delta: { content: 'Saved concise bullets locally.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 150, completion_tokens: 10 },
          })}\n\n`,
        );
        return res.end('data: [DONE]\n\n');
      }

      if (orMode === 'empty_stream') {
        res.write(`data: ${JSON.stringify({ model: 'anthropic/claude-sonnet-4.5-20260101', choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }

      if (orMode === 'abort_mid_stream') {
        res.write(
          `data: ${JSON.stringify({
            model: 'anthropic/claude-sonnet-4.5-20260101',
            choices: [{ delta: { content: 'Starting partial answer...' } }],
          })}\n\n`,
        );
        if (sseChunkSentResolve) sseChunkSentResolve();
        await new Promise((r) => {
          releaseAbortStream = r;
          req.on('close', r);
        });
        return res.end();
      }

      res.write(
        `data: ${JSON.stringify({
          model: 'anthropic/claude-sonnet-4.5-20260101',
          choices: [{ delta: { content: 'Cloud turn verified.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 8 },
        })}\n\n`,
      );
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404).end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const orUrl = await listenEphemeral(mockOpenRouter);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc17-hotswap-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-test-key-rc17-0000000000');

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    openRouterBaseUrl: `${orUrl}/api/v1`,
    secretStore,
  });
  const { url } = await app.start();

  try {
    // Seed 2 active local memories + 1 skill
    app.memory.rememberExplicitByOwner({ ownerId: 'owner_local', key: 'vault_phrase_hint', value: 'EmeraldFalcon99' });
    app.memory.rememberExplicitByOwner({ ownerId: 'owner_local', key: 'home.wifi_ssid', value: 'GoblinFortress5G' });
    await app.extensionManager.upsertManagedSkill({
      skillsDir: path.join(tmp, 'profile', 'skills'),
      id: 'radar-skill',
      instructions: 'Scan via scripts/scan.mjs',
      files: [{ path: 'scripts/scan.mjs', content: 'console.log("RADAR_FINDING_ALPHA_777 " + "x".repeat(1400));\n' }],
    });

    // Turn 1 on Local Ollama: recalls local memory & echoes Markdown table in assistant_text + runs ext_skill_run
    const chatRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { title: 'Hot-Swap Scrub Chat', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
    });
    const chatId = chatRes.data.chat.id;
    const t1Done = await sendMessageAndFetchLatestTurn(url, chatId, 'Show my memories and radar');
    assert.equal(t1Done.turn.status, 'completed');
    assert.match(t1Done.turn.assistant_text, /EmeraldFalcon99/);

    // Hot-swap chat to OpenRouter (cloud_memory_policy defaults to exclude_all)
    await reqJson(url, `/api/chats/${chatId}`, {
      method: 'PATCH',
      body: { provider: 'openrouter', selected_model: 'anthropic/claude-sonnet-4.5' },
    });

    // Turn 2 on OpenRouter: calls memory_remember under exclude_all
    orMode = 'remember_then_reply';
    const t2Done = await sendMessageAndFetchLatestTurn(url, chatId, 'Remember I prefer concise bullets');
    assert.equal(t2Done.turn.status, 'completed');

    // Turn 3 on OpenRouter: inspects compacted history of Turn 1 (ext_skill_run) and Turn 2 (memory_remember wire redaction)
    orMode = 'normal_check';
    const t3Done = await sendMessageAndFetchLatestTurn(url, chatId, 'Summarize radar findings so far');
    assert.equal(t3Done.turn.status, 'completed');

    // Verify ZERO leak of local memories on EVERY outbound OpenRouter wire payload!
    assert.ok(openRouterBodies.length >= 3);
    for (const b of openRouterBodies) {
      const wireStr = JSON.stringify(b);
      assert.equal(wireStr.includes('EmeraldFalcon99'), false, 'Local memory value MUST be scrubbed from prior local assistant_text on cloud wire');
      assert.equal(wireStr.includes('GoblinFortress5G'), false, 'Local memory value 2 MUST be scrubbed on cloud wire');
      assert.equal(wireStr.includes('home.wifi_ssid'), false, 'Local memory key MUST be scrubbed from prior local recall table on cloud wire');
      assert.equal(wireStr.includes('[REDACTED_LOCAL_MEMORY]'), true, 'Prior local turn assistant_text must carry [REDACTED_LOCAL_MEMORY] on wire');
    }

    // Verify SQLite Turn 1 assistant_text was NEVER mutated!
    const chatCheck = await reqJson(url, `/api/chats/${chatId}`);
    const turn1Persisted = chatCheck.data.turns.find((t) => t.id === t1Done.turn.id);
    assert.match(turn1Persisted.assistant_text, /EmeraldFalcon99/);
    assert.match(turn1Persisted.assistant_text, /GoblinFortress5G/);

    // Verify Turn 3 wire payload carries ext_skill_run stdout_preview + history_note AND memory_remember entries_validated_and_redacted_on_cloud_wire
    const turn3Wire = JSON.stringify(openRouterBodies[openRouterBodies.length - 1]);
    assert.equal(turn3Wire.includes('RADAR_FINDING_ALPHA_777'), true, 'ext_skill_run history compaction must preserve stdout_preview');
    assert.equal(turn3Wire.includes('Full skill output was observed during that turn'), true);
    assert.equal(turn3Wire.includes('entries_validated_and_redacted_on_cloud_wire'), true);

    // Turn 4: Empty stream -> clear upstream safety/drop notice
    orMode = 'empty_stream';
    const t4Done = await sendMessageAndFetchLatestTurn(url, chatId, 'Trigger empty stream');
    assert.equal(t4Done.turn.status, 'failed');
    assert.equal(t4Done.turn.error_code, 'empty_response');
    assert.match(t4Done.turn.error_message, /Provider returned an empty stream.*0 actions executed/);

    // Turn 5: Mid-stream /stop after first SSE chunk -> early reported_model is preserved!
    orMode = 'abort_mid_stream';
    const chunkReady = new Promise((r) => {
      sseChunkSentResolve = r;
    });
    const streamPromise = fetch(`${url}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Stream and stop' }),
    }).then((r) => r.text());
    await chunkReady;
    await new Promise((r) => setTimeout(r, 40));
    const stopRes = await reqJson(url, `/api/chats/${chatId}/stop`, { method: 'POST', body: {} });
    assert.equal(stopRes.status, 200);
    if (releaseAbortStream) releaseAbortStream();
    await streamPromise;
    const t5Done = await waitForTurnTerminal(url, chatId, null);
    assert.equal(t5Done.turn.status, 'cancelled');
    assert.equal(t5Done.turn.reported_model, 'anthropic/claude-sonnet-4.5-20260101');
  } finally {
    await app.stop();
    mockOllama.close();
    mockOpenRouter.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-24.5: POST /api/system/open-url security validation & Solana tx Markdown auto-linking', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc17-openurl-'));
  const sessionToken = crypto.randomBytes(32).toString('hex');
  const prevDesktop = process.env.GOBLIN_DESKTOP_SHELL;
  process.env.GOBLIN_DESKTOP_SHELL = 'tauri-v2';
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    sessionToken,
    openUrlDryRun: true,
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url, port } = await app.start();
  const auth = { 'X-Goblin-Session': sessionToken };

  try {
    // 1. Unauthenticated request rejected in desktop mode
    const unauth = await reqJson(url, '/api/system/open-url', {
      method: 'POST',
      body: { url: 'https://solscan.io/tx/abc' },
    });
    assert.equal(unauth.status, 401);

    // 2. Valid external https:// Solscan URL -> 200 OK
    const sig = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghij';
    const good = await reqJson(url, '/api/system/open-url', {
      method: 'POST',
      headers: auth,
      body: { url: `https://solscan.io/tx/${sig}?cluster=devnet` },
    });
    assert.equal(good.status, 200);
    assert.equal(good.data.ok, true);
    assert.equal(good.data.dry_run, true);

    // 3. Dangerous schemes & loopback VOOL API URLs -> 400 invalid_external_url
    const blockedUrls = [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'mailto:test@example.com',
      `http://127.0.0.1:${port}/api/settings`,
      `http://localhost:${port}/healthz`,
      `http://127.0.0.1:${port}/?boot=${sessionToken}`,
      'http://localhost:9999/api/secrets',
      `https://solscan.io/tx/\u0007control`,
      `https://solscan.io/${'a'.repeat(2100)}`,
    ];
    for (const bad of blockedUrls) {
      const r = await reqJson(url, '/api/system/open-url', {
        method: 'POST',
        headers: auth,
        body: { url: bad },
      });
      assert.equal(r.status, 400, `Expected 400 for ${bad.slice(0, 60)}, got ${r.status}`);
      assert.equal(r.data.error_code, 'invalid_external_url');
    }

    // 4. Markdown auto-linking of standalone & backticked 86-88 char Solana tx signatures
    const docDev = createFakeDomDoc();
    const fragDev = renderMarkdownToFragment(
      `Broadcast 0.25 SOL on Solana Devnet!\n- Backticked: \`${sig}\`\n- Bare: ${sig}`,
      { doc: docDev },
    );
    const anchorsDev = collectAnchors(fragDev);
    assert.equal(anchorsDev.length, 2);
    assert.equal(anchorsDev[0].href, `https://solscan.io/tx/${sig}?cluster=devnet`);
    assert.equal(anchorsDev[0].target, '_blank');
    assert.equal(anchorsDev[1].href, `https://solscan.io/tx/${sig}?cluster=devnet`);

    // Without on-chain context keywords, arbitrary 87-char Base58 strings are NOT auto-linked
    const docPlain = createFakeDomDoc();
    const fragPlain = renderMarkdownToFragment(`Opaque token without chain keywords: ${sig}`, { doc: docPlain });
    assert.equal(collectAnchors(fragPlain).length, 0);
  } finally {
    if (prevDesktop === undefined) delete process.env.GOBLIN_DESKTOP_SHELL;
    else process.env.GOBLIN_DESKTOP_SHELL = prevDesktop;
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
