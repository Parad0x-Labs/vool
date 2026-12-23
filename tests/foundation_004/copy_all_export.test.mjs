import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { APP_VERSION } from '../../src/config.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { buildChatMarkdownExport } from '../../src/export.mjs';

function sha256(str) {
  return crypto.createHash('sha256').update(Buffer.from(str, 'utf8')).digest('hex');
}

test('Copy All export (/api/chats/:id/export) captures chronological structured records, full IDs/hashes, failures/recoveries, redacts secrets, excludes system prompt & other chats, and marks streaming snapshots incomplete', async () => {
  const secretKey = 'sk-or-v1-supersecretkeyvalue9988776655';
  const rand = crypto.randomBytes(4).toString('hex');
  const targetFile = `notes-${rand}.txt`;
  const payloadText = `Unicode café — Ω 100% — token ${secretKey}`;
  const expectedSha = sha256(payloadText);

  let step = 0;
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.14-mock' }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    if (req.url === '/api/tags') {
      return res.end(JSON.stringify({ models: [{ name: 'test-model:9b', digest: 'sha256:abcdef0123456789abcdef0123456789', size: 100 }] }));
    }
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], details: { parameter_size: '9B' }, model_info: { 'm.context_length': 16384 } }));
    }
    if (req.url === '/api/chat') {
      step += 1;
      for await (const _ of req) { /* drain */ }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (step === 1) {
        // Initial thinking + tool proposal needing approval
        res.write(JSON.stringify({
          model: 'test-model:9b',
          message: {
            role: 'assistant',
            thinking: 'Initial reasoning segment before write approval.',
            content: '',
            tool_calls: [
              { id: 'c1', function: { name: 'fs_write', arguments: { path: targetFile, content: payloadText } } },
            ],
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 420,
          eval_count: 55,
          prompt_eval_duration: 120_000_000,
          eval_duration: 300_000_000,
          total_duration: 450_000_000,
        }) + '\n');
        return res.end();
      }
      if (step === 2) {
        // Resumed thinking + final answer after approval
        res.write(JSON.stringify({
          model: 'test-model:9b',
          message: {
            role: 'assistant',
            thinking: 'Resumed reasoning segment after approval.',
            content: `Created \`${targetFile}\` cleanly. Header Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig`,
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 510,
          eval_count: 35,
          prompt_eval_duration: 80_000_000,
          eval_duration: 210_000_000,
          total_duration: 310_000_000,
        }) + '\n');
        return res.end();
      }
      if (step === 3) {
        // Turn 2: first fail fs_read on missing file, then fail + recover shell_run or fs_stat
        res.write(JSON.stringify({
          model: 'test-model:9b',
          message: {
            role: 'assistant',
            thinking: 'Trying missing path then reading real file.',
            content: '',
            tool_calls: [
              { id: 'c2', function: { name: 'fs_read', arguments: { path: 'does-not-exist.txt' } } },
              { id: 'c3', function: { name: 'fs_read', arguments: { path: targetFile } } },
            ],
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 600,
          eval_count: 40,
          total_duration: 200_000_000,
        }) + '\n');
        return res.end();
      }
      res.write(JSON.stringify({
        model: 'test-model:9b',
        message: { role: 'assistant', content: 'Recovered by reading the real file.' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 680,
        eval_count: 20,
        total_duration: 120_000_000,
      }) + '\n');
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-004-export-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', secretKey);

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    secretStore,
  });

  try {
    const { url } = await app.start();
    // Configure a distinctive custom system prompt to ensure it NEVER leaks into Copy All!
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ system_prompt: 'HIDDEN_SYSTEM_INSTRUCTION_DO_NOT_EXPORT_999' }),
    });

    const chatA = (await (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).chat;
    await fetch(`${url}/api/chats/${chatA.id}/workspace-grant`, { method: 'DELETE' });
    const chatB = (await (await fetch(`${url}/api/chats`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'UNRELATED_CHAT_B_TITLE' }) })).json()).chat;

    // Seed an unrelated turn directly in chatB so we verify strict chat isolation
    app.db.createTurn({
      chatId: chatB.id,
      userText: 'UNRELATED_CHAT_B_SECRET_MESSAGE',
      requestedModel: 'test-model:9b',
    });

    // Turn 1 in chatA: triggers approval, then approve_once
    await (await fetch(`${url}/api/chats/${chatA.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `Create ${targetFile} with café text.` }),
    })).text();
    const st1 = await (await fetch(`${url}/api/chats/${chatA.id}`)).json();
    assert.equal(st1.pending_plans.length, 1);
    const planId = st1.pending_plans[0].id;
    await (await fetch(`${url}/api/chats/${chatA.id}/approvals/${planId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_once' }),
    })).text();

    // Turn 2 in chatA: fail then recover fs_read
    await (await fetch(`${url}/api/chats/${chatA.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Read missing file then real file.' }),
    })).text();

    // Fetch Copy All export (zero extra inference — step stays 4!)
    const stepBeforeExport = step;
    const expRes = await fetch(`${url}/api/chats/${chatA.id}/export`);
    assert.equal(expRes.status, 200);
    const exp = await expRes.json();
    assert.equal(step, stepBeforeExport, 'Copy All must trigger zero model inference');
    assert.equal(exp.ok, true);
    assert.equal(exp.incomplete_snapshot, false);
    assert.equal(exp.turn_count, 2);

    const md = exp.markdown;
    // Build/chat/model metadata + export timestamp
    assert.ok(md.includes(chatA.id));
    assert.ok(md.includes(APP_VERSION));
    assert.ok(md.includes('test-model:9b'));
    assert.ok(md.includes('Exported at:'));
    // Chronological sections & reasoning segments
    assert.ok(md.includes('Initial reasoning segment before write approval.'));
    assert.ok(md.includes('Resumed reasoning segment after approval.'));
    assert.ok(md.indexOf('Initial reasoning segment') < md.indexOf(planId));
    assert.ok(md.indexOf(planId) < md.indexOf('Resumed reasoning segment'));
    // Full safe IDs and full 64-hex SHA-256 preserved!
    assert.ok(md.includes(planId), 'Full plan_id must be preserved');
    assert.ok(md.includes(expectedSha), 'Full 64-hex SHA-256 must be preserved');
    const t1Calls = app.db.listToolCallsForTurn(st1.turns[0].id);
    assert.ok(md.includes(t1Calls[0].effect_id), 'Full effect_id must be preserved');
    // Failures + recovery preserved!
    assert.ok(md.includes('recovered_after_failures'));
    assert.ok(md.includes('not_found'));
    assert.ok(md.includes('does-not-exist.txt'));
    // Per-call metrics & timing
    assert.ok(md.includes('Call #1'));
    assert.ok(md.includes('Call #2'));
    assert.ok(md.includes('Timing: active='));
    // Unicode preserved cleanly
    assert.ok(md.includes('café'));
    // Secret & Authorization redaction enforced!
    assert.ok(!md.includes(secretKey), 'Stored API key must NEVER appear in export');
    assert.ok(!md.includes('eyJhbGciOiJIUzI1NiJ9'), 'Bearer token must NEVER appear in export');
    assert.ok(md.includes('[REDACTED_SECRET]'));
    // Hidden system prompt and unrelated chat B excluded!
    assert.ok(!md.includes('HIDDEN_SYSTEM_INSTRUCTION_DO_NOT_EXPORT_999'), 'Hidden system prompt must be excluded');
    assert.ok(!md.includes('UNRELATED_CHAT_B'), 'Unrelated chat content must be excluded');

    // Verify incomplete snapshot marking during streaming
    const partialExport = buildChatMarkdownExport({
      chat: chatA,
      turns: [{ id: 'turn_live', seq: 1, status: 'streaming', user_text: 'Live prompt', assistant_text: '', requested_model: 'test-model:9b', created_at: new Date().toISOString() }],
      isRunning: true,
      secretStore,
    });
    assert.equal(partialExport.incomplete_snapshot, true);
    assert.match(partialExport.markdown, /INCOMPLETE SNAPSHOT/i);
  } finally {
    await app.stop();
    await new Promise((r) => mockOllama.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
