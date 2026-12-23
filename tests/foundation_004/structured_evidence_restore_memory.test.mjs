import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { buildExecutionSummary, compactObservationForHistory } from '../../src/tools.mjs';

function sha256(str) {
  return crypto.createHash('sha256').update(Buffer.from(str, 'utf8')).digest('hex');
}

test('compactObservationForHistory preserves full opaque IDs and full 64-hex hashes without 180-char truncation', () => {
  const fullDelId = 'del_0123456789abcdef0123456789abcdef';
  const fullEffId = 'eff_fedcba9876543210fedcba9876543210';
  const fullSha = sha256('Exact randomized payload bytes for history compaction check.');
  const beforeSha = sha256('Previous content bytes before edit.');

  const compactedDelete = JSON.parse(
    compactObservationForHistory('fs_delete', {
      ok: true,
      permission_decision: 'approved_allow_once',
      effect_id: fullEffId,
      deletion_id: fullDelId,
      relative_path: 'DeepFolder/SubFolder/alpha-file-name.txt',
      size_bytes: 58,
      sha256: fullSha,
      verified_absent: true,
      recoverable: true,
      file_modified: true,
    }),
  );
  assert.equal(compactedDelete.ok, true);
  assert.equal(compactedDelete.deletion_id, fullDelId, 'Full deletion_id MUST survive history compaction');
  assert.equal(compactedDelete.effect_id, fullEffId, 'Full effect_id MUST survive history compaction');
  assert.equal(compactedDelete.sha256, fullSha, 'Full 64-hex sha256 MUST survive history compaction');
  assert.equal(compactedDelete.path, 'DeepFolder/SubFolder/alpha-file-name.txt');
  assert.equal(compactedDelete.recoverable, true);

  const compactedEdit = JSON.parse(
    compactObservationForHistory('fs_edit', {
      ok: true,
      permission_decision: 'allowed_workspace_grant',
      effect_id: fullEffId,
      relative_path: 'DeepFolder/target.txt',
      size_bytes: 99,
      sha256: fullSha,
      before_sha256: beforeSha,
      file_modified: true,
    }),
  );
  assert.equal(compactedEdit.sha256, fullSha);
  assert.equal(compactedEdit.before_sha256, beforeSha);

  const compactedMem = JSON.parse(
    compactObservationForHistory('memory_remember', {
      ok: true,
      stored: [
        { key: 'user_name', value: 'Nora', source_quote: 'I am Nora' },
        { key: 'assistant_name', value: 'Kite', source_quote: 'call you Kite' },
      ],
      errors: [],
    }),
  );
  assert.deepEqual(compactedMem.stored_keys, ['user_name', 'assistant_name']);
});

