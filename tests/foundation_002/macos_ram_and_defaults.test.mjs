import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectHostMemoryInfo, parseMacOsMemoryStats } from '../../src/system_info.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

test('parseMacOsMemoryStats accurately separates free, Activity-Monitor used estimate, cached/available estimate, pressure, and swap', () => {
  const sampleVmStat = `
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     4632.
Pages active:                                 405797.
Pages inactive:                               403488.
Pages speculative:                              1484.
Pages wired down:                             641029.
Pages purgeable:                               45696.
File-backed pages:                            189387.
Anonymous pages:                              621382.
Pages occupied by compressor:                  70130.
`;
  const parsed = parseMacOsMemoryStats({
    totalBytes: 25769803776, // 24 GiB
    vmStatText: sampleVmStat,
    memoryPressureText: 'System-wide memory free percentage: 53%',
    pressureLevelRaw: '1\n',
    swapUsageText: 'total = 3072.00M  used = 2072.25M  free = 999.75M  (encrypted)',
  });

  assert.equal(parsed.total_gib, 24);
  assert.ok(parsed.free_gib < 0.2, `Strictly free pages should stay tiny (~0.07 GiB), got ${parsed.free_gib}`);
  assert.ok(parsed.estimated_available_gib > 3 && parsed.estimated_available_gib < 10, `Expected realistic available estimate, got ${parsed.estimated_available_gib}`);
  assert.ok(parsed.used_gib_estimate > 14 && parsed.used_gib_estimate < 22, `Expected Activity-Monitor used estimate, got ${parsed.used_gib_estimate}`);
  assert.equal(parsed.memory_pressure.level, 'normal');
  assert.equal(parsed.memory_pressure.system_free_percentage, 53);
  assert.equal(parsed.swap.total_mib, 3072);
  assert.equal(parsed.swap.used_mib, 2072.25);
  assert.ok(parsed.estimate_note.toLowerCase().includes('estimate'));
  assert.ok(parsed.summary.includes('24 GiB total'));
  assert.ok(parsed.summary.includes('53%'));

  // Live host check on macOS
  if (process.platform === 'darwin') {
    const live = collectHostMemoryInfo();
    assert.equal(live.source, 'macos_vm_stat_and_memory_pressure');
    assert.equal(live.total_bytes, os.totalmem());
    assert.ok(['normal', 'warn', 'critical'].includes(live.memory_pressure.level));
    assert.ok(typeof live.estimated_available_gib === 'number');
  }
});

test('new chats default to everyday tools & web enabled with isolated workspace, and toggling off removes schemas & blocks web', async () => {
  const seenRequests = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'local:7b', digest: 'sha256:l7', size: 100 }] }));
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], details: { parameter_size: '7B' }, model_info: { 'm.context_length': 16384 } }));
    }
    if (req.url === '/api/chat') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenRequests.push(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const last = body.messages[body.messages.length - 1];
      if (last.role === 'user' && last.content.includes('FORCE_WEB_CALL')) {
        res.write(JSON.stringify({
          model: 'local:7b',
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'w1', function: { name: 'web_search', arguments: { query: 'test' } } }] },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 100,
          eval_count: 10,
        }) + '\n');
        return res.end();
      }
      res.write(JSON.stringify({
        model: 'local:7b',
        message: { role: 'assistant', content: 'Done cleanly.' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 50,
        eval_count: 5,
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-002-def-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  try {
    const { url } = await app.start();
    // 1. Default new chat has tools_enabled=true, web_enabled=true, canonical isolated workspace_root inside workspaceBase
    const c1 = (await (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).chat;
    assert.equal(c1.tools_enabled, true);
    assert.equal(c1.web_enabled, true);
    const canonicalWsBase = fs.realpathSync.native(path.join(tmp, 'workspace'));
    assert.ok(c1.workspace_root.startsWith(canonicalWsBase), `Expected canonical workspace_root under ${canonicalWsBase}, got ${c1.workspace_root}`);

    // Run turn -> sees all 19 schemas including web_search, web_fetch, fs_request_folder_access & ext_skill_save, and populates prompt attribution
    await (await fetch(`${url}/api/chats/${c1.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello' }),
    })).text();
    assert.equal(seenRequests[0].tools.length, 19);
    const st1 = await (await fetch(`${url}/api/chats/${c1.id}`)).json();
    assert.ok(st1.turns[0].budget.attribution.schema_tokens > 0);
    assert.equal(st1.turns[0].metrics.provider_call_breakdown.length, 1);

    // 2. Disable web on this chat -> omits web schemas (15) AND denies web_search at executor boundary
    await fetch(`${url}/api/chats/${c1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ web_enabled: false }),
    });
    await (await fetch(`${url}/api/chats/${c1.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'FORCE_WEB_CALL' }),
    })).text();
    assert.equal(seenRequests[1].tools.length, 17);
    assert.ok(!seenRequests[1].tools.some((t) => t.function.name === 'web_search' || t.function.name === 'web_fetch'));
    const st2 = await (await fetch(`${url}/api/chats/${c1.id}`)).json();
    const calls2 = st2.tool_calls_by_turn[st2.turns[1].id];
    assert.equal(calls2[0].error_code, 'web_access_disabled');
    assert.equal(calls2[0].permission_decision, 'denied_web_disabled');

    // 3. Disable tools completely -> sends zero tool schemas (undefined)
    await fetch(`${url}/api/chats/${c1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tools_enabled: false }),
    });
    await (await fetch(`${url}/api/chats/${c1.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Plain chat again' }),
    })).text();
    assert.equal(seenRequests[seenRequests.length - 1].tools, undefined);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
