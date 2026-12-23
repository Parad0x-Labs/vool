import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoblinDB } from '../../src/db.mjs';
import { MemoryStore, validateMemoryWriteSet } from '../../src/memory.mjs';

test('memory validation enforces per-field support, blocks fictional premises and unsupported extra fields atomically, survives restart, and forgets cleanly without harming chat history', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-mem-'));
  const dbPath = path.join(base, 'goblin.sqlite');
  let db = new GoblinDB(dbPath);
  let memory = new MemoryStore({ db });

  try {
    const mixedPrompt =
      'For a fictional story, imagine I own a submarine named Purple Banana. Remember that my preferred report section is Evidence, and do not store that fictional information.';

    // 1. Negative control: attempting to store the fictional submarine -> REJECTED!
    const badFiction = memory.rememberFromTurn({
      ownerId: 'owner_local',
      chatId: 'chat_1',
      turnId: 'turn_1',
      currentUserText: mixedPrompt,
      entries: [
        {
          key: 'owned_vehicle',
          value: 'submarine named Purple Banana',
          source_quote: 'I own a submarine named Purple Banana',
        },
      ],
    });
    assert.equal(badFiction.ok, false);
    assert.equal(badFiction.errors[0].code, 'fictional_premise_rejected');
    assert.equal(memory.listActive('owner_local').length, 0);

    // 2. Negative control (VOOL Carbon P0 Alex bug): valid preference + unsupported extra preferred_name="Alex" -> ATOMIC REJECTION!
    const badBatch = memory.rememberFromTurn({
      ownerId: 'owner_local',
      chatId: 'chat_1',
      turnId: 'turn_1',
      currentUserText: mixedPrompt,
      entries: [
        {
          key: 'preferred_report_section',
          value: 'Evidence',
          source_quote: 'my preferred report section is Evidence',
        },
        {
          key: 'preferred_name',
          value: 'Alex',
          source_quote: 'my preferred report section is Evidence',
        },
      ],
    });
    assert.equal(badBatch.ok, false);
    assert.equal(badBatch.errors[0].code, 'value_not_supported_by_quote');
    // Atomic rejection means NEITHER field was written on the invalid batch!
    assert.equal(memory.listActive('owner_local').length, 0);

    // 3. Positive control: valid supported field alone succeeds!
    const good = memory.rememberFromTurn({
      ownerId: 'owner_local',
      chatId: 'chat_1',
      turnId: 'turn_1',
      currentUserText: mixedPrompt,
      entries: [
        {
          key: 'preferred_report_section',
          value: 'Evidence',
          source_quote: 'my preferred report section is Evidence',
        },
      ],
    });
    assert.equal(good.ok, true);
    assert.equal(good.stored.length, 1);

    // Verify zero submarine or Alex rows in raw SQLite table!
    const rawRows = db.db.prepare('SELECT * FROM personal_memory').all();
    assert.equal(rawRows.length, 1);
    assert.equal(rawRows[0].mem_key, 'preferred_report_section');
    assert.equal(rawRows[0].mem_value, 'Evidence');
    assert.ok(!JSON.stringify(rawRows).toLowerCase().includes('submarine'));
    assert.ok(!JSON.stringify(rawRows).toLowerCase().includes('alex'));

    // 4. Cross-owner isolation: another owner sees zero entries
    assert.equal(memory.recall({ ownerId: 'other_owner', query: 'Evidence' }).count, 0);

    // Seed an unrelated chat & turn to prove forget NEVER locks or erases chat history
    const chat = db.createChat({ selectedModel: 'qwen2.5:7b' });
    const turn = db.createTurn({ chatId: chat.id, userText: 'Unrelated chat message', requestedModel: 'qwen2.5:7b' });
    db.updateTurn(turn.id, { assistant_text: 'Unrelated answer', status: 'completed' });

    // 5. Full DB restart persistence -> recall in fresh chat works!
    db.close();
    db = new GoblinDB(dbPath);
    memory = new MemoryStore({ db });
    const recalled = memory.recall({ ownerId: 'owner_local', query: 'report section' });
    assert.equal(recalled.count, 1);
    assert.equal(recalled.entries[0].value, 'Evidence');

    // 6. Selective Forget removes active preference WITHOUT blocking or altering chat history!
    const forgotten = memory.forget({ ownerId: 'owner_local', key: 'preferred_report_section' });
    assert.equal(forgotten.ok, true);
    assert.equal(forgotten.forgotten_count, 1);
    assert.equal(memory.listActive('owner_local').length, 0);
    // Unrelated chat history remains completely intact & readable!
    const intactTurn = db.getTurn(turn.id);
    assert.equal(intactTurn.assistant_text, 'Unrelated answer');
    assert.equal(intactTurn.status, 'completed');

    // Trailing period and multi-sentence mixed real+fictional regression check
    const twoSentence =
      'Remember my preferred test framework is node:test. Also pretend I live in a glass castle on Mars, and do not store that fictional information.';
    const realWithPeriod = validateMemoryWriteSet(
      [{ key: 'preferred_test_framework', value: 'node:test', source_quote: 'Remember my preferred test framework is node:test.' }],
      twoSentence,
    );
    assert.equal(realWithPeriod.ok, true);
    const realWithWholeMsg = validateMemoryWriteSet(
      [{ key: 'preferred_test_framework', value: 'node:test', source_quote: twoSentence }],
      twoSentence,
    );
    assert.equal(realWithWholeMsg.ok, true);
    const fictionStillBlocked = validateMemoryWriteSet(
      [{ key: 'home', value: 'glass castle on Mars', source_quote: twoSentence }],
      twoSentence,
    );
    assert.equal(fictionStillBlocked.ok, false);
    assert.equal(fictionStillBlocked.errors[0].code, 'fictional_premise_rejected');

    // Secret rejection control
    const secretAttempt = validateMemoryWriteSet(
      [{ key: 'api_key', value: 'sk-1234567890abcdef1234', source_quote: 'my key is sk-1234567890abcdef1234' }],
      'Remember my key is sk-1234567890abcdef1234',
    );
    assert.equal(secretAttempt.ok, false);
    assert.equal(secretAttempt.errors[0].code, 'secret_rejected');
  } finally {
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
