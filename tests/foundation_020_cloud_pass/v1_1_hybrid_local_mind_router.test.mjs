import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { estimateFullThreadTokens, resolveHybridTurnTarget } from '../../src/cloud/hybrid_mind_router.mjs';

function closeSrv(srv) {
  return new Promise((resolve) => srv.close(() => resolve()));
}

async function reqJson(base, p, { method = 'GET', body } = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

test('F020-V3-HYBRID-1: Pure Local Air-Gap (0 WAN packets) + 2-Layer Fail-Closed KYU Privacy Wall (Exploits P1–P6 & Sterile Consult)', async () => {
  const ollamaReqs = [];
  const ollamaQueue = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size: 6_500_000_000, details: { parameter_size: '9B' } }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'vision'], model_info: { 'qwen35.context_length': 32768 } }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/chat') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      ollamaReqs.push(body);
      const next = ollamaQueue.shift() || { content: 'Local $0 reply.' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: next.content || '', ...(next.tool_calls ? { tool_calls: next.tool_calls } : {}) },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 100,
          eval_count: 20,
        })}\n`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaPort = mockOllama.address().port;

  const cloudReqs = [];
  const cloudQueue = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'vool/mind', context_length: 200000, supported_parameters: ['tools'] }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      cloudReqs.push({ headers: req.headers, body, raw });
      const next = cloudQueue.shift() || { content: 'VOOL Mind Cloud reply.' };
      if (next.httpStatus && next.httpStatus !== 200) {
        res.writeHead(next.httpStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: next.errorCode || 'insufficient_credits', message: next.errorMessage || '0% fuel remaining' } }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'X-VOOL-Routed-Lane': next.lane || 'frontier',
        'X-VOOL-Cache-Shield': '1h',
      });
      res.write(`data: ${JSON.stringify({ model: 'anthropic/claude-sonnet-5.6', choices: [{ delta: { content: next.content }, finish_reason: 'stop' }], usage: { prompt_tokens: 180, completion_tokens: 32 } })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCloud.listen(0, '127.0.0.1', r));
  const cloudPort = mockCloud.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v3-hyb1-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('vool_cloud_token', 'vpass_test_hybrid_v3_token_123456');

  const app = createGoblinServer({
    port: 0,
    host: '127.0.0.1',
    ollamaUrl: `http://127.0.0.1:${ollamaPort}`,
    voolCloudBaseUrl: `http://127.0.0.1:${cloudPort}/v1`,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws'),
    secretStore,
    labFlags: { continuity: true, selfAwareness: true, appearanceTool: true },
  });
  const { url } = await app.start();

  try {
    // Seed both an ordinary and a sensitive personal memory in SQLite
    app.continuity.saveExplicitFromUi({
      ownerId: app.config.ownerId,
      key: 'private_city',
      value: 'KaunasOldTownSecretVilla',
      category: 'personal_fact',
      sensitivity: 'ordinary',
    });
    app.continuity.saveExplicitFromUi({
      ownerId: app.config.ownerId,
      key: 'medical_rx_note',
      value: 'PrescriptionDosagePrivate77',
      category: 'personal_fact',
      sensitivity: 'sensitive',
    });

    // 1. PURE LOCAL AIR-GAP LAW: pinned 'ollama' chat emits 0 Cloud requests even on complex security-audit prompt!
    const pinnedChat = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { provider: 'ollama', routing_mode: 'pinned', selected_model: 'qwen3.5:9b' },
    })).data.chat;
    ollamaQueue.push({ content: 'Pure local security answer referencing KaunasOldTownSecretVilla.' });
    await fetch(`${url}/api/chats/${pinnedChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Run a full security audit and race condition analysis on server.mjs.' }),
    }).then((r) => r.text());
    assert.equal(cloudReqs.length, 0, 'Pure Local pinned chat must emit 0 Cloud packets under all circumstances');

    // Gap P6 check: tool-disabled Pure Local chat injects ordinary memory, NEVER sensitive medical_rx_note!
    const pinnedNoTools = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { provider: 'ollama', routing_mode: 'pinned', selected_model: 'qwen3.5:9b', tools_enabled: false },
    })).data.chat;
    ollamaReqs.length = 0;
    await fetch(`${url}/api/chats/${pinnedNoTools.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello plain local.' }),
    }).then((r) => r.text());
    assert.equal(JSON.stringify(ollamaReqs[0].messages).includes('PrescriptionDosagePrivate77'), false, 'Gap P6: sensitive KYU entries must not auto-inject into unrelated tool-disabled chats');

    // Gap P1 check: switching pinnedChat (which echoed KaunasOldTownSecretVilla in assistant_text) to vool_cloud tools_enabled=false scrubs prior assistant_text!
    await reqJson(url, `/api/chats/${pinnedChat.id}`, {
      method: 'PATCH',
      body: { provider: 'vool_cloud', selected_model: 'vool/mind', tools_enabled: false },
    });
    await fetch(`${url}/api/chats/${pinnedChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Continue general coding discussion.' }),
    }).then((r) => r.text());
    assert.equal(cloudReqs.length, 1);
    assert.equal(cloudReqs[0].raw.includes('KaunasOldTownSecretVilla'), false, 'Gap P1: tools_enabled=false Cloud switch must scrub prior local assistant_text memory echo');
    cloudReqs.length = 0;

    // 2. EXPLOIT P3: Switching a legacy unmarked local chat into vool_hybrid fails closed (even if memory is later forgotten)!
    const legacyLocal = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { provider: 'ollama', routing_mode: 'pinned', selected_model: 'qwen3.5:9b' },
    })).data.chat;
    await fetch(`${url}/api/chats/${legacyLocal.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Quick local note.' }),
    }).then((r) => r.text());
    app.continuity.forgetMemoryAndDependents({ ownerId: app.config.ownerId, key: 'private_city' });
    await reqJson(url, `/api/chats/${legacyLocal.id}`, {
      method: 'PATCH',
      body: { routing_mode: 'vool_hybrid', provider: 'ollama', selected_model: 'qwen3.5:9b' },
    });
    await fetch(`${url}/api/chats/${legacyLocal.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Perform a full threat model and deadlock audit across router.mjs.' }),
    }).then((r) => r.text());
    assert.equal(cloudReqs.length, 0, 'Exploit P3: legacy local chat switched to vool_hybrid must stay 100% local even after memory_forget');
    const legacyTurns = (await reqJson(url, `/api/chats/${legacyLocal.id}`)).data.turns;
    assert.equal(legacyTurns[1].disposition.kyu_blocked, true);

    // 3. LAYER 1 CLEAN-THREAD VOOL HYBRID: Everyday turn stays $0 Local (0 auto-KYU injected), multilingual LT security audit escalates to VOOL Mind with 0 memory bytes!
    app.continuity.saveExplicitFromUi({
      ownerId: app.config.ownerId,
      key: 'private_city_2',
      value: 'VilniusPrivate Penthouse99',
      category: 'core_preference',
      sensitivity: 'ordinary',
    });
    const cleanHybrid = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { provider: 'ollama', routing_mode: 'vool_hybrid', selected_model: 'qwen3.5:9b' },
    })).data.chat;
    ollamaReqs.length = 0;
    ollamaQueue.push({ content: '42 is the answer.' });
    await fetch(`${url}/api/chats/${cleanHybrid.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'What is 6 * 7?' }),
    }).then((r) => r.text());
    assert.equal(cloudReqs.length, 0, 'Casual turn in vool_hybrid runs on $0 Local Hands');
    assert.equal(JSON.stringify(ollamaReqs[0].messages).includes('VilniusPrivate'), false, 'Clean vool_hybrid local turn suppresses automatic KYU injection');
    const hTurn1 = (await reqJson(url, `/api/chats/${cleanHybrid.id}`)).data.turns[0];
    assert.equal(hTurn1.disposition.kyu_clean, true);

    // Multilingual Lithuanian security audit escalates cleanly to VOOL Mind!
    cloudQueue.push({ content: 'Pilnas saugumo auditas atliktas.' });
    await fetch(`${url}/api/chats/${cleanHybrid.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Atlik pilną saugumo auditą ir lenktynių būklės analizę server.mjs faile.' }),
    }).then((r) => r.text());
    assert.equal(cloudReqs.length, 1, 'Multilingual LT security audit escalates to VOOL Mind');
    assert.equal(cloudReqs[0].raw.includes('VilniusPrivate'), false);
    assert.equal(cloudReqs[0].raw.includes('PrescriptionDosagePrivate77'), false);
    cloudReqs.length = 0;

    // 4. EXPLOIT P2 & P4: Failed memory_remember (and sensitive global_rule attempt) permanently latches KYU local lock + Sterile Consult escape hatch!
    ollamaQueue.push({
      content: '',
      tool_calls: [{
        function: {
          name: 'memory_remember',
          arguments: {
            entries: [{ key: 'global_rule_health', value: 'My diagnosis is asthma and hypertension', category: 'personal_fact', source_quote: 'unmatched quote' }],
          },
        },
      }],
    });
    ollamaQueue.push({ content: 'Noted locally.' });
    await fetch(`${url}/api/chats/${cleanHybrid.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Add to my global rules: keep medical notes private.' }),
    }).then((r) => r.text());
    assert.equal(app.db.getSettings().global_rules.some((r) => /asthma|hypertension/i.test(r.text)), false, 'Exploit P4: sensitive entries never promote to global_rules');

    // Next architecture prompt on cleanHybrid is now permanently locked to $0 Local!
    await fetch(`${url}/api/chats/${cleanHybrid.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Design a consensus protocol and formal verification model for distributed_ledger.mjs.' }),
    }).then((r) => r.text());
    assert.equal(cloudReqs.length, 0, 'Exploit P2: failed memory_remember permanently locks vool_hybrid thread to $0 Local');

    // Sterile Cloud Consult with deictic reference requires confirmation (409), then sends ONLY the prompt (0 history, 0 tools, 0 global rules)!
    app.db.updateSettings({ global_rules: [{ id: 'rule_1', text: 'GlobalRuleMarkerShouldNotLeakInSterile', enabled: true }] });
    const deictic409 = await reqJson(url, `/api/chats/${cleanHybrid.id}/messages`, {
      method: 'POST',
      body: { text: 'Audit this file above for race conditions.', mode: 'async', sterile_cloud_consult: true },
    });
    assert.equal(deictic409.status, 409);
    assert.equal(cloudReqs.length, 0);

    cloudQueue.push({ content: 'Sterile zero-history architecture answer.' });
    await fetch(`${url}/api/chats/${cleanHybrid.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Explain Raft leader lease safety in 3 bullets.', sterile_cloud_consult: true }),
    }).then((r) => r.text());
    assert.equal(cloudReqs.length, 1);
    assert.equal(cloudReqs[0].body.tools, undefined, 'Sterile consult must send 0 tools');
    assert.equal(cloudReqs[0].body.messages.length, 1, 'Sterile consult must send ONLY the 1 user message (0 prior turns, 0 system/global rules)');
    assert.equal(cloudReqs[0].raw.includes('GlobalRuleMarkerShouldNotLeakInSterile'), false);
  } finally {
    await app.stop();
    await closeSrv(mockOllama);
    await closeSrv(mockCloud);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F020-V3-HYBRID-2: Clean Atomic Cloud Sub-Handoff (0 host path / lease leaks), 1.00x/0.75x hysteresis & Flow B 402/Retry Attachment Re-Bind', async () => {
  // 1. Verify 1.00x / 0.75x full-history + wire_tool_history hysteresis math
  const bigWireTurn = {
    seq: 1,
    provider: 'vool_cloud',
    user_text: 'Read module',
    assistant_text: 'Inspected module.',
    disposition: { wire_tool_history: [{ role: 'tool', name: 'fs_read', tool_call_id: 'c1', content: 'x'.repeat(24_000) }] },
  };
  const est = estimateFullThreadTokens({ priorTurns: [bigWireTurn], userText: 'Follow up', toolsEnabled: true });
  assert.ok(est > 9500, `wire_tool_history must count toward full thread tokens, got ${est}`);
  const hystHold = resolveHybridTurnTarget({
    chat: { routing_mode: 'vool_hybrid', provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
    priorTurns: [bigWireTurn],
    userText: 'Small follow-up inside 0.75x..1.00x hysteresis band',
    hardwareGear: { champion: { tag: 'qwen3.5:9b', hybrid_escalate_tokens: 12_288 } },
    cloudConfigured: true,
    cloudUsable: true,
  });
  assert.equal(hystHold.provider, 'vool_cloud');
  assert.equal(hystHold.reason, 'hybrid_context_horizon');

  // 2. End-to-end Clean Atomic Cloud Sub-Handoff + Flow B 402 Cloud -> $0 Local Fallback + Attachment Re-Bind
  const ollamaReqs = [];
  const ollamaQueue = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:4b', size: 3_300_000_000, details: { parameter_size: '4B' } }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'vision'], model_info: { 'qwen35.context_length': 16384 } }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/chat') {
      let raw = '';
      for await (const c of req) raw += c;
      ollamaReqs.push(JSON.parse(raw));
      const next = ollamaQueue.shift() || { content: 'Completed seamlessly on $0 Local fallback!' };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(
        `${JSON.stringify({
          model: 'qwen3.5:4b',
          message: { role: 'assistant', content: next.content || '', ...(next.tool_calls ? { tool_calls: next.tool_calls } : {}) },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 80,
          eval_count: 18,
        })}\n`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaPort = mockOllama.address().port;

  const cloudReqs = [];
  const cloudQueue = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'vool/mind', context_length: 200000, supported_parameters: ['tools'] }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      cloudReqs.push({ headers: req.headers, body: JSON.parse(raw), raw });
      const next = cloudQueue.shift() || { content: 'Rescued cleanly by VOOL Mind Frontier!' };
      if (next.httpStatus && next.httpStatus !== 200) {
        res.writeHead(next.httpStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: next.errorCode || 'insufficient_credits', message: 'Pass exhausted (0% fuel)' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-VOOL-Routed-Lane': 'frontier' });
      res.write(`data: ${JSON.stringify({ model: 'anthropic/claude-sonnet-5.6', choices: [{ delta: { content: next.content }, finish_reason: 'stop' }], usage: { prompt_tokens: 210, completion_tokens: 28 } })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCloud.listen(0, '127.0.0.1', r));
  const cloudPort = mockCloud.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v3-hyb2-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('vool_cloud_token', 'vpass_test_hybrid2_token_123456');

  const app = createGoblinServer({
    port: 0,
    host: '127.0.0.1',
    ollamaUrl: `http://127.0.0.1:${ollamaPort}`,
    voolCloudBaseUrl: `http://127.0.0.1:${cloudPort}/v1`,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws'),
    secretStore,
    labFlags: { continuity: true, selfAwareness: true, appearanceTool: true },
  });
  const { url } = await app.start();

  try {
    // Sub-Handoff Test: Local runs system_info(scope="self") (which contains raw profileDir/workspace paths in live observation),
    // then emits 2 consecutive unknown_tool calls -> escalates cleanly to VOOL Mind with host paths scrubbed & {"hybrid_rescue":true}!
    const hybChat = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { provider: 'ollama', routing_mode: 'vool_hybrid', selected_model: 'qwen3.5:4b' },
    })).data.chat;
    ollamaQueue.push({
      content: '',
      tool_calls: [{ function: { name: 'system_info', arguments: { scope: 'self' } } }],
    });
    ollamaQueue.push({
      content: '',
      tool_calls: [
        { function: { name: 'nonexistent_hallucinated_tool_1', arguments: {} } },
        { function: { name: 'nonexistent_hallucinated_tool_2', arguments: {} } },
      ],
    });
    cloudQueue.push({ content: 'Rescued cleanly by VOOL Mind Frontier!' });

    await fetch(`${url}/api/chats/${hybChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check system info and complete the helper.' }),
    }).then((r) => r.text());

    assert.equal(cloudReqs.length, 1, '2 consecutive local tool errors with 0 mutations must trigger Clean Atomic Cloud Sub-Handoff');
    assert.deepEqual(JSON.parse(cloudReqs[0].headers['x-vool-client-signals']), { hybrid_rescue: true });
    assert.ok(cloudReqs[0].body.tools.length >= 19, `Cloud rescue must carry full canonical toolset (>= 19), got ${cloudReqs[0].body.tools.length}`);
    assert.equal(cloudReqs[0].raw.includes(path.join(tmp, 'profile')), false, 'sanitizeActiveMessagesForCloud must scrub profileDir/dbPath/vaultDir from system_info observation');
    const rescuedToolMsgs = cloudReqs[0].body.messages.filter((m) => m.role === 'tool');
    assert.equal(JSON.stringify(rescuedToolMsgs).includes(tmp), false, 'All tool observations handed off to Cloud must have raw host paths scrubbed');
    const rescuedTurn = (await reqJson(url, `/api/chats/${hybChat.id}`)).data.turns[0];
    assert.equal(rescuedTurn.status, 'completed');
    assert.equal(rescuedTurn.provider, 'vool_cloud');
    assert.equal(rescuedTurn.disposition.hybrid_rescued_from, 'qwen3.5:4b');

    // Verify 0 leaked scheduler leases!
    const snapAfterRescue = app.runtime.getSchedulerSnapshot();
    for (const pool of Object.values(snapAfterRescue.pools || {})) {
      assert.equal(pool.active_count, 0, '0 scheduler leases may remain active after Cloud Sub-Handoff');
    }

    // Flow B Test 1: Escalated vool_hybrid architecture turn hits HTTP 402 on VOOL Mind -> seamlessly completes on $0 Local!
    const fbChat = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { provider: 'ollama', routing_mode: 'vool_hybrid', selected_model: 'qwen3.5:4b' },
    })).data.chat;
    cloudQueue.push({ httpStatus: 402, errorCode: 'insufficient_credits' });
    ollamaQueue.push({ content: 'Completed seamlessly on $0 Local fallback!' });

    await fetch(`${url}/api/chats/${fbChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Run a security audit and deadlock analysis on router.mjs.' }),
    }).then((r) => r.text());

    const fbTurn = (await reqJson(url, `/api/chats/${fbChat.id}`)).data.turns[0];
    assert.equal(fbTurn.status, 'completed');
    assert.equal(fbTurn.provider, 'ollama');
    assert.equal(fbTurn.disposition.hybrid_fallback_from_cloud, true);
    assert.match(fbTurn.assistant_text, /Completed seamlessly on \$0 Local fallback/);

    // Flow B Test 2: Pinned vool_cloud turn with an attachment fails with 402 -> switch to ollama + retry_from_turn_id re-binds the attachment!
    const pinnedCloud = (await reqJson(url, '/api/chats', {
      method: 'POST',
      body: { provider: 'vool_cloud', routing_mode: 'pinned', selected_model: 'vool/mind', tools_enabled: false },
    })).data.chat;
    const uploaded = await fetch(`${url}/api/chats/${pinnedCloud.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'spec-note.txt',
        mime_type: 'text/plain',
        content_base64: Buffer.from('UniqueAttachmentMarker_V3_FlowB_7788', 'utf8').toString('base64'),
      }),
    }).then((r) => r.json());
    assert.ok(uploaded.attachment?.id);

    cloudQueue.push({ httpStatus: 402, errorCode: 'insufficient_credits' });
    await fetch(`${url}/api/chats/${pinnedCloud.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Summarize attached spec.', attachment_ids: [uploaded.attachment.id] }),
    }).then((r) => r.text());
    const failedCloudTurn = (await reqJson(url, `/api/chats/${pinnedCloud.id}`)).data.turns[0];
    assert.equal(failedCloudTurn.status, 'failed');

    await reqJson(url, `/api/chats/${pinnedCloud.id}`, {
      method: 'PATCH',
      body: { provider: 'ollama', selected_model: 'qwen3.5:4b' },
    });
    ollamaReqs.length = 0;
    ollamaQueue.push({ content: 'Summarized re-bound attachment locally.' });
    await fetch(`${url}/api/chats/${pinnedCloud.id}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Summarize attached spec.', retry_from_turn_id: failedCloudTurn.id }),
    }).then((r) => r.text());
    const retriedTurns = (await reqJson(url, `/api/chats/${pinnedCloud.id}`)).data.turns;
    assert.equal(retriedTurns[1].status, 'completed');
    assert.equal(retriedTurns[1].provider, 'ollama');
    assert.equal(ollamaReqs.length, 1);
    assert.equal(
      JSON.stringify(ollamaReqs[0].messages).includes('UniqueAttachmentMarker_V3_FlowB_7788'),
      true,
      'retry_from_turn_id must re-bind the failed Cloud turn attachment onto the $0 Local retry turn',
    );
  } finally {
    await app.stop();
    await closeSrv(mockOllama);
    await closeSrv(mockCloud);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
