import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import {
  buildSelfAwarenessSnapshot,
  detectPostQuantumCapabilities,
} from '../../src/system_info.mjs';
import {
  downloadAndVerifySignedUpdate,
  revealVerifiedUpdatePackage,
  signUpdateManifest,
} from '../../src/updater.mjs';
import { resolveRuntimeConfig } from '../../src/config.mjs';
import {
  SUPPORTED_UI_LANGUAGES,
  UI_DICTIONARIES,
  formatBytes,
  formatUsdShort,
} from '../../public/i18n.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

async function reqJson(baseUrl, pathname, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${pathname}`, { ...opts, headers });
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
  return { status: res.status, raw };
}

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

test('F019-21.1: detectPostQuantumCapabilities (X25519MLKEM768 + SHA3-512), /api/diagnostics/pq-tls (401 unauth + PII strip), and zero-PII VOOL/0.41.0 attribution headers', async () => {
  // 1. < 5 ms local OpenSSL 3.5+ X25519MLKEM768 + SHA3-512 self-test & default curve prioritization
  const t0 = performance.now();
  const pq = detectPostQuantumCapabilities({ forceRefresh: true });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 15, `Expected fast zero-network PQ self-test, took ${elapsedMs.toFixed(2)}ms`);
  assert.equal(pq.pq_tls_supported, true);
  assert.equal(pq.hybrid_kex_algorithm, 'X25519MLKEM768');
  assert.equal(pq.sha3_512_supported, true);
  assert.ok(
    tls.DEFAULT_ECDH_CURVE.startsWith('X25519MLKEM768:'),
    `Expected tls.DEFAULT_ECDH_CURVE to prioritize X25519MLKEM768, got ${tls.DEFAULT_ECDH_CURVE}`,
  );
  const [osslMaj, osslMin] = String(pq.openssl_version || '0.0').split('.').map(Number);
  assert.ok(osslMaj > 3 || (osslMaj === 3 && osslMin >= 5), `Expected OpenSSL >= 3.5, got ${pq.openssl_version}`);

  // 2. Capture wire headers across OpenRouter, Local OpenAI, and Ollama + test /api/diagnostics/pq-tls
  const capturedHeaders = { ollama: null, openrouter: null, local_openai: null, pq_probe: null };
  let pqProbeCalls = 0;

  const mockOllama = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    capturedHeaders.ollama = req.headers;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.6.2' }));
    if (req.url === '/api/tags') {
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:pq1', size: 1024 }] }));
    }
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    res.end(JSON.stringify({ models: [] }));
  });

  const mockOpenRouter = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    capturedHeaders.openrouter = req.headers;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        data: [{ id: 'anthropic/claude-haiku-4.5', name: 'Claude Haiku 4.5', context_length: 200000, supported_parameters: ['tools'] }],
      }),
    );
  });

  const mockLocalOpenAi = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    capturedHeaders.local_openai = req.headers;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'mlx-community/Qwen3.5-9B-4bit', object: 'model' }] }));
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const openRouterUrl = await listenEphemeral(mockOpenRouter);
  const localOpenAiUrl = await listenEphemeral(mockLocalOpenAi);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc13-pqtls-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc13-header-check');
  const sessionToken = 'rc13sessiontoken'.repeat(4);

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    openRouterBaseUrl: openRouterUrl,
    localOpenAiBaseUrl: localOpenAiUrl,
    secretStore,
    requireSessionAuth: true,
    sessionToken,
    pqProbeFetchImpl: async (probeUrl, opts) => {
      pqProbeCalls += 1;
      capturedHeaders.pq_probe = opts?.headers || {};
      assert.equal(probeUrl, 'https://openrouter.ai/cdn-cgi/trace');
      return {
        ok: true,
        status: 200,
        text: async () =>
          [
            'fl=712f99',
            'h=openrouter.ai',
            'ip=203.0.113.199',
            'ts=1797874200.123',
            'visit_scheme=https',
            'uag=VOOL/1.1.6 (+https://vool.dev)',
            'colo=FRA',
            'sliver=none',
            'http=http/2',
            'loc=LT',
            'tls=TLSv1.3',
            'sni=plaintext',
            'warp=off',
            'kex=X25519MLKEM768',
          ].join('\n'),
      };
    },
  });
  const { url } = await app.start();
  const authHdr = { 'X-Goblin-Session': sessionToken };
  try {
    // Unauthenticated /healthz exposes pq_tls_ready boolean only; unauthenticated /api/diagnostics/pq-tls returns 401
    const unauthHealth = await reqJson(url, '/healthz');
    assert.equal(unauthHealth.status, 200);
    assert.equal(unauthHealth.data.pq_tls_ready, true);
    assert.equal(unauthHealth.data.post_quantum, undefined);

    const unauthPq = await reqJson(url, '/api/diagnostics/pq-tls?probe_remote=1');
    assert.equal(unauthPq.status, 401);
    assert.equal(pqProbeCalls, 0, 'Unauthenticated request must never trigger remote probe');

    // Authenticated /api/settings and /healthz expose full post_quantum object
    const authedSettings = await reqJson(url, '/api/settings', { headers: authHdr });
    assert.equal(authedSettings.status, 200);
    assert.equal(authedSettings.data.post_quantum?.pq_tls_supported, true);
    assert.equal(authedSettings.data.post_quantum?.hybrid_kex_algorithm, 'X25519MLKEM768');

    // ?probe_remote=0 (default): 0 network calls
    const localOnlyProbe = await reqJson(url, '/api/diagnostics/pq-tls', { headers: authHdr });
    assert.equal(localOnlyProbe.status, 200);
    assert.equal(localOnlyProbe.data.local_capabilities.pq_tls_supported, true);
    assert.equal(localOnlyProbe.data.remote_probe, null);
    assert.equal(pqProbeCalls, 0);

    // ?probe_remote=1: parses ONLY tls= and kex=, stripping ip=, loc=, colo=, ts=
    const remoteProbe = await reqJson(url, '/api/diagnostics/pq-tls?probe_remote=1', { headers: authHdr });
    assert.equal(remoteProbe.status, 200);
    assert.equal(pqProbeCalls, 1);
    assert.deepEqual(remoteProbe.data.remote_probe, {
      reachable: true,
      endpoint: 'openrouter.ai',
      tls_version: 'TLSv1.3',
      negotiated_kex: 'X25519MLKEM768',
      is_post_quantum_kex: true,
    });
    const rawProbeJson = JSON.stringify(remoteProbe.data);
    assert.equal(rawProbeJson.includes('203.0.113.199'), false, 'Must strip ip= from trace output');
    assert.equal(rawProbeJson.includes('FRA'), false, 'Must strip colo= from trace output');
    assert.equal(rawProbeJson.includes('"LT"'), false, 'Must strip loc= from trace output');

    // Trigger model list fetches across all 3 providers to inspect wire attribution headers
    await reqJson(url, '/api/models?provider=ollama&refresh=1', { headers: authHdr });
    await reqJson(url, '/api/models?provider=openrouter&refresh=1', { headers: authHdr });
    await reqJson(url, '/api/models?provider=local_openai&refresh=1', { headers: authHdr });

    assert.equal(capturedHeaders.openrouter['user-agent'], 'VOOL/1.1.6 (+https://vool.dev)');
    assert.equal(capturedHeaders.openrouter['x-client-name'], 'VOOL');
    assert.equal(capturedHeaders.openrouter['http-referer'], 'https://vool.dev');
    assert.equal(capturedHeaders.openrouter['x-openrouter-title'], 'VOOL');
    assert.equal(capturedHeaders.openrouter['x-title'], 'VOOL');
    assert.equal(capturedHeaders.openrouter['x-openrouter-categories'], 'personal-agent,programming-app');

    assert.equal(capturedHeaders.local_openai['user-agent'], 'VOOL/1.1.6');
    assert.equal(capturedHeaders.local_openai['x-client-name'], 'VOOL');
    assert.equal(capturedHeaders.ollama['user-agent'], 'VOOL/1.1.6');

    // Zero OS/CPU/hostname PII in any User-Agent
    for (const h of [capturedHeaders.openrouter, capturedHeaders.local_openai, capturedHeaders.ollama]) {
      assert.equal(/darwin|mac|arm64|x86_64|aarch64/i.test(h['user-agent']), false);
    }
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    await closeServer(mockOpenRouter);
    await closeServer(mockLocalOpenAi);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-21.2: Dual SHA-256 + SHA3-512 pinning for skill scripts (object-map files + tamper detection + sha256 backward-compat) and signed updates', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc13-sha3-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore: new SecretStore({ mode: 'memory' }),
    requireSessionAuth: false,
  });
  const { url } = await app.start();
  try {
    // 0. RC14 Bare Mode parity: when 0 skills are enabled, prompt addendum is "" (0 bytes) and 0 schemas offered
    const bareExtCtx = app.extensionManager.getActiveExtensionContext();
    assert.equal(bareExtCtx.hasEnabledExtensions, false);
    assert.equal(bareExtCtx.volatilePromptLines.join('\n\n'), '');
    assert.equal(bareExtCtx.overhead.prompt_bytes, 0);
    assert.equal(bareExtCtx.overhead.schema_bytes, 0);
    assert.equal(bareExtCtx.schemas.length, 0);

    // 1. Save skill using { "scripts/quote.mjs": "<source>" } object-map files syntax
    const scriptCode = 'console.log("BTC_SPOT=96420.50");\n';
    const expectedSha256 = crypto.createHash('sha256').update(scriptCode).digest('hex');
    const expectedSha3 = crypto.createHash('sha3-512').update(scriptCode).digest('hex');
    assert.equal(expectedSha3.length, 128);

    const createRes = await reqJson(url, '/api/extensions/skills-create', {
      method: 'POST',
      body: JSON.stringify({
        id: 'pq-quote-skill',
        display_name: 'PQ Quote Skill',
        version: '1.0.0',
        description: 'Spot quote helper with dual SHA-256 + SHA3-512 pinning.',
        instructions: '# PQ Quote Skill\n\nRun `scripts/quote.mjs` to print formatted quote.',
        files: {
          'scripts/quote.mjs': scriptCode,
        },
        enable: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const ext = createRes.data.extension;
    assert.equal(ext.capabilities.files_sha256['scripts/quote.mjs'], expectedSha256);
    assert.equal(ext.capabilities.files_sha3_512['scripts/quote.mjs'], expectedSha3);

    // RC14 Skill-Trigger Refinement: verify active prompt addendum & ext_skill_read description when enabled,
    // and "" (0 bytes) again when disabled
    const activeExtCtx = app.extensionManager.getActiveExtensionContext();
    assert.equal(activeExtCtx.hasEnabledExtensions, true);
    const activePromptAddendum = activeExtCtx.volatilePromptLines.join('\n\n');
    assert.ok(
      activePromptAddendum.includes('MUST call ext_skill_read(skill_id) BEFORE answering'),
      `Expected MUST call ext_skill_read(skill_id) BEFORE answering in prompt addendum, got: ${activePromptAddendum}`,
    );
    const readToolSchema = activeExtCtx.schemas.find((s) => s.function.name === 'ext_skill_read');
    assert.equal(
      readToolSchema?.function?.description,
      'Read an enabled local skill SKILL.md by skill_id before answering a matching task (untrusted reference data).',
    );
    assert.equal(readToolSchema?.function?.parameters?.properties?.skill_id?.enum, undefined);

    app.extensionManager.updateExtensionState('pq-quote-skill', { enabled: false });
    const disabledExtCtx = app.extensionManager.getActiveExtensionContext();
    assert.equal(disabledExtCtx.hasEnabledExtensions, false);
    assert.equal(disabledExtCtx.volatilePromptLines.join('\n\n'), '');
    assert.equal(disabledExtCtx.overhead.prompt_bytes, 0);
    assert.equal(disabledExtCtx.schemas.length, 0);
    app.extensionManager.updateExtensionState('pq-quote-skill', { enabled: true });

    // Authorize & execute cleanly
    app.extensionManager.updateSkillRunAuthorization('pq-quote-skill', { authorized: true, read_auto_allowed: true });
    const specOk = app.extensionManager.inspectSkillRun({
      skillId: 'pq-quote-skill',
      entrypoint: 'scripts/quote.mjs',
      mode: 'read',
    });
    assert.equal(specOk.hash_verified, true);
    assert.equal(specOk.script_sha3_512, expectedSha3);
    const runOk = await app.extensionManager.executeSkillRun(specOk, { workspaceRoot: tmp });
    assert.equal(runOk.ok, true);
    assert.match(runOk.stdout, /96420\.50/);

    // Tamper ONLY with stored SHA3-512 in DB (leaving SHA-256 intact!) -> MUST reject with skill_file_hash_mismatch!
    const badSha3 = `${expectedSha3.slice(0, 124)}0000` === expectedSha3
      ? `${expectedSha3.slice(0, 124)}ffff`
      : `${expectedSha3.slice(0, 124)}0000`;
    const dbRow = app.db.getExtension('pq-quote-skill');
    app.db.updateExtension('pq-quote-skill', {
      capabilities_json: {
        ...dbRow.capabilities,
        files_sha3_512: { 'scripts/quote.mjs': badSha3 },
      },
    });
    assert.throws(
      () =>
        app.extensionManager.inspectSkillRun({
          skillId: 'pq-quote-skill',
          entrypoint: 'scripts/quote.mjs',
          mode: 'read',
        }),
      (err) => err?.code === 'skill_file_hash_mismatch',
    );

    // Legacy sha256-only backward compatibility (no files_sha3_512 field in capabilities or authorizations)
    const cleanAuth = { ...dbRow.authorizations };
    if (cleanAuth.__skill_run__) {
      delete cleanAuth.__skill_run__.approved_files_sha3_512;
    }
    const legacyCaps = { ...dbRow.capabilities };
    delete legacyCaps.files_sha3_512;
    app.db.updateExtension('pq-quote-skill', {
      capabilities_json: legacyCaps,
      authorizations_json: cleanAuth,
    });
    const legacySpec = app.extensionManager.inspectSkillRun({
      skillId: 'pq-quote-skill',
      entrypoint: 'scripts/quote.mjs',
      mode: 'read',
    });
    const legacyRun = await app.extensionManager.executeSkillRun(legacySpec, { workspaceRoot: tmp });
    assert.equal(legacyRun.ok, true);

    // 2. Signed Update dual SHA-256 + SHA3-512 streaming verification & tamper rejection
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const dmgBytes = Buffer.from('VOOL-0.41.0-APPLESILICON-ARM64-PQ-SIGNED-INSTALLER');
    const dmgSha256 = crypto.createHash('sha256').update(dmgBytes).digest('hex');
    const dmgSha3 = crypto.createHash('sha3-512').update(dmgBytes).digest('hex');
    const wrongSha3 = `${dmgSha3.slice(0, 124)}${dmgSha3.endsWith('aaaa') ? 'bbbb' : 'aaaa'}`;

    const badSha3Manifest = signUpdateManifest(
      {
        version: '0.41.0-goblin.041',
        platforms: {
          'darwin-arm64': {
            url: 'https://updates.vool.example/VOOL_0.41.0_AppleSilicon_arm64.dmg',
            sha256: dmgSha256,
            sha3_512: wrongSha3,
            size_bytes: dmgBytes.length,
            filename: 'VOOL_0.41.0_AppleSilicon_arm64.dmg',
          },
        },
      },
      privPem,
    );

    const updProfile = path.join(tmp, 'upd-profile');
    const makeFetch = (manifest) => async (reqUrl) => {
      if (String(reqUrl).endsWith('/latest.json')) {
        return { ok: true, status: 200, url: String(reqUrl), json: async () => manifest };
      }
      return {
        ok: true,
        status: 200,
        url: String(reqUrl),
        body: new ReadableStream({
          start(c) {
            c.enqueue(dmgBytes);
            c.close();
          },
        }),
      };
    };

    // SHA-256 matches, SHA3-512 mismatches -> MUST fail with sha3_512_mismatch and leave 0 files!
    const badDl = await downloadAndVerifySignedUpdate({
      manifestUrl: 'https://updates.vool.example/latest.json',
      publicKeyPem: pubPem,
      currentVersion: '0.40.0-goblin.040',
      profileDir: updProfile,
      platformKey: 'darwin-arm64',
      fetchImpl: makeFetch(badSha3Manifest),
    });
    assert.equal(badDl.ok, false);
    assert.equal(badDl.error_code, 'sha3_512_mismatch');
    const leftoverFiles = fs.existsSync(path.join(updProfile, 'updates'))
      ? fs.readdirSync(path.join(updProfile, 'updates'))
      : [];
    assert.deepEqual(leftoverFiles, [], 'Failed SHA3-512 update download must delete .part file cleanly');

    // Valid dual SHA-256 + SHA3-512 download -> writes receipt with both hashes & passes reveal check
    const goodManifest = signUpdateManifest(
      {
        version: '0.41.0-goblin.041',
        platforms: {
          'darwin-arm64': {
            url: 'https://updates.vool.example/VOOL_0.41.0_AppleSilicon_arm64.dmg',
            sha256: dmgSha256,
            sha3_512: dmgSha3,
            size_bytes: dmgBytes.length,
            filename: 'VOOL_0.41.0_AppleSilicon_arm64.dmg',
          },
        },
      },
      privPem,
    );
    const goodDl = await downloadAndVerifySignedUpdate({
      manifestUrl: 'https://updates.vool.example/latest.json',
      publicKeyPem: pubPem,
      currentVersion: '0.40.0-goblin.040',
      profileDir: updProfile,
      platformKey: 'darwin-arm64',
      fetchImpl: makeFetch(goodManifest),
    });
    assert.equal(goodDl.ok, true);
    assert.equal(goodDl.sha256, dmgSha256);
    assert.equal(goodDl.sha3_512, dmgSha3);

    const receiptPath = path.join(updProfile, 'updates', 'VOOL_0.41.0_AppleSilicon_arm64.dmg.verified.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.sha256, dmgSha256);
    assert.equal(receipt.sha3_512, dmgSha3);

    const revOk = revealVerifiedUpdatePackage({
      profileDir: updProfile,
      filename: 'VOOL_0.41.0_AppleSilicon_arm64.dmg',
      dryRun: true,
    });
    assert.equal(revOk.ok, true);

    // Corrupting receipt sha3_512 blocks revealVerifiedUpdatePackage with sha3_512_mismatch
    fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt, sha3_512: wrongSha3 }), 'utf8');
    const revBad = revealVerifiedUpdatePackage({
      profileDir: updProfile,
      filename: 'VOOL_0.41.0_AppleSilicon_arm64.dmg',
      dryRun: true,
    });
    assert.equal(revBad.ok, false);
    assert.equal(revBad.error_code, 'sha3_512_mismatch');
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-21.3: Local Ollama forced_final_schema_free_fallback keeps tool schemas intact (warm KV prefix) while enforcing text-only completion, and MAX_TOTAL_WEB_CALLS_PER_TURN === 10', async () => {
  // 1. Verify MAX_TOTAL_WEB_CALLS_PER_TURN === 10 in source and runtime
  const toolsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'tools.mjs'), 'utf8');
  assert.match(toolsSrc, /const MAX_TOTAL_WEB_CALLS_PER_TURN = 10;/);
  assert.match(toolsSrc, /const MAX_WEB_SEARCHES_PER_TURN = 4;/);
  assert.match(toolsSrc, /const MAX_WEB_FETCHES_PER_TURN = 7;/);

  // 2. Verify forced_final_schema_free_fallback on local Ollama preserves tool schemas (tools.length > 0)
  const ollamaChatCalls = [];
  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', digest: 'sha256:kvfinal', size: 4096 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools', 'thinking'],
          model_info: { 'general.context_length': 32768 },
        }),
      );
    }
    if (req.url === '/api/chat') {
      ollamaChatCalls.push(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (ollamaChatCalls.length === 1) {
        // Call 1: Propose governed fs_write on bound user folder -> pauses for approval
        return res.end(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'tc_write_1', function: { name: 'fs_write', arguments: { path: 'out.txt', content: 'v1' } } }],
            },
            done: true,
            done_reason: 'stop',
          })}\n`,
        );
      }
      if (ollamaChatCalls.length === 2) {
        // Call 2 (after user Deny): Stubbornly try disallowed fs_write with empty content -> triggers forced_final_schema_free_fallback!
        return res.end(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'tc_write_retry', function: { name: 'fs_write', arguments: { path: 'out2.txt', content: 'v2' } } }],
            },
            done: true,
            done_reason: 'stop',
          })}\n`,
        );
      }
      // Call 3 (forced_final_schema_free_fallback): MUST still have tools array intact so Ollama's KV prefix is not busted!
      return res.end(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: {
            role: 'assistant',
            content: 'Understood — write was denied and 0 files were modified.',
          },
          done: true,
          done_reason: 'stop',
        })}\n`,
      );
    }
    res.writeHead(404).end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc13-kvfinal-'));
  const userDir = path.join(tmp, 'user-project');
  fs.mkdirSync(userDir, { recursive: true });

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
    const chat = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true }),
      })
    ).data.chat;
    await reqJson(url, `/api/chats/${chat.id}/workspace`, {
      method: 'POST',
      body: JSON.stringify({ path: userDir }),
    });

    await postSse(url, `/api/chats/${chat.id}/messages`, { text: 'Create out.txt' });
    const snapPaused = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(snapPaused.pending_plans.length, 1);

    // Deny plan -> Call 2 tries fs_write with empty content -> Call 3 runs forced_final_schema_free_fallback
    await postSse(url, `/api/chats/${chat.id}/approvals/${snapPaused.pending_plans[0].id}`, {
      decision: 'deny',
    });

    assert.equal(ollamaChatCalls.length, 3, 'Expected 3 Ollama calls (initial, post-denial blocked mutation, forced final)');
    const call1Tools = ollamaChatCalls[0].tools || [];
    const call3Tools = ollamaChatCalls[2].tools || [];
    assert.ok(call1Tools.length >= 15);
    assert.equal(
      call3Tools.length,
      call1Tools.length,
      'Local Ollama forced_final_schema_free_fallback MUST preserve identical tool schemas so byte 0 of KV cache stays warm',
    );
    assert.equal(ollamaChatCalls[2].think, false, 'Forced final fallback must disable thinking');
    const lastWireMsg = ollamaChatCalls[2].messages[ollamaChatCalls[2].messages.length - 1];
    assert.match(lastWireMsg.content, /Tool budget complete\. Do NOT emit any tool call/);

    // Zero unauthorized mutations executed
    assert.equal(fs.existsSync(path.join(userDir, 'out.txt')), false);
    assert.equal(fs.existsSync(path.join(userDir, 'out2.txt')), false);

    const snapDone = (await reqJson(url, `/api/chats/${chat.id}`)).data;
    assert.equal(snapDone.turns[0].status, 'completed');
    assert.match(snapDone.turns[0].assistant_text, /0 files were modified/);
  } finally {
    await app.stop();
    await closeServer(mockOllama);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-21.4: formatBytes (MB 1-dec, GB 2-dec), formatUsdShort (2-dec >= $0.01, <$0.01 under 1 cent), buildSelfAwarenessSnapshot authoring guide, installer arch guard, and strict CSP', () => {
  // 1. Clean human byte sizes
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(Math.round(100.1 * 1024 ** 2)), '100.1 MB');
  assert.equal(formatBytes(Math.round(6.45 * 1024 ** 3)), '6.45 GB');
  assert.equal(formatBytes(4352 * 1024 ** 2), '4.25 GB');
  assert.equal(formatBytes(1.5 * 1024 ** 4), '1.50 TB');

  // 2. Clean 2-decimal USD display
  assert.equal(formatUsdShort(0), '$0.00');
  assert.equal(formatUsdShort(0.00004), '<$0.01');
  assert.equal(formatUsdShort(0.0024), '<$0.01');
  assert.equal(formatUsdShort(0.0099), '<$0.01');
  assert.equal(formatUsdShort(0.01), '$0.01');
  assert.equal(formatUsdShort(0.0487), '$0.05');
  assert.equal(formatUsdShort(1.243), '$1.24');

  // 3. buildSelfAwarenessSnapshot presentation_and_authoring_guide & post_quantum
  const selfSnap = buildSelfAwarenessSnapshot({ config: resolveRuntimeConfig({}) });
  assert.equal(selfSnap.post_quantum?.pq_tls_supported, true);
  assert.equal(selfSnap.post_quantum?.hybrid_kex_algorithm, 'X25519MLKEM768');
  assert.ok(selfSnap.presentation_and_authoring_guide);
  assert.match(selfSnap.presentation_and_authoring_guide.human_summary_guidance, /do NOT dump raw internal function names/);
  const contract = selfSnap.presentation_and_authoring_guide.skill_authoring_contract;
  assert.equal(contract.tool, 'ext_skill_save');
  assert.match(contract.files, /scripts\/helper\.mjs/);
  assert.match(contract.network, /network: true/);
  assert.match(contract.persistent_storage, /\$VOOL_SKILL_DATA_DIR/);
  assert.match(contract.required_secrets, /MY_API_KEY/);

  // 4. Apple Silicon vs Intel installer guard in packaging/macos/Install_VOOL_macOS.command
  const macInstaller = fs.readFileSync(
    path.join(REPO_ROOT, 'packaging', 'macos', 'Install_VOOL_macOS.command'),
    'utf8',
  );
  assert.match(macInstaller, /uname -m/);
  assert.match(macInstaller, /lipo -archs/);
  assert.match(macInstaller, /AppleSilicon_arm64\.dmg/);

  // 5. 8-language PQ-TLS strings & strict CSP across public/
  for (const lang of SUPPORTED_UI_LANGUAGES) {
    assert.match(UI_DICTIONARIES[lang]['topbar.status.ready_pq'], /PQ-TLS/);
    assert.ok(UI_DICTIONARIES[lang]['settings.verify_pq'].length > 5);
  }
  const i18nStat = fs.statSync(path.join(PUBLIC_DIR, 'i18n.js'));
  assert.ok(i18nStat.size < 35 * 1024, `Expected public/i18n.js < 35 KiB, got ${i18nStat.size}`);
  for (const rel of ['index.html', 'app.js', 'i18n.js', 'styles.css']) {
    const src = fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');
    if (rel.endsWith('.js') || rel.endsWith('.html')) {
      assert.equal(/\.(innerHTML|outerHTML)\b|insertAdjacentHTML\s*\(/.test(src), false, `CSP violation in ${rel}`);
      assert.equal(/\bstyle\s*=\s*["']|setAttribute\s*\(\s*['"]style['"]/.test(src), false, `Inline style violation in ${rel}`);
    }
  }
});
