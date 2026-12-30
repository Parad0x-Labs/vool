import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import {
  evaluateThreadKyuState,
  resolveHybridTurnTarget,
  sanitizeActiveMessagesForCloud,
  scoreHybridComplexity,
  scrubHostHomePathsForCloud,
  touchesSensitiveHomeSubpath,
} from '../../src/cloud/hybrid_mind_router.mjs';
import { hasExplicitContinuityMutateIntent, isTurnTaintedByPrivateRead } from '../../src/tools/security_egress_guards.mjs';
import { buildImmutableWireToolHistory, compactObservationForWire } from '../../src/tools/wire_history_and_skeleton.mjs';
import { extractLeakedLocalTextToolProposals } from '../../src/tools/local_text_tool_recovery.mjs';
import { extractToolProposals } from '../../src/tools.mjs';
import { buildSymbolOutlineSlice } from '../../src/code_outline.mjs';
import { collectSystemInfo } from '../../src/system_info.mjs';
import { aggregateTurnUsageAndRetries, fitConversationToBudget, resolveEffectiveContext } from '../../src/budget.mjs';
import { OpenRouterClient } from '../../src/openrouter.mjs';
import { SUPPORTED_UI_LANGUAGES, UI_DICTIONARIES } from '../../public/i18n.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const closeSrv = (srv) => new Promise((r) => srv.close(() => r()));

