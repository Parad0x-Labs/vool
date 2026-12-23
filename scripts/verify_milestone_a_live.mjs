import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoblinServer } from '../src/server.mjs';

const OLLAMA_URL = process.env.GOBLIN_OLLAMA_URL || 'http://127.0.0.1:11434';
const EVIDENCE_DIR = path.resolve('evidence');
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

async function directOllamaChat({ model, messages, num_ctx, temperature = 0.2, num_predict = 256 }) {
  const startedAt = performance.now();
  let ttftMs = null;
  let content = '';
  let thinking = '';
  let finalChunk = null;

  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      options: { num_ctx, temperature, num_predict },
    }),
  });
  assert.equal(res.ok, true, `Direct Ollama failed HTTP ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const chunk = JSON.parse(line);
      if (chunk.message?.thinking) {
        if (ttftMs === null) ttftMs = Math.round(performance.now() - startedAt);
        thinking += chunk.message.thinking;
      }
      if (chunk.message?.content) {
        if (ttftMs === null) ttftMs = Math.round(performance.now() - startedAt);
        content += chunk.message.content;
      }
      if (chunk.done) finalChunk = chunk;
    }
  }
  const wallMs = Math.round(performance.now() - startedAt);
  return {
    model_requested: model,
    model_reported: finalChunk?.model || null,
    ttft_ms: ttftMs,
    wall_ms: wallMs,
    ollama_total_ms: finalChunk?.total_duration != null ? Math.round(finalChunk.total_duration / 1e6) : null,
    ollama_load_ms: finalChunk?.load_duration != null ? Math.round(finalChunk.load_duration / 1e6) : null,
    prompt_eval_count: finalChunk?.prompt_eval_count ?? null,
    eval_count: finalChunk?.eval_count ?? null,
    content_chars: content.length,
    thinking_chars: thinking.length,
    sample: content.slice(0, 120),
  };
}

async function sendSseTurn(baseUrl, chatId, text) {
  const startedAt = performance.now();
  const res = await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  assert.equal(res.ok, true, `GOBLIN SSE failed HTTP ${res.status}`);
  const raw = await res.text();
  const wallMs = Math.round(performance.now() - startedAt);
  const events = [];
  for (const block of raw.split('\n\n')) {
    if (!block.trim()) continue;
    let ev = 'message';
    let dataStr = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
    }
    if (dataStr) {
      try {
        events.push({ event: ev, data: JSON.parse(dataStr) });
      } catch {
        // ignore
      }
    }
  }
  const terminal = events.find((e) => ['turn_done', 'turn_cancelled', 'turn_error'].includes(e.event));
  const contentDeltas = events.filter((e) => e.event === 'content_delta').length;
  return { terminal, contentDeltas, wallMs, eventsCount: events.length };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-live-a-'));
  const profileDir = path.join(tmpDir, 'profile');
  const workspaceBase = path.join(tmpDir, 'workspace');

  let app = createGoblinServer({ port: 0, profileDir, workspaceBase, ollamaUrl: OLLAMA_URL });
  let { url } = await app.start();

  const report = {
    executed_at: new Date().toISOString(),
    ollama_url: OLLAMA_URL,
    healthz: null,
    parity_qwen25_7b: { direct: [], goblin: [] },
    cancellation_live: null,
    long_32_turn_conversation: { turns: [], recall_checks: {}, restart_verified: false },
    model_isolation_qwen35_9b: null,
  };

  try {
    report.healthz = await (await fetch(`${url}/healthz`)).json();
    assert.equal(report.healthz.ollama.reachable, true, 'Ollama must be reachable');

    // Pin deterministic settings for fair like-for-like comparison with direct Ollama
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ temperature: 0.2, max_output_tokens: 256, context_cap_override: 8192 }),
    });

    // ---- 1. Direct Ollama vs GOBLIN parity on qwen2.5:7b (1 warm-up + 3 paired warm runs) ----
    const parityPrompt = 'Write a 2-sentence explanation of why SQLite WAL mode helps concurrent reads.';
    // Warm up model once so both sides measure warm residency fairly
    await directOllamaChat({
      model: 'qwen2.5:7b',
      messages: [{ role: 'user', content: 'Say OK.' }],
      num_ctx: 8192,
      temperature: 0.2,
      num_predict: 16,
    });

    for (let i = 0; i < 3; i++) {
      const d = await directOllamaChat({
        model: 'qwen2.5:7b',
        messages: [{ role: 'user', content: parityPrompt }],
        num_ctx: 8192,
        temperature: 0.2,
        num_predict: 256,
      });
      report.parity_qwen25_7b.direct.push(d);

      const chatRes = await (await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ selected_model: 'qwen2.5:7b' }),
      })).json();
      const g = await sendSseTurn(url, chatRes.chat.id, parityPrompt);
      const turn = g.terminal.data.turn;
      assert.equal(turn.status, 'completed');
      assert.equal(turn.metrics.provider_calls, 1);
      assert.equal(turn.budget.schema_tokens, 0);
      assert.ok(g.contentDeltas > 1, 'Expected real multi-chunk streaming');
      report.parity_qwen25_7b.goblin.push({
        turn_id: turn.id,
        model_requested: turn.requested_model,
        model_reported: turn.reported_model,
        model_digest: turn.model_digest,
        provider_calls: turn.metrics.provider_calls,
        schema_tokens: turn.budget.schema_tokens,
        ttft_ms: turn.metrics.ttft_ms,
        wall_ms: turn.metrics.wall_ms,
        ollama_total_ms: turn.metrics.ollama_total_ms,
        ollama_load_ms: turn.metrics.ollama_load_ms,
        orchestration_overhead_ms: turn.metrics.orchestration_overhead_ms,
        prompt_eval_count: turn.metrics.prompt_eval_count,
        eval_count: turn.metrics.eval_count,
        stream_chunks: g.contentDeltas,
      });
      await fetch(`${url}/api/chats/${chatRes.chat.id}`, { method: 'DELETE' });
    }

    // ---- 2. Live Cancellation on qwen2.5:7b ----
    const cancelChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: 'qwen2.5:7b' }),
    })).json()).chat;

    const sseRes = await fetch(`${url}/api/chats/${cancelChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'List the numbers from 1 to 200 with a short word next to each number.' }),
    });
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let chunksSeen = 0;
    let cancelledTriggered = false;
    let rawCancelSse = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const piece = dec.decode(value, { stream: true });
      rawCancelSse += piece;
      chunksSeen += (piece.match(/event: content_delta/g) || []).length;
      if (!cancelledTriggered && chunksSeen >= 6) {
        cancelledTriggered = true;
        await fetch(`${url}/api/chats/${cancelChat.id}/cancel`, { method: 'POST' });
      }
    }
    const afterCancel = await (await fetch(`${url}/api/chats/${cancelChat.id}`)).json();
    assert.equal(afterCancel.turns[0].status, 'cancelled');
    assert.ok(afterCancel.turns[0].assistant_text.length > 0);
    // Confirm recovery on next turn
    const recov = await sendSseTurn(url, cancelChat.id, 'Just reply with the word READY.');
    assert.equal(recov.terminal.data.turn.status, 'completed');
    report.cancellation_live = {
      cancelled_status: afterCancel.turns[0].status,
      partial_chars: afterCancel.turns[0].assistant_text.length,
      recovery_status: recov.terminal.data.turn.status,
      recovery_reply: recov.terminal.data.turn.assistant_text.trim(),
    };
    await fetch(`${url}/api/chats/${cancelChat.id}`, { method: 'DELETE' });

    // ---- 3. 32-Turn Continuous Everyday Conversation (qwen2.5:7b) ----
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ temperature: 0.2, max_output_tokens: 180, context_cap_override: 16384 }),
    });
    const longChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: 'qwen2.5:7b' }),
    })).json()).chat;

    const prompts32 = [
      'Remember for this chat only: our project codename is AMBER-KITE and our target release month is October.',
      'Explain the difference between a process and a thread in 2 sentences.',
      'Write a short JavaScript function `sumEven(arr)` inside a fenced js code block.',
      'Now update `sumEven` so it ignores non-numbers.',
      'Note a second fact for this chat: the test port number we chose is 41817.',
      'Translate "The local model runs privately on this laptop." into Lithuanian.',
      'Translate the same sentence into German.',
      'What is 17 * 23? Show just the calculation and answer.',
      'Wait, I meant 17 * 24. Correct the result.',
      'Hypothetically, if a ship travels at 20 knots for 3 hours, how many nautical miles is that?',
      'Give 3 concise bullet points on why backups should precede edits.',
      'Convert 24 GiB into MiB.',
      'Write a 1-line SQL query to count rows in a table named `turns`.',
      'Explain what an HTTP 409 Conflict status code means in 1 sentence.',
      'Third fact for this chat: our fictional mascot is a green owl named Bramble.',
      'Give a 2-word antonym pair for "ephemeral".',
      'What is the difference between SHA-256 and encryption in 2 sentences?',
      'Write a minimal JSON object with keys `city` and `temp_c` set to Vilnius and 4.',
      'Translate "Good evening, everything is saved locally." into Lithuanian.',
      'Name two reasons why symlink traversal can break path containment.',
      'Summarize the concept of idempotency in 1 sentence.',
      'Write a 3-line Python list comprehension for squares of 1..5.',
      'What is the HTTP status code for Not Found?',
      'In 1 sentence, why should missing telemetry be null instead of 0?',
      'Name 3 common plain-text configuration formats.',
      'Hypothetically, if an elevator starts at floor 2, goes up 7, down 4, which floor is it on?',
      'Wait, suppose it started at floor 3 instead. Which floor now?',
      'Translate "Verify bytes directly from disk." into German.',
      'Write a 1-sentence tip for readable technical error messages.',
      'Recall check 1: What was the project codename and target release month from Turn 1?',
      'Recall check 2: What was the test port number from Turn 5?',
      'Recall check 3: What was the mascot name from Turn 15?',
    ];

    for (let i = 0; i < prompts32.length; i++) {
      const res = await sendSseTurn(url, longChat.id, prompts32[i]);
      const t = res.terminal.data.turn;
      assert.equal(t.status, 'completed', `Turn ${i + 1} failed: ${t.error_message}`);
      assert.equal(t.metrics.provider_calls, 1, `Turn ${i + 1} used >1 provider call`);
      assert.equal(t.budget.schema_tokens, 0);
      report.long_32_turn_conversation.turns.push({
        seq: t.seq,
        wall_ms: t.metrics.wall_ms,
        ttft_ms: t.metrics.ttft_ms,
        prompt_eval_count: t.metrics.prompt_eval_count,
        eval_count: t.metrics.eval_count,
        truncated: t.truncated,
        reply_preview: t.assistant_text.replace(/\s+/g, ' ').slice(0, 100),
      });
    }

    const longState = await (await fetch(`${url}/api/chats/${longChat.id}`)).json();
    const r30 = longState.turns[29].assistant_text;
    const r31 = longState.turns[30].assistant_text;
    const r32 = longState.turns[31].assistant_text;
    report.long_32_turn_conversation.recall_checks = {
      turn1_codename_recalled: /amber-kite/i.test(r30) && /october/i.test(r30),
      turn5_port_recalled: r31.includes('41817'),
      turn15_mascot_recalled: /bramble/i.test(r32),
      r30,
      r31,
      r32,
    };

    // ---- 4. Server Restart Persistence Check ----
    await app.stop();
    app = createGoblinServer({ port: 0, profileDir, workspaceBase, ollamaUrl: OLLAMA_URL });
    ({ url } = await app.start());
    const afterRestart = await (await fetch(`${url}/api/chats/${longChat.id}`)).json();
    assert.equal(afterRestart.turns.length, 32);
    assert.equal(afterRestart.chat.selected_model, 'qwen2.5:7b');
    report.long_32_turn_conversation.restart_verified = true;

    // ---- 5. Second Isolated Chat on qwen3.5:9b (sequential, tests thinking + isolation) ----
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ temperature: 0.2, max_output_tokens: 512, context_cap_override: 8192 }),
    });
    const chat2 = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selected_model: 'qwen3.5:9b' }),
    })).json()).chat;
    const isoTurn = await sendSseTurn(
      url,
      chat2.id,
      'Do you know a project codename or mascot from another chat? Reply honestly in 1 sentence.',
    );
    const tIso = isoTurn.terminal.data.turn;
    assert.equal(tIso.requested_model, 'qwen3.5:9b');
    assert.equal(tIso.reported_model, 'qwen3.5:9b');
    assert.equal(tIso.metrics.provider_calls, 1);
    assert.ok(!/amber-kite|bramble/i.test(tIso.assistant_text), 'Cross-chat leak detected!');
    // Verify Chat 1 model stayed pinned to qwen2.5:7b
    const chat1Check = await (await fetch(`${url}/api/chats/${longChat.id}`)).json();
    assert.equal(chat1Check.chat.selected_model, 'qwen2.5:7b');

    report.model_isolation_qwen35_9b = {
      status: tIso.status,
      requested_model: tIso.requested_model,
      reported_model: tIso.reported_model,
      model_digest: tIso.model_digest,
      thinking_chars: tIso.thinking_text.length,
      assistant_text: tIso.assistant_text,
      ttft_ms: tIso.metrics.ttft_ms,
      wall_ms: tIso.metrics.wall_ms,
      ollama_load_ms: tIso.metrics.ollama_load_ms,
      ollama_total_ms: tIso.metrics.ollama_total_ms,
      orchestration_overhead_ms: tIso.metrics.orchestration_overhead_ms,
      chat1_still_pinned_qwen25: chat1Check.chat.selected_model === 'qwen2.5:7b',
      no_cross_chat_leak: !/amber-kite|bramble/i.test(tIso.assistant_text),
    };

    const outPath = path.join(EVIDENCE_DIR, 'milestone_a_live.json');
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log('Milestone A live verification COMPLETE. Saved to:', outPath);
    console.log(JSON.stringify({
      parity_direct_wall_ms: report.parity_qwen25_7b.direct.map((x) => x.wall_ms),
      parity_goblin_wall_ms: report.parity_qwen25_7b.goblin.map((x) => x.wall_ms),
      parity_goblin_overhead_ms: report.parity_qwen25_7b.goblin.map((x) => x.orchestration_overhead_ms),
      cancellation: report.cancellation_live,
      turns_32_completed: report.long_32_turn_conversation.turns.length,
      recall_checks: {
        turn1: report.long_32_turn_conversation.recall_checks.turn1_codename_recalled,
        turn5: report.long_32_turn_conversation.recall_checks.turn5_port_recalled,
        turn15: report.long_32_turn_conversation.recall_checks.turn15_mascot_recalled,
      },
      restart_verified: report.long_32_turn_conversation.restart_verified,
      qwen35_isolation: report.model_isolation_qwen35_9b,
    }, null, 2));
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Milestone A live verification FAILED:', err);
  process.exit(1);
});
