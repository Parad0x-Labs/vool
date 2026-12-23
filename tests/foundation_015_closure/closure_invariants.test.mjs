import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { resolveOpenRouterCacheStrategy, OpenRouterClient } from '../../src/openrouter.mjs';

const FAKE_KEY_A = 'test-fake-f015c-endpoint-a-0001';
const FAKE_KEY_B = 'test-fake-f015c-endpoint-b-0002';

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const txt = await res.text();
  return { status: res.status, ok: res.ok, data: txt ? JSON.parse(txt) : null };
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 20, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function sendOllamaNdjson(
  res,
  {
    content = 'local ok',
    toolCalls = null,
    promptEval = 500,
    cachedCount = undefined,
    evalCount = 15,
    doneReason = 'stop',
  } = {},
) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  const msg = { role: 'assistant', content };
  if (toolCalls) {
    msg.tool_calls = toolCalls.map((tc, idx) => ({
      id: tc.id || `loc_call_${idx + 1}`,
      function: { name: tc.name, arguments: tc.arguments || {} },
    }));
  }
  const chunk = {
    model: 'local-test:latest',
    message: msg,
    done: true,
    done_reason: doneReason,
    prompt_eval_count: promptEval,
    eval_count: evalCount,
    load_duration: 2_000_000,
    prompt_eval_duration: 80_000_000,
    eval_duration: 120_000_000,
    total_duration: 202_000_000,
  };
  if (cachedCount !== undefined) chunk.prompt_eval_cached_count = cachedCount;
  res.end(`${JSON.stringify(chunk)}\n`);
}

