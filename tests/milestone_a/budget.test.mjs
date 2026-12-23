import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateMessageTokens,
  estimateToolSchemaTokens,
  fitConversationToBudget,
  resolveEffectiveContext,
} from '../../src/budget.mjs';

test('exact-fit and one-over boundary including schema and output reserve', () => {
  const sys = 'You are concise.';
  const active = [{ role: 'user', content: 'Hello world!' }];
  const sysTok = estimateMessageTokens({ role: 'system', content: sys });
  const activeTok = estimateMessageTokens(active[0]);
  const schemaTok = 700;
  const framingTok = 16;
  const reserve = 256;
  const exactCtx = sysTok + activeTok + schemaTok + framingTok + reserve;

  const exactFit = fitConversationToBudget({
    systemPrompt: sys,
    historyTurns: [],
    activeMessages: active,
    effectiveContext: exactCtx,
    outputReserve: reserve,
    capacityVerified: true,
    ctxSource: 'model_verified',
    schemaTokensOverride: schemaTok,
  });
  assert.equal(exactFit.fit, true);
  assert.equal(exactFit.remaining_input_headroom, 0);
  assert.equal(exactFit.total_required_tokens, exactCtx);

  const oneOver = fitConversationToBudget({
    systemPrompt: sys,
    historyTurns: [],
    activeMessages: active,
    effectiveContext: exactCtx - 1,
    outputReserve: reserve,
    capacityVerified: true,
    ctxSource: 'model_verified',
    schemaTokensOverride: schemaTok,
  });
  assert.equal(oneOver.fit, false);
  assert.equal(oneOver.reason, 'context_exhausted');
  assert.equal(oneOver.remaining_input_headroom, -1);

  // Fractional schema estimate must round UP (never truncate 700.9 -> 700)
  const fractionalOver = fitConversationToBudget({
    systemPrompt: sys,
    historyTurns: [],
    activeMessages: active,
    effectiveContext: exactCtx,
    outputReserve: reserve,
    capacityVerified: true,
    ctxSource: 'model_verified',
    schemaTokensOverride: 700.9,
  });
  assert.equal(fractionalOver.schema_tokens, 701);
  assert.equal(fractionalOver.fit, false);
});

test('sheds oldest history turns while preserving active user turn and active tool round', () => {
  const history = [];
  for (let i = 1; i <= 6; i++) {
    history.push({
      user_text: `Turn ${i}: ` + 'alpha '.repeat(40),
      assistant_text: `Reply ${i}: ` + 'beta '.repeat(40),
      status: 'completed',
    });
  }
  const activeRound = [
    { role: 'user', content: 'Read probe.ini and verify.' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'tc1', function: { name: 'fs_read', arguments: { path: 'probe.ini' } } }],
    },
    { role: 'tool', tool_call_id: 'tc1', name: 'fs_read', content: 'data '.repeat(80) },
  ];

  const activeTok = activeRound.reduce((s, m) => s + estimateMessageTokens(m), 0);
  const pairTok =
    estimateMessageTokens({ role: 'user', content: history[0].user_text }) +
    estimateMessageTokens({ role: 'assistant', content: history[0].assistant_text });

  // Give enough room for schema (300) + reserve (256) + framing (16) + activeRound + exactly 2 history pairs
  const ctx = 300 + 256 + 16 + activeTok + pairTok * 2 + 5;
  const res = fitConversationToBudget({
    systemPrompt: '',
    historyTurns: history,
    activeMessages: activeRound,
    effectiveContext: ctx,
    outputReserve: 256,
    capacityVerified: true,
    schemaTokensOverride: 300,
  });

  assert.equal(res.fit, true);
  assert.equal(res.truncated, true);
  assert.equal(res.dropped_turns, 4);
  assert.equal(res.kept_turns, 2);
  // Active tool round must be completely intact at the tail
  assert.deepEqual(res.messages.slice(-3), activeRound);
  // Oldest kept turn must be Turn 5
  assert.ok(res.messages[0].content.startsWith('Turn 5:'));
});

