import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from '../../src/config.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { buildSkillSaveToolSchema } from '../../src/extensions.mjs';
import { findFuzzyQuoteSpan, hasExplicitSaveConsent, validateMemoryWriteSet } from '../../src/memory.mjs';
import { parseDuckDuckGoHtmlResults, webSearch } from '../../src/web.mjs';
import { formatUsdMeter, formatUsdShort, t } from '../../public/i18n.js';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function decodeBase58ForTest(str) {
  let zeros = 0, num = 0n;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  for (const ch of str) {
    const idx = BASE58_ALPHABET.indexOf(ch);
    assert.ok(idx >= 0, `Invalid Base58 character: ${ch}`);
    num = num * 58n + BigInt(idx);
  }
  const bytes = [];
  while (num > 0n) { bytes.push(Number(num & 0xffn)); num >>= 8n; }
  bytes.reverse();
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(bytes)]);
}

async function reqJson(baseUrl, urlPath, opts = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, headers: res.headers, data, rawText: text };
}

function listenEphemeral(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}
function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('F019-22.1: ext_skill_save update preserves sibling scripts (+ delete_files), accepts SKILL.md in files[] & frontmatter version, supports ext_skill_read(file=...), resolves migrated $PROFILE_SKILLS/, and exposes enabled_skills in system_info(scope="self")', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc15-skill-lifecycle-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('ext:kalshi-desk:KALSHI_API_KEY', 'kalshi_super_secret_token_998877');

  const schema = buildSkillSaveToolSchema();
  assert.deepEqual(schema.function.parameters.properties.files.items.properties, {
    path: { type: 'string' },
    content: { type: 'string' },
  });
  assert.ok(schema.function.parameters.properties.delete_files);
  assert.ok(schema.function.parameters.properties.pin_entrypoints);
  assert.match(schema.function.description, /network:true/i);
  assert.match(schema.function.description, /required_secrets/i);

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
    requireSessionAuth: false,
  });
  const { url } = await app.start();
  try {
    // 1. Create multi-script skill with SKILL.md passed inside files[] (empty instructions) + trailing {} placeholder
    const createRes = await reqJson(url, '/api/extensions/skills-create', {
      method: 'POST',
      body: JSON.stringify({
        id: 'kalshi-desk',
        display_name: 'Kalshi Desk',
        description: 'Multi-script Kalshi + wallet helper.',
        instructions: '',
        network: true,
        required_secrets: ['KALSHI_API_KEY'],
        write_entrypoints: ['scripts/kalshi.mjs'],
        files: [
          {
            path: 'SKILL.md',
            content: '---\nname: Kalshi Desk\nversion: 1.0.0\n---\n# Kalshi Desk\nRun `scripts/wallet.mjs` and `scripts/kalshi.mjs`.',
          },
          { path: 'scripts/wallet.mjs', content: 'console.log("WALLET_OK_Token=kalshi_super_secret_token_998877");\n' },
          { path: 'scripts/kalshi.mjs', content: 'console.log("KALSHI_V1");\n' },
          { path: 'scripts/legacy_tmp.mjs', content: 'console.log("TMP");\n' },
          {},
        ],
        enable: true,
      }),
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.extension.version, '1.0.0');

    // 2. Single-file update of scripts/kalshi.mjs + frontmatter version 1.1.0 + redundant SKILL.md in files[] + delete_files: ['scripts/legacy_tmp.mjs']
    //    -> MUST preserve untouched scripts/wallet.mjs AND pass findMissingBundledScripts for `scripts/wallet.mjs`!
    const updateRes = await reqJson(url, '/api/extensions/skills-create', {
      method: 'POST',
      body: JSON.stringify({
        id: 'kalshi-desk',
        instructions: '---\nversion: 1.1.0\n---\n# Kalshi Desk v1.1\nUse `scripts/wallet.mjs` for balance and `scripts/kalshi.mjs` for orders.',
        files: [
          { path: 'SKILL.md', content: '# Redundant inline SKILL.md ignored when instructions provided' },
          { path: 'scripts/kalshi.mjs', content: 'console.log("KALSHI_V2");\n' },
        ],
        delete_files: ['scripts/legacy_tmp.mjs'],
        enable: true,
        overwrite: true,
      }),
    });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.data.extension.version, '1.1.0', 'Frontmatter version: 1.1.0 must be honored instead of forced 1.0.1');

    const skillFolder = path.join(tmp, 'profile', 'skills', 'kalshi-desk');
    assert.equal(fs.existsSync(path.join(skillFolder, 'scripts', 'wallet.mjs')), true, 'Untouched sibling scripts/wallet.mjs MUST survive update');
    assert.equal(fs.existsSync(path.join(skillFolder, 'scripts', 'legacy_tmp.mjs')), false, 'Explicit delete_files target MUST be deleted');
    assert.match(fs.readFileSync(path.join(skillFolder, 'scripts', 'kalshi.mjs'), 'utf8'), /KALSHI_V2/);

    // Path-escaping delete_files MUST fail closed
    const badDel = await reqJson(url, '/api/extensions/skills-create', {
      method: 'POST',
      body: JSON.stringify({
        id: 'kalshi-desk',
        instructions: '# Kalshi Desk\nUse `scripts/wallet.mjs` and `scripts/kalshi.mjs`.',
        files: [],
        delete_files: ['../escape.txt'],
        overwrite: true,
      }),
    });
    assert.equal(badDel.status, 400);
    assert.equal(badDel.data.error_code, 'extension_path_escape');

    // 3. ext_skill_read(skill_id, file="scripts/wallet.mjs") returns redacted script source + dual hashes & blocks traversal
    const readFileRes = app.extensionManager.readSkill('kalshi-desk', { file: 'scripts/wallet.mjs' });
    assert.equal(readFileRes.ok, true);
    assert.equal(readFileRes.file, 'scripts/wallet.mjs');
    assert.equal(readFileRes.sha256.length, 64);
    assert.equal(readFileRes.sha3_512.length, 128);
    assert.match(readFileRes.content, /WALLET_OK_Token=\[REDACTED_SECRET\]/);
    assert.equal(readFileRes.content.includes('kalshi_super_secret_token_998877'), false);

    const escapeRead = app.extensionManager.readSkill('kalshi-desk', { file: '../goblin.sqlite' });
    assert.equal(escapeRead.ok, false);
    assert.equal(escapeRead.error_code, 'extension_path_escape');

    // 4. Profile migration portability: poison cached capabilities.canonical_dir with an old machine path,
    //    verify readSkill() and inspectSkillRun() resolve portable $PROFILE_SKILLS/kalshi-desk dynamically!
    const oldMachineDir = path.join(tmp, 'old-macbook-nonexistent', 'skills', 'kalshi-desk');
    const row = app.db.getExtension('kalshi-desk');
    assert.equal(row.source_config.path, '$PROFILE_SKILLS/kalshi-desk');
    app.db.updateExtension('kalshi-desk', {
      capabilities_json: { ...row.capabilities, canonical_dir: oldMachineDir },
    });
    const migratedRead = app.extensionManager.readSkill('kalshi-desk');
    assert.equal(migratedRead.ok, true);
    assert.equal(migratedRead.skill_dir, fs.realpathSync.native(skillFolder));
    const migratedRunSpec = app.extensionManager.inspectSkillRun({
      skillId: 'kalshi-desk',
      entrypoint: 'scripts/wallet.mjs',
      mode: 'read',
    });
    assert.equal(migratedRunSpec.needs_approval, false);
    const migratedExec = await app.extensionManager.executeSkillRun(migratedRunSpec, { workspaceRoot: tmp });
    assert.equal(migratedExec.ok, true);

    // 5. system_info(scope="self") includes enabled_skills + external REST/RPC Keychain guidance
    const chat = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({}) })).data.chat;
    const turn = app.db.createTurn({ chatId: chat.id, seq: 1, userText: 'self info', provider: 'ollama', requestedModel: 'qwen3.5:9b' });
    const sysCall = await app.toolExecutor.dispatchSingleTool({
      chat,
      turn,
      settings: app.db.getSettings(),
      modelInfo: { name: 'qwen3.5:9b', supports_tools: true },
      activeSchemas: app.toolExecutor.schemas,
      prop: { name: 'system_info', arguments: { scope: 'self' }, origin: 'native' },
      callIndex: 1,
      providerCallId: 'pc_1',
      argsDigest: 'd1',
      argsRedacted: { scope: 'self' },
    });
    const enabledSkills = sysCall.observation?.self?.capabilities?.extensions?.enabled_skills || [];
    const kalshiMeta = enabledSkills.find((s) => s.id === 'kalshi-desk');
    assert.ok(kalshiMeta, 'system_info(scope="self") must list enabled_skills');
    assert.equal(kalshiMeta.version, '1.1.0');
    assert.equal(kalshiMeta.network, true);
    assert.deepEqual(kalshiMeta.required_secrets, ['KALSHI_API_KEY']);
    assert.match(sysCall.observation.self.presentation_and_authoring_guide.human_summary_guidance, /Helius/);
    assert.match(sysCall.observation.self.presentation_and_authoring_guide.human_summary_guidance, /required_secrets/);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-22.2: grant_chat_skill_writes collapses multi-write turns in same chat to 1 approval while pin_entrypoints NEVER bypass and enforce 4-6 digit PBKDF2 Action PIN', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc15-grants-pin-'));
  let step = 0;
  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14' }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:rc15', size: 1024 }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    if (req.url === '/api/chat') {
      const last = body.messages?.[body.messages.length - 1] || {};
      if (last.role === 'user' && String(last.content).includes('BATCH_4_WRITES')) {
        return res.end(JSON.stringify({
          model: 'qwen3.5:9b',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: ['bday1', 'bday2', 'budget1', 'budget2'].map((item, idx) => ({
              id: `call_w_${idx}`,
              type: 'function',
              function: { name: 'ext_skill_run', arguments: { skill_id: 'vault-ledger', entrypoint: 'scripts/save.mjs', mode: 'write', args: [item] } },
            })),
          },
          done: true,
          prompt_eval_count: 40,
          eval_count: 20,
        }) + '\n');
      }
      if (last.role === 'user' && String(last.content).includes('HIGH_RISK_TRANSFER')) {
        step++;
        return res.end(JSON.stringify({
          model: 'qwen3.5:9b',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: `call_pin_${step}`,
              type: 'function',
              function: { name: 'ext_skill_run', arguments: { skill_id: 'vault-ledger', entrypoint: 'scripts/transfer.mjs', mode: 'read', args: ['0.25', 'SOL'] } },
            }],
          },
          done: true,
          prompt_eval_count: 40,
          eval_count: 15,
        }) + '\n');
      }
      return res.end(JSON.stringify({
        model: 'qwen3.5:9b',
        message: { role: 'assistant', content: 'Completed skill operations.' },
        done: true,
        prompt_eval_count: 50,
        eval_count: 8,
      }) + '\n');
    }
    res.end('{}');
  });
  const ollamaUrl = await listenEphemeral(mockOllama);
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: false,
  });
  const { url } = await app.start();
  try {
    await app.extensionManager.upsertManagedSkill({
      skillsDir: path.join(tmp, 'profile', 'skills'),
      id: 'vault-ledger',
      description: 'Skill with read, write, and PIN-gated entrypoints.',
      instructions: '# Vault Ledger\nUse `scripts/read.mjs`, `scripts/save.mjs`, and `scripts/transfer.mjs`.',
      write_entrypoints: ['scripts/save.mjs'],
      pin_entrypoints: ['scripts/transfer.mjs'],
      files: [
        { path: 'scripts/read.mjs', content: 'console.log("READ_OK");\n' },
        {
          path: 'scripts/save.mjs',
          content: 'import fs from "node:fs"; import path from "node:path"; const f = path.join(process.env.VOOL_SKILL_DATA_DIR, "items.txt"); fs.appendFileSync(f, process.argv[2] + "\\n"); console.log("SAVED:" + process.argv[2]);\n',
        },
        { path: 'scripts/transfer.mjs', content: 'console.log("TRANSFERRED:" + process.argv.slice(2).join("_"));\n' },
      ],
      enable: true,
      auto_authorize_skill_run: true,
    });

    // RC10 invariant preserved: inspectSkillRun still forces mode='write' and needs_approval=true on write_entrypoints & pin_entrypoints
    const writeSpec = app.extensionManager.inspectSkillRun({ skillId: 'vault-ledger', entrypoint: 'scripts/save.mjs', mode: 'read' });
    assert.equal(writeSpec.mode, 'write');
    assert.equal(writeSpec.needs_approval, true);
    assert.equal(writeSpec.pin_required, false);

    const pinSpec = app.extensionManager.inspectSkillRun({ skillId: 'vault-ledger', entrypoint: 'scripts/transfer.mjs', mode: 'read' });
    assert.equal(pinSpec.mode, 'write');
    assert.equal(pinSpec.needs_approval, true);
    assert.equal(pinSpec.pin_required, true);

    // 1. Configure 4-6 digit Action PIN via /api/security/action-pin
    const initSettings = await reqJson(url, '/api/settings');
    assert.equal(initSettings.data.action_pin_configured, false);
    const badPinFmt = await reqJson(url, '/api/security/action-pin', { method: 'POST', body: JSON.stringify({ pin: '12ab' }) });
    assert.equal(badPinFmt.status, 400);
    const setPinRes = await reqJson(url, '/api/security/action-pin', { method: 'POST', body: JSON.stringify({ pin: '482915' }) });
    assert.equal(setPinRes.status, 200);
    assert.equal(setPinRes.data.action_pin_configured, true);

    const afterPinSettings = await reqJson(url, '/api/settings');
    assert.equal(afterPinSettings.data.action_pin_configured, true);
    assert.equal(JSON.stringify(afterPinSettings.data).includes('482915'), false);
    assert.equal(JSON.stringify(afterPinSettings.data).includes('pbkdf2_sha256'), false);

    // Changing PIN without current_pin MUST return 403
    const unauthPinChange = await reqJson(url, '/api/security/action-pin', { method: 'POST', body: JSON.stringify({ new_pin: '1111' }) });
    assert.equal(unauthPinChange.status, 403);

    // 2. Multi-write turn (4 writes in 1 turn): pauses on write #1; approving with grant_chat_skill_writes: true
    //    auto-executes writes #2, #3, #4 in the same chat with 0 extra popups!
    const chat = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
    })).data.chat;
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'BATCH_4_WRITES' }),
    })).text();

    const pausedSnap = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(pausedSnap.turns[0].status, 'waiting_approval');
    assert.equal(pausedSnap.pending_plans.length, 1);
    const firstWritePlan = pausedSnap.pending_plans[0];

    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${firstWritePlan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once', grant_chat_skill_writes: true }),
    })).text();

    const doneSnap = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(doneSnap.turns[0].status, 'completed');
    assert.equal(doneSnap.pending_plans.length, 0);
    const runCalls = doneSnap.tool_calls_by_turn[doneSnap.turns[0].id];
    assert.equal(runCalls.length, 4, 'All 4 writes must complete after 1 approval');
    assert.equal(runCalls[0].permission_decision, 'approved_allow_once');
    assert.equal(runCalls[1].permission_decision, 'allowed_chat_skill_write_grant');
    assert.equal(runCalls[2].permission_decision, 'allowed_chat_skill_write_grant');
    assert.equal(runCalls[3].permission_decision, 'allowed_chat_skill_write_grant');

    // 3. Even with grant_chat_skill_writes active in this chat, pin_entrypoints MUST still pause AND enforce Action PIN!
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'HIGH_RISK_TRANSFER' }),
    })).text();

    const pinPaused = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(pinPaused.turns[1].status, 'waiting_approval', 'pin_entrypoints must NEVER bypass via grant_chat_skill_writes');
    const pinPlan = pinPaused.pending_plans[0];
    assert.equal(pinPlan.proposed_payload.pin_required, true);

    // Missing or wrong PIN -> 403 invalid_action_pin WITHOUT closing pending plan!
    const wrongPinRes = await reqJson(url, `/api/chats/${chat.id}/approvals/${pinPlan.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow_once', action_pin: '000000' }),
    });
    assert.equal(wrongPinRes.status, 403);
    assert.equal(wrongPinRes.data.error_code, 'invalid_action_pin');

    const stillPending = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(stillPending.pending_plans.length, 1, 'Wrong PIN must NOT destroy pending plan so user can retry');
    assert.equal(stillPending.pending_plans[0].status, 'pending');

    // Valid PIN -> 200 and commits cleanly!
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${pinPlan.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once', action_pin: '482915' }),
    })).text();

    const pinDone = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(pinDone.turns[1].status, 'completed');
    const pinTc = pinDone.tool_calls_by_turn[pinDone.turns[1].id][0];
    assert.equal(pinTc.status, 'ok');
    assert.match(pinTc.observation.stdout, /TRANSFERRED:0\.25_SOL/);
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-22.3: Blind POST /api/extensions/:id/generate-wallet generates valid Ed25519 Solana Base58 keypair straight into SecretStore and never leaks private key in HTTP or Audit exports', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc15-blind-wallet-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
    requireSessionAuth: true,
    sessionToken: 'rc15wallettoken'.repeat(4),
  });
  const { url } = await app.start();
  const authHdr = { 'X-Goblin-Session': 'rc15wallettoken'.repeat(4) };
  try {
    // Unauthenticated generate-wallet MUST fail with 401
    const unauth = await reqJson(url, '/api/extensions/sol-burner/generate-wallet', {
      method: 'POST',
      body: JSON.stringify({ chain: 'solana', env_name: 'SOLANA_PRIVATE_KEY' }),
    });
    assert.equal(unauth.status, 401);

    await app.extensionManager.upsertManagedSkill({
      skillsDir: path.join(tmp, 'profile', 'skills'),
      id: 'sol-burner',
      description: 'Solana burner float skill.',
      instructions: '# Sol Burner\nRun `scripts/pubkey.mjs`.',
      required_secrets: ['SOLANA_PRIVATE_KEY'],
      files: [{ path: 'scripts/pubkey.mjs', content: 'console.log("HAS_KEY=" + Boolean(process.env.SOLANA_PRIVATE_KEY));\n' }],
      enable: true,
      auto_authorize_skill_run: true,
    });

    const genRes = await reqJson(url, '/api/extensions/sol-burner/generate-wallet', {
      method: 'POST',
      headers: authHdr,
      body: JSON.stringify({ chain: 'solana', env_name: 'SOLANA_PRIVATE_KEY' }),
    });
    assert.equal(genRes.status, 200);
    assert.equal(genRes.data.ok, true);
    assert.equal(genRes.data.chain, 'solana');
    assert.equal(genRes.data.env_name, 'SOLANA_PRIVATE_KEY');

    const pubB58 = genRes.data.public_address;
    const pubBytes = decodeBase58ForTest(pubB58);
    assert.equal(pubBytes.length, 32, 'Solana Base58 public_address must decode to exactly 32 raw Ed25519 bytes');

    const storedSecret = secretStore.getSecret('ext:sol-burner:SOLANA_PRIVATE_KEY');
    assert.ok(storedSecret, '64-byte Solana secret key must be stored directly in SecretStore');
    assert.equal(genRes.rawText.includes(storedSecret), false, 'HTTP response MUST NEVER contain secretValue');

    const keypairBytes = decodeBase58ForTest(storedSecret);
    assert.equal(keypairBytes.length, 64, 'Stored Solana keypair must decode to 64 bytes (32-byte seed || 32-byte pubkey)');
    assert.deepEqual(keypairBytes.subarray(32), pubBytes, 'Trailing 32 bytes of 64-byte Solana secret must match public_address');

    // Cryptographically verify signing & verification with reconstructed Ed25519 seed and public key
    const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const privKeyObj = crypto.createPrivateKey({ key: Buffer.concat([pkcs8Prefix, keypairBytes.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
    const pubKeyObj = crypto.createPublicKey({ key: Buffer.concat([spkiPrefix, pubBytes]), format: 'der', type: 'spki' });
    const msg = Buffer.from('vool-rc15-blind-burner-proof');
    const sig = crypto.sign(null, msg, privKeyObj);
    assert.equal(crypto.verify(null, msg, pubKeyObj, sig), true);

    // Second call without overwrite: true MUST return 409 secret_already_exists and preserve original key
    const dupRes = await reqJson(url, '/api/extensions/sol-burner/generate-wallet', {
      method: 'POST',
      headers: authHdr,
      body: JSON.stringify({ chain: 'solana', env_name: 'SOLANA_PRIVATE_KEY' }),
    });
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.data.error_code, 'secret_already_exists');
    assert.equal(secretStore.getSecret('ext:sol-burner:SOLANA_PRIVATE_KEY'), storedSecret);

    // Verify if a buggy script ever printed the private key to stdout, both .md and .json audit exports scrub it to [REDACTED_SECRET]!
    const chat = (await reqJson(url, '/api/chats', { method: 'POST', headers: authHdr, body: JSON.stringify({}) })).data.chat;
    const turn = app.db.createTurn({ chatId: chat.id, seq: 1, userText: 'check wallet', provider: 'ollama', requestedModel: 'qwen3.5:9b' });
    app.db.recordToolCall({
      turn_id: turn.id,
      chat_id: chat.id,
      call_index: 1,
      tool_name: 'ext_skill_run',
      proposal_origin: 'native',
      args_digest: 'd_leak',
      args_redacted_json: { skill_id: 'sol-burner', entrypoint: 'scripts/pubkey.mjs' },
      target_paths_json: ['sol-burner', 'scripts/pubkey.mjs'],
      permission_decision: 'allowed_extension_skill_run',
      status: 'ok',
      observation_json: {
        ok: true,
        skill_id: 'sol-burner',
        skill_version: '1.0.0',
        entrypoint: 'scripts/pubkey.mjs',
        mode: 'read',
        execution_scope: 'macos_seatbelt',
        exit_code: 0,
        hash_verified: true,
        stdout: `PUBLIC=${pubB58}\nACCIDENTAL_SECRET=${storedSecret}\n`,
        stderr: '',
      },
      duration_ms: 12,
    });

    const mdExport = await reqJson(url, `/api/chats/${chat.id}/export?format=md`, { headers: authHdr });
    assert.equal(mdExport.status, 200);
    assert.equal(mdExport.rawText.includes(storedSecret), false, 'Markdown audit export MUST redact stored private key');
    assert.ok(mdExport.rawText.includes('ACCIDENTAL_SECRET=[REDACTED_SECRET]'));
    assert.ok(mdExport.rawText.includes(`PUBLIC=${pubB58}`));

    const jsonExport = await reqJson(url, `/api/chats/${chat.id}/export?format=json`, { headers: authHdr });
    assert.equal(jsonExport.status, 200);
    assert.equal(jsonExport.rawText.includes(storedSecret), false, 'JSON audit export MUST redact stored private key');
    assert.equal(jsonExport.data.schema_version, 'vool-chat-audit-v1');
    assert.match(jsonExport.data.turns[0].tool_calls[0].observation.stdout, /ACCIDENTAL_SECRET=\[REDACTED_SECRET\]/);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-22.4: Typo-tolerant memory_remember + same-chat prior-turn context + validation reason fields; public_default DDG HTML search + wiki/news filter + cross-turn result_id + dns_failed/403 budget refund', async () => {
  // 1. Typo-tolerant consent & fuzzy source_quote span matching
  assert.equal(hasExplicitSaveConsent('rememeber alwyas my preferance'), true);
  const userTypoMsg = 'rememeber alwyas: no weights jsut exercises at home, and super irrgular eating schedule 16:8';
  const fuzzySpan = findFuzzyQuoteSpan(userTypoMsg, 'no weights just exercises at home, and super irregular eating schedule 16:8');
  assert.ok(fuzzySpan, 'findFuzzyQuoteSpan must tolerate 1-2 edit typos while verifying 100% digit sequences');
  assert.match(fuzzySpan.actualQuote, /jsut exercises/);

  // Digit anti-fabrication check: altered digit in sourceQuote MUST fail findFuzzyQuoteSpan
  assert.equal(findFuzzyQuoteSpan(userTypoMsg, 'no weights just exercises at home, and super irregular eating schedule 18:6'), null);

  const typoCheck = validateMemoryWriteSet(
    [
      { key: 'workout_style', value: 'no weights just exercises at home', source_quote: 'no weights just exercises at home' },
      { key: 'eating_pattern', value: 'super irregular eating schedule 16:8', source_quote: 'super irregular eating schedule 16:8' },
    ],
    userTypoMsg,
  );
  assert.equal(typoCheck.ok, true, `Expected typo-tolerant quotes to pass: ${JSON.stringify(typoCheck)}`);

  // 2. Same-chat prior-turn context support (Turn 12 + Turn 13) while strictly rejecting assistant-invented numbers ("BMI 25-27")
  const priorTurns = [
    { seq: 12, text: 'My wife Anna has her birthday on 1990-12-26.' },
    { seq: 11, text: 'In a fictional novel I am writing, Bob lives on Mars.' },
  ];
  const combinedOk = validateMemoryWriteSet(
    [
      {
        key: 'wife_anna_gifts',
        value: 'Wife Anna (birthday 1990-12-26) hates perfumes and loves minimalist silver jewelry',
        source_quote: 'Anna hates perfumes and loves minimalist silver jewelry',
      },
    ],
    'Anna hates perfumes and loves minimalist silver jewelry — please rememeber this!',
    { priorUserMessages: priorTurns },
  );
  assert.equal(combinedOk.ok, true, `Expected same-chat owner context to pass: ${JSON.stringify(combinedOk)}`);

  const inventedBmiRejected = validateMemoryWriteSet(
    [
      {
        key: 'fitness_profile',
        value: 'No weights just exercises, BMI 25-27',
        source_quote: 'no weights just exercises at home',
      },
    ],
    userTypoMsg,
    { priorUserMessages: priorTurns },
  );
  assert.equal(inventedBmiRejected.ok, false, 'Assistant-invented numbers (BMI 25-27) MUST be rejected');

  // 3. DuckDuckGo HTML parser + silent [] on 202/403/challenge + tightened wiki >=2 whole-token filter
  const sampleDdgHtml = `
    <div class="result results_links">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.hotel-paris-opera.example%2Frooms&amp;rut=abc">Hotel Paris Opera Boutique Rooms</a>
      <a class="result__snippet">Boutique hotel in central Paris near Opera Garnier with family suites.</a>
    </div>
    <div class="result results_links">
      <a class="result__a" href="https://duckduckgo.com/y.js?ad_provider=bing">Sponsored Ad Must Skip</a>
      <a class="result__snippet">Ad snippet</a>
    </div>`;
  const parsedDdg = parseDuckDuckGoHtmlResults(sampleDdgHtml);
  assert.equal(parsedDdg.length, 1);
  assert.equal(parsedDdg[0].url, 'https://www.hotel-paris-opera.example/rooms');
  assert.equal(parsedDdg[0].source, 'duckduckgo_web');
  assert.deepEqual(parseDuckDuckGoHtmlResults('<div class="anomaly-modal">Verify challenge</div>'), []);

  const searchRes = await webSearch({
    query: 'boutique hotel paris opera',
    adapter: 'public_default',
    fetchImpl: async () => ({ status: 202, text: async () => 'challenge' }),
  });
  assert.equal(searchRes.ok, true);
  assert.ok(searchRes.sources_queried.includes('duckduckgo_web'));

  // 4. Live ToolExecutor verification: rejected_by: 'quote_or_value_validation', cross-turn result_id, and dns_failed / 403 web budget refund
  let turnNum = 0;
  const mockTurnOllama = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14' }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:rc15w', size: 1024 }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    if (req.url === '/api/chat') {
      turnNum++;
      if (turnNum === 1) {
        return res.end(JSON.stringify({
          model: 'qwen3.5:9b',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'wf_dns', type: 'function', function: { name: 'web_fetch', arguments: { url: 'https://mariablack.example/item' } } },
              { id: 'wf_403', type: 'function', function: { name: 'web_fetch', arguments: { url: 'https://pandora.example/item' } } },
              { id: 'wf_r10', type: 'function', function: { name: 'web_fetch', arguments: { result_id: 'r10' } } },
            ],
          },
          done: true,
          prompt_eval_count: 30,
          eval_count: 15,
        }) + '\n');
      }
      return res.end(JSON.stringify({
        model: 'qwen3.5:9b',
        message: { role: 'assistant', content: 'Verified €95 ring from r10.' },
        done: true,
        prompt_eval_count: 40,
        eval_count: 10,
      }) + '\n');
    }
    res.end('{}');
  });
  const mockTurnUrl = await listenEphemeral(mockTurnOllama);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc15-web-mem-'));
  let fetchedUrls = [];
  const customFetch = async (targetUrl) => {
    fetchedUrls.push(targetUrl);
    if (targetUrl.includes('mariablack.example')) return { ok: false, error_code: 'dns_failed', message: 'ENOTFOUND' };
    if (targetUrl.includes('pandora.example')) return { ok: false, error_code: 'http_error', status: 403, message: 'HTTP 403' };
    return { ok: true, status: 200, source_url: targetUrl, title: 'Verified Silver Ring', text: 'Minimalist sterling silver ring €95.', text_chars: 36, total_extracted_chars: 36 };
  };
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: mockTurnUrl,
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: false,
  });
  app.toolExecutor.webFetchImpl = customFetch;
  const { url } = await app.start();
  try {
    const cloudChat = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'anthropic/claude-haiku-4.5', tools_enabled: true, web_enabled: true }),
    })).data.chat;
    const t1 = app.db.createTurn({ chatId: cloudChat.id, seq: 1, userText: 'Please remember I like tea.', provider: 'openrouter', requestedModel: 'anthropic/claude-haiku-4.5' });

    // Validation rejection on cloud chat MUST explicitly state rejected_by: 'quote_or_value_validation' & cloud_policy_blocked: false
    const badMemCall = await app.toolExecutor.dispatchSingleTool({
      chat: cloudChat,
      turn: t1,
      settings: app.db.getSettings(),
      modelInfo: { name: 'anthropic/claude-haiku-4.5', supports_tools: true },
      activeSchemas: app.toolExecutor.schemas,
      prop: {
        name: 'memory_remember',
        arguments: { entries: [{ key: 'drink', value: 'espresso', source_quote: 'I drink 5 espressos daily' }] },
        origin: 'native',
      },
      callIndex: 1,
      providerCallId: 'pc_m1',
      argsDigest: 'dm1',
      argsRedacted: {},
    });
    assert.equal(badMemCall.observation.ok, false);
    assert.equal(badMemCall.observation.rejected_by, 'quote_or_value_validation');
    assert.equal(badMemCall.observation.cloud_policy_blocked, false);

    // Cross-turn result_id: seed r10 in Turn 1's recorded web_search tool call, then resolve result_id="r10" in Turn 2!
    app.db.recordToolCall({
      turn_id: t1.id,
      chat_id: cloudChat.id,
      call_index: 2,
      tool_name: 'web_search',
      proposal_origin: 'native',
      args_digest: 'd_ws1',
      args_redacted_json: { query: 'minimalist silver ring' },
      target_paths_json: ['https://jewelry-studio.example/silver-ring'],
      permission_decision: 'allowed_public_web',
      status: 'ok',
      observation_json: {
        ok: true,
        results: [{ result_id: 'r10', title: 'Silver Ring', url: 'https://jewelry-studio.example/silver-ring', fetchable_directly: true }],
      },
      duration_ms: 20,
    });

    // Clear in-memory map to verify hydration from persisted chat history AND live cross-turn persistence
    app.toolExecutor.clearChatWebRegistry(cloudChat.id);
    await reqJson(url, `/api/chats/${cloudChat.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b' }),
    });
    await (await fetch(`${url}/api/chats/${cloudChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Fetch r10 and check dead hosts' }),
    })).text();
    const allTurns = app.db.listTurns(cloudChat.id);
    const t2 = allTurns[allTurns.length - 1];

    const t2Calls = app.db.listToolCallsForTurn(t2.id);
    assert.equal(t2Calls.length, 3);
    assert.equal(t2Calls[0].observation.error_code, 'dns_failed');
    assert.equal(t2Calls[0].observation.budget_refunded, true, 'dns_failed MUST refund web call budget');
    assert.equal(t2Calls[1].observation.error_code, 'http_error');
    assert.equal(t2Calls[1].observation.budget_refunded, true, 'HTTP 403 MUST refund web call budget');
    assert.equal(t2Calls[2].status, 'ok', 'Cross-turn result_id="r10" MUST resolve cleanly');
    assert.equal(t2Calls[2].observation.source_url, 'https://jewelry-studio.example/silver-ring');
  } finally {
    await app.stop();
    await closeServer(mockTurnOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-22.5: + New Chat cloud provider/model carry-forward, formatUsdMeter sub-cent meter, composer spellcheck + text_shortcuts & macOS plist import, and redacted .md/.json Audit Export', async () => {
  // 1. formatUsdMeter sub-cent precision while formatUsdShort backward-compat remains intact
  assert.equal(formatUsdMeter(0), '$0.00');
  assert.equal(formatUsdMeter(0.0061), '$0.0061');
  assert.equal(formatUsdMeter(0.0042), '$0.0042');
  assert.equal(formatUsdMeter(0.005), '$0.005');
  assert.equal(formatUsdMeter(0.00001), '$0.0001');
  assert.equal(formatUsdMeter(0.04), '$0.04');
  assert.equal(formatUsdMeter(1.25), '$1.25');
  assert.equal(formatUsdShort(0.0061), '<$0.01');

  // 2. 8-language localization for inspector.download_audit & HTML composer spellcheck + dialog markup
  for (const lang of ['en', 'es', 'zh', 'pt', 'de', 'fr', 'ja', 'ko']) {
    const label = t('inspector.download_audit', null, lang);
    assert.ok(label && label !== 'inspector.download_audit', `Missing localization for ${lang}`);
  }
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  assert.match(indexHtml, /id="composer-input"[\s\S]*?spellcheck="true"/);
  assert.match(indexHtml, /id="composer-input"[\s\S]*?autocorrect="on"/);
  assert.match(indexHtml, /id="composer-input"[\s\S]*?autocapitalize="sentences"/);
  assert.match(indexHtml, /id="inspector-download-btn"/);
  assert.match(indexHtml, /<dialog id="audit-export-dialog" class="modal-dialog" aria-labelledby="audit-export-title">/);

  // 3. + New Chat cloud provider/model carry-forward, text_shortcuts + macOS plist import, and .md/.json audit export
  const samplePlistXml = `<?xml version="1.0" encoding="UTF-8"?>
  <plist version="1.0"><dict>
    <key>NSUserDictionaryReplacementItems</key>
    <array>
      <dict><key>on</key><integer>1</integer><key>replace</key><string>alr</string><key>with</key><string>already</string></dict>
      <dict><key>on</key><integer>1</integer><key>replace</key><string>btu</string><key>with</key><string>but</string></dict>
      <dict><key>on</key><integer>0</integer><key>replace</key><string>offkey</string><key>with</key><string>disabled</string></dict>
    </array>
  </dict></plist>`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc15-ui-export-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-audit-secret-key-xyz987654321');
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
    requireSessionAuth: false,
    macosDefaultsXmlOverride: samplePlistXml,
  });
  const { url } = await app.start();
  try {
    // Persist OpenRouter provider + model in settings -> POST /api/chats carries forward default_model seamlessly!
    const patchRes = await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        default_provider: 'openrouter',
        default_model: 'google/gemini-3-flash-preview',
        text_shortcuts: { '/sol': '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin' },
      }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.data.settings.text_shortcuts['/sol'], '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin');

    const newCloudChat = (await reqJson(url, '/api/chats', { method: 'POST', body: JSON.stringify({}) })).data.chat;
    assert.equal(newCloudChat.provider, 'openrouter');
    assert.equal(newCloudChat.selected_model, 'google/gemini-3-flash-preview');

    // macOS Text Replacements import endpoint
    const macRepRes = await reqJson(url, '/api/system/text-replacements');
    assert.equal(macRepRes.status, 200);
    assert.deepEqual(macRepRes.data.replacements, { alr: 'already', btu: 'but' });

    // Record turn with ext_skill_save & ext_skill_run stdout/stderr containing a secret -> verify both .md and .json exports!
    const turn = app.db.createTurn({
      chatId: newCloudChat.id,
      seq: 1,
      userText: 'Build & run skill',
      provider: 'openrouter',
      requestedModel: 'google/gemini-3-flash-preview',
    });
    app.db.updateTurn(turn.id, {
      status: 'completed',
      assistant_text: 'Skill created and executed.',
      thinking_text: 'Checking skill output.',
      metrics_json: { prompt_eval_count: 1200, prompt_eval_cached_count: 900, eval_count: 150, provider_cost_usd: 0.0061 },
    });
    app.db.recordToolCall({
      turn_id: turn.id,
      chat_id: newCloudChat.id,
      call_index: 1,
      tool_name: 'ext_skill_save',
      proposal_origin: 'native',
      args_digest: 'ds1',
      args_redacted_json: { id: 'demo-skill', version: '1.0.0' },
      target_paths_json: ['demo-skill'],
      permission_decision: 'approved_allow_once',
      status: 'ok',
      observation_json: {
        ok: true,
        skill_saved: true,
        extension_id: 'demo-skill',
        extension_version: '1.0.0',
        mode: 'create',
        manifest_sha256: 'a'.repeat(64),
        files_written: [{ path: 'SKILL.md' }, { path: 'scripts/run.mjs' }],
      },
      duration_ms: 18,
    });
    app.db.recordToolCall({
      turn_id: turn.id,
      chat_id: newCloudChat.id,
      call_index: 2,
      tool_name: 'ext_skill_run',
      proposal_origin: 'native',
      args_digest: 'dr1',
      args_redacted_json: { skill_id: 'demo-skill', entrypoint: 'scripts/run.mjs' },
      target_paths_json: ['demo-skill', 'scripts/run.mjs'],
      permission_decision: 'allowed_extension_skill_run',
      status: 'ok',
      observation_json: {
        ok: true,
        skill_id: 'demo-skill',
        skill_version: '1.0.0',
        entrypoint: 'scripts/run.mjs',
        mode: 'read',
        execution_scope: 'macos_seatbelt',
        exit_code: 0,
        script_sha256: 'b'.repeat(64),
        hash_verified: true,
        stdout: 'RESULT_OK=42\nKEY_TEST=sk-or-v1-audit-secret-key-xyz987654321',
        stderr: 'WARN_LINE=none',
      },
      duration_ms: 25,
    });

    const mdRes = await reqJson(url, `/api/chats/${newCloudChat.id}/export?format=md`);
    assert.equal(mdRes.status, 200);
    assert.match(mdRes.rawText, /files_written=\[SKILL\.md, scripts\/run\.mjs\]/);
    assert.match(mdRes.rawText, /RESULT_OK=42/);
    assert.match(mdRes.rawText, /WARN_LINE=none/);
    assert.match(mdRes.rawText, /KEY_TEST=\[REDACTED_SECRET\]/);
    assert.equal(mdRes.rawText.includes('sk-or-v1-audit-secret-key-xyz987654321'), false);

    const jsonRes = await reqJson(url, `/api/chats/${newCloudChat.id}/export?format=json`);
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonRes.data.schema_version, 'vool-chat-audit-v1');
    assert.equal(jsonRes.data.totals.turn_count, 1);
    assert.equal(jsonRes.data.totals.tool_call_count, 2);
    assert.equal(jsonRes.data.totals.prompt_tokens, 1200);
    assert.equal(jsonRes.data.totals.cached_tokens, 900);
    assert.equal(jsonRes.data.totals.total_cost_usd, 0.0061);
    assert.equal(jsonRes.rawText.includes('sk-or-v1-audit-secret-key-xyz987654321'), false);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