function sendOpenAiSse(
  res,
  {
    content = 'cloud ok',
    toolCalls = null,
    model = 'anthropic/claude-3.5-haiku',
    usage = null,
    finishReason = null,
  } = {},
) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const delta = {};
  if (content) delta.content = content;
  if (toolCalls) {
    delta.tool_calls = toolCalls.map((tc, idx) => ({
      index: idx,
      id: tc.id || `cloud_call_${idx + 1}`,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
    }));
  }
  res.write(`data: ${JSON.stringify({ id: 'cmpl', model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      id: 'cmpl',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason || (toolCalls ? 'tool_calls' : 'stop') }],
      ...(usage !== false ? { usage: usage || { prompt_tokens: 120, completion_tokens: 14 } } : {}),
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

/**
 * Walks an outbound OpenRouter request payload in Anthropic prompt-cache prefix order
 * (tools -> messages[0..i] -> content blocks[0..j]) and collects EVERY explicit `cache_control`
 * marker together with the FULL serialized prefix text covered up through that marker.
 */
function extractExplicitCachedPrefixes(payload) {
  const markers = [];
  const prefixParts = [];
  if (Array.isArray(payload.tools) && payload.tools.length > 0) {
    prefixParts.push(JSON.stringify(payload.tools));
  }
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (Array.isArray(m.content)) {
      for (let j = 0; j < m.content.length; j++) {
        const blk = m.content[j];
        prefixParts.push(typeof blk?.text === 'string' ? blk.text : JSON.stringify(blk));
        if (blk?.cache_control) {
          markers.push({
            location: `messages[${i}](${m.role}).content[${j}]`,
            cache_control: blk.cache_control,
            covered_prefix_text: prefixParts.join('\n'),
          });
        }
      }
    } else {
      prefixParts.push(typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? ''));
      if (m?.cache_control) {
        markers.push({
          location: `messages[${i}](${m.role})`,
          cache_control: m.cache_control,
          covered_prefix_text: prefixParts.join('\n'),
        });
      }
    }
    if (Array.isArray(m?.tool_calls)) {
      prefixParts.push(JSON.stringify(m.tool_calls));
    }
  }
  return markers;
}

async function createClosureStack() {
  let ollamaHandler = null;
  const ollamaRequests = [];
  const verifiedRequests = [];
  const customRequests = [];
  let verifiedHandler = null;
  let customHandler = null;

  const ollamaServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'local-test:latest', digest: 'sha256:loc15c', size: 1000 }] }));
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'general.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      ollamaRequests.push(JSON.parse(bodyStr));
    }
    if (ollamaHandler) return ollamaHandler(req, res, bodyStr, ollamaRequests.length);
    return sendOllamaNdjson(res, { content: 'local ok', promptEval: 500, cachedCount: 450 });
  });

  // Mock OpenRouter-verified endpoint: explicitly advertises Anthropic prompt-caching capability in /models
  const verifiedModels = [
    {
      id: 'anthropic/claude-3.5-haiku',
      name: 'Claude 3.5 Haiku',
      context_length: 200000,
      supported_parameters: ['tools', 'cache_control'],
      pricing: { prompt: '0.0000008', completion: '0.000004', input_cache_read: '0.00000008', input_cache_write: '0.000001' },
    },
    {
      id: 'openai/gpt-4o-mini',
      name: 'GPT-4o Mini',
      context_length: 128000,
      supported_parameters: ['tools'],
    },
  ];
  // Mock custom OpenRouter-compatible proxy: does NOT advertise explicit cache_control support
  const customModels = [
    {
      id: 'anthropic/claude-3.5-haiku',
      name: 'Custom Proxy Claude',
      context_length: 200000,
      supported_parameters: ['tools'],
    },
  ];

  const verifiedServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: verifiedModels }));
    }
    verifiedRequests.push({
      url: req.url,
      auth: req.headers.authorization || null,
      body: bodyStr,
      json: bodyStr ? JSON.parse(bodyStr) : null,
    });
    if (verifiedHandler) return verifiedHandler(req, res, bodyStr, verifiedRequests.length);
    return sendOpenAiSse(res, { content: 'verified cloud ok' });
  });

  const customServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: customModels }));
    }
    customRequests.push({
      url: req.url,
      auth: req.headers.authorization || null,
      body: bodyStr,
      json: bodyStr ? JSON.parse(bodyStr) : null,
    });
    if (customHandler) return customHandler(req, res, bodyStr, customRequests.length);
    return sendOpenAiSse(res, { content: 'custom cloud ok' });
  });

  await Promise.all([
    new Promise((r) => ollamaServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => verifiedServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => customServer.listen(0, '127.0.0.1', r)),
  ]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f015c-'));
  const secrets = new SecretStore({ mode: 'memory' });
  secrets.setSecret('openrouter_api_key', FAKE_KEY_A);

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmpDir, 'profile'),
    workspaceBase: path.join(tmpDir, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${ollamaServer.address().port}`,
    secretStore: secrets,
    labFlags: { continuity: true, selfAwareness: true, evidenceLedger: true, appearanceTool: true },
  });
  app.openRouter.retryOptions = { maxRetries: 3, baseBackoffMs: 25, maxBackoffMs: 200 };
  const { url } = await app.start();
  const verifiedUrl = `http://127.0.0.1:${verifiedServer.address().port}`;
  const customUrl = `http://127.0.0.1:${customServer.address().port}`;
  await reqJson(url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ openrouter_base_url: verifiedUrl }) });

  return {
    app,
    url,
    verifiedUrl,
    customUrl,
    secrets,
    ollamaRequests,
    verifiedRequests,
    customRequests,
    setOllamaHandler: (fn) => { ollamaHandler = fn; },
    setVerifiedHandler: (fn) => { verifiedHandler = fn; },
    setCustomHandler: (fn) => { customHandler = fn; },
    async send(chatId, text, extra = {}) {
      const res = await fetch(`${url}/api/chats/${chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, ...extra }),
      });
      await res.text();
    },
    async close() {
      await app.stop();
      ollamaServer.close();
      verifiedServer.close();
      customServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

// ============================================================================
// P0 #1: Full-prefix private-tail cache boundary + endpoint capability gating
// ============================================================================
test('F015c-1 (P0 #1): explicit cache_control NEVER covers private memory, prior history, custom system_prompt, split-mismatch fallbacks, or unverified custom endpoints', async () => {
  // Unit check: official openrouter.ai is verified; arbitrary custom URL without metadata is NOT!
  assert.equal(
    resolveOpenRouterCacheStrategy({
      model: 'anthropic/claude-3.5-haiku',
      cacheMode: 'auto',
      baseUrl: 'https://openrouter.ai/api/v1',
    }).explicit_breakpoints,
    true,
  );
  assert.equal(
    resolveOpenRouterCacheStrategy({
      model: 'anthropic/claude-3.5-haiku',
      cacheMode: 'auto',
      baseUrl: 'https://custom-proxy.example.com/v1',
    }).explicit_breakpoints,
    false,
    'Unverified custom OpenRouter-compatible URL MUST NOT emit explicit cache_control markers by model prefix alone',
  );

  // Direct formatter check: mismatched staticPrefix MUST emit ZERO cache_control markers (no >=512 whole-system fallback!)
  const unitClient = new OpenRouterClient({
    baseUrl: 'https://openrouter.ai/api/v1',
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const longSystemWithCanary = `${'A'.repeat(600)}\nSYNTH_FALLBACK_CANARY_777`;
  const formattedMismatch = unitClient.formatMessagesForTest
    ? unitClient.formatMessagesForTest(
        [
          { role: 'system', content: longSystemWithCanary },
          { role: 'user', content: 'hi' },
        ],
        {
          strategy: { explicit_breakpoints: true },
          systemPrefixSplit: { staticPrefix: 'NON_MATCHING_PREFIX', volatileTail: '' },
        },
      )
    : null;
  if (formattedMismatch) {
    assert.equal(
      extractExplicitCachedPrefixes({ messages: formattedMismatch }).length,
      0,
      'Split mismatch MUST emit zero explicit cache_control markers (no whole-system fallback)',
    );
  }

  const env = await createClosureStack();
  try {
    const ownerId = env.app.config.ownerId;
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'user_name',
      value: 'SYNTH_TIER1_ORDINARY_C1',
      category: 'core_preference',
    });
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'project_codename',
      value: 'SYNTH_TIER2_NOTE_C2',
      category: 'project_context',
    });
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'medical_note',
      value: 'SYNTH_SENSITIVE_NEVER_C3',
      category: 'user_fact',
      sensitivity: 'sensitive',
    });
    await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 300_000 }),
    });

    // (1) Multi-turn (4+ messages, >= 1024 chars history) tool-enabled Anthropic chat on verified endpoint:
    //     Walk FULL prefix up to EVERY cache_control marker -> ZERO private/history canaries may be covered!
    const chatA = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'MultiTurnBoundary',
          provider: 'openrouter',
          selected_model: 'anthropic/claude-3.5-haiku',
          tools_enabled: true,
        }),
      })
    ).data.chat;
    const longAsstReply = `SYNTH_HISTORY_ASST_C5 ${'detail '.repeat(220)}`;
    env.setVerifiedHandler((req, res) =>
      sendOpenAiSse(res, { content: longAsstReply, model: 'anthropic/claude-3.5-haiku' }),
    );
    await env.send(chatA.id, `SYNTH_HISTORY_USER_C4 ${'context '.repeat(120)}`);
    await env.send(chatA.id, 'What is my project_codename and summary now?');

    assert.ok(env.verifiedRequests.length >= 2);
    const turn2Payload = env.verifiedRequests[1].json;
    assert.ok(turn2Payload.messages.length >= 4, 'Turn 2 must have 4+ messages (system + T1 user + T1 assistant + T2 user)');
    const markers = extractExplicitCachedPrefixes(turn2Payload);
    assert.equal(markers.length, 1, 'Only the known public/app-owned static system block may carry cache_control (never prior history)');
    assert.equal(markers[0].location, 'messages[0](system).content[0]');
    for (const m of markers) {
      for (const canary of [
        'SYNTH_TIER1_ORDINARY_C1',
        'SYNTH_TIER2_NOTE_C2',
        'SYNTH_SENSITIVE_NEVER_C3',
        'SYNTH_HISTORY_USER_C4',
        'SYNTH_HISTORY_ASST_C5',
      ]) {
        assert.equal(
          m.covered_prefix_text.includes(canary),
          false,
          `Explicit cache_control at ${m.location} covered forbidden canary ${canary} in full prefix!`,
        );
      }
    }
    // Positive controls: ordinary Tier-1 & Tier-2 are still transmitted outside cached prefix, sensitive never transmitted!
    assert.ok(env.verifiedRequests[1].body.includes('SYNTH_TIER1_ORDINARY_C1'), 'Positive control: ordinary Tier-1 transmitted outside cached prefix');
    assert.equal(env.verifiedRequests[1].body.includes('SYNTH_SENSITIVE_NEVER_C3'), false, 'Sensitive memory never transmitted');

    // (2) Custom user settings.system_prompt (>= 512 chars): NEVER explicitly cached on tool-enabled, tools-disabled, or continuation paths!
    const customSys = `SYNTH_CUSTOM_SYS_C6 ${'Rule '.repeat(140)}`;
    await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ system_prompt: customSys }) });
    env.verifiedRequests.length = 0;

    // (2a) Tool-enabled with custom system_prompt -> ZERO cache_control markers, custom prompt still preserved first!
    await env.send(chatA.id, 'Tool turn with custom system prompt');
    const customToolPayload = env.verifiedRequests[0].json;
    assert.equal(
      extractExplicitCachedPrefixes(customToolPayload).length,
      0,
      'Tool-enabled chat with user-supplied system_prompt MUST emit zero explicit cache_control markers',
    );
    const sysTextTool = typeof customToolPayload.messages[0].content === 'string'
      ? customToolPayload.messages[0].content
      : customToolPayload.messages[0].content.map((b) => b.text).join('\n');
    assert.ok(sysTextTool.startsWith('SYNTH_CUSTOM_SYS_C6'), 'Custom system prompt priority must remain first');

    // (2b) Ordinary tools-disabled chat + truncated output continuation -> ZERO cache_control markers!
    const chatPlain = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'PlainCustomSys',
          provider: 'openrouter',
          selected_model: 'anthropic/claude-3.5-haiku',
          tools_enabled: false,
        }),
      })
    ).data.chat;
    env.verifiedRequests.length = 0;
    env.setVerifiedHandler((req, res) =>
      sendOpenAiSse(res, { content: 'Partial start...', finishReason: 'length' }),
    );
    await env.send(chatPlain.id, 'Write long text');
    assert.equal(
      extractExplicitCachedPrefixes(env.verifiedRequests[0].json).length,
      0,
      'Ordinary tools-disabled chat with custom system_prompt MUST emit zero explicit cache_control markers',
    );

    // Continue truncated turn -> MUST also emit zero cache_control markers!
    const plainDetail = (await reqJson(env.url, `/api/chats/${chatPlain.id}`)).data;
    const partialTurnId = plainDetail.turns[0].id;
    env.setVerifiedHandler((req, res) =>
      sendOpenAiSse(res, { content: ' finished cleanly.', finishReason: 'stop' }),
    );
    const contRes = await fetch(`${env.url}/api/chats/${chatPlain.id}/turns/${partialTurnId}/continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    await contRes.text();
    assert.equal(
      extractExplicitCachedPrefixes(env.verifiedRequests[1].json).length,
      0,
      'Output-limit continuation with custom system_prompt MUST emit zero explicit cache_control markers',
    );

    // (3) Unverified custom OpenRouter-compatible endpoint (without /models cache_control capability) -> ZERO cache_control flags!
    await reqJson(env.url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ system_prompt: '', openrouter_base_url: env.customUrl }),
    });
    env.secrets.setSecret('openrouter_api_key', FAKE_KEY_B);
    env.customRequests.length = 0;
    const chatCustom = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'CustomUnverified',
          provider: 'openrouter',
          selected_model: 'anthropic/claude-3.5-haiku',
          tools_enabled: true,
        }),
      })
    ).data.chat;
    await env.send(chatCustom.id, 'Check unverified custom endpoint');
    assert.equal(env.customRequests.length, 1);
    assert.equal(env.customRequests[0].auth, `Bearer ${FAKE_KEY_B}`);
    assert.equal(
      extractExplicitCachedPrefixes(env.customRequests[0].json).length,
      0,
      'Unverified custom endpoint MUST receive zero explicit cache_control markers',
    );
  } finally {
    await env.close();
  }
});