async function reqJson(base, p, { method = 'GET', body, sessionToken } = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      ...(sessionToken ? { 'X-Goblin-Session': sessionToken } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

test('MAYHEM-KYU-1: CRIT-05..07, HIGH-10, HIGH-20, HIGH-25, HIGH-27, HIGH-29, MED-05, MED-10, MED-18, LOW-08', async () => {
  const savedUnauthEnv = process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  delete process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK;
  assert.equal(touchesSensitiveHomeSubpath('C:\\Users\\demo\\\\.config\\\\gcloud\\credentials.db'), true);
  assert.equal(touchesSensitiveHomeSubpath('~/%2e%2f.password-store/prod'), true);
  assert.equal(touchesSensitiveHomeSubpath('C:%5cUsers%5cdemo%5cAppData%5cLocal%5cMicrosoft%5cVault%5cx'), true);
  assert.equal(touchesSensitiveHomeSubpath('/tmp/work/../.ssh/id_ed25519'), true);
  assert.equal(touchesSensitiveHomeSubpath('/tmp/work/src/index.mjs'), false);

  const tcObj = {
    id: 'tc_cache_1', tool_name: 'fs_read', status: 'ok', target_paths: ['notes.txt'],
    args_redacted: { nested: 'C:\\Users\\demo\\.config\\gcloud\\access_tokens.db' }, observation: { ok: true },
  };
  const kyu1 = evaluateThreadKyuState({ chat: { routing_mode: 'vool_hybrid' }, allToolCalls: [tcObj] });
  const kyu2 = evaluateThreadKyuState({ chat: { routing_mode: 'vool_hybrid' }, allToolCalls: [tcObj] });
  assert.equal(kyu1.blockedForCloud && kyu2.blockedForCloud, true);
  assert.ok(kyu1.reasons.includes('sensitive_path_tool_activity'));

  const clamped = resolveHybridTurnTarget({
    chat: { routing_mode: 'vool_hybrid', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
    priorTurns: [{ provider: 'ollama', user_text: 'x'.repeat(16_000), assistant_text: 'y'.repeat(6_000), disposition: { kyu_clean: true } }],
    hardwareGear: { champion: { tag: 'qwen3.5:9b', hybrid_escalate_tokens: 18_000, safe_num_ctx: 8_192 } },
    cloudConfigured: true, cloudUsable: true,
  });
  assert.equal(clamped.provider, 'vool_cloud');
  assert.equal(clamped.reason, 'hybrid_context_horizon');

  const t0 = performance.now();
  scoreHybridComplexity(`${'a-'.repeat(50_000)}end`);
  assert.ok(performance.now() - t0 < 80, 'CODE_COOCCURRENCE_RE must run in linear time');

  const binLock = resolveHybridTurnTarget({
    chat: { routing_mode: 'vool_hybrid', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
    boundAttachments: [{ id: 'att_img', filename: 'scan.png', kind: 'image', mime_type: 'image/png', size_bytes: 2048, extracted_text: '' }],
    userText: 'Perform a full threat model and security audit of this system',
    settings: { cloud_memory_policy: 'exclude_all' }, cloudConfigured: true, cloudUsable: true,
  });
  assert.equal(binLock.provider, 'ollama');
  assert.equal(binLock.kyuBlocked, true);

  assert.equal(isTurnTaintedByPrivateRead([{ tool_name: 'mcp__notes__get', status: 'ok' }]), true);
  assert.equal(isTurnTaintedByPrivateRead([{ tool_name: 'ext__vault', status: 'ok' }]), true);
  assert.equal(isTurnTaintedByPrivateRead([{ tool_name: 'fs_list', status: 'ok' }]), true);
  assert.equal(isTurnTaintedByPrivateRead([{ tool_name: 'ext_skill_read', status: 'ok' }]), true);
  assert.equal(isTurnTaintedByPrivateRead([], [{ id: 'a1', turn_id: 't1', filename: 'doc.pdf' }]), true);
  assert.equal(hasExplicitContinuityMutateIntent('suppress_topic', 'What is 2 + 2?'), false);
  assert.equal(hasExplicitContinuityMutateIntent('suppress_topic', 'Please stop reminding me about this topic'), true);

  const cloudReqs = [], cloudQueue = [];
  const mockOllama = http.createServer((req, res) => {
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size: 5e9, details: { parameter_size: '9B' } }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Local note: 东京办公室 and pin AlphaPin99.' }, done: true, done_reason: 'stop', prompt_eval_count: 50, eval_count: 15 })}\n`);
  });
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'vool/mind', context_length: 200000, supported_parameters: ['tools'] }] }));
    let raw = ''; for await (const c of req) raw += c;
    cloudReqs.push({ headers: req.headers, body: JSON.parse(raw), raw });
    const next = cloudQueue.shift() || { content: 'Cloud chunk.', finish: 'stop', lane: 'frontier' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-VOOL-Routed-Lane': next.lane || 'frontier' });
    res.write(`data: ${JSON.stringify({ model: 'anthropic/claude-sonnet-4.6', choices: [{ delta: { content: next.content }, finish_reason: next.finish }], usage: { prompt_tokens: 90, completion_tokens: 20 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await Promise.all([new Promise((r) => mockOllama.listen(0, '127.0.0.1', r)), new Promise((r) => mockCloud.listen(0, '127.0.0.1', r))]);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-mayhem-1-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('vool_cloud_token', 'vpass_test_mayhem_1234567890');
  const app = createGoblinServer({
    port: 0, host: '127.0.0.1',
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    voolCloudBaseUrl: `http://127.0.0.1:${mockCloud.address().port}/v1`,
    profileDir: path.join(tmp, 'profile'), workspaceBase: path.join(tmp, 'ws'),
    secretStore, labFlags: { continuity: true, selfAwareness: true, appearanceTool: true },
  });
  const { url, sessionToken } = await app.start();
  const rt = app.runtime || app.chatRuntime;
  try {
    // Verify unauthenticated loopback is rejected (401) and authenticated session succeeds
    assert.equal((await reqJson(url, '/api/chats')).status, 401);
    await reqJson(url, '/api/settings', {
      method: 'PATCH', sessionToken,
      body: { system_prompt: 'PRIVATE_CUSTOM_SYS_MARKER', global_rules: [{ id: 'r1', text: 'PRIVATE_GLOBAL_RULE_MARKER', enabled: true }] },
    });
    app.continuity.saveExplicitFromUi({ ownerId: app.config.ownerId, key: 'hq_cjk', value: '东京办公室', category: 'personal_fact', sensitivity: 'ordinary' });
    app.continuity.saveExplicitFromUi({ ownerId: app.config.ownerId, key: 'pin', value: 'AlphaPin99', category: 'personal_fact', sensitivity: 'ordinary' });

    const chat = (await reqJson(url, '/api/chats', {
      method: 'POST', sessionToken,
      body: { provider: 'ollama', routing_mode: 'vool_hybrid', selected_model: 'qwen3.5:9b', tools_enabled: false },
    })).data.chat;
    await rt.runTurn({ chatId: chat.id, userText: 'Hello locally' });
    await reqJson(url, `/api/chats/${chat.id}`, { method: 'PATCH', sessionToken, body: { tools_enabled: true } });
    const scrubbedPrior = app.toolExecutor.scrubPriorTurnsForCloud(app.db.listTurns(chat.id), { sanitizeCloudMemory: true });
    assert.ok(!scrubbedPrior[0].assistant_text.includes('东京办公室') && !scrubbedPrior[0].assistant_text.includes('AlphaPin99'));
    assert.ok(!/\bpin\b/i.test(scrubbedPrior[0].assistant_text));

    // CRIT-05 & HIGH-18: Sterile Cloud Consult truncates -> Continue sends 0 history, 0 tools, 0 global_rules + forwards resume_lane
    cloudQueue.push({ content: 'Part 1 sterile ', finish: 'length', lane: 'frontier' }, { content: 'Part 2 sterile.', finish: 'stop', lane: 'frontier' });
    const sterileTurn = await rt.runTurn({ chatId: chat.id, userText: 'Explain Raft leader election invariants', sterileCloudConsult: true });
    assert.equal(sterileTurn.status, 'partial');
    assert.equal(sterileTurn.error_code, 'output_token_limit');
    assert.equal(sterileTurn.disposition?.routed_lane, 'frontier');

    const contRes = await rt.continueTurn({ chatId: chat.id, turnId: sterileTurn.id });
    assert.equal(contRes.status, 'completed');
    assert.equal(cloudReqs.length, 2);
    const contWire = cloudReqs[1];
    assert.equal(contWire.body.tools, undefined);
    assert.ok(!contWire.raw.includes('Hello locally') && !contWire.raw.includes('东京办公室'));
    assert.ok(!contWire.raw.includes('PRIVATE_GLOBAL_RULE_MARKER') && !contWire.raw.includes('PRIVATE_CUSTOM_SYS_MARKER'));
    assert.equal(JSON.parse(contWire.headers['x-vool-client-signals'] || '{}').resume_lane, 'frontier');

    // MED-05: rule_* key on local exclude_all chat must NOT auto-promote to global_rules
    const rulesBefore = app.db.getSettings().global_rules.length;
    const tMem = app.db.createTurn({ chatId: chat.id, userText: 'Remember my tab width is 2 spaces', provider: 'ollama', requestedModel: 'qwen3.5:9b' });
    await app.toolExecutor.dispatchSingleTool({
      chat, turn: tMem, prop: { name: 'memory_remember', origin: 'native', arguments: { entries: [{ key: 'rule_tabs', value: '2 spaces', category: 'preference', source_quote: 'tab width is 2 spaces' }] } },
      callIndex: 1, providerCallId: null, argsDigest: 'd1', argsRedacted: {},
    });
    assert.equal(app.db.getSettings().global_rules.length, rulesBefore);

    // HIGH-10 & HIGH-25: Cross-turn private read gates web_egress in workspace_yolo; cancelChat marks orphaned executing plan uncertain
    // Verify unauthenticated loopback is rejected (401) and authenticated session succeeds
    assert.equal((await reqJson(url, '/api/chats')).status, 401);
    await reqJson(url, '/api/settings', { method: 'PATCH', sessionToken, body: { default_permission_mode: 'workspace_yolo', web_access_enabled: true } });
    app.db.recordToolCall({ turn_id: tMem.id, chat_id: chat.id, call_index: 2, tool_name: 'fs_list', proposal_origin: 'native', args_digest: 'd2', args_redacted_json: {}, target_paths_json: ['.'], permission_decision: 'allowed', status: 'ok', observation_json: { ok: true } });
    const tWeb = app.db.createTurn({ chatId: chat.id, userText: 'Search docs', provider: 'ollama', requestedModel: 'qwen3.5:9b' });
    const egressOut = await app.toolExecutor.dispatchSingleTool({
      chat: { ...chat, tools_enabled: true, web_enabled: true }, turn: tWeb, webAllowed: true,
      prop: { name: 'web_search', origin: 'native', arguments: { query: 'raft paper' } },
      callIndex: 1, providerCallId: null, argsDigest: 'd3', argsRedacted: {},
    });
    assert.equal(egressOut.needsApproval, true);
    app.db.db.prepare(`UPDATE operation_plans SET status = 'executing' WHERE id = ?`).run(egressOut.plan.id);
    const cancelRes = rt.cancelChat(chat.id);
    assert.equal(app.authority.getPlan(egressOut.plan.id).status, 'uncertain');
    assert.equal(cancelRes.effect_outcome, 'orphaned_marked_uncertain');

    // HIGH-29 & MED-18: continuePausedTurn fails closed (409) when !tools_enabled without wiping continuation_state
    const tPaused = app.db.createTurn({ chatId: chat.id, userText: 'Long job', provider: 'ollama', requestedModel: 'qwen3.5:9b' });
    app.db.updateTurn(tPaused.id, { status: 'needs_continuation', continuation_state_json: { step: 2, activeMessages: [{ role: 'user', content: 'Long job' }] } });
    app.db.updateChat(chat.id, { tools_enabled: false });
    await assert.rejects(() => app.toolExecutor.continuePausedTurn({ chatId: chat.id, turnId: tPaused.id, chatRuntime: rt }), (e) => e.statusCode === 409 && e.errorCode === 'tools_disabled');
    assert.equal(app.db.getTurn(tPaused.id).continuation_state?.step, 2);
  } finally {
    if (savedUnauthEnv !== undefined) process.env.GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK = savedUnauthEnv;
    await app.stop();
    await Promise.all([closeSrv(mockOllama), closeSrv(mockCloud)]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MAYHEM-WIRE-KV-2: HIGH-15..19, MED-08..09, MED-11..12, MED-16, MED-19, LOW-04..05, LOW-09', async () => {
  const seen = new Set();
  const s1 = extractToolProposals({ response: { toolCalls: [{ function: { name: 'fs_list', arguments: '{}' } }] }, modelSupportsNativeTools: true, turnId: 'turn_abc123', step: 1, seenToolCallIds: seen });
  const s2 = extractToolProposals({ response: { toolCalls: [{ function: { name: 'fs_list', arguments: '{}' } }] }, modelSupportsNativeTools: true, turnId: 'turn_abc123', step: 2, seenToolCallIds: seen });
  assert.notEqual(s1.proposals[0].tool_call_id, s2.proposals[0].tool_call_id);

  const nestedMd = '<tool_call>\n```json\n{"name":"fs_write","arguments":{"path":"a.md","content":"hi\\n```js\\nx()\\n```\\n"}}\n```\n</tool_call>';
  const rec = extractLeakedLocalTextToolProposals({ contentText: nestedMd, allowedToolNames: new Set(['fs_write']), turnId: 't99', step: 3 });
  assert.equal(rec.length, 1);
  assert.ok(rec[0].arguments.content.includes('```js'));
  assert.equal(extractLeakedLocalTextToolProposals({ contentText: '<tool_call>{"name":"bad_tool","arguments":{}}</tool_call>', allowedToolNames: new Set(['fs_read']) })[0].name, 'bad_tool');
  assert.equal(extractLeakedLocalTextToolProposals({ contentText: '{"name":"bad_tool","arguments":{}}', allowedToolNames: new Set(['fs_read']) }), null);

  const sanitized = sanitizeActiveMessagesForCloud([
    { role: 'user', content: 'hi' },
    { role: 'tool', tool_call_id: 'orphan_1', name: 'fs_read', content: '{}' },
    { role: 'assistant', content: 'Partial prose', tool_calls: [{ id: 'unanswered_1', function: { name: 'fs_read', arguments: '{}' } }] },
    { role: 'user', content: 'next' },
  ]);
  assert.equal(sanitized.some((m) => m.role === 'tool'), false);
  assert.equal(sanitized[1].tool_calls, undefined);
  const dedupHist = buildImmutableWireToolHistory([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'dup1', function: { name: 'fs_list', arguments: {} } }, { id: 'dup1', function: { name: 'fs_list', arguments: {} } }] },
    { role: 'tool', tool_call_id: 'dup1', name: 'fs_list', content: '{"ok":true}' },
  ]);
  assert.equal(dedupHist[0].tool_calls.length, 1);

  const fakeHome = '/Users/alice', fakeWs = '/Users/alice/Library/Application Support/VOOL-Goblin/workspaces';
  const scrubbed = scrubHostHomePathsForCloud(
    `P1:/users/alice/p P2:C:\\\\Users\\\\alice\\\\p P3:%2FUsers%2Falice%2Fa P4:/c/Users/alice/b S:${fakeWs}/chat-xyz99/out.txt`,
    { homeDir: fakeHome, workspaceBase: fakeWs },
  );
  assert.ok(!/alice/i.test(scrubbed) && scrubbed.includes('<vool-scratchpad>/out.txt'));
  assert.equal(compactObservationForWire('fs_read', { ok: true, content: 'hi', details: { workspace_root: `${fakeHome}/ws` } }, { isCloud: true, workspaceBase: fakeWs }).details?.workspace_root, undefined);
  const cloudSys = await collectSystemInfo({
    scope: 'runtime', config: { repoRoot: REPO_ROOT, profileDir: '/tmp/p', workspaceBase: '/tmp/w', ollamaUrl: 'http://127.0.0.1:11434' },
    chatWorkspaceRoot: '/tmp/w/chat-1', selfContext: { isCloudTurn: true, registeredExtensions: [{ kind: 'skill', id: 's1', capabilities: { canonical_dir: '/tmp/p/skills/s1' } }] },
  });
  assert.equal(cloudSys.runtime.paths, undefined);
  assert.equal(cloudSys.runtime.skills_hub.skills_dir, undefined);

  assert.equal(resolveEffectiveContext({ provider: 'vool_cloud', modelName: 'vool/mind', toolsEnabled: true, modelInfo: { name: 'vool/mind', context_length: 200000, tool_context_length: 130000, context_length_verified: true } }).effective_context, 130_000);
  assert.equal(resolveEffectiveContext({ provider: 'vool_cloud', modelName: 'vool/frontier', toolsEnabled: true, modelInfo: { name: 'vool/frontier', context_length: 200000, tool_context_length: 160000, context_length_verified: true } }).effective_context, 160_000);
  assert.equal(resolveEffectiveContext({ provider: 'vool_cloud', modelName: 'vool/mind', toolsEnabled: false, modelInfo: { name: 'vool/mind', context_length: 200000, tool_context_length: 130000, context_length_verified: true } }).effective_context, 200_000);

  const hist = Array.from({ length: 6 }, (_, i) => ({ seq: i + 1, user_text: 'u'.repeat(3000), assistant_text: 'a'.repeat(3000) }));
  const spikeBudget = fitConversationToBudget({
    systemPrompt: 'sys', historyTurns: hist,
    activeMessages: [{ role: 'user', content: 'r' }, { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'fs_read', arguments: {} } }] }, { role: 'tool', tool_call_id: 'c1', name: 'fs_read', content: 'T'.repeat(28_000) }],
    tools: [], effectiveContext: 20_000, outputReserve: 2_000, capacityVerified: true, hysteresisRatio: 0.72, epochFloorTurnSeq: 0,
  });
  assert.equal(spikeBudget.fit && !spikeBudget.steady_epoch_ratcheted, true);
  const epochOnly = fitConversationToBudget({
    systemPrompt: 'sys', historyTurns: hist, activeMessages: [{ role: 'user', content: 'hi' }], tools: null,
    effectiveContext: 100_000, outputReserve: 2_000, capacityVerified: true, hysteresisRatio: 0.72, epochFloorTurnSeq: 3,
  });
  assert.equal(epochOnly.epoch_omitted_turns === 2 && epochOnly.dropped_turns === 0 && !epochOnly.truncated, true);

  const mixedAgg = aggregateTurnUsageAndRetries([
    { status: 'ok', provider: 'ollama', prompt_eval_count: 200, eval_count: 40, prompt_eval_cached_count: null, provider_cost_usd: null },
    { status: 'ok', provider: 'vool_cloud', prompt_eval_count: 500, eval_count: 80, prompt_eval_cached_count: 400, prompt_eval_uncached_count: 100, provider_cost_usd: 0.0025 },
  ]);
  assert.equal(mixedAgg.cache_usage_coverage.status, 'complete');
  assert.equal(mixedAgg.provider_cost_coverage.status, 'complete');
  assert.equal(mixedAgg.provider_cost_usd, 0.0025);

  const pySrc = Array.from({ length: 260 }, (_, i) => `# comment line ${i}\ndef fn_${i}():\n    return ${i}\n`).join('\n');
  const pySlice = buildSymbolOutlineSlice(pySrc, { maxChars: 2400, filePath: 'app/worker.py' });
  assert.ok(!pySlice.content.includes('# comment line') && Number.isInteger(pySlice.head_end_line) && Number.isInteger(pySlice.tail_start_line));
  const emojiObs = compactObservationForWire('fs_read', { ok: true, content: `${'a'.repeat(11_999)}🚀tail` });
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(JSON.stringify(emojiObs)), false);

  const ssePayloads = [];
  let sseMode = 'bp2_and_think';
  const mockOr = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    ssePayloads.push(JSON.parse(raw));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (sseMode === 'bp2_and_think') {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '<think>plan</think>' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '\nClean reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 5 } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    if (sseMode === 'no_done_tool') {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc1', function: { name: 'fs_write', arguments: '{"path":"x"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
      return res.end();
    }
    if (sseMode === 'idle_ping') {
      res.write(': ping\n\n');
      setTimeout(() => { try { res.end(); } catch {} }, 120);
      return;
    }
    res.write(`data: ${JSON.stringify({ error: 'Upstream string error payload' })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((r) => mockOr.listen(0, '127.0.0.1', r));
  try {
    const ss = new SecretStore({ mode: 'memory' });
    ss.setSecret('vool_cloud_token', 'vpass_bp2_test_token_12345');
    const vc = new OpenRouterClient({ providerId: 'vool_cloud', baseUrl: `http://127.0.0.1:${mockOr.address().port}/v1`, secretStore: ss });
    const deltas = [];
    const r1 = await vc.streamChat({
      chatId: 'chat_zdr_1', model: 'vool/mind', cacheMode: 'auto',
      systemPrefixSplit: { staticPrefix: 'Static prefix', volatileTail: 'Active owner-stated personal preferences:\n- a: b' },
      messages: [
        { role: 'system', content: 'Static prefix\n\nActive owner-stated personal preferences:\n- a: b' },
        { role: 'user', content: '[Chat attachment: a.txt]\nhi' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'fs_list', arguments: {} } }] },
        { role: 'tool', tool_call_id: 'c1', name: 'fs_list', content: '{"ok":true,"entries":["a.mjs"]}' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c2', function: { name: 'fs_read', arguments: {} } }] },
        { role: 'tool', tool_call_id: 'c2', name: 'fs_read', content: '{"ok":true,"content":"x"}' },
      ],
      onDelta: (d) => { if (d.type === 'content') deltas.push(d.text); },
    });
    assert.equal(r1.contentText, 'Clean reply');
    assert.equal(deltas.join(''), 'Clean reply');
    assert.equal(Array.isArray(ssePayloads[0].messages[3].content) && Boolean(ssePayloads[0].messages[3].content[0]?.cache_control), true);

    sseMode = 'no_done_tool';
    const r2 = await vc.streamChat({ chatId: 'chat_zdr_1', model: 'vool/mind', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(!r2.completedCleanly && r2.toolCalls.length === 0, true);
    sseMode = 'idle_ping';
    await assert.rejects(
      () => vc.streamChat({ chatId: 'chat_zdr_1', model: 'vool/mind', messages: [{ role: 'user', content: 'hi' }], options: { preTtftIdleTimeoutMs: 35 } }),
      (e) => e.errorCode === 'stream_idle_timeout',
    );
    sseMode = 'string_error';
    await assert.rejects(() => vc.streamChat({ chatId: 'chat_zdr_1', model: 'vool/mind', messages: [{ role: 'user', content: 'hi' }] }), /Upstream string error payload/);
  } finally {
    await closeSrv(mockOr);
  }
});

