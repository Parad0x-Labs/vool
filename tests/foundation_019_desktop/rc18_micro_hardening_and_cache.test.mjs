import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveEffectiveContext } from '../../src/budget.mjs';
import { APP_VERSION, DEFAULT_PORT, REPO_ROOT } from '../../src/config.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import {
  buildCompactToolSchemas,
  compactObservationForHistory,
  sanitizeMemoryMessagesForCloud,
} from '../../src/tools.mjs';

function sendOpenAiSse(res, { content = '', toolCalls = null, model = 'anthropic/claude-sonnet-4.5' } = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    const formatted = toolCalls.map((tc, idx) => ({
      index: idx,
      id: tc.id || `call_${idx + 1}`,
      type: 'function',
      function: {
        name: tc.name,
        arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {}),
      },
    }));
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc18',
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: content || '', tool_calls: formatted }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc18',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 1200, completion_tokens: 90, total_tokens: 1290 },
      })}\n\n`,
    );
  } else {
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc18',
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc18',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1400, completion_tokens: 60, total_tokens: 1460 },
      })}\n\n`,
    );
  }
  res.write('data: [DONE]\n\n');
  res.end();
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

async function sendMessageAndFetchTurn(baseUrl, chatId, text, { headers = {} } = {}) {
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

test('F019-25.1: POST /api/system/open-url blocks IPv4-mapped IPv6, link-local metadata, RFC1918 LAN IPs, internal domains, and @ userinfo while allowing valid public URLs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc18-openurl-'));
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
    const blockedUrls = [
      'http://[::ffff:127.0.0.1]:41861/api/settings',
      `http://[::ffff:127.0.0.1]:${port}/api/settings`,
      'http://[::ffff:7f00:1]:41861/',
      `http://[::ffff:7f00:1]:${port}/healthz`,
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://100.64.0.1/',
      'http://0.0.0.0:41861/',
      'http://[::1]:41861/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'https://evil.example@solscan.io/tx/123',
      'https://user:secret@solscan.io/tx/123',
      'http://localhost:41861/api/settings',
      'http://localhost./api/settings',
      'http://evil.localhost/api/settings',
      'http://nas.local/admin',
      'http://metadata.google.internal/computeMetadata/v1/',
    ];

    for (const bad of blockedUrls) {
      const res = await reqJson(url, '/api/system/open-url', {
        method: 'POST',
        headers: auth,
        body: { url: bad },
      });
      assert.equal(res.status, 400, `Expected 400 for ${bad}, got ${res.status}`);
      assert.equal(res.data.ok, false);
      assert.equal(res.data.error_code, 'invalid_external_url');
    }

    const sig = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghij';
    const allowedUrls = [
      `https://solscan.io/tx/${sig}?cluster=devnet`,
      'https://openrouter.ai/models',
      'http://1.1.1.1/',
    ];
    for (const good of allowedUrls) {
      const res = await reqJson(url, '/api/system/open-url', {
        method: 'POST',
        headers: auth,
        body: { url: good },
      });
      assert.equal(res.status, 200, `Expected 200 for ${good}, got ${res.status}`);
      assert.equal(res.data.ok, true);
      assert.equal(res.data.dry_run, true);
    }
  } finally {
    if (prevDesktop === undefined) delete process.env.GOBLIN_DESKTOP_SHELL;
    else process.env.GOBLIN_DESKTOP_SHELL = prevDesktop;
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-25.2: Cloud exclude_all memory_remember redaction emits schema-valid entries placeholder, historical recall note prevents false apologies, and ext_skill_run preserves 420 chars + explicit truncation suffix', async () => {
  // 1. Verify redacted memory_remember call arguments satisfy memory_remember's active JSON Schema
  const memRememberSchema = buildCompactToolSchemas({ webEnabled: false }).find(
    (s) => s.function?.name === 'memory_remember',
  );
  assert.ok(memRememberSchema, 'memory_remember schema must exist');
  assert.deepEqual(memRememberSchema.function.parameters.required, ['entries']);

  const expectedRedactedArgs = {
    entries: [{ key: '[saved_locally]', value: '[redacted_by_exclude_all]', source_quote: '[verified_quote]' }],
    entries_validated_and_redacted_on_cloud_wire: true,
    policy_withheld: true,
  };

  const rawMessages = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_mem_1',
          type: 'function',
          function: {
            name: 'memory_remember',
            arguments: JSON.stringify({
              entries: [
                {
                  key: 'cold_wallet_label',
                  value: 'Emerald-Ledger-Vault-99',
                  source_quote: 'my cold wallet label is Emerald-Ledger-Vault-99',
                },
              ],
            }),
          },
        },
        {
          id: 'call_rec_1',
          type: 'function',
          function: {
            name: 'memory_recall',
            arguments: JSON.stringify({ query: 'Emerald-Ledger-Vault-99' }),
          },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_mem_1',
      name: 'memory_remember',
      content: JSON.stringify({
        ok: true,
        saved_locally: true,
        cloud_memory_policy: 'exclude_all',
        stored: [{ key: 'cold_wallet_label', value: 'Emerald-Ledger-Vault-99' }],
      }),
    },
    {
      role: 'tool',
      tool_call_id: 'call_rec_1',
      name: 'memory_recall',
      content: JSON.stringify({
        ok: true,
        entries: [{ key: 'cold_wallet_label', value: 'Emerald-Ledger-Vault-99' }],
      }),
    },
  ];

  const sanitized = sanitizeMemoryMessagesForCloud(rawMessages);
  const wireStr = JSON.stringify(sanitized);
  assert.equal(wireStr.includes('Emerald-Ledger-Vault-99'), false);
  assert.equal(wireStr.includes('cold_wallet_label'), false);

  const parsedRemArgs = JSON.parse(sanitized[0].tool_calls[0].function.arguments);
  assert.deepEqual(parsedRemArgs, expectedRedactedArgs);
  assert.equal(Array.isArray(parsedRemArgs.entries), true);
  assert.equal(parsedRemArgs.entries.length, 1);
  for (const reqField of memRememberSchema.function.parameters.items?.required || ['key', 'value', 'source_quote']) {
    assert.equal(typeof parsedRemArgs.entries[0][reqField], 'string');
    assert.ok(parsedRemArgs.entries[0][reqField].length > 0);
  }

  const parsedRecallObs = JSON.parse(sanitized[2].content);
  assert.match(
    parsedRecallObs.note,
    /Prior local-turn assistant replies have `\[REDACTED_LOCAL_MEMORY\]` placeholders applied on the cloud wire — never apologize for or claim Turn 1 fabricated those redacted items\./,
  );

  // 2. Verify ext_skill_run history compaction at <= 1200 vs > 1200 chars (+ script_sha256 & manifest_sha256)
  const shortOut = 'TX_1=5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d11111111111111111111111111111111111111';
  const shortCompacted = JSON.parse(
    compactObservationForHistory('ext_skill_run', {
      ok: true,
      skill_id: 'solana-wallet',
      entrypoint: 'scripts/tx_history.mjs',
      mode: 'read',
      exit_code: 0,
      script_sha256: 'abc123script',
      manifest_sha256: 'def456manifest',
      stdout: shortOut,
    }),
  );
  assert.equal(shortCompacted.stdout_preview, shortOut);
  assert.equal(shortCompacted.script_sha256, 'abc123script');
  assert.equal(shortCompacted.manifest_sha256, 'def456manifest');
  assert.equal(shortCompacted.stdout_preview.includes('truncated in history'), false);

  const tx1 = 'TX1_SIG_11111111111111111111111111111111111111111111111111111111111111111111111111111111';
  const tx2 = 'TX2_SIG_22222222222222222222222222222222222222222222222222222222222222222222222222222222';
  const tx3 = 'TX3_SIG_33333333333333333333333333333333333333333333333333333333333333333333333333333333';
  // Place tx2 past char 900 (inside the 1200 limit) and tx3 beyond char 1200
  const pad = 'P'.repeat(950);
  const longOut = `${tx1}\n${pad}\n${tx2}\n${'Q'.repeat(120)}\n${tx3}`;
  assert.ok(longOut.indexOf(tx2) >= 950 && longOut.indexOf(tx2) + tx2.length <= 1200);
  assert.ok(longOut.length > 1250);

  const longCompacted = JSON.parse(
    compactObservationForHistory('ext_skill_run', {
      ok: true,
      skill_id: 'solana-wallet',
      entrypoint: 'scripts/tx_history.mjs',
      mode: 'read',
      exit_code: 0,
      stdout: longOut,
    }),
  );
  assert.equal(
    longCompacted.stdout_preview,
    `${longOut.slice(0, 1200)} …[truncated in history; full output reported in that turn remains valid]`,
  );
  assert.equal(longCompacted.stdout_preview.includes(tx2), true, '1200-char slice must preserve tx2 past char 950');

  // 3. End-to-end local->cloud switch verifying BOTH wire_tool_history AND DB-fallback #enrichPriorTurnsWithToolHistory
  const cloudRequests = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 1000, digest: 'sha256:rc18' }] }));
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const toolMsgs = (body.messages || []).filter((m) => m.role === 'tool');
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (toolMsgs.length === 0) {
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'loc_rem_1',
                  function: {
                    name: 'memory_remember',
                    arguments: {
                      entries: [
                        {
                          key: 'private_codename',
                          value: 'Obsidian-Otter-77',
                          source_quote: 'my private codename is Obsidian-Otter-77',
                        },
                      ],
                    },
                  },
                },
              ],
            },
            done: false,
          })}\n`,
        );
        return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 25 })}\n`);
      }
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Saved Obsidian-Otter-77 locally.' }, done: false })}\n`);
      return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 120, eval_count: 15 })}\n`);
    }
    res.writeHead(404);
    res.end();
  });

  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [{ id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5', context_length: 200000, supported_parameters: ['tools'] }],
        }),
      );
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      cloudRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      return sendOpenAiSse(res, { content: 'Confirmed prior local save without schema warnings.' });
    }
    res.writeHead(404);
    res.end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const cloudUrl = await listenEphemeral(mockCloud);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc18-memschema-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc18-test-000000000000');
  const app = createGoblinServer({
    port: 0,
    ollamaUrl,
    openRouterBaseUrl: cloudUrl,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
  });
  const { url } = await app.start();

  try {
    const chatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
      })
    ).data.chat.id;

    // Turn 1 (local): saves private_codename -> Obsidian-Otter-77
    const t1 = await sendMessageAndFetchTurn(url, chatId, 'Remember that my private codename is Obsidian-Otter-77.');
    assert.equal(t1.turn.status, 'completed');

    // Clear wire_tool_history on Turn 1 to ALSO exercise DB-reconstructed #enrichPriorTurnsWithToolHistory (tools.mjs:1985)!
    const disp = { ...(t1.turn.disposition || {}) };
    delete disp.wire_tool_history;
    app.db.db.prepare('UPDATE turns SET disposition_json = ? WHERE id = ?').run(JSON.stringify(disp), t1.turn.id);

    // Hot-swap to OpenRouter under default exclude_all and run Turn 2
    await reqJson(url, `/api/chats/${chatId}`, {
      method: 'PATCH',
      body: { provider: 'openrouter', selected_model: 'anthropic/claude-sonnet-4.5' },
    });
    const t2 = await sendMessageAndFetchTurn(url, chatId, 'Did Turn 1 save my preference cleanly?');
    assert.equal(t2.turn.status, 'completed');
    assert.equal(cloudRequests.length, 1);

    const turn2Payload = cloudRequests[0];
    const turn2NonUserRaw = JSON.stringify(turn2Payload.messages.filter((m) => m.role !== 'user'));
    assert.equal(
      turn2NonUserRaw.includes('Obsidian-Otter-77'),
      false,
      'Zero private memory value leakage across scrubbed assistant text, tool_calls, and tool observations',
    );
    assert.equal(JSON.stringify(turn2Payload).includes('private_codename'), false, 'Zero private memory key leakage on cloud wire');

    const histMemCall = turn2Payload.messages
      .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
      .flatMap((m) => m.tool_calls)
      .find((tc) => tc.function?.name === 'memory_remember');
    assert.ok(histMemCall, 'Historical redacted memory_remember call must be present');
    const histArgs =
      typeof histMemCall.function.arguments === 'string'
        ? JSON.parse(histMemCall.function.arguments)
        : histMemCall.function.arguments;
    assert.deepEqual(histArgs, expectedRedactedArgs);
  } finally {
    await app.stop();
    mockOllama.close();
    mockCloud.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-25.3: 10 parallel tool calls execute 8 + defer 2 without aborting turn, forced-final synthesis preserves identical tools prefix (0 cache break), and 200K–1M OpenRouter models resolve up to 262144', async () => {
  // 1. OpenRouter 200K verified -> full 200000; 1M practical context cap -> 262144
  const ctx200k = resolveEffectiveContext({
    modelInfo: { provider: 'openrouter', context_length: 200000, context_length_verified: true },
    provider: 'openrouter',
  });
  assert.equal(ctx200k.effective_context, 200000);
  assert.equal(ctx200k.native_context_length, 200000);
  assert.equal(ctx200k.source, 'model_verified');

  const ctx1m = resolveEffectiveContext({
    modelInfo: { provider: 'openrouter', context_length: 1000000, context_length_verified: true },
    provider: 'openrouter',
  });
  assert.equal(ctx1m.effective_context, 262144);
  assert.equal(ctx1m.source, 'cloud_practical_cap');

  const ctx64k = resolveEffectiveContext({
    modelInfo: { provider: 'openrouter', context_length: 65536, context_length_verified: true },
    provider: 'openrouter',
  });
  assert.equal(ctx64k.effective_context, 65536);
  assert.equal(ctx64k.source, 'model_verified');

  // 2. End-to-end 10 parallel tool calls + forced-final prompt-cache prefix preservation
  const batchReqs = [];
  const forcedFinalReqs = [];
  let mode = 'ten_parallel';

  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'anthropic/claude-sonnet-4.5',
              name: 'Claude Sonnet 4.5',
              context_length: 200000,
              supported_parameters: ['tools'],
            },
          ],
        }),
      );
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

      if (mode === 'ten_parallel') {
        batchReqs.push(body);
        const stepIdx = batchReqs.length;
        if (stepIdx === 1) {
          // Emit 10 parallel fs_write tool calls in one batch!
          const tenCalls = Array.from({ length: 10 }, (_, idx) => ({
            id: `call_ten_${idx + 1}`,
            name: 'fs_write',
            arguments: {
              path: `deliverable_${String(idx + 1).padStart(2, '0')}.txt`,
              content: `Deliverable payload #${idx + 1}`,
            },
          }));
          return sendOpenAiSse(res, { toolCalls: tenCalls });
        }
        if (stepIdx === 2) {
          // Re-issue the 2 deferred calls (#9 and #10) on Step 2!
          const twoRemaining = [9, 10].map((n) => ({
            id: `call_deferred_${n}`,
            name: 'fs_write',
            arguments: {
              path: `deliverable_${String(n).padStart(2, '0')}.txt`,
              content: `Deliverable payload #${n}`,
            },
          }));
          return sendOpenAiSse(res, { toolCalls: twoRemaining });
        }
        return sendOpenAiSse(res, { content: 'All 10 deliverables written across two smooth steps.' });
      }

      // mode === 'forced_final_cache'
      forcedFinalReqs.push(body);
      const fStep = forcedFinalReqs.length;
      if (fStep === 1 || fStep === 2) {
        // Trigger duplicate failure (repeats >= 2 -> forceTextOnly = true)
        return sendOpenAiSse(res, {
          toolCalls: [
            {
              id: `call_dup_fail_${fStep}`,
              name: 'fs_read',
              arguments: { path: 'missing_nonexistent_artifact.txt' },
            },
          ],
        });
      }
      return sendOpenAiSse(res, { content: 'missing_nonexistent_artifact.txt does not exist in the workspace.' });
    }
    res.writeHead(404);
    res.end();
  });

  const cloudUrl = await listenEphemeral(mockCloud);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc18-batch-cache-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc18-batch-000000000000');
  const app = createGoblinServer({
    port: 0,
    openRouterBaseUrl: cloudUrl,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
  });
  const { url } = await app.start();

  try {
    // Grant workspace write permission so fs_write executes automatically inside chat scratch workspace
    await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: { default_permission_mode: 'trust' },
    });

    const chatRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { provider: 'openrouter', selected_model: 'anthropic/claude-sonnet-4.5', tools_enabled: true },
    });
    const chat = chatRes.data.chat;

    // A) 10 parallel tool calls -> 8 executed, 2 deferred, turn NOT aborted, Step 2 completes remaining 2!
    const tBatch = await sendMessageAndFetchTurn(url, chat.id, 'Generate all 10 deliverables.');
    assert.equal(tBatch.turn.status, 'completed');
    assert.equal(tBatch.turn.budget?.effective_context, 200000, '200K OpenRouter model must get full 200000 effective_context');
    assert.equal(batchReqs.length, 3, 'Turn must NOT abort after batch cap; must continue to Step 2 and Step 3');

    // Verify Step 2 wire request received the 8 executed tool results + 2 batch_limit_exceeded deferred results
    const step2ToolResults = batchReqs[1].messages.filter((m) => m.role === 'tool');
    assert.equal(step2ToolResults.length, 10, 'All 10 tool_call_ids must have paired tool results on wire');
    const deferredMsgs = step2ToolResults
      .map((m) => JSON.parse(m.content))
      .filter((o) => o.error_code === 'batch_limit_exceeded');
    assert.equal(deferredMsgs.length, 2);
    assert.match(deferredMsgs[0].error, /Deferred excess parallel tool call \(max 8 per batch\); re-issue remaining calls in your next step/i);

    // Verify all 3 provider requests carried byte-identical tool schemas (0 prompt-cache invalidation!)
    const toolsJsonStep1 = JSON.stringify(batchReqs[0].tools);
    assert.ok(Array.isArray(batchReqs[0].tools) && batchReqs[0].tools.length >= 17);
    assert.equal(JSON.stringify(batchReqs[1].tools), toolsJsonStep1);
    assert.equal(JSON.stringify(batchReqs[2].tools), toolsJsonStep1);

    // Verify all 10 deliverables exist on disk and 10 tool calls were recorded in ledger
    for (let i = 1; i <= 10; i++) {
      const fPath = path.join(chat.workspace_root, `deliverable_${String(i).padStart(2, '0')}.txt`);
      assert.equal(fs.existsSync(fPath), true, `Expected deliverable #${i} to be written`);
      assert.equal(fs.readFileSync(fPath, 'utf8'), `Deliverable payload #${i}`);
    }
    const recordedCalls = tBatch.chatData.tool_calls_by_turn[tBatch.turn.id] || [];
    assert.equal(recordedCalls.length, 10);

    // B) Forced-final synthesis after duplicate tool failure MUST preserve identical tools array (dropToolsOnForcedFinal === false)!
    mode = 'forced_final_cache';
    const chat2Id = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'openrouter', selected_model: 'anthropic/claude-sonnet-4.5', tools_enabled: true },
      })
    ).data.chat.id;
    const tForced = await sendMessageAndFetchTurn(url, chat2Id, 'Read missing_nonexistent_artifact.txt');
    assert.equal(tForced.turn.status, 'completed');
    assert.equal(forcedFinalReqs.length, 3);
    assert.ok(Array.isArray(forcedFinalReqs[2].tools) && forcedFinalReqs[2].tools.length > 0, 'Forced-final synthesis MUST keep tools array intact');
    assert.equal(
      JSON.stringify(forcedFinalReqs[2].tools),
      JSON.stringify(forcedFinalReqs[0].tools),
      'Forced-final synthesis must preserve byte-identical tools schema prefix for prompt caching',
    );
  } finally {
    await app.stop();
    mockCloud.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-25.4: RC18 historical zero-bloat gate + active release identity (1.0.0, port 41866, 0 npm dependencies)', () => {
  assert.equal(APP_VERSION, '1.0.5');
  assert.equal(DEFAULT_PORT, 41866);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.0.5');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);

  let hasRc17AndRc18Tags = false;
  try {
    execFileSync('git', ['rev-parse', '--verify', 'foundation-019-desktop-rc17-frozen'], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
    execFileSync('git', ['rev-parse', '--verify', 'foundation-019-desktop-rc18-frozen'], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
    hasRc17AndRc18Tags = true;
  } catch {
    hasRc17AndRc18Tags = false;
  }

  if (hasRc17AndRc18Tags) {
    const addedFilesRaw = execFileSync(
      'git',
      ['diff', '--diff-filter=A', '--name-only', 'foundation-019-desktop-rc17-frozen', 'foundation-019-desktop-rc18-frozen', '--', 'src/'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    ).trim();
    assert.equal(addedFilesRaw, '', `Must add 0 new src/ files in RC18 vs RC17, found: ${addedFilesRaw}`);

    const numstat = execFileSync(
      'git',
      ['diff', '--numstat', 'foundation-019-desktop-rc17-frozen', 'foundation-019-desktop-rc18-frozen', '--', 'src/'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    ).trim();
    let added = 0;
    let deleted = 0;
    for (const line of numstat.split(/\r?\n/).filter(Boolean)) {
      const [a, d] = line.split(/\t/);
      added += Number(a) || 0;
      deleted += Number(d) || 0;
    }
    const netLoc = added - deleted;
    assert.ok(netLoc <= 12, `Expected RC18 net src/ LOC <= +12 vs RC17, got ${netLoc} (+${added}/-${deleted})`);
  }
});