// ============================================================================
// P0 #2: Fresh read-only execution (ZERO stale result substitution mid-turn)
// ============================================================================
test('F015c-2 (P0 #2): identical same-turn read-only calls ALWAYS execute fresh on external file edit, external delete, mid-turn memory change, and failed mutation', async () => {
  const env = await createClosureStack();
  try {
    const chat = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'MidTurnFreshness',
          provider: 'ollama',
          selected_model: 'local-test:latest',
          tools_enabled: true,
        }),
      })
    ).data.chat;
    const wsRoot = (
      await reqJson(env.url, `/api/chats/${chat.id}/workspace`, {
        method: 'POST',
        body: JSON.stringify({ folder_name: 'ws-fresh-midturn' }),
      })
    ).data.chat.workspace_root;

    // (1) Exact directive repro: Step 1 reads VAL=1, external write changes disk to VAL=2, Step 2 identical fs_read MUST see VAL=2!
    fs.writeFileSync(path.join(wsRoot, 'live.txt'), 'VAL=1\n');
    let step = 0;
    env.setOllamaHandler((req, res) => {
      step += 1;
      if (step === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: 'rd_1', name: 'fs_read', arguments: { path: 'live.txt' } }],
        });
      }
      if (step === 2) {
        // Mutate file EXTERNALLY before Step 2's identical fs_read executes!
        fs.writeFileSync(path.join(wsRoot, 'live.txt'), 'VAL=2\n');
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: 'rd_2', name: 'fs_read', arguments: { path: 'live.txt' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Read fresh VAL=2 from disk.' });
    });
    await env.send(chat.id, 'Read live.txt twice and report latest value.');
    const d1 = (await reqJson(env.url, `/api/chats/${chat.id}`)).data;
    const t1Calls = d1.tool_calls_by_turn[d1.turns[0].id];
    assert.equal(t1Calls.length, 2, 'Both identical fs_read calls must execute');
    assert.equal(t1Calls[1].permission_decision, 'allowed_workspace_read', 'Second read MUST execute freshly (never deduplicated/suppressed)');
    assert.ok(
      String(t1Calls[1].observation?.content || '').includes('VAL=2'),
      `Second identical fs_read MUST return fresh disk VAL=2, got: ${JSON.stringify(t1Calls[1].observation)}`,
    );
    assert.equal(
      d1.turns[0].disposition?.execution_summary?.reads_and_queries?.length,
      2,
      'Execution summary must count two genuinely executed disk reads',
    );

    // (2) External delete between two identical fs_stat calls in the same turn -> second MUST report exists=false!
    fs.writeFileSync(path.join(wsRoot, 'ephemeral.txt'), 'present\n');
    let sStep = 0;
    env.setOllamaHandler((req, res) => {
      sStep += 1;
      if (sStep === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: 'st_1', name: 'fs_stat', arguments: { path: 'ephemeral.txt' } }],
        });
      }
      if (sStep === 2) {
        fs.unlinkSync(path.join(wsRoot, 'ephemeral.txt'));
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: 'st_2', name: 'fs_stat', arguments: { path: 'ephemeral.txt' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Confirmed ephemeral.txt was deleted externally.' });
    });
    await env.send(chat.id, 'Stat ephemeral.txt twice.');
    const d2 = (await reqJson(env.url, `/api/chats/${chat.id}`)).data;
    const t2Calls = d2.tool_calls_by_turn[d2.turns[1].id];
    assert.equal(t2Calls[0].observation.exists, true);
    assert.equal(t2Calls[1].observation.exists, false, 'Second identical fs_stat MUST see external deletion');

    // (3) Mid-turn memory modification (e.g. from UI/other chat) between two identical memory_recall calls -> MUST see new value!
    env.app.continuity.saveExplicitFromUi({
      ownerId: env.app.config.ownerId,
      key: 'pet_name',
      value: 'SYNTH_PET_OLD_1',
      category: 'user_fact',
    });
    let mStep = 0;
    env.setOllamaHandler((req, res) => {
      mStep += 1;
      if (mStep === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: 'mr_1', name: 'memory_recall', arguments: { query: 'pet_name' } }],
        });
      }
      if (mStep === 2) {
        env.app.continuity.saveExplicitFromUi({
          ownerId: env.app.config.ownerId,
          key: 'pet_name',
          value: 'SYNTH_PET_NEW_2',
          category: 'user_fact',
        });
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: 'mr_2', name: 'memory_recall', arguments: { query: 'pet_name' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Observed updated pet_name SYNTH_PET_NEW_2.' });
    });
    await env.send(chat.id, 'Recall pet_name twice.');
    const d3 = (await reqJson(env.url, `/api/chats/${chat.id}`)).data;
    const t3Calls = d3.tool_calls_by_turn[d3.turns[2].id];
    assert.ok(JSON.stringify(t3Calls[1].observation).includes('SYNTH_PET_NEW_2'), 'Second identical memory_recall MUST observe mid-turn DB update');

    // (4) Read after failed mutation (preimage mismatch) MUST execute fresh from disk!
    fs.writeFileSync(path.join(wsRoot, 'cfg.txt'), 'MODE=dev\n');
    await reqJson(env.url, `/api/chats/${chat.id}/workspace-grant`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'trust_workspace' }),
    });
    let failStep = 0;
    env.setOllamaHandler((req, res) => {
      failStep += 1;
      if (failStep === 1) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: 'f_rd_1', name: 'fs_read', arguments: { path: 'cfg.txt' } }],
        });
      }
      if (failStep === 2) {
        fs.writeFileSync(path.join(wsRoot, 'cfg.txt'), 'MODE=external_stage\n');
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [
            {
              id: 'f_ed_fail',
              name: 'fs_edit',
              arguments: { path: 'cfg.txt', old_text: 'MODE=dev', new_text: 'MODE=prod' },
            },
          ],
        });
      }
      if (failStep === 3) {
        return sendOllamaNdjson(res, {
          content: '',
          toolCalls: [{ id: 'f_rd_2', name: 'fs_read', arguments: { path: 'cfg.txt' } }],
        });
      }
      return sendOllamaNdjson(res, { content: 'Re-read MODE=external_stage after failed edit.' });
    });
    await env.send(chat.id, 'Read cfg.txt, try editing, and re-read if it fails.');
    const d4 = (await reqJson(env.url, `/api/chats/${chat.id}`)).data;
    const t4Calls = d4.tool_calls_by_turn[d4.turns[3].id];
    assert.equal(t4Calls[1].status, 'failed');
    assert.ok(
      String(t4Calls[2].observation?.content || '').includes('MODE=external_stage'),
      'Fresh fs_read after failed mutation MUST see external disk state',
    );
  } finally {
    await env.close();
  }
});

