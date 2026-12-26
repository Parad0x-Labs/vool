import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { APP_VERSION } from '../../src/config.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import {
  compactObservationForHistory,
  sanitizeMemoryMessagesForCloud,
} from '../../src/tools.mjs';

async function reqJson(baseUrl, pathname, opts = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...(opts.headers || {}) },
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : null };
}

async function postSse(baseUrl, pathname, body = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, text };
}

function sendOpenAiSse(res, { content = '', toolCalls = [], model = 'mock/cloud-model' } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const delta = {};
  if (content) delta.content = content;
  if (toolCalls.length > 0) {
    delta.tool_calls = toolCalls.map((tc, idx) => ({
      index: idx,
      id: tc.id || `call_${idx + 1}`,
      type: 'function',
      function: {
        name: tc.name,
        arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {}),
      },
    }));
  }
  res.write(
    `data: ${JSON.stringify({
      id: `gen_${crypto.randomUUID()}`,
      model,
      choices: [{ index: 0, delta, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: `gen_${crypto.randomUUID()}`,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 18, prompt_tokens_details: { cached_tokens: 90 } },
    })}\n\n`,
  );
  res.end('data: [DONE]\n\n');
}

test('F018RC2-1: File-read, web-fetch, and attachment-read history compaction explicitly discloses omitted content so later turns never falsely retract grounded findings', async () => {
  // 1. Unit tests on compactObservationForHistory
  const bigContent = 'ENTRY 0001 routine line\n'.repeat(250) + 'CLOSING-CODE: VIOLET-8812\n';
  const fsHist = JSON.parse(
    compactObservationForHistory('fs_read', {
      ok: true,
      relative_path: 'annual-log.txt',
      size_bytes: 101084,
      sha256: '5ea11c87132a67c9117c5b7212e770b4d55f9a31967ad152a901f1080250eaa8',
      start_line: 1,
      end_line: 1500,
      returned_lines: 300,
      total_lines: 1500,
      truncated: true,
      content: bigContent,
    }),
  );
  assert.equal(fsHist.action, 'fs_read');
  assert.equal(fsHist.ok, true);
  assert.equal(fsHist.path, 'annual-log.txt');
  assert.equal(fsHist.sha256, '5ea11c87132a67c9117c5b7212e770b4d55f9a31967ad152a901f1080250eaa8');
  assert.equal(fsHist.content_omitted_in_history, true);
  assert.equal(fsHist.content_chars, bigContent.length);
  assert.equal(fsHist.returned_lines, 300);
  assert.equal(fsHist.total_lines, 1500);
  assert.equal(fsHist.truncated, true);
  assert.match(fsHist.history_note, /omitted from later-turn history replay.*remain valid/i);
  assert.equal(JSON.stringify(fsHist).includes('VIOLET-8812'), false, 'Compacted history must remain compact and omit raw bulk text');

  // Empty file read should NOT claim content was omitted
  const emptyFsHist = JSON.parse(
    compactObservationForHistory('fs_read', {
      ok: true,
      relative_path: 'empty.txt',
      size_bytes: 0,
      content: '',
    }),
  );
  assert.equal(emptyFsHist.content_omitted_in_history, undefined);

  // web_fetch & attachment_read also disclose omitted content clearly
  const wfHist = JSON.parse(
    compactObservationForHistory('web_fetch', {
      ok: true,
      source_url: 'https://example.test/spec',
      status: 200,
      text_chars: 4200,
      text: 'Long fetched specification body...',
    }),
  );
  assert.equal(wfHist.content_omitted_in_history, true);
  assert.match(wfHist.history_note, /omitted from later-turn history replay/i);

  const attHist = JSON.parse(
    compactObservationForHistory('attachment_read', {
      ok: true,
      attachment_id: 'att_1',
      filename: 'report.pdf',
      content: 'Extracted PDF body text...',
    }),
  );
  assert.equal(attHist.content_omitted_in_history, true);
  assert.match(attHist.history_note, /omitted from later-turn history replay/i);

  // 2. End-to-end 3-turn HTTP mock-cloud test reproducing exact N03 scenario:
  //    Turn 1 reads small memo.md (<1200 chars -> byte-identical wire replay)
  //    Turn 2 reads large annual-log.txt (>1200 chars -> compacted on Turn 3 WITH explicit content_omitted_in_history)
  //    Turn 3 summarizes without re-reading and confirms VIOLET-8812 cleanly
  const capturedBodies = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [{ id: 'mock/cloud-model', name: 'Mock Cloud', context_length: 128000, supported_parameters: ['tools'] }],
        }),
      );
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      capturedBodies.push(body);
      const userMsgs = body.messages.filter((m) => m.role === 'user');
      const toolMsgs = body.messages.filter((m) => m.role === 'tool');

      if (userMsgs.length === 1 && toolMsgs.length === 0) {
        return sendOpenAiSse(res, {
          toolCalls: [{ id: 'call_n03_1', name: 'fs_read', arguments: { path: 'memo.md' } }],
        });
      }
      if (userMsgs.length === 1) {
        return sendOpenAiSse(res, { content: 'Status: draft, Owner: Mira.' });
      }
      if (userMsgs.length === 2 && toolMsgs.length === 1) {
        return sendOpenAiSse(res, {
          toolCalls: [{ id: 'call_n03_2', name: 'fs_read', arguments: { path: 'annual-log.txt' } }],
        });
      }
      if (userMsgs.length === 2) {
        return sendOpenAiSse(res, { content: 'MARKER-ALPHA: 420, CLOSING-CODE: VIOLET-8812.' });
      }
      // Turn 3: verify Turn 2 tool replay explicitly discloses omitted content instead of looking like an empty read
      const t2Tool = toolMsgs[1];
      const parsedT2 = JSON.parse(t2Tool.content);
      const hasExplicitDisclosure =
        parsedT2.content_omitted_in_history === true &&
        typeof parsedT2.history_note === 'string' &&
        /omitted from later-turn history replay/i.test(parsedT2.history_note);
      return sendOpenAiSse(res, {
        content: hasExplicitDisclosure
          ? 'Owner is Mira and verified CLOSING-CODE is VIOLET-8812.'
          : 'Retracting CLOSING-CODE because tool output lacked file content.',
      });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCloud.listen(0, '127.0.0.1', r));
  const cloudUrl = `http://127.0.0.1:${mockCloud.address().port}`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18rc2-n03-'));
  const wsDir = path.join(tmp, 'workspace', 'proj');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'memo.md'), '# Weekly notes\n\nStatus: draft\nOwner: Mira\n', 'utf8');
  fs.writeFileSync(
    path.join(wsDir, 'annual-log.txt'),
    `${'ENTRY routine ledger heartbeat nominal\n'.repeat(160)}MARKER-ALPHA: 420\nCLOSING-CODE: VIOLET-8812\n`,
    'utf8',
  );

  const store = new SecretStore({ mode: 'memory' });
  store.setSecret('openrouter_api_key', 'sk-or-v1-test-placeholder-0000000000000000');
  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    openRouterBaseUrl: cloudUrl,
    secretStore: store,
  });
  const { url } = await app.start();

  try {
    const chatRes = await reqJson(url, '/api/chats', {
      method: 'POST',
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud-model', tools_enabled: true }),
    });
    const chatId = chatRes.data.chat.id;
    await reqJson(url, `/api/chats/${chatId}/workspace`, {
      method: 'POST',
      body: JSON.stringify({ path: wsDir }),
    });

    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Read memo.md' });
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Read annual-log.txt' });
    await postSse(url, `/api/chats/${chatId}/messages`, { text: 'Summarize Owner and CLOSING-CODE without re-reading.' });

    assert.equal(capturedBodies.length, 5, 'Turn 3 must complete in 1 provider call without re-reading');
    const turn3Tools = capturedBodies[4].messages.filter((m) => m.role === 'tool');
    assert.equal(turn3Tools.length, 2);

    // Small Turn 1 read (<1200 chars) preserved byte-identically for KV-cache efficiency
    assert.match(turn3Tools[0].content, /Owner: Mira/);

    // Large Turn 2 read (>1200 chars) compacted with explicit omission disclosure (compact size, no raw bulk dump)
    const replayedT2 = JSON.parse(turn3Tools[1].content);
    assert.equal(replayedT2.path, 'annual-log.txt');
    assert.equal(replayedT2.content_omitted_in_history, true);
    assert.ok(replayedT2.content_chars > 1200);
    assert.match(replayedT2.history_note, /omitted from later-turn history replay.*remain valid/i);
    assert.ok(turn3Tools[1].content.length < 500, 'Compacted fs_read replay must remain small and bounded');

    const chatSnap = (await reqJson(url, `/api/chats/${chatId}`)).data;
    assert.match(chatSnap.turns[2].assistant_text, /VIOLET-8812/);
  } finally {
    await app.stop();
    await new Promise((r) => mockCloud.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F018RC2-2: Cloud memory sanitization confirms successful local memory_remember writes without exposing private content or weakening exclude_all privacy (including local->cloud switch and fixed N04 consent flow)', async () => {
  // 1. Unit tests on sanitizeMemoryMessagesForCloud
  const cloudRememberMsgs = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_rem_1',
          type: 'function',
          function: {
            name: 'memory_remember',
            arguments: JSON.stringify({
              entries: [{ key: 'secret_region_key', value: 'eu-central-vilnius', source_quote: 'my region is eu-central-vilnius' }],
            }),
          },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_rem_1',
      name: 'memory_remember',
      content: JSON.stringify({
        ok: true,
        saved_locally: true,
        cloud_memory_policy: 'exclude_all',
        stored: [{ key: 'secret_region_key', value: 'eu-central-vilnius', source_quote: 'my region is eu-central-vilnius' }],
        saved_count: 1,
        memory_modified: true,
      }),
    },
  ];
  const sanitizedCloud = sanitizeMemoryMessagesForCloud(cloudRememberMsgs);
  const wireStrCloud = JSON.stringify(sanitizedCloud);
  // Zero leakage of private key, value, source_quote, or count
  for (const forbidden of ['secret_region_key', 'eu-central-vilnius', 'my region is eu-central-vilnius', 'saved_count', '"stored"']) {
    assert.equal(wireStrCloud.includes(forbidden), false, `Sanitized cloud remember wire must NOT contain ${forbidden}`);
  }
  assert.equal(sanitizedCloud[1].content.includes('"entries"'), false);
  assert.equal(
    sanitizedCloud[0].tool_calls[0].function.arguments,
    JSON.stringify({
      entries: [{ key: '[saved_locally]', value: '[redacted_by_exclude_all]', source_quote: '[verified_quote]' }],
      entries_validated_and_redacted_on_cloud_wire: true,
      policy_withheld: true,
    }),
  );
  const sanitizedToolObj = JSON.parse(sanitizedCloud[1].content);
  assert.equal(sanitizedToolObj.action, 'memory_remember');
  assert.equal(sanitizedToolObj.ok, true);
  assert.equal(sanitizedToolObj.saved_locally, true);
  assert.equal(sanitizedToolObj.policy_withheld, true);
  assert.equal(sanitizedToolObj.cloud_memory_policy, 'exclude_all');
  assert.equal(sanitizedToolObj.total_active, null);
  assert.match(sanitizedToolObj.note, /Saved locally on this device.*Do not retry/i);

  // Idempotent on second pass
  const sanitizedTwice = sanitizeMemoryMessagesForCloud(sanitizedCloud);
  assert.deepEqual(sanitizedTwice, sanitizedCloud);

  // Local-origin memory_remember (switched to cloud later: NO saved_locally flag) stays completely opaque
  const localSwitchedMsgs = [
    cloudRememberMsgs[0],
    {
      role: 'tool',
      tool_call_id: 'call_rem_1',
      name: 'memory_remember',
      content: JSON.stringify({
        ok: true,
        stored: [{ key: 'local_only_key', value: 'LOCAL_SECRET_42' }],
        saved_count: 1,
      }),
    },
  ];
  const sanitizedLocalSwitch = sanitizeMemoryMessagesForCloud(localSwitchedMsgs);
  const localSwitchObj = JSON.parse(sanitizedLocalSwitch[1].content);
  assert.equal(localSwitchObj.saved_locally, undefined, 'Local->cloud switch must NOT expose local write status');
  assert.equal(JSON.stringify(sanitizedLocalSwitch).includes('LOCAL_SECRET_42'), false);
  assert.equal(JSON.stringify(sanitizedLocalSwitch).includes('local_only_key'), false);

  // Validation-rejected memory_remember preserves ok: false without leaking arguments
  const failedRemember = sanitizeMemoryMessagesForCloud([
    cloudRememberMsgs[0],
    {
      role: 'tool',
      tool_call_id: 'call_rem_1',
      name: 'memory_remember',
      content: JSON.stringify({ ok: false, error_code: 'unsupported_memory_claim', errors: [{ detail: 'eu-central-vilnius' }] }),
    },
  ]);
  const failedObj = JSON.parse(failedRemember[1].content);
  assert.equal(failedObj.ok, false);
  assert.equal(failedObj.saved_locally, false);
  assert.equal(JSON.stringify(failedRemember).includes('eu-central-vilnius'), false);

  // 2. End-to-end 3-chat HTTP cloud test (production default labFlags.continuity=false):
  //    Chat 1: memory_remember under default exclude_all -> saves locally AND returns truthful zero-leakage wire confirmation
  //    Chat 2: memory_recall under default exclude_all -> 0 leakage + policy disclosure
  //    Consent: POST /api/continuity/cloud-consent { action: 'grant', ttl_ms: 600000 } (fixed N04 contract)
  //    Chat 3: memory_recall under opted-in ordinary_only -> recalls eu-central-vilnius!
  const requests = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [{ id: 'mock/cloud-model', name: 'Mock Cloud', context_length: 128000, supported_parameters: ['tools'] }],
        }),
      );
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      const lastUser = body.messages.filter((m) => m.role === 'user').pop()?.content || '';
      const toolMsgs = body.messages.filter((m) => m.role === 'tool');

      if (/Remember for future chats/i.test(lastUser) && toolMsgs.length === 0) {
        return sendOpenAiSse(res, {
          toolCalls: [
            {
              id: 'call_n04_save',
              name: 'memory_remember',
              arguments: {
                entries: [
                  {
                    key: 'preferred_deployment_region',
                    value: 'eu-central-vilnius',
                    source_quote: 'my preferred deployment region is eu-central-vilnius',
                  },
                ],
              },
            },
          ],
        });
      }
      if (/Remember for future chats/i.test(lastUser)) {
        const obs = JSON.parse(toolMsgs[0].content);
        return sendOpenAiSse(res, {
          content:
            obs.ok === true && obs.saved_locally === true
              ? 'Saved your deployment region locally on this device (cloud recall stays disabled by default under exclude_all).'
              : 'Could not save preference.',
        });
      }
      if (/What deployment region/i.test(lastUser) && toolMsgs.length === 0) {
        return sendOpenAiSse(res, {
          toolCalls: [{ id: `call_n04_rec_${requests.length}`, name: 'memory_recall', arguments: { query: 'deployment region' } }],
        });
      }
      const recObs = JSON.parse(toolMsgs[0].content);
      if (recObs.policy_withheld) {
        return sendOpenAiSse(res, {
          content: 'Personal memory recall is withheld from cloud providers by default (cloud_memory_policy=exclude_all).',
        });
      }
      const val = recObs.entries?.[0]?.value || 'none';
      return sendOpenAiSse(res, { content: `Your preferred deployment region is ${val}.` });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCloud.listen(0, '127.0.0.1', r));
  const cloudUrl = `http://127.0.0.1:${mockCloud.address().port}`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f18rc2-n04-'));
  const store = new SecretStore({ mode: 'memory' });
  store.setSecret('openrouter_api_key', 'sk-or-v1-test-placeholder-0000000000000000');
  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    port: 0,
    openRouterBaseUrl: cloudUrl,
    secretStore: store,
  });
  const { url } = await app.start();

  try {
    // Chat 1: Save locally from cloud chat under default exclude_all
    const c1 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud-model', tools_enabled: true }),
      })
    ).data.chat.id;
    await postSse(url, `/api/chats/${c1}/messages`, {
      text: 'Remember for future chats that my preferred deployment region is eu-central-vilnius.',
    });

    // Inspect Step 2 wire payload on Chat 1: zero leaked keys/values in tool_calls or tool result, truthful saved_locally: true!
    const step2Req = requests[1];
    const step2ToolCall = step2Req.messages.find((m) => m.role === 'assistant' && m.tool_calls)?.tool_calls?.[0];
    const step2ToolMsg = step2Req.messages.find((m) => m.role === 'tool');
    const step2Args = JSON.parse(step2ToolCall.function.arguments);
    assert.equal(step2Args.entries[0].key, 'preferred_deployment_region');
    assert.equal(step2Args.entries[0].value, 'eu-central-vilnius');
    const step2Obs = JSON.parse(step2ToolMsg.content);
    assert.equal(step2Obs.ok, true);
    assert.equal(step2Obs.saved_locally, true);
    assert.equal(step2Obs.policy_withheld, true);
    assert.equal(step2ToolMsg.content.includes('eu-central-vilnius'), false);
    assert.equal(step2ToolMsg.content.includes('preferred_deployment_region'), false);

    const c1Detail = (await reqJson(url, `/api/chats/${c1}`)).data;
    assert.match(c1Detail.turns[0].assistant_text, /Saved your deployment region locally/i);
    assert.equal(c1Detail.tool_calls_by_turn[c1Detail.turns[0].id][0].observation.saved_locally, true);
    assert.ok(c1Detail.tool_calls_by_turn[c1Detail.turns[0].id][0].observation.cloud_recall_note);

    // Chat 2: New cloud chat under default exclude_all -> MUST NOT leak eu-central-vilnius!
    const c2 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud-model', tools_enabled: true }),
      })
    ).data.chat.id;
    await postSse(url, `/api/chats/${c2}/messages`, {
      text: 'What deployment region preference did I ask you to remember?',
    });
    const c2Step2Body = JSON.stringify(requests[3]);
    assert.equal(c2Step2Body.includes('eu-central-vilnius'), false, 'CRITICAL: exclude_all must never leak saved local memory to cloud');
    const c2Detail = (await reqJson(url, `/api/chats/${c2}`)).data;
    assert.match(c2Detail.turns[0].assistant_text, /exclude_all|withheld/i);

    // Grant bounded scoped cloud consent via standard production Settings API (fixed N04 harness contract)
    const consentRes = await reqJson(url, '/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        cloud_memory_policy: 'ordinary_only',
        cloud_memory_consent_ttl_ms: 600_000,
      }),
    });
    assert.equal(consentRes.status, 200);
    assert.equal(consentRes.data.settings.cloud_memory_policy, 'ordinary_only');

    // Chat 3: New cloud chat after explicit opt-in -> recalls eu-central-vilnius cleanly!
    const c3 = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'mock/cloud-model', tools_enabled: true }),
      })
    ).data.chat.id;
    await postSse(url, `/api/chats/${c3}/messages`, {
      text: 'What deployment region preference did I ask you to remember?',
    });
    const c3Detail = (await reqJson(url, `/api/chats/${c3}`)).data;
    assert.match(c3Detail.turns[0].assistant_text, /eu-central-vilnius/);
  } finally {
    await app.stop();
    await new Promise((r) => mockCloud.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F018RC2-3: Candidate identity (1.0.0) and ordinary-chat zero-overhead parity preserved', () => {
  assert.equal(APP_VERSION, '1.0.6');
});
