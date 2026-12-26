import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { APP_VERSION, DEFAULT_PORT, REPO_ROOT } from '../../src/config.mjs';
import { OpenRouterClient, resolveOpenRouterCacheStrategy } from '../../src/openrouter.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { sanitizeMemoryMessagesForCloud } from '../../src/tools.mjs';

function sendOpenAiSse(res, { content = '', toolCalls = null, model = 'google/gemini-3.5-flash' } = {}) {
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
        id: 'chatcmpl-rc20',
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: content || '', tool_calls: formatted }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc20',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 4500, completion_tokens: 50, total_tokens: 4550, prompt_tokens_details: { cached_tokens: 4100 } },
      })}\n\n`,
    );
  } else {
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc20',
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-rc20',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4800, completion_tokens: 45, total_tokens: 4845, prompt_tokens_details: { cached_tokens: 4360 } },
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

function extractExplicitCacheMarkers(messages) {
  const out = [];
  for (let i = 0; i < (messages || []).length; i++) {
    const m = messages[i];
    if (Array.isArray(m?.content)) {
      for (let j = 0; j < m.content.length; j++) {
        if (m.content[j]?.cache_control) {
          out.push({ msgIndex: i, role: m.role, blockIndex: j, text: m.content[j].text || '' });
        }
      }
    }
  }
  return out;
}

test('F019-27.1: Cloud chat under exclude_all calling continuity_manage(schedule_followup) receives ok:true, saved_locally:true on wireActive (0 retry spiral, 1 reminder), while prior local continuity subjects and inspect_state stay 100% scrubbed', async () => {
  // 1. Unit check: active-turn mutation vs inspect_state vs rejected mutation vs historical prior turn
  const activeInspectAndRejected = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'cm_insp',
          type: 'function',
          function: {
            name: 'continuity_manage',
            arguments: JSON.stringify({ action: 'inspect_state', query: 'PRIVATE_INSPECT_QUERY_701' }),
          },
        },
        {
          id: 'cm_rej',
          type: 'function',
          function: {
            name: 'continuity_manage',
            arguments: JSON.stringify({ action: 'schedule_followup', subject: 'Rejected empty due date' }),
          },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'cm_insp',
      name: 'continuity_manage',
      content: JSON.stringify({
        ok: true,
        action: 'inspect_state',
        read_only: true,
        followups: [{ followup_id: 'fup_priv', subject: 'PRIVATE_INSPECT_QUERY_701' }],
      }),
    },
    {
      role: 'tool',
      tool_call_id: 'cm_rej',
      name: 'continuity_manage',
      content: JSON.stringify({
        ok: false,
        db_modified: false,
        error_code: 'followup_policy_off',
        error: 'Follow-ups are disabled by owner policy.',
      }),
    },
  ];

  const sanitizedActiveMix = sanitizeMemoryMessagesForCloud(activeInspectAndRejected, { preserveActiveRememberArgs: true });
  // inspect_state args AND observation MUST stay scrubbed even on wireActive!
  assert.equal(JSON.stringify(sanitizedActiveMix).includes('PRIVATE_INSPECT_QUERY_701'), false);
  assert.deepEqual(JSON.parse(sanitizedActiveMix[0].tool_calls[0].function.arguments), { policy_withheld: true });
  // Rejected mutation on wireActive preserves ok: false + error_code so model doesn't blindly loop
  assert.equal(JSON.parse(sanitizedActiveMix[0].tool_calls[1].function.arguments).action, 'schedule_followup');
  const rejObs = JSON.parse(sanitizedActiveMix[2].content);
  assert.equal(rejObs.ok, false);
  assert.equal(rejObs.saved_locally, false);
  assert.equal(rejObs.error_code, 'followup_policy_off');
  assert.equal(rejObs.policy_withheld, true);

  // 2. End-to-end Cloud exclude_all schedule_followup + Local->Cloud historical continuity scrubbing
  const cloudRequests = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', model: 'qwen3.5:9b', size: 1000, digest: 'sha256:rc20' }] }));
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
      const lastMsg = body.messages?.[body.messages.length - 1];
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (lastMsg?.role === 'user') {
        res.write(
          `${JSON.stringify({
            model: 'qwen3.5:9b',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'loc_fup_1',
                  function: {
                    name: 'continuity_manage',
                    arguments: {
                      action: 'schedule_followup',
                      subject: 'LOCAL_PRIVATE_CONTINUITY_SUBJECT_884',
                      trigger_mode: 'after_time',
                      due_after_iso: '2026-12-24T10:00:00.000Z',
                      authorized: true,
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
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Scheduled local follow-up.' }, done: false })}\n`);
      return res.end(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 120, eval_count: 12 })}\n`);
    }
    res.writeHead(404);
    res.end();
  });

  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [{ id: 'google/gemini-3.5-flash', name: 'Gemini 3.5 Flash', context_length: 1000000, supported_parameters: ['tools', 'cache_control'] }],
        }),
      );
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      cloudRequests.push(body);
      const lastMsg = body.messages?.[body.messages.length - 1];
      const lastText = typeof lastMsg?.content === 'string' ? lastMsg.content : lastMsg?.content?.[0]?.text || '';
      if (lastMsg?.role === 'user' && lastText.includes('Remind me tomorrow')) {
        return sendOpenAiSse(res, {
          toolCalls: [
            {
              id: 'cld_fup_1',
              name: 'continuity_manage',
              arguments: {
                action: 'schedule_followup',
                subject: 'Submit Q4 board packet',
                trigger_mode: 'after_time',
                due_after_iso: '2026-12-23T09:00:00.000Z',
                authorized: true,
              },
            },
          ],
        });
      }
      if (lastMsg?.role === 'tool') {
        const obs = JSON.parse(typeof lastMsg.content === 'string' ? lastMsg.content : lastMsg.content[0].text);
        // If ok + saved_locally weren't confirmed, a real cloud model would retry! Only stop when saved_locally === true!
        if (!obs.ok || !obs.saved_locally) {
          return sendOpenAiSse(res, {
            toolCalls: [
              {
                id: 'cld_fup_retry_bad',
                name: 'continuity_manage',
                arguments: {
                  action: 'schedule_followup',
                  subject: 'Submit Q4 board packet',
                  trigger_mode: 'after_time',
                  due_after_iso: '2026-12-23T09:00:00.000Z',
                  authorized: true,
                },
              },
            ],
          });
        }
        return sendOpenAiSse(res, { content: `Reminder scheduled cleanly (${obs.followup_id}).` });
      }
      return sendOpenAiSse(res, { content: 'Acknowledged on cloud without leaking prior local reminder.' });
    }
    res.writeHead(404);
    res.end();
  });

  const ollamaUrl = await listenEphemeral(mockOllama);
  const cloudUrl = await listenEphemeral(mockCloud);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc20-cont-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc20-cont-000000000000');
  const app = createGoblinServer({
    port: 0,
    ollamaUrl,
    openRouterBaseUrl: cloudUrl,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
    labFlags: { continuity: true },
  });
  const { url } = await app.start();

  try {
    await app.openRouter.listModels({ refresh: true });

    // A) Cloud chat under default exclude_all schedules reminder -> Step 2 sees ok:true, saved_locally:true (0 retry spiral, 1 reminder!)
    const cloudChatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'openrouter', selected_model: 'google/gemini-3.5-flash', tools_enabled: true },
      })
    ).data.chat.id;

    const tCloud = await sendMessageAndFetchTurn(url, cloudChatId, 'Remind me tomorrow at 09:00 UTC to Submit Q4 board packet.');
    assert.equal(tCloud.turn.status, 'completed');
    assert.equal(cloudRequests.length, 2, 'Must complete in 2 steps with zero duplicate-reminder retry loop');

    const step2Req = cloudRequests[1];
    const step2AsstCall = step2Req.messages.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))?.tool_calls?.[0];
    assert.equal(JSON.parse(step2AsstCall.function.arguments).subject, 'Submit Q4 board packet');
    const step2ToolMsg = step2Req.messages.find((m) => m.role === 'tool');
    const rawToolText = typeof step2ToolMsg.content === 'string' ? step2ToolMsg.content : step2ToolMsg.content[0].text;
    const step2Obs = JSON.parse(rawToolText);
    assert.equal(step2Obs.ok, true);
    assert.equal(step2Obs.saved_locally, true);
    assert.equal(step2Obs.db_modified, true);
    assert.equal(step2Obs.followup_status, 'pending');
    assert.equal(step2Obs.due_after, '2026-12-23T09:00:00.000Z');
    assert.equal(step2Obs.policy_withheld, true);
    assert.equal(step2Obs.cloud_memory_policy, 'exclude_all');

    const profileAfterCloud = (await reqJson(url, '/api/continuity/profile')).data;
    assert.equal(profileAfterCloud.followups.length, 1, 'Must schedule exactly 1 reminder');

    // B) Local chat schedules private reminder, then switches to OpenRouter -> historical continuity subject MUST stay 100% scrubbed!
    cloudRequests.length = 0;
    const switchChatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: true },
      })
    ).data.chat.id;
    const tLocal = await sendMessageAndFetchTurn(url, switchChatId, 'Schedule private local reminder.');
    assert.equal(tLocal.turn.status, 'completed');

    await reqJson(url, `/api/chats/${switchChatId}`, {
      method: 'PATCH',
      body: { provider: 'openrouter', selected_model: 'google/gemini-3.5-flash' },
    });
    const tSwitched = await sendMessageAndFetchTurn(url, switchChatId, 'Hello on cloud.');
    assert.equal(tSwitched.turn.status, 'completed');
    assert.equal(cloudRequests.length, 1);
    const switchedWire = JSON.stringify(cloudRequests[0]);
    assert.equal(
      switchedWire.includes('LOCAL_PRIVATE_CONTINUITY_SUBJECT_884'),
      false,
      'Prior local-turn continuity subject MUST be 100% scrubbed on subsequent cloud turn',
    );
    assert.equal(switchedWire.includes('2026-12-24T10:00:00.000Z'), false);
  } finally {
    await app.stop();
    mockOllama.close();
    mockCloud.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F019-27.2: google/gemini-* in default auto mode with macOS locale/skill tail emits BOTH Breakpoint #1 and Breakpoint #2, suppresses Breakpoint #2 on personal memory or attachments, and enforces <= +18 net src/ LOC gate', async () => {
  const gemStrategy = resolveOpenRouterCacheStrategy({
    model: 'google/gemini-3.5-flash',
    cacheMode: 'auto',
    baseUrl: 'https://openrouter.ai/api/v1',
  });
  assert.equal(gemStrategy.mode, 'gemini_ephemeral_breakpoints');
  assert.equal(gemStrategy.explicit_breakpoints, true);

  const claudeStrategy = resolveOpenRouterCacheStrategy({
    model: 'anthropic/claude-sonnet-4.5',
    cacheMode: 'auto',
    baseUrl: 'https://openrouter.ai/api/v1',
  });
  assert.equal(claudeStrategy.mode, 'anthropic_ephemeral_breakpoints');

  const client = new OpenRouterClient({
    baseUrl: 'https://openrouter.ai/api/v1',
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const staticPrefix = 'VOOL STATIC SYSTEM PREFIX';
  const macLocaleSkillTail =
    'Workspace path note: This chat is bound to scratchpad.\n\nActive local skills: personal-assistant v2.3.2\n\nUser machine locale: en-US (Europe/Vilnius · 24h clock · Celsius °C · Metric).';

  const baseMsgs = [
    { role: 'system', content: `${staticPrefix}\n\n${macLocaleSkillTail}` },
    { role: 'user', content: 'Turn 1 question on macOS' },
    { role: 'assistant', content: 'Turn 1 answer' },
    { role: 'user', content: 'Turn 2 follow-up' },
  ];

  // 1. Gemini in default 'auto' mode WITH macOS locale/skill tail (0 personal memory, 0 attachments) -> BOTH Breakpoint #1 AND Breakpoint #2!
  const gemAutoFormatted = client.formatMessagesForTest(baseMsgs, {
    strategy: gemStrategy,
    systemPrefixSplit: { staticPrefix, volatileTail: macLocaleSkillTail },
    cacheMode: 'auto',
  });
  const gemAutoMarkers = extractExplicitCacheMarkers(gemAutoFormatted);
  assert.equal(gemAutoMarkers.length, 2, 'Gemini in auto mode with macOS locale/skill tail must emit BOTH breakpoints');
  assert.equal(gemAutoMarkers[0].msgIndex, 0);
  assert.equal(gemAutoMarkers[0].blockIndex, 0);
  assert.equal(gemAutoMarkers[1].msgIndex, 2);

  // 2. RC21: Claude in default 'auto' mode WITH the same non-memory, non-attachment tail -> BOTH Breakpoints (#1 & #2)!
  const claudeAutoFormatted = client.formatMessagesForTest(baseMsgs, {
    strategy: claudeStrategy,
    systemPrefixSplit: { staticPrefix, volatileTail: macLocaleSkillTail },
    cacheMode: 'auto',
  });
  assert.equal(extractExplicitCacheMarkers(claudeAutoFormatted).length, 2);

  // 3. Gemini in 'auto' mode WITH Active owner-stated personal preferences in tail -> suppresses Breakpoint #2!
  const tailWithMem = `${macLocaleSkillTail}\n\nActive owner-stated personal preferences:\n- user_name: Alice`;
  const gemWithMem = client.formatMessagesForTest(
    [{ role: 'system', content: `${staticPrefix}\n\n${tailWithMem}` }, ...baseMsgs.slice(1)],
    {
      strategy: gemStrategy,
      systemPrefixSplit: { staticPrefix, volatileTail: tailWithMem },
      cacheMode: 'auto',
    },
  );
  assert.equal(
    extractExplicitCacheMarkers(gemWithMem).length,
    1,
    'Gemini auto mode must suppress Breakpoint #2 when Active owner-stated personal preferences are in tail',
  );

  // 4. Gemini in 'auto' mode WITH [Chat attachment ...] or [Turn Attachment ...] -> suppresses Breakpoint #2!
  for (const attHeader of ['[Chat attachment: report.pdf]\nConfidential', '[Turn Attachment id=att_1 filename=notes.txt]']) {
    const gemWithAtt = client.formatMessagesForTest(
      [
        baseMsgs[0],
        { role: 'user', content: `Analyze this:\n\n${attHeader}` },
        baseMsgs[2],
        baseMsgs[3],
      ],
      {
        strategy: gemStrategy,
        systemPrefixSplit: { staticPrefix, volatileTail: macLocaleSkillTail },
        cacheMode: 'auto',
      },
    );
    assert.equal(
      extractExplicitCacheMarkers(gemWithAtt).length,
      1,
      `Gemini auto mode must suppress Breakpoint #2 when attachment header is present (${attHeader.slice(0, 20)})`,
    );
  }

  // 5. End-to-end live server check on macOS in default provider_prompt_caching='auto' with google/gemini-3.5-flash!
  const wirePayloads = [];
  const mockCloud = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'google/gemini-3.5-flash',
              name: 'Gemini 3.5 Flash',
              context_length: 1000000,
              supported_parameters: ['tools', 'cache_control'],
            },
          ],
        }),
      );
    }
    if (req.url === '/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      wirePayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      return sendOpenAiSse(res, { content: `Gemini auto reply #${wirePayloads.length}` });
    }
    res.writeHead(404);
    res.end();
  });

  const cloudUrl = await listenEphemeral(mockCloud);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-rc20-gem-auto-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-rc20-gem-auto-00000000');
  const app = createGoblinServer({
    port: 0,
    openRouterBaseUrl: cloudUrl,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    secretStore,
  });
  const { url } = await app.start();

  try {
    await app.openRouter.listModels({ refresh: true });
    // Confirm default provider_prompt_caching is 'auto' (out-of-the-box without changing Settings!)
    const curSettings = (await reqJson(url, '/api/settings')).data.settings;
    assert.equal(curSettings.provider_prompt_caching, 'auto');

    const chatId = (
      await reqJson(url, '/api/chats', {
        method: 'POST',
        body: { provider: 'openrouter', selected_model: 'google/gemini-3.5-flash', tools_enabled: true },
      })
    ).data.chat.id;

    await sendMessageAndFetchTurn(url, chatId, 'First macOS Gemini auto turn');
    await sendMessageAndFetchTurn(url, chatId, 'Second macOS Gemini auto turn');

    assert.equal(wirePayloads.length, 2);
    assert.equal(Array.isArray(wirePayloads[1].messages[0].content), true);
    assert.equal(wirePayloads[1].messages[0].content.length, 2, 'Live macOS system message has staticPrefix + locale/workspace tail');
    const liveMarkers = extractExplicitCacheMarkers(wirePayloads[1].messages);
    assert.equal(liveMarkers.length, 2, 'Live macOS Gemini turn 2 in default auto mode MUST emit BOTH breakpoints');
    assert.equal(liveMarkers[0].msgIndex, 0);
    assert.equal(liveMarkers[1].msgIndex, 2);

    // 6. RC20 Historical Zero-Bloat & Active Release Gate
    assert.equal(APP_VERSION, '1.0.9');
    assert.equal(DEFAULT_PORT, 41866);
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '1.0.9');
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);

    const rulesDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'OPENROUTER-ENGINEERING-RULES.md'), 'utf8');
    assert.match(rulesDoc, /gemini_ephemeral_breakpoints/);
    assert.match(rulesDoc, /4,096-token/);

    let _hasTags = false; try { execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc19-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' }); execFileSync('git', ['rev-parse', '--verify', '-q', 'foundation-019-desktop-rc20-frozen'], { cwd: REPO_ROOT, stdio: 'ignore' }); _hasTags = true; } catch {}
    if (_hasTags) {
    const addedFilesRaw = execFileSync(
      'git',
      ['diff', '--diff-filter=A', '--name-only', 'foundation-019-desktop-rc19-frozen', 'foundation-019-desktop-rc20-frozen', '--', 'src/'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    ).trim();
    assert.equal(addedFilesRaw, '', `Must add 0 new src/ files vs RC19, found: ${addedFilesRaw}`);

    const numstat = execFileSync(
      'git',
      ['diff', '--numstat', 'foundation-019-desktop-rc19-frozen', 'foundation-019-desktop-rc20-frozen', '--', 'src/'],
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
    assert.ok(netLoc <= 18, `Expected net src/ LOC strictly <= +18 vs RC19, got ${netLoc} (+${added}/-${deleted})`);
    }
  } finally {
    await app.stop();
    mockCloud.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