// ============================================================================
// P1 #3: Accurate transport retry counts, mixed partial coverage, anomaly
//        preservation (no clamping), and honest 'off' semantics
// ============================================================================
test('F015c-3 (P1 #3): multi-429 retry counting, 429 during post-denial continuation, partial cache/cost coverage, valid 0 vs unavailable, anomaly non-clamping, and off semantics', async () => {
  // Unit check: 'off' strategy explicitly labeled as explicit_markers_off (never claiming provider-native caching disabled!)
  assert.equal(
    resolveOpenRouterCacheStrategy({
      model: 'anthropic/claude-3.5-haiku',
      cacheMode: 'off',
      baseUrl: 'https://openrouter.ai/api/v1',
    }).mode,
    'explicit_markers_off',
  );

  const env = await createClosureStack();
  try {
    // (1) 2 HTTP 429 retries inside ONE provider call -> transport_retries MUST be 2 (not 1)!
    const cRetry2 = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'Two429s',
          provider: 'openrouter',
          selected_model: 'anthropic/claude-3.5-haiku',
          tools_enabled: true,
        }),
      })
    ).data.chat;
    let rTry = 0;
    env.setVerifiedHandler((req, res) => {
      rTry += 1;
      if (rTry <= 2) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.02' });
        return res.end(JSON.stringify({ error: { message: `429 #${rTry}` } }));
      }
      return sendOpenAiSse(res, {
        content: 'Recovered after two 429s',
        usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 }, cost: 0.0005 },
      });
    });
    await env.send(cRetry2.id, 'Trigger two 429s and valid 0 cache hit');
    const dRetry2 = (await reqJson(env.url, `/api/chats/${cRetry2.id}`)).data;
    const mR2 = dRetry2.turns[0].metrics;
    assert.equal(mR2.transport_retries, 2, 'Two 429 retries inside one call MUST report transport_retries=2');
    assert.equal(mR2.semantic_continuations, 0);
    assert.equal(mR2.prompt_eval_cached_count, 0, 'Valid provider-reported 0 cached tokens MUST remain 0 (not null)');
    assert.equal(mR2.prompt_eval_uncached_count, 1000);
    assert.equal(mR2.cache_usage_coverage?.status, 'complete');

    // (2) HTTP 429 retry DURING a post-denial semantic continuation -> BOTH transport_retries=1 AND semantic_continuations=1!
    const cBoth = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'DenyAnd429',
          provider: 'openrouter',
          selected_model: 'anthropic/claude-3.5-haiku',
          tools_enabled: true,
        }),
      })
    ).data.chat;
    let bStep = 0;
    env.setVerifiedHandler((req, res) => {
      bStep += 1;
      if (bStep === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [{ id: 'w_deny', name: 'fs_write', arguments: { path: 'denied.txt', content: 'x', require_approval: true } }],
          usage: { prompt_tokens: 100, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 90 }, cost: 0.001 },
        });
      }
      if (bStep === 2) {
        // First attempt of post-denial continuation hits 429!
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.02' });
        return res.end(JSON.stringify({ error: { message: '429 during post-denial continuation' } }));
      }
      // Second attempt succeeds WITHOUT cache or cost fields -> tests MIXED known/unknown coverage too!
      return sendOpenAiSse(res, {
        content: 'Understood, nothing written.',
        usage: { prompt_tokens: 100, completion_tokens: 12 },
      });
    });
    await env.send(cBoth.id, 'Write denied.txt after approval');
    const pBoth = await waitFor(async () => (await reqJson(env.url, `/api/chats/${cBoth.id}`)).data.pending_plans?.[0]);
    const decRes = await fetch(`${env.url}/api/chats/${cBoth.id}/approvals/${pBoth.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    });
    await decRes.text();

    const dBoth = (await reqJson(env.url, `/api/chats/${cBoth.id}`)).data;
    const mBoth = dBoth.turns[0].metrics;
    assert.equal(mBoth.transport_retries, 1, '429 during post-denial continuation MUST NOT be hidden by continuation_reason');
    assert.equal(mBoth.semantic_continuations, 1, 'Post-denial continuation MUST still be counted alongside 429 retry');
    assert.equal(mBoth.prompt_eval_count, 200);
    assert.equal(
      mBoth.prompt_eval_cached_count,
      null,
      'Mixed 1-of-2 cache reporting MUST NOT claim partial subtotal (90) as full turn total for 200 gross prompt tokens',
    );
    assert.equal(mBoth.provider_cost_usd, null, 'Mixed 1-of-2 cost reporting MUST NOT claim partial cost as full turn total');
    assert.equal(mBoth.cache_usage_coverage?.status, 'partial');
    assert.equal(mBoth.cache_usage_coverage?.reported_calls, 1);
    assert.equal(mBoth.cache_usage_coverage?.total_calls, 2);
    assert.equal(mBoth.cache_usage_coverage?.partial_cached_tokens, 90);
    assert.equal(mBoth.cache_usage_coverage?.partial_uncached_tokens, 10);
    assert.equal(mBoth.provider_cost_coverage?.status, 'partial');
    assert.equal(mBoth.provider_cost_coverage?.partial_cost_usd, 0.001);

    const expMd = await (await fetch(`${env.url}/api/chats/${cBoth.id}/export?format=markdown`)).text();
    assert.ok(expMd.includes('partial (1/2 calls:'), `Copy All export must label partial cache/cost coverage honestly:\n${expMd}`);
    assert.ok(expMd.includes('transport_retries=1') && expMd.includes('special_continuations=1'));

    // (3) Invalid anomalous usage (cached > gross AND negative values) MUST NOT be clamped to 0!
    const cAnom = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'AnomUsage',
          provider: 'ollama',
          selected_model: 'local-test:latest',
          tools_enabled: false,
        }),
      })
    ).data.chat;
    env.setOllamaHandler((req, res) =>
      sendOllamaNdjson(res, { content: 'Anomaly reply', promptEval: 100, cachedCount: 150, evalCount: 10 }),
    );
    await env.send(cAnom.id, 'Trigger cached > gross anomaly');
    const dAnom = (await reqJson(env.url, `/api/chats/${cAnom.id}`)).data;
    const mAnom = dAnom.turns[0].metrics;
    assert.equal(mAnom.prompt_eval_cached_count, null, 'Anomalous cached > gross MUST NOT pass as valid cached total');
    assert.equal(mAnom.prompt_eval_uncached_count, null, 'Anomalous cached > gross MUST NOT be clamped to 0');
    assert.ok(
      Array.isArray(mAnom.usage_anomalies) && mAnom.usage_anomalies.length === 1 && mAnom.usage_anomalies[0].reason === 'cached_exceeds_gross',
      `Raw usage anomaly must be preserved explicitly, got: ${JSON.stringify(mAnom.usage_anomalies)}`,
    );

    // Negative cached_tokens & negative provider cost on cloud -> preserved as anomalies, NEVER clamped!
    const cNeg = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'NegUsage',
          provider: 'openrouter',
          selected_model: 'anthropic/claude-3.5-haiku',
          tools_enabled: false,
        }),
      })
    ).data.chat;
    env.setVerifiedHandler((req, res) =>
      sendOpenAiSse(res, {
        content: 'Negative anomaly reply',
        usage: { prompt_tokens: 200, completion_tokens: 15, prompt_tokens_details: { cached_tokens: -5 }, cost: -0.02 },
      }),
    );
    await env.send(cNeg.id, 'Trigger negative usage anomaly');
    const dNeg = (await reqJson(env.url, `/api/chats/${cNeg.id}`)).data;
    const mNeg = dNeg.turns[0].metrics;
    assert.equal(mNeg.prompt_eval_cached_count, null);
    assert.equal(mNeg.provider_cost_usd, null);
    assert.ok(mNeg.usage_anomalies[0].reasons.includes('negative_cached_tokens'));
    assert.ok(mNeg.usage_anomalies[0].reasons.includes('negative_provider_cost'));

    // (4) Output-token-limit continuation with 429 retry + partial cache reporting aggregates cleanly!
    const cCont = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'OutContPartial',
          provider: 'openrouter',
          selected_model: 'anthropic/claude-3.5-haiku',
          tools_enabled: false,
        }),
      })
    ).data.chat;
    env.setVerifiedHandler((req, res) =>
      sendOpenAiSse(res, {
        content: 'Part 1...',
        finishReason: 'length',
        usage: { prompt_tokens: 150, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 120 }, cost: 0.002 },
      }),
    );
    await env.send(cCont.id, 'Long essay');
    const contTurnId = (await reqJson(env.url, `/api/chats/${cCont.id}`)).data.turns[0].id;
    let cTry = 0;
    env.setVerifiedHandler((req, res) => {
      cTry += 1;
      if (cTry === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.02' });
        return res.end(JSON.stringify({ error: { message: '429 on output continuation' } }));
      }
      return sendOpenAiSse(res, {
        content: ' Part 2 done.',
        finishReason: 'stop',
        usage: { prompt_tokens: 210, completion_tokens: 30 },
      });
    });
    const contRes = await fetch(`${env.url}/api/chats/${cCont.id}/turns/${contTurnId}/continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    await contRes.text();
    const dCont = (await reqJson(env.url, `/api/chats/${cCont.id}`)).data;
    const mCont = dCont.turns[0].metrics;
    assert.equal(mCont.provider_calls, 2);
    assert.equal(mCont.transport_retries, 1);
    assert.equal(mCont.semantic_continuations, 1);
    assert.equal(mCont.prompt_eval_cached_count, null, 'Partial 1/2 cache across output continuation stays null');
    assert.equal(mCont.cache_usage_coverage?.status, 'partial');
    assert.equal(mCont.provider_cost_coverage?.status, 'partial');

    // (5) Ollama with provider_prompt_caching='off' MUST still report ollama_native_prefix_kv (honest semantics)!
    await reqJson(env.url, '/api/settings', { method: 'PATCH', body: JSON.stringify({ provider_prompt_caching: 'off' }) });
    env.setOllamaHandler((req, res) =>
      sendOllamaNdjson(res, { content: 'Ollama native ok', promptEval: 300, cachedCount: 250, evalCount: 10 }),
    );
    await env.send(cAnom.id, 'Verify Ollama keeps native prefix KV even when VOOL explicit markers are off');
    const dOlOff = (await reqJson(env.url, `/api/chats/${cAnom.id}`)).data;
    assert.equal(dOlOff.turns[1].metrics.cache_strategy, 'ollama_native_prefix_kv');

    // (6) Historical pre-F015c DB row (transport_retry_count = NULL, legacy retry_reason) exports cleanly!
    env.app.db.db
      .prepare(
        `INSERT INTO provider_calls (
          id, turn_id, chat_id, call_index, role, provider, requested_model,
          prompt_eval_count, eval_count, retry_reason, status, created_at
        ) VALUES ('pcall_legacy_001', ?, ?, 99, 'continuation', 'openrouter', 'anthropic/claude-3.5-haiku', 50, 5, 'rate_limit_429_attempt_1', 'completed', ?)`,
      )
      .run(contTurnId, cCont.id, new Date().toISOString());
    const legacyCalls = env.app.db.listProviderCallsForTurn(contTurnId);
    assert.equal(legacyCalls.length, 3);
    const legacyExp = await (await fetch(`${env.url}/api/chats/${cCont.id}/export?format=markdown`)).text();
    assert.ok(legacyExp.includes('Call #99'), 'Historical pre-F015c DB rows must hydrate and export cleanly');
  } finally {
    await env.close();
  }
});

