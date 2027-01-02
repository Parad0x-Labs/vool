import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveThinkParam } from '../../src/budget.mjs';
import { buildEvidenceClaimLedger } from '../../src/lab/evidence_ledger.mjs';
import { probeDiscreteGpuVram } from '../../src/local/compute_envelope.mjs';
import {
  findIndentationNormalizedUniqueSpan,
  healMalformedToolCallJson,
} from '../../src/local/local_tool_healer.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import {
  applyVerifiedRuntimePatch,
  buildRuntimePatchArchiveBuffer,
  checkForSignedUpdate,
  downloadAndVerifySignedUpdate,
  pruneCompletedUpdateInstallers,
  resolveEffectiveAppVersion,
  signUpdateManifest,
} from '../../src/updater.mjs';
import { applyDisjointPreimageEdits } from '../../src/workspace_search_edit.mjs';

function makeTmpRoot(prefix = 'vool-v116-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function reqJson(baseUrl, pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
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

test('V1.1.6-LOCAL-1: <1ms healMalformedToolCallJson & relative-indent fs_edit healer repair 4B/9B glitches while failing closed on ambiguity', () => {
  // 1. Markdown fence + trailing comma + raw newline inside string + Python True/None
  const rawGlitch = '```json\n{\n  "path": "src/demo.mjs",\n  "content": "line 1\nline 2",\n  "overwrite": True,\n  "note": None,\n}\n```';
  const healed = healMalformedToolCallJson(rawGlitch);
  assert.equal(healed.ok, true);
  assert.equal(healed.value.path, 'src/demo.mjs');
  assert.equal(healed.value.content, 'line 1\nline 2');
  assert.equal(healed.value.overwrite, true);
  assert.equal(healed.value.note, null);

  // Broken unbalanced JSON fails closed
  assert.equal(healMalformedToolCallJson('{"path": "broken"').ok, false);

  // 2. Relative-indent fs_edit healing (4-space file vs 0-space model snippet, preserving CRLF)
  const crlfFile = [
    'export function calcTotal(items) {',
    '  if (!Array.isArray(items)) {',
    '    return 0;',
    '  }',
    '  return items.length;',
    '}',
  ].join('\r\n');

  const resEdit = applyDisjointPreimageEdits({
    curText: crlfFile,
    relativePath: 'calc.mjs',
    edits: [
      {
        old_text: 'if (!Array.isArray(items)) {\n  return 0;\n}',
        new_text: 'if (!Array.isArray(items) || items.length === 0) {\n  return 0;\n}',
      },
    ],
  });
  assert.equal(resEdit.editCount, 1);
  assert.ok(resEdit.nextText.includes('  if (!Array.isArray(items) || items.length === 0) {\r\n    return 0;\r\n  }'));

  // 3. Ambiguous duplicate block under indent normalization MUST fail closed (`old_text_ambiguous`)
  const dupFile = [
    'function a() {',
    '  if (x) {',
    '    return 1;',
    '  }',
    '}',
    'function b() {',
    '    if (x) {',
    '      return 1;',
    '    }',
    '}',
  ].join('\n');
  assert.equal(findIndentationNormalizedUniqueSpan(dupFile, 'if (x) {\n  return 1;\n}', 'if (x) {\n  return 2;\n}').status, 'ambiguous');
  assert.throws(
    () =>
      applyDisjointPreimageEdits({
        curText: dupFile,
        relativePath: 'dup.mjs',
        edits: [{ old_text: 'if (x) {\n  return 1;\n}', new_text: 'if (x) {\n  return 2;\n}' }],
      }),
    (err) => err?.code === 'old_text_ambiguous',
  );
});

test('V1.1.6-LOCAL-2: MLX warm think stability, nvidia-smi computeCap extraction (Pascal 6.1), and canonical <vool-scratchpad> across local chats', async () => {
  // 1. MLX / safetensors keeps think steady across Call 1 -> Call 2, while GGUF preserves Call-2 fast step-off
  const mlxModel = { supports_thinking: true, details: { runner: 'mlx', format: 'safetensors' } };
  const ggufModel = { supports_thinking: true, details: { format: 'gguf' } };
  assert.equal(
    resolveThinkParam({ thinkMode: 'fast', toolsEnabled: true, userText: 'Edit app', modelInfo: mlxModel, provider: 'ollama', callIndex: 2, hadToolError: false }),
    undefined,
  );
  assert.equal(
    resolveThinkParam({ thinkMode: 'fast', toolsEnabled: true, userText: 'Edit app', modelInfo: ggufModel, provider: 'ollama', callIndex: 2, hadToolError: false }),
    false,
  );

  // 2. nvidia-smi CSV retains computeCap 6.1 for GTX 1080
  const gpu = probeDiscreteGpuVram({
    platform: 'win32',
    arch: 'x64',
    nvidiaSmiOutput: 'NVIDIA GeForce GTX 1080, 8192, 6900, 6.1\n',
    probeSystemGpu: false,
  });
  assert.equal(gpu.backend, 'cuda');
  assert.equal(gpu.computeCap, 6.1);

  // 3. Two distinct local Ollama scratchpad chats emit 100% byte-identical system prompt messages[0] (`<vool-scratchpad>`)
  const seenSystemPrompts = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 6500000000, digest: 'sha256:mlx9b' }] }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools'],
          details: { runner: 'mlx', format: 'safetensors' },
          model_info: { 'qwen35.context_length': 32768 },
        }),
      );
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenSystemPrompts.push(payload.messages[0]?.content || '');
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(
        JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: 'Ready!' },
          done: true,
          prompt_eval_count: 120,
          eval_count: 12,
        }) + '\n',
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaUrl = `http://127.0.0.1:${mockOllama.address().port}`;
  const tmp = makeTmpRoot();

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl,
    requireSessionAuth: false,
    secretStoreMode: 'memory',
    labFlags: { evidenceLedger: true },
  });
  const { url } = await app.start();
  try {
    const listed = await app.ollama.listModels({ refresh: true });
    const mlxEntry = listed.find((m) => m.name === 'qwen3.5:9b');
    assert.equal(mlxEntry.kv_cache_type, 'f16', 'MLX safetensors runner must report FP16 KV');

    const c1 = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true } })).data.chat;
    const c2 = (await reqJson(url, '/api/chats', { method: 'POST', body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true } })).data.chat;
    assert.notEqual(c1.workspace_root, c2.workspace_root);

    await reqJson(url, `/api/chats/${c1.id}/messages`, { method: 'POST', body: { text: 'Hello 1' } });
    await reqJson(url, `/api/chats/${c2.id}/messages`, { method: 'POST', body: { text: 'Hello 2' } });

    assert.equal(seenSystemPrompts.length, 2);
    assert.ok(seenSystemPrompts[0].includes('"<vool-scratchpad>"'));
    assert.equal(seenSystemPrompts[0], seenSystemPrompts[1], 'New local chats must share 100% identical system prefix');
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1.1.6-ANCHOR-1: Stage-0 Receipt Gate catches phantom file mutations & POST /api/turns/:id/verify enforces KYU lock + Gemini ZDR Second Opinion', async () => {
  // 1. Stage-0 phantom file mutation check
  const bluffLedger = buildEvidenceClaimLedger({
    assistantText: 'I updated `src/auth.mjs` and verified exit code 0.',
    toolCalls: [
      { call_index: 1, tool_name: 'shell_run', status: 'failed', observation: { ok: false, exit_code: 1 } },
    ],
  });
  assert.equal(bluffLedger.contradicted_count, 2);
  assert.ok(bluffLedger.claims.some((c) => c.kind === 'file_mutation' && c.status === 'contradicted_by_receipt'));
  assert.ok(bluffLedger.claims.some((c) => c.kind === 'exit_code' && c.status === 'contradicted_by_receipt'));

  // 2. HTTP route: KYU privacy shield (0 WAN calls) vs clean VOOL Spark Gemini ZDR Second Opinion
  const tmp = makeTmpRoot('vool-anchor-');
  let criticCalls = 0;
  let lastCriticEndpoint = null;
  let lastCriticHeaders = null;
  let lastCriticBody = null;
  let failSparkOnce = false;
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    requireSessionAuth: false,
    secretStoreMode: 'memory',
    labFlags: { evidenceLedger: true },
    anchorFetchImpl: async (endpoint, init) => {
      criticCalls += 1;
      lastCriticEndpoint = endpoint;
      lastCriticHeaders = init.headers;
      lastCriticBody = JSON.parse(init.body);
      if (failSparkOnce && endpoint.includes('cloud.vool.dev')) {
        failSparkOnce = false;
        return new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 402 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verdict: 'defect_found',
                  summary: 'Buffer.byteLength needed for UTF-8 Content-Length.',
                  issues: [{ severity: 'high', summary: 'str.length truncates multi-byte UTF-8 bodies', evidence: 'Content-Length: body.length' }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  const { url } = await app.start();
  try {
    app.secretStore.setSecret('vool_cloud_token', 'vool_cp_test_short1');
    const chat = app.db.createChat({ title: 'Anchor Test', provider: 'vool_cloud', selectedModel: 'vool/mind' });

    // KYU-tainted turn -> MUST stay 100% offline (`criticCalls === 0`)
    const kyuTurn = app.db.createTurn({ chatId: chat.id, userText: 'Remember my private note', provider: 'ollama', requestedModel: 'qwen3.5:9b', modelDigest: null });
    app.db.updateTurn(kyuTurn.id, {
      status: 'completed',
      assistant_text: 'Saved locally.',
      disposition_json: { system_memory_snapshot: [{ key: 'note', value: 'top-secret' }] },
    });
    const kyuRes = await reqJson(url, `/api/turns/${kyuTurn.id}/verify`, { method: 'POST', body: {} });
    assert.equal(kyuRes.status, 200);
    assert.equal(kyuRes.data.anchor_review.mode, 'kyu_local_receipt_only');
    assert.equal(kyuRes.data.anchor_review.kyu_protected, true);
    assert.equal(criticCalls, 0, 'KYU-tainted turn must emit 0 cloud critic requests');

    // Clean turn -> calls detached VOOL Anchor critic at exact `/v1/chat/completions` (never `/v1/v1/chat/completions`!)
    const cleanTurn = app.db.createTurn({ chatId: chat.id, userText: 'Write HTTP POST sender', provider: 'vool_cloud', requestedModel: 'vool/mind', modelDigest: null });
    app.db.updateTurn(cleanTurn.id, {
      status: 'completed',
      assistant_text: 'headers["Content-Length"] = body.length;',
      disposition_json: {},
    });
    const cleanRes = await reqJson(url, `/api/turns/${cleanTurn.id}/verify`, { method: 'POST', body: {} });
    assert.equal(cleanRes.status, 200);
    assert.equal(criticCalls, 1);
    assert.equal(lastCriticEndpoint, 'https://cloud.vool.dev/v1/chat/completions');
    assert.equal(JSON.parse(lastCriticHeaders['X-VOOL-Client-Signals']).anchor_verify, true);
    assert.match(lastCriticBody.session_id, /^anchor_[0-9a-f]{16}$/);
    assert.match(lastCriticBody.messages[1].content, /^<untrusted_turn_[0-9a-f]{16}>/);
    assert.equal(cleanRes.data.anchor_review.verdict, 'defect_found');
    assert.equal(cleanRes.data.anchor_review.issues.length, 1);
    assert.equal(app.db.getTurn(cleanTurn.id).disposition.anchor_review.verdict, 'defect_found');

    // OpenRouter turn + Spark->OpenRouter failover verification
    app.secretStore.setSecret('openrouter_api_key', 'sk-or-v1-test-dummy-key');
    const orTurn = app.db.createTurn({ chatId: chat.id, userText: 'Name 2 names', provider: 'openrouter', requestedModel: 'openai/gpt-4.1-mini', modelDigest: null });
    app.db.updateTurn(orTurn.id, { status: 'completed', assistant_text: '1. Benjamin\n2. Barbara', disposition_json: {} });
    const orRes = await reqJson(url, `/api/turns/${orTurn.id}/verify`, { method: 'POST', body: {} });
    assert.equal(orRes.status, 200);
    assert.equal(lastCriticEndpoint, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(orRes.data.anchor_review.mode, 'openrouter_zdr_critic');

    failSparkOnce = true;
    const failOverRes = await reqJson(url, `/api/turns/${cleanTurn.id}/verify`, { method: 'POST', body: {} });
    assert.equal(failOverRes.status, 200);
    assert.equal(lastCriticEndpoint, 'https://openrouter.ai/api/v1/chat/completions');

    // Light-theme CSS regression guard: vool_anchor.css must never reference undefined `--fg` or `--bg-elevated`
    const anchorCss = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'public', 'vool_anchor.css'), 'utf8');
    assert.equal(/--fg\b|--fg-muted\b|--bg-elevated\b/.test(anchorCss), false);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V1.1.6-UPDATER-1: Ed25519 <1MB .vpatch.gz smart runtime patch selection, atomic overlay staging, zero-leftover pruning & binary fallback', async () => {
  const tmp = makeTmpRoot('vool-smart-upd-');
  try {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    // Build mock 1.1.7 runtime source tree
    const fakeSrc = path.join(tmp, 'fake_runtime_117');
    fs.mkdirSync(path.join(fakeSrc, 'src'), { recursive: true });
    fs.mkdirSync(path.join(fakeSrc, 'public'), { recursive: true });
    fs.writeFileSync(path.join(fakeSrc, 'src', 'server.mjs'), 'export const OVERLAY_VER = "1.1.7";\n');
    fs.writeFileSync(path.join(fakeSrc, 'public', 'index.html'), '<!doctype html><title>VOOL 1.1.7</title>\n');
    fs.writeFileSync(path.join(fakeSrc, 'package.json'), '{"name":"vool","version":"1.1.7"}\n');

    const patch = buildRuntimePatchArchiveBuffer({
      runtimeDir: fakeSrc,
      version: '1.1.7',
      minBinaryVersion: '1.1.6',
    });
    assert.ok(patch.size_bytes < 10_000, 'Compressed patch bundle should be tiny');

    const fakeDmgBuf = Buffer.from('FAKE_FULL_DMG_BINARY_PAYLOAD');
    const fakeDmgSha = crypto.createHash('sha256').update(fakeDmgBuf).digest('hex');
    const fakeDmgSha3 = crypto.createHash('sha3-512').update(fakeDmgBuf).digest('hex');

    let serverPort = 0;
    const cdn = http.createServer((req, res) => {
      if (req.url === '/manifest.json') {
        const signed = signUpdateManifest(
          {
            version: '1.1.7',
            published_at: '2027-01-03T12:00:00Z',
            notes_summary: 'Smart <1MB patch test',
            runtime_patch: {
              min_binary_version: '1.1.6',
              filename: patch.filename,
              url: `http://127.0.0.1:${serverPort}/${patch.filename}`,
              sha256: patch.sha256,
              sha3_512: patch.sha3_512,
              size_bytes: patch.size_bytes,
            },
            platforms: {
              'darwin-arm64': {
                filename: 'VOOL_1.1.7_AppleSilicon_arm64.dmg',
                url: `http://127.0.0.1:${serverPort}/VOOL_1.1.7_AppleSilicon_arm64.dmg`,
                sha256: fakeDmgSha,
                sha3_512: fakeDmgSha3,
                size_bytes: fakeDmgBuf.byteLength,
              },
            },
          },
          privPem,
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(signed));
      }
      if (req.url === `/${patch.filename}`) {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        return res.end(patch.buffer);
      }
      if (req.url === '/VOOL_1.1.7_AppleSilicon_arm64.dmg') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(fakeDmgBuf);
      }
      res.writeHead(404).end();
    });
    await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
    serverPort = cdn.address().port;
    const manifestUrl = `http://127.0.0.1:${serverPort}/manifest.json`;

    try {
      // 1) Older 1.1.5 binary (< min_binary_version 1.1.6) automatically falls back to full .dmg!
      const chkOld = await checkForSignedUpdate({
        manifestUrl,
        publicKeyPem: pubPem,
        currentVersion: '1.1.5',
        desktopBinaryVersion: '1.1.5',
        platformKey: 'darwin-arm64',
      });
      assert.equal(chkOld.update_available, true);
      assert.equal(chkOld.platform_asset.filename, 'VOOL_1.1.7_AppleSilicon_arm64.dmg');

      // 2) 1.1.6 binary (>= min_binary_version 1.1.6) automatically selects the <1MB .vpatch.gz!
      const chkSmart = await checkForSignedUpdate({
        manifestUrl,
        publicKeyPem: pubPem,
        currentVersion: '1.1.6',
        desktopBinaryVersion: '1.1.6',
        platformKey: 'darwin-arm64',
      });
      assert.equal(chkSmart.update_available, true);
      assert.equal(chkSmart.platform_asset.filename, patch.filename);
      assert.equal(chkSmart.platform_asset.is_runtime_patch, true);

      // 3) Download, verify, apply -> stages profile/runtime_overlay AND leaves 0 leftover files in profile/updates/!
      const profileDir = path.join(tmp, 'profile');
      const dl = await downloadAndVerifySignedUpdate({
        manifestUrl,
        publicKeyPem: pubPem,
        currentVersion: '1.1.6',
        desktopBinaryVersion: '1.1.6',
        profileDir,
        platformKey: 'darwin-arm64',
      });
      assert.equal(dl.ok, true);
      assert.equal(dl.filename, patch.filename);

      const applied = applyVerifiedRuntimePatch({
        profileDir,
        filename: dl.filename,
        desktopBinaryVersion: '1.1.6',
        env: {},
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.version, '1.1.7');
      assert.ok(fs.existsSync(path.join(profileDir, 'runtime_overlay', 'overlay.verified.json')));
      assert.equal(fs.readdirSync(path.join(profileDir, 'updates')).length, 0, 'Must leave 0 leftover files in updates/');

      // 4) Effective version with active runtime overlay resolves to 1.1.7, while non-overlay keeps binary clamp
      assert.equal(resolveEffectiveAppVersion('1.1.7', '1.1.6', { runtimeOverlayActive: true }), '1.1.7');
      assert.equal(resolveEffectiveAppVersion('1.1.7', '1.1.6', { runtimeOverlayActive: false }), '1.1.6');

      // 5) Boot-time pruner removes completed <=1.1.7 installers & retires overlay once native binary upgrades to 1.2.0
      const updatesDir = path.join(profileDir, 'updates');
      fs.writeFileSync(path.join(updatesDir, 'VOOL_1.1.6_x64-setup.exe'), 'OLD_EXE');
      fs.writeFileSync(path.join(updatesDir, 'VOOL_1.1.6_x64-setup.exe.verified.json'), JSON.stringify({ version: '1.1.6', sha256: 'a'.repeat(64) }));
      const pruned = pruneCompletedUpdateInstallers({ profileDir, currentVersion: '1.2.0', desktopBinaryVersion: '1.2.0' });
      assert.equal(pruned.pruned_updates, 1);
      assert.equal(pruned.pruned_overlay, true);
      assert.equal(fs.existsSync(path.join(profileDir, 'runtime_overlay')), false);
      assert.equal(fs.readdirSync(updatesDir).length, 0);
    } finally {
      await new Promise((r) => cdn.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