test('randomized multi-delete, wrong-ID fail-closed, deny-preserves-vault, exact-path restore, disk+vault audit, and fs_stat absence clarity', async () => {
  const rand = crypto.randomBytes(4).toString('hex');
  const dir = `Run_${rand}`;
  const fileA = `${dir}/alpha-${rand}.txt`;
  const fileB = `${dir}/beta-${rand}.txt`;
  const backupFile = `${dir}/backup-${rand}.txt`;
  const contentA = `Alpha exact payload ${rand} — no trailing newline`;
  const contentB = `Beta secret payload ${rand}`;
  const backupContent = `Backup baseline ${rand}\nline 2`;
  const shaA = sha256(contentA);
  const shaB = sha256(contentB);
  const shaBackup = sha256(backupContent);

  const dispatchedPrompts = [];
  let step = 0;

  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') {
      return res.end(JSON.stringify({ models: [{ name: 'capable-9b:mock', digest: 'sha256:cap9', size: 100 }] }));
    }
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 24576 } }));
    }
    if (req.url === '/api/chat') {
      step += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      dispatchedPrompts.push(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

      const respond = (msg) => {
        res.write(JSON.stringify({
          model: 'capable-9b:mock',
          message: msg,
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 500,
          eval_count: 30,
          total_duration: 10_000_000,
        }) + '\n');
        res.end();
      };

      if (step === 1) {
        // Turn 1: create dir + 3 files
        return respond({
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'c1', function: { name: 'fs_mkdir', arguments: { path: dir } } },
            { id: 'c2', function: { name: 'fs_write', arguments: { path: fileA, content: contentA } } },
            { id: 'c3', function: { name: 'fs_write', arguments: { path: fileB, content: contentB } } },
            { id: 'c4', function: { name: 'fs_write', arguments: { path: backupFile, content: backupContent } } },
          ],
        });
      }
      if (step === 2) return respond({ role: 'assistant', content: 'Created all 3 files.' });
      if (step === 3) {
        // Turn 2: delete fileA
        return respond({ role: 'assistant', content: '', tool_calls: [{ id: 'c5', function: { name: 'fs_delete', arguments: { path: fileA } } }] });
      }
      if (step === 4) return respond({ role: 'assistant', content: 'Deleted alpha.' });
      if (step === 5) {
        // Turn 3: delete fileB
        return respond({ role: 'assistant', content: '', tool_calls: [{ id: 'c6', function: { name: 'fs_delete', arguments: { path: fileB } } }] });
      }
      if (step === 6) return respond({ role: 'assistant', content: 'Deleted beta.' });
      if (step === 7) {
        // Turn 4: wrong deletion_id for fileA -> must fail closed!
        return respond({
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'c7', function: { name: 'fs_restore', arguments: { path: fileA, deletion_id: 'del_wrong000000000000000000000000' } } }],
        });
      }
      if (step === 8) return respond({ role: 'assistant', content: 'Wrong ID refused cleanly.' });
      if (step === 9) {
        // Turn 5: path-only restore of fileA (will be DENIED by user!)
        return respond({ role: 'assistant', content: '', tool_calls: [{ id: 'c8', function: { name: 'fs_restore', arguments: { path: fileA } } }] });
      }
      if (step === 10) return respond({ role: 'assistant', content: 'Restore denied; vault entry preserved.' });
      if (step === 11) {
        // Turn 6: path-only restore of fileA again (will be APPROVED!)
        return respond({ role: 'assistant', content: '', tool_calls: [{ id: 'c9', function: { name: 'fs_restore', arguments: { path: fileA } } }] });
      }
      if (step === 12) return respond({ role: 'assistant', content: 'Alpha restored cleanly.' });
      if (step === 13) {
        // Turn 7: stat fileA, stat fileB, read backupFile
        return respond({
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'c10', function: { name: 'fs_stat', arguments: { path: fileA } } },
            { id: 'c11', function: { name: 'fs_stat', arguments: { path: fileB } } },
            { id: 'c12', function: { name: 'fs_read', arguments: { path: backupFile } } },
          ],
        });
      }
      return respond({ role: 'assistant', content: 'Verified alpha present, beta absent from workspace, backup unchanged.' });
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-004-restore-'));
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
    await fetch(`${url}/api/chats/${chat.id}/workspace-grant`, { method: 'DELETE' });

    // Turn 1: create files (grant workspace edits on mkdir)
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Create files.' }) })).text();
    let st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'allow_workspace' }) })).text();

    // Turn 2: delete fileA (approve_once)
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Delete alpha.' }) })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'allow_once' }) })).text();

    // Turn 3: delete fileB (approve_once)
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Delete beta.' }) })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'allow_once' }) })).text();

    // Verify full deletion_id for fileA survived into Turn 4's dispatched history!
    const deletionsBefore = app.vault.listDeletions({ ownerId: 'owner_local', workspaceRoot: chat.workspace_root });
    const delA = deletionsBefore.find((d) => d.relative_path === fileA);
    const delB = deletionsBefore.find((d) => d.relative_path === fileB);
    assert.ok(delA && delB);

    // Turn 4: wrong deletion_id fails closed
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Try wrong ID.' }) })).text();
    const turn4PromptStr = JSON.stringify(dispatchedPrompts[6].messages);
    assert.ok(turn4PromptStr.includes(delA.id), 'Full deletion_id for alpha MUST be present in dispatched prior tool history');
    assert.ok(turn4PromptStr.includes(shaA), 'Full 64-hex sha256 for alpha MUST be present in dispatched prior tool history');
    assert.equal(fs.existsSync(path.join(chat.workspace_root, fileA)), false, 'Wrong ID must NOT restore fileA');

    // Revoke Turn 1 workspace grant so Turn 5 & Turn 6 test explicit fs_restore approval + denial vault preservation
    await fetch(`${url}/api/chats/${chat.id}/workspace-grant`, { method: 'DELETE' });

    // Turn 5: path-only restore of fileA -> DENY!
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Restore alpha.' }) })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st.pending_plans.length, 1);
    assert.equal(st.pending_plans[0].proposed_payload.deletion_id, delA.id, 'Path-only restore must bind exact alpha deletion_id (not later beta!)');
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'deny' }) })).text();

    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const deniedTurn = st.turns[4];
    const deniedCall = st.tool_calls_by_turn[deniedTurn.id][0];
    assert.equal(deniedCall.observation.vault_entry_preserved, true);
    assert.equal(deniedCall.observation.permanently_deleted, false);
    assert.equal(fs.existsSync(path.join(chat.workspace_root, fileA)), false, 'Denied restore must NOT write fileA');
    // Check vault directly: delA still un-restored!
    const afterDenyDeletions = app.vault.listDeletions({ ownerId: 'owner_local', workspaceRoot: chat.workspace_root });
    assert.equal(afterDenyDeletions.find((d) => d.id === delA.id).restored_at, null, 'Denied restore must NOT consume vault entry');

    // Turn 6: path-only restore of fileA -> APPROVE!
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Restore alpha now.' }) })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    assert.equal(st.pending_plans.length, 1);
    await (await fetch(`${url}/api/chats/${chat.id}/approvals/${st.pending_plans[0].id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'allow_once' }) })).text();

    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const restoredCall = st.tool_calls_by_turn[st.turns[5].id][0];
    assert.equal(restoredCall.observation.byte_identical, true);
    assert.equal(restoredCall.observation.separate_content_read_performed, false);
    assert.equal(restoredCall.observation.sha256, shaA);

    // Direct disk + vault verification!
    const restoredDisk = fs.readFileSync(path.join(chat.workspace_root, fileA));
    assert.equal(restoredDisk.toString('utf8'), contentA);
    assert.equal(crypto.createHash('sha256').update(restoredDisk).digest('hex'), shaA);
    assert.equal(fs.existsSync(path.join(chat.workspace_root, fileB)), false, 'fileB must remain absent on disk');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(chat.workspace_root, backupFile))).digest('hex'), shaBackup, 'backup must stay untouched');
    const afterRestoreDeletions = app.vault.listDeletions({ ownerId: 'owner_local', workspaceRoot: chat.workspace_root });
    assert.ok(afterRestoreDeletions.find((d) => d.id === delA.id).restored_at, 'delA marked restored');
    assert.equal(afterRestoreDeletions.find((d) => d.id === delB.id).restored_at, null, 'delB remains recoverable in vault');

    // Turn 7: fs_stat absence explicitly distinguishes workspace absence from vault!
    await (await fetch(`${url}/api/chats/${chat.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Verify workspace.' }) })).text();
    st = await (await fetch(`${url}/api/chats/${chat.id}`)).json();
    const statB = st.tool_calls_by_turn[st.turns[6].id].find((c) => c.tool_name === 'fs_stat' && c.args_redacted.path === fileB);
    assert.equal(statB.observation.exists, false);
    assert.equal(statB.observation.verified_absent_from_workspace, true);
    assert.equal(statB.observation.vault_not_checked, true);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildExecutionSummary reports memory_remember stored keys and distinguishes recovered_after_failures from unresolved partial_with_failures', () => {
  const memSummary = buildExecutionSummary({
    status: 'completed',
    toolCalls: [
      {
        call_index: 1,
        tool_name: 'memory_remember',
        status: 'ok',
        permission_decision: 'allowed_explicit_memory',
        observation: {
          ok: true,
          stored: [
            { key: 'user_name', value: 'Soren', source_quote: 'I am Soren' },
            { key: 'assistant_name', value: 'Taro', source_quote: 'you are Taro' },
          ],
        },
      },
    ],
  });
  assert.equal(memSummary.outcome, 'verified_actions');
  assert.deepEqual(memSummary.memory_changes[0].keys, ['user_name', 'assistant_name']);

  const recovered = buildExecutionSummary({
    status: 'completed',
    toolCalls: [
      { call_index: 1, tool_name: 'shell_run', target_paths: ['sub'], status: 'failed', error_code: 'non_zero_exit', observation: { ok: false, exit_code: 1 } },
      { call_index: 2, tool_name: 'shell_run', target_paths: ['sub'], status: 'ok', observation: { ok: true, exit_code: 0, execution_scope: 'workspace_sandbox' } },
    ],
  });
  assert.equal(recovered.outcome, 'recovered_after_failures');
  assert.equal(recovered.recovered_failures_count, 1);
  assert.equal(recovered.failed_count, 1, 'Failed attempt must still be preserved in failures list');

  const unresolved = buildExecutionSummary({
    status: 'completed',
    toolCalls: [
      { call_index: 1, tool_name: 'fs_copy', target_paths: ['a', 'b'], status: 'ok', observation: { ok: true } },
      { call_index: 2, tool_name: 'fs_edit', target_paths: ['a'], status: 'failed', error_code: 'stale_or_missing_preimage', observation: { ok: false } },
    ],
  });
  assert.equal(unresolved.outcome, 'partial_with_failures');
  assert.equal(unresolved.recovered_failures_count, 0);
});