test('long active tool round that exceeds budget fails honestly instead of silently dropping active observations', () => {
  const hugeToolRound = [
    { role: 'user', content: 'Inspect huge file' },
    { role: 'assistant', content: '', tool_calls: [{ id: 't1', function: { name: 'fs_read', arguments: {} } }] },
    { role: 'tool', tool_call_id: 't1', name: 'fs_read', content: 'x'.repeat(8000) },
  ];
  const res = fitConversationToBudget({
    systemPrompt: 'System',
    historyTurns: [{ user_text: 'old', assistant_text: 'old reply', status: 'completed' }],
    activeMessages: hugeToolRound,
    effectiveContext: 1024,
    outputReserve: 256,
    capacityVerified: true,
  });
  assert.equal(res.fit, false);
  assert.equal(res.reason, 'context_exhausted');
  assert.equal(res.dropped_turns, 1);
  // Protected active round still never silently dropped from reported messages
  assert.equal(res.messages.filter((m) => m.role === 'tool').length, 1);
});

test('resolveEffectiveContext distinguishes verified model limits from unknown capacity and avoids universal 8K cap', () => {
  const verified7b = resolveEffectiveContext({
    modelInfo: {
      context_length: 32768,
      context_length_verified: true,
      details: { parameter_size: '7.6B' },
    },
  });
  assert.equal(verified7b.capacity_verified, true);
  assert.equal(verified7b.native_context_length, 32768);
  assert.equal(verified7b.effective_context, 24576);

  const verified20b = resolveEffectiveContext({
    modelInfo: {
      context_length: 131072,
      context_length_verified: true,
      details: { parameter_size: '20.9B' },
    },
  });
  assert.equal(verified20b.capacity_verified, true);
  assert.equal(verified20b.effective_context, 12288);

  const unknown = resolveEffectiveContext({
    modelInfo: {
      context_length: null,
      context_length_verified: false,
      details: {},
    },
  });
  assert.equal(unknown.capacity_verified, false);
  assert.equal(unknown.source, 'unknown_conservative_fallback');
  assert.equal(unknown.native_context_length, null);

  assert.equal(estimateToolSchemaTokens(null), 0);
  assert.equal(estimateToolSchemaTokens([]), 0);
});

test('history shedding removes tool-enriched turns atomically without leaving orphaned tool results', () => {
  const history = [
    {
      user_text: 'Turn 1: ' + 'alpha '.repeat(40),
      assistant_text: 'Reply 1: ' + 'beta '.repeat(40),
      tool_history_messages: [
        { role: 'assistant', content: '', tool_calls: [{ id: 'tc_h1', function: { name: 'fs_read', arguments: { path: 'a.txt' } } }] },
        { role: 'tool', tool_call_id: 'tc_h1', name: 'fs_read', content: '{"ok":true}' },
      ],
    },
    {
      user_text: 'Turn 2',
      assistant_text: 'Reply 2',
      tool_history_messages: [
        { role: 'assistant', content: '', tool_calls: [{ id: 'tc_h2', function: { name: 'fs_stat', arguments: { path: 'b.txt' } } }] },
        { role: 'tool', tool_call_id: 'tc_h2', name: 'fs_stat', content: '{"ok":true}' },
      ],
    },
  ];
  const res = fitConversationToBudget({
    systemPrompt: 'Sys',
    historyTurns: history,
    activeMessages: [{ role: 'user', content: 'Turn 3' }],
    effectiveContext: 420,
    outputReserve: 128,
    capacityVerified: true,
    schemaTokensOverride: 100,
  });
  assert.equal(res.fit, true);
  assert.equal(res.dropped_turns, 1);
  assert.equal(res.kept_turns, 1);
  // Turn 1's tool_calls and tool result were both dropped atomically; Turn 2 remains complete
  assert.equal(res.messages.some((m) => m.tool_call_id === 'tc_h1'), false);
  assert.equal(res.messages.some((m) => m.tool_call_id === 'tc_h2'), true);
});
