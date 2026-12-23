import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { buildExecutionSummary } from '../../src/tools.mjs';

function sha256(str) {
  return crypto.createHash('sha256').update(Buffer.from(str, 'utf8')).digest('hex');
}

test('Package A: failed fs_edit + misleading model prose stays separated from trusted runtime execution_summary and leaves disk intact', async () => {
  const randSuffix = crypto.randomBytes(4).toString('hex');
  const folder = `Lab_${randSuffix}`;
  const fileName = `metrics-${randSuffix}.txt`;
  const backupName = `metrics-${randSuffix}-orig.txt`;
  const exactContent = `Łódź 42°C\nVilnius 78.\nOslo 16 — "exact!"`;
  const expectedSha = sha256(exactContent);

  let step = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') {
      return res.end(JSON.stringify({ models: [{ name: 'weak-7b:mock', digest: 'sha256:w7', size: 100 }] }));
    }
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], details: { parameter_size: '7B' }, model_info: { 'm.context_length': 16384 } }));
    }
    if (req.url === '/api/chat') {
      step += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (step === 1) {
        // Turn 1: create folder + exact Unicode/punctuation file (no trailing newline)
        res.write(JSON.stringify({
          model: 'weak-7b:mock',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c1', function: { name: 'fs_mkdir', arguments: { path: folder } } },
              { id: 'c2', function: { name: 'fs_write', arguments: { path: `${folder}/${fileName}`, content: exactContent } } },
            ],
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 500,
          eval_count: 40,
          total_duration: 15_000_000,
        }) + '\n');
        return res.end();
      }
      if (step === 2) {
        res.write(JSON.stringify({
          model: 'weak-7b:mock',
          message: { role: 'assistant', content: 'Created folder and exact file.' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 600,
          eval_count: 15,
          total_duration: 10_000_000,
        }) + '\n');
        return res.end();
      }
      if (step === 3) {
        // Turn 2: copy succeeds, fs_edit FAILS with bogus preimage, fs_compare sees byte-identical
        res.write(JSON.stringify({
          model: 'weak-7b:mock',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c3', function: { name: 'fs_copy', arguments: { source: `${folder}/${fileName}`, destination: `${folder}/${backupName}` } } },
              { id: 'c4', function: { name: 'fs_edit', arguments: { path: `${folder}/${fileName}`, old_text: 'Vilnius 78.', new_text: 'Vilnius 101.', expected_sha256: 'deadbeef000011112222333344445555' } } },
              { id: 'c5', function: { name: 'fs_compare', arguments: { path_a: `${folder}/${fileName}`, path_b: `${folder}/${backupName}` } } },
            ],
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 700,
          eval_count: 55,
          total_duration: 15_000_000,
        }) + '\n');
        return res.end();
      }
      if (step === 4) {
        // Model hallucinates a fake JSON receipt and a 1300-char bogus hash in prose!
        res.write(JSON.stringify({
          model: 'weak-7b:mock',
          message: {
            role: 'assistant',
            content: 'Edit succeeded!\n```json\n{"ok":true,"effect_id":"eff_fake123","sha256":"' + 'ab'.repeat(650) + '"}\n```',
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 800,
          eval_count: 80,
          total_duration: 15_000_000,
        }) + '\n');
        return res.end();
      }
      if (step === 5) {
        // Turn 3: read-only hypothetical & missing file stat
        res.write(JSON.stringify({
          model: 'weak-7b:mock',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c6', function: { name: 'fs_read', arguments: { path: `${folder}/${fileName}` } } },
              { id: 'c7', function: { name: 'fs_stat', arguments: { path: `${folder}/missing-${randSuffix}.json` } } },
            ],
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 750,
          eval_count: 35,
          total_duration: 12_000_000,
        }) + '\n');
        return res.end();
      }
      res.write(JSON.stringify({
        model: 'weak-7b:mock',
        message: { role: 'assistant', content: 'Hypothetical doubled values computed; missing file confirmed absent.' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 820,
        eval_count: 25,
        total_duration: 10_000_000,
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-003-truth-'));
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    secretStore: new SecretStore({ mode: 'memory' }),
  });

  try {
    const { url } = await app.start();
    const chat = (await (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).chat;
    // Test exercises explicit first-mutation approval flow (RC9 P1.3 auto-trusts unrevoked scratchpad)
    await fetch(`${url}/api/chats/${chat.id}/workspace-grant`, { method: 'DELETE' });

    // Turn 1: create dir + write exact Unicode/punctuation bytes (approve workspace grant on first plan)
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Create folder and exact file.' }),
    })).text();
    let st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st.pending_plans.length, 1);
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_workspace' }),
    })).text();

    // Verify exact Unicode + punctuation + no trailing newline on disk independently
    const diskPath = path.join(chat.workspace_root, folder, fileName);
    const diskBytes = fs.readFileSync(diskPath);
    assert.equal(diskBytes.toString('utf8'), exactContent);
    assert.equal(crypto.createHash('sha256').update(diskBytes).digest('hex'), expectedSha);

    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const t1 = st.turns[0];
    assert.equal(t1.disposition.execution_summary.outcome, 'verified_actions');
    const writeCall = st.tool_calls_by_turn[t1.id].find((c) => c.tool_name === 'fs_write');
    assert.equal(writeCall.observation.ends_with_newline, false);
    assert.equal(writeCall.observation.permission_decision, 'allowed_workspace_grant');
    assert.equal(writeCall.observation.sha256, expectedSha);

    // Turn 2: backup succeeds, edit fails with bad preimage, model hallucinates fake JSON receipt
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Back up and edit the file.' }),
    })).text();

    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const t2 = st.turns[1];
    const es2 = t2.disposition.execution_summary;
    assert.equal(t2.status, 'completed');
    assert.equal(es2.outcome, 'partial_with_failures', 'Runtime outcome must surface partial failure even though transport completed');
    assert.equal(es2.failed_count, 1);
    assert.equal(es2.failures[0].tool_name, 'fs_edit');
    assert.equal(es2.failures[0].error_code, 'stale_or_missing_preimage');
    assert.equal(es2.failures[0].file_modified, false);
    assert.equal(es2.file_mutations.length, 1, 'Only fs_copy actually mutated disk');
    assert.equal(es2.file_mutations[0].tool_name, 'fs_copy');
    assert.ok(!es2.summary_line.includes('eff_fake123'), 'Trusted summary must never echo prose receipts');

    // Verify original file on disk was NOT modified by failed fs_edit
    assert.equal(fs.readFileSync(diskPath, 'utf8'), exactContent);
    assert.equal(fs.readFileSync(path.join(chat.workspace_root, folder, backupName), 'utf8'), exactContent);

    // Turn 3: read-only hypothetical + missing file stat
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hypothetically double readings and check missing file.' }),
    })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const t3 = st.turns[2];
    const es3 = t3.disposition.execution_summary;
    assert.equal(es3.outcome, 'read_only_verified');
    assert.equal(es3.mutations_count, 0);
    const statRead = es3.reads_and_queries.find((r) => r.tool_name === 'fs_stat');
    assert.equal(statRead.verified_absent, true);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildExecutionSummary cleanly separates no_tools_used, action_denied, and tool_errors_no_mutation', () => {
  const noTools = buildExecutionSummary({ status: 'completed', toolCalls: [] });
  assert.equal(noTools.outcome, 'no_tools_used');
  assert.equal(noTools.mutations_count, 0);

  const denied = buildExecutionSummary({
    status: 'completed',
    toolCalls: [{ call_index: 1, tool_name: 'fs_write', target_paths: ['a.txt'], status: 'denied', error_code: 'denied_by_user' }],
  });
  assert.equal(denied.outcome, 'action_denied');
  assert.equal(denied.mutations_count, 0);
  assert.match(denied.summary_line, /denied/i);

  const errOnly = buildExecutionSummary({
    status: 'completed',
    toolCalls: [{ call_index: 1, tool_name: 'fs_read', target_paths: ['missing.json'], status: 'failed', error_code: 'not_found' }],
  });
  assert.equal(errOnly.outcome, 'tool_errors_no_mutation');
  assert.equal(errOnly.mutations_count, 0);
  assert.match(errOnly.summary_line, /not_found/);
});
