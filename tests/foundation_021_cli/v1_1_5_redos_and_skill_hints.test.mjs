import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { scrubHostHomePathsForCloud } from '../../src/cloud/hybrid_mind_router.mjs';
import { OpenRouterClient } from '../../src/openrouter.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';

test('v1.1.5 P0-1: scrubHostHomePathsForCloud eliminates O(2^N) Windows ReDoS freeze (< 25 ms), scrubs singular & plural workspace/chat-*, and preserves \\r\\n JSON escapes', () => {
  const winHome = 'C:\\Users\\alice';
  const gradleLines = Array.from(
    { length: 36 },
    (_, i) =>
      `C:\\Users\\alice\\.gradle\\wrapper\\dists\\gradle-8.${i}-bin\\90abc${i}def\\gradle-8.${i}\\lib\\plugins\\gradle-workers-8.${i}.jar`,
  );
  const rawObs = {
    ok: true,
    shell: 'powershell.exe',
    command: 'powershell.exe -NoProfile -Command "Get-ChildItem C:\\\\Users\\\\alice\\\\.gradle\\\\wrapper\\\\dists -Recurse"',
    cwd: 'C:\\Users\\alice\\AppData\\Local\\VOOL-Goblin\\workspace\\chat-8901b35e',
    stdout: [
      ...gradleLines,
      'C:\\Users\\alice\\AppData\\Local\\VOOL-Goblin\\workspace\\chat-8901b35e\\build\\libs\\app.jar',
      'C:\\Users\\alice\\AppData\\Local\\VOOL-Goblin\\workspaces\\chat-8901b35e\\reports\\summary.md',
      'C:\\Users\\alice',
      '',
    ].join('\r\n'),
  };
  const serialized = JSON.stringify(rawObs);

  const t0 = performance.now();
  const scrubbed = scrubHostHomePathsForCloud(serialized, { homeDir: winHome });
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 25, `Expected Windows JSON observation scrub < 25 ms, took ${elapsedMs.toFixed(2)} ms`);
  assert.equal(/alice/i.test(scrubbed), false, `Host username leaked in scrubbed output: ${scrubbed}`);
  assert.equal(/chat-8901b35e/i.test(scrubbed), false, `Chat scratchpad ID leaked in scrubbed output: ${scrubbed}`);

  // Must remain 100% valid JSON with every \r\n newline intact (zero eaten \r or \n escapes)
  const parsed = JSON.parse(scrubbed);
  assert.equal(parsed.cwd, '<vool-scratchpad>');
  const outLines = parsed.stdout.split('\r\n');
  assert.equal(outLines.length, gradleLines.length + 4, 'Every \\r\\n line break in JSON stdout must be preserved intact');
  assert.equal(outLines[0].startsWith('~\\.gradle\\wrapper\\dists\\'), true);
  assert.equal(outLines[gradleLines.length], '<vool-scratchpad>\\build\\libs\\app.jar');
  assert.equal(outLines[gradleLines.length + 1], '<vool-scratchpad>\\reports\\summary.md');
  assert.equal(outLines[gradleLines.length + 2], '~');

  // 120 KB adversarial backslash & path bomb must also complete in < 25 ms
  const adversarial120k =
    '\\'.repeat(60_000) +
    'C:\\\\Users\\\\alice\\\\.gradle\\\\' +
    '\\'.repeat(60_000) +
    '\\r\\nC:\\\\Users\\\\alice\\\\AppData\\\\Local\\\\VOOL-Goblin\\\\workspace\\\\chat-8901b35e\\r\\n';
  assert.ok(adversarial120k.length >= 120_000);
  const t1 = performance.now();
  const scrubbedAdv = scrubHostHomePathsForCloud(adversarial120k, { homeDir: winHome });
  const advElapsedMs = performance.now() - t1;
  assert.ok(advElapsedMs < 25, `Expected 120 KB adversarial backslash scrub < 25 ms, took ${advElapsedMs.toFixed(2)} ms`);
  assert.equal(/alice/i.test(scrubbedAdv), false);
  assert.equal(/chat-8901b35e/i.test(scrubbedAdv), false);
  assert.ok(scrubbedAdv.includes('\\r\\n<vool-scratchpad>\\r\\n'));
});