// ============================================================================
// F015c-4: Parked approval resume + consent revoke/expiry + attachment canary
//          full-prefix sweep under the closed explicit-cache boundary
// ============================================================================
test('F015c-4 (P0 #1 lifecycle): parked approval resume after consent revoke/deletion and attachment turns keep all private content outside explicit cache_control', async () => {
  const env = await createClosureStack();
  try {
    const ownerId = env.app.config.ownerId;
    env.app.continuity.saveExplicitFromUi({
      ownerId,
      key: 'user_name',
      value: 'SYNTH_PARKED_OWNER_401',
      category: 'core_preference',
    });
    env.app.continuity.setClockForTest('2026-12-18T15:00:00.000Z');
    await reqJson(env.url, '/api/continuity/cloud-consent', {
      method: 'POST',
      body: JSON.stringify({ action: 'grant', ttl_ms: 120_000 }),
    });

    const chat = (
      await reqJson(env.url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          title: 'ParkedBoundary',
          provider: 'openrouter',
          selected_model: 'anthropic/claude-3.5-haiku',
          tools_enabled: true,
        }),
      })
    ).data.chat;
    await reqJson(env.url, `/api/chats/${chat.id}/workspace`, {
      method: 'POST',
      body: JSON.stringify({ folder_name: 'ws-parked-boundary' }),
    });

    // Attach a text file containing a synthetic canary
    const attRes = await reqJson(env.url, `/api/chats/${chat.id}/attachments`, {
      method: 'POST',
      body: JSON.stringify({
        filename: 'secret_note.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('SYNTH_ATTACHMENT_CANARY_402\n', 'utf8').toString('base64'),
      }),
    });
    assert.equal(attRes.ok, true);
    const attId = attRes.data.attachment.id;

    let step = 0;
    env.setVerifiedHandler((req, res) => {
      step += 1;
      if (step === 1) {
        return sendOpenAiSse(res, {
          content: '',
          toolCalls: [
            {
              id: 'park_w1',
              name: 'fs_write',
              arguments: { path: 'parked.txt', content: 'ok\n', require_approval: true },
            },
          ],
        });
      }
      return sendOpenAiSse(res, { content: 'Parked turn resumed cleanly.' });
    });

    await env.send(chat.id, 'Inspect attachment and write parked.txt after approval', { attachment_ids: [attId] });
    const pending = await waitFor(async () => (await reqJson(env.url, `/api/chats/${chat.id}`)).data.pending_plans?.[0]);
    assert.ok(pending?.id);

    // Check attempt #1 prefix: neither owner preference nor attachment canary may sit under cache_control!
    const m1 = extractExplicitCachedPrefixes(env.verifiedRequests[0].json);
    assert.equal(m1.length, 1);
    assert.equal(m1[0].covered_prefix_text.includes('SYNTH_PARKED_OWNER_401'), false);
    assert.equal(m1[0].covered_prefix_text.includes('SYNTH_ATTACHMENT_CANARY_402'), false);
    assert.ok(env.verifiedRequests[0].body.includes('SYNTH_PARKED_OWNER_401'), 'Positive control: consented pre-park sees ordinary memory');
    assert.ok(env.verifiedRequests[0].body.includes('SYNTH_ATTACHMENT_CANARY_402'), 'Positive control: attachment sent in user message');

    // Revoke consent AND delete memory while parked awaiting approval -> then approve!
    await reqJson(env.url, '/api/continuity/cloud-consent', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) });
    await reqJson(env.url, '/api/continuity/memory/user_name', { method: 'DELETE' });

    const approveRes = await fetch(`${env.url}/api/chats/${chat.id}/approvals/${pending.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    });
    await approveRes.text();

    assert.equal(env.verifiedRequests.length, 2);
    assert.equal(
      env.verifiedRequests[1].body.includes('SYNTH_PARKED_OWNER_401'),
      false,
      'Resumed parked turn after consent revoke+delete MUST exclude ordinary memory completely',
    );
    const m2 = extractExplicitCachedPrefixes(env.verifiedRequests[1].json);
    assert.equal(m2.length, 1);
    assert.equal(m2[0].covered_prefix_text.includes('SYNTH_ATTACHMENT_CANARY_402'), false);
  } finally {
    await env.close();
  }
});