test('MAYHEM-UI-I18N-3: Frontend UI, Accessibility, i18n Completeness & Zero-CSP Scan (public/)', () => {
  const i18nSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/i18n.js'), 'utf8');
  const rowsBlock = i18nSrc.slice(i18nSrc.indexOf('const TRANSLATION_ROWS'), i18nSrc.indexOf('const builtDicts'));
  assert.equal(rowsBlock.includes('||'), false);
  for (const lang of SUPPORTED_UI_LANGUAGES) {
    for (const [k, v] of Object.entries(UI_DICTIONARIES[lang])) {
      assert.ok(typeof v === 'string' && v.trim().length > 0, `Empty translation for ${lang}.${k}`);
    }
  }
  const htmlSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
  for (const cardId of ['cp-card-starter', 'cp-card-pro', 'cp-card-burst', 'cp-card-custom']) {
    const tag = htmlSrc.match(new RegExp(`<article[^>]*id="${cardId}"[^>]*>`))?.[0] || '';
    assert.ok(tag && !/role="button"|tabindex=/i.test(tag));
  }
  for (const spId of ['resizer-sessions', 'resizer-explorer', 'resizer-inspector']) {
    const tag = htmlSrc.match(new RegExp(`<div[^>]*id="${spId}"[\\s\\S]*?>`))?.[0] || '';
    assert.ok(tag.includes('aria-valuemin=') && tag.includes('aria-valuemax=') && tag.includes('aria-valuenow='));
  }
  assert.ok(htmlSrc.includes('id="cp-signout-confirm-dialog"'));

  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'public/app.js'), 'utf8');
  assert.ok(appSrc.includes("turn.status === 'needs_continuation' || (turn.status === 'partial' && turn.error_code === 'output_token_limit')"));
  assert.equal(appSrc.includes('openSettingsTab'), false);
  assert.equal(appSrc.includes("state.settingsTab = 'model'"), false);
  assert.ok(appSrc.includes("state.activeSettingsTab = 'model'") && appSrc.includes('elapsedSec0 >= 0') && appSrc.includes('keep_backup_ring: true'));
  const sendIdx = appSrc.indexOf('async function sendMessage(');
  const sendBody = appSrc.slice(sendIdx, sendIdx + 2400);
  assert.equal(sendBody.includes('planUiState[planId]'), false);
  assert.ok(appSrc.includes('uploadsInFlight') && appSrc.includes('autoClearMs') && appSrc.includes('isLocalOpenAi') && appSrc.includes('VOOL Spark'));

  for (const f of fs.readdirSync(path.join(REPO_ROOT, 'public'))) {
    if (!/\.(?:html|js)$/i.test(f)) continue;
    const src = fs.readFileSync(path.join(REPO_ROOT, 'public', f), 'utf8');
    assert.equal(/\.innerHTML\b/.test(src), false, `CSP violation (.innerHTML) in public/${f}`);
    assert.equal(/\beval\s*\(/.test(src), false, `CSP violation (eval) in public/${f}`);
    assert.equal(/\sstyle\s*=\s*["']/.test(src), false, `CSP violation (inline style="") in public/${f}`);
  }
});