test('v1.1.5 P1-2: ToolExecutor emits ext_skill_read routing hints on fs_read/fs_list not_found for skills paths and ext_skill_run non-executable entrypoints', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v115-skill-hints-'));
  const profileDir = path.join(tmp, 'profile');
  const wsBase = path.join(tmp, 'workspaces');
  const app = createGoblinServer({
    port: 0,
    profileDir,
    workspaceBase: wsBase,
    requireSessionAuth: false,
  });
  const started = await app.start();
  try {
    await app.extensionManager.upsertManagedSkill({
      skillsDir: path.join(profileDir, 'skills'),
      id: 'my-skill',
      display_name: 'My Skill',
      version: '1.0.0',
      description: 'Test skill for authoring tool hints',
      instructions: '# My Skill\nUse `scripts/run.mjs`.',
      files: [
        { path: 'scripts/run.mjs', content: 'console.log("ok");\n' },
        { path: 'templates/prompt.txt', content: 'Hello template\n' },
      ],
      enable: true,
      auto_authorize_skill_run: true,
    });

    const created = await (
      await fetch(`${started.url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Skill Hint Test', tools_enabled: true }),
      })
    ).json();
    const chat = app.db.getChat(created.chat.id);
    const turn = app.db.createTurn({
      chatId: chat.id,
      userText: 'Inspect my-skill SKILL.md',
      provider: 'openrouter',
      requestedModel: 'openrouter/free',
    });

    const readRes = await app.toolExecutor.dispatchSingleTool({
      chat,
      turn,
      prop: {
        name: 'fs_read',
        origin: 'native',
        arguments: { path: '~/Library/Application Support/VOOL-Goblin/profile/skills/my-skill/SKILL.md' },
      },
      callIndex: 1,
      providerCallId: 'tc_read_skill',
      argsDigest: 'd1',
      argsRedacted: { path: '~/Library/Application Support/VOOL-Goblin/profile/skills/my-skill/SKILL.md' },
    });
    assert.equal(readRes.observation.ok, false);
    assert.equal(readRes.observation.error_code, 'not_found');
    assert.ok(
      readRes.observation.error.endsWith(
        " To inspect an installed VOOL skill's SKILL.md or files, call ext_skill_read(skill_id) directly.",
      ),
      `Unexpected fs_read error: ${readRes.observation.error}`,
    );

    const listRes = await app.toolExecutor.dispatchSingleTool({
      chat,
      turn,
      prop: {
        name: 'fs_list',
        origin: 'native',
        arguments: { path: '~/Library/Application Support/VOOL-Goblin/profile/skills/my-skill' },
      },
      callIndex: 2,
      providerCallId: 'tc_list_skill',
      argsDigest: 'd2',
      argsRedacted: { path: '~/Library/Application Support/VOOL-Goblin/profile/skills/my-skill' },
    });
    assert.equal(listRes.observation.ok, false);
    assert.equal(listRes.observation.error_code, 'not_found');
    assert.ok(
      listRes.observation.error.endsWith(
        " To inspect an installed VOOL skill's SKILL.md or files, call ext_skill_read(skill_id) directly.",
      ),
      `Unexpected fs_list error: ${listRes.observation.error}`,
    );
    assert.equal(listRes.observation.error.includes('fs_request_folder_access'), false);

    const runMdRes = await app.toolExecutor.dispatchSingleTool({
      chat,
      turn,
      prop: {
        name: 'ext_skill_run',
        origin: 'native',
        arguments: { skill_id: 'my-skill', entrypoint: 'SKILL.md' },
      },
      callIndex: 3,
      providerCallId: 'tc_run_md',
      argsDigest: 'd3',
      argsRedacted: { skill_id: 'my-skill', entrypoint: 'SKILL.md' },
    });
    assert.equal(runMdRes.observation.ok, false);
    assert.equal(runMdRes.observation.error_code, 'invalid_arguments');
    assert.ok(
      runMdRes.observation.error.endsWith(
        ' To read SKILL.md or non-executable skill templates, call ext_skill_read(skill_id) instead of ext_skill_run.',
      ),
      `Unexpected ext_skill_run error: ${runMdRes.observation.error}`,
    );
    const runTxtRes = await app.toolExecutor.dispatchSingleTool({
      chat,
      turn,
      prop: {
        name: 'ext_skill_run',
        origin: 'native',
        arguments: { skill_id: 'my-skill', entrypoint: 'templates/prompt.txt' },
      },
      callIndex: 4,
      providerCallId: 'tc_run_txt',
      argsDigest: 'd4',
      argsRedacted: { skill_id: 'my-skill', entrypoint: 'templates/prompt.txt' },
    });
    assert.equal(runTxtRes.observation.ok, false);
    assert.equal(runTxtRes.observation.error_code, 'invalid_arguments');
    assert.ok(
      runTxtRes.observation.error.endsWith(
        ' To read SKILL.md or non-executable skill templates, call ext_skill_read(skill_id) instead of ext_skill_run.',
      ),
    );
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.1.5 P1-3: OpenRouterClient (vool_cloud) retries 429 max_concurrent_streams once with X-VOOL-Stream-Retry: 1 and attaches header on transient stream retries', async () => {
  const seen = [];
  let mode = 'recover_after_one_429';
  let modeCalls = 0;

  const srv = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain body
    }
    modeCalls += 1;
    seen.push({
      call: modeCalls,
      mode,
      at: performance.now(),
      retryHdr: req.headers['x-vool-stream-retry'] || null,
    });

    if (mode === 'recover_after_one_429') {
      if (modeCalls === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 'max_concurrent_streams', message: 'Active stream lease.' } }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ id: 'ok_1', model: 'vool/mind', choices: [{ index: 0, delta: { content: 'Stream recovered!' }, finish_reason: 'stop' }] })}\n\n`,
      );
      return res.end('data: [DONE]\n\n');
    }

    if (mode === 'persistent_429') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.05' });
      return res.end(JSON.stringify({ error: { code: 'max_concurrent_streams', message: 'Still busy.' } }));
    }

    if (mode === 'rate_limit_exceeded_once') {
      if (modeCalls === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', retry_after_s: 0.12, message: 'Burst limit.' } }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ id: 'ok_rl', model: 'vool/mind', choices: [{ index: 0, delta: { content: 'Burst recovered!' }, finish_reason: 'stop' }] })}\n\n`,
      );
      return res.end('data: [DONE]\n\n');
    }

    if (mode === 'drop_stream_once') {
      if (modeCalls === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        res.write(': keepalive\n\n');
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ id: 'ok_2', model: 'vool/mind', choices: [{ index: 0, delta: { content: 'After drop!' }, finish_reason: 'stop' }] })}\n\n`,
      );
      return res.end('data: [DONE]\n\n');
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}/v1`;
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('vool_cloud_token', ['vool', 'cp', 'streamretrytest99'].join('_'));
  const client = new OpenRouterClient({
    providerId: 'vool_cloud',
    baseUrl,
    secretStore,
    retryOptions: { maxRetries: 2, baseBackoffMs: 20, maxBackoffMs: 5000 },
  });

  try {
    // 1. Default 1500 ms 1-shot retry on 429 max_concurrent_streams -> recovers with X-VOOL-Stream-Retry: 1
    const r1 = await client.streamChat({
      model: 'vool/mind',
      messages: [{ role: 'user', content: 'Hello' }],
    });
    assert.equal(r1.contentText, 'Stream recovered!');
    assert.equal(r1.retryCount, 1);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].retryHdr, null);
    assert.equal(seen[1].retryHdr, '1');
    assert.ok(seen[1].at - seen[0].at >= 1400, `Expected ~1500 ms default backoff, got ${(seen[1].at - seen[0].at).toFixed(0)} ms`);

    // 2. Persistent 429 max_concurrent_streams retries ONLY ONCE (2 total calls, not 3) and preserves max_concurrent_streams errorCode
    seen.length = 0;
    modeCalls = 0;
    mode = 'persistent_429';
    await assert.rejects(
      () => client.streamChat({ model: 'vool/mind', messages: [{ role: 'user', content: 'Busy' }] }),
      (err) => err?.statusCode === 429 && err?.errorCode === 'max_concurrent_streams' && err?.retryCount === 1,
    );
    assert.equal(seen.length, 2, 'Must stop after 1-shot retry on persistent max_concurrent_streams');
    assert.equal(seen[0].retryHdr, null);
    assert.equal(seen[1].retryHdr, '1');

    // 3. 429 rate_limit_exceeded with retry_after_s honors Math.min(3000, retry_after_s * 1000) and sends X-VOOL-Stream-Retry: 1
    seen.length = 0;
    modeCalls = 0;
    mode = 'rate_limit_exceeded_once';
    const rRl = await client.streamChat({
      model: 'vool/mind',
      messages: [{ role: 'user', content: 'Burst test' }],
    });
    assert.equal(rRl.contentText, 'Burst recovered!');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].retryHdr, null);
    assert.equal(seen[1].retryHdr, '1');
    assert.ok(seen[1].at - seen[0].at >= 95 && seen[1].at - seen[0].at < 1000);

    // 4. Dropped stream (transient_stream_error_retry) also attaches X-VOOL-Stream-Retry: 1 on retry
    seen.length = 0;
    modeCalls = 0;
    mode = 'drop_stream_once';
    const r3 = await client.streamChat({
      model: 'vool/mind',
      messages: [{ role: 'user', content: 'Drop test' }],
    });
    assert.equal(r3.contentText, 'After drop!');
    assert.equal(r3.lastRetryReason, 'transient_stream_error_retry');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].retryHdr, null);
    assert.equal(seen[1].retryHdr, '1');
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});
