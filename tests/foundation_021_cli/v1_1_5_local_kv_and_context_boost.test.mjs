import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  estimateMessageTokens,
  fitConversationToBudget,
  formatProviderCallBreakdown,
  resolveEffectiveContext,
} from '../../src/budget.mjs';
import {
  computeLocalKvPrefillTelemetry,
  isPascalOrOlderComputeCap,
  resolveManagedOllamaKvEnv,
} from '../../src/local/local_kv_telemetry.mjs';
import { OllamaClient } from '../../src/ollama.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const GiB = 1024 ** 3;

test('V1.1.5-KV-1: local_kv_telemetry.mjs stays <= 400 LOC and enforces Managed Ollama q8_0 KV env + Win32/Pascal sm_61 PTX JIT safety', () => {
  const helperPath = path.join(REPO_ROOT, 'src', 'local', 'local_kv_telemetry.mjs');
  const loc = fs.readFileSync(helperPath, 'utf8').split(/\r?\n/).length;
  assert.ok(loc <= 400, `Expected src/local/local_kv_telemetry.mjs <= 400 LOC, got ${loc}`);

  // 1. Apple Silicon (darwin/arm64) enables OLLAMA_KV_CACHE_TYPE='q8_0' when unset
  const macEnv = resolveManagedOllamaKvEnv({
    platform: 'darwin',
    arch: 'arm64',
    baseEnv: { PATH: '/opt/homebrew/bin:/usr/bin' },
  });
  assert.equal(macEnv.OLLAMA_KV_CACHE_TYPE, 'q8_0');
  assert.equal('OLLAMA_FLASH_ATTENTION' in macEnv, false);

  // 2. Linux (x64 & arm64) enables OLLAMA_KV_CACHE_TYPE='q8_0' on modern GPUs / unified memory
  const linuxX64Env = resolveManagedOllamaKvEnv({
    platform: 'linux',
    arch: 'x64',
    baseEnv: { HOME: '/home/dev' },
    gpuComputeCap: '8.9', // Ada RTX 4090
  });
  assert.equal(linuxX64Env.OLLAMA_KV_CACHE_TYPE, 'q8_0');

  const linuxArmEnv = resolveManagedOllamaKvEnv({
    platform: 'linux',
    arch: 'arm64',
    baseEnv: {},
    gpuComputeCap: 10.0, // Blackwell Grace
  });
  assert.equal(linuxArmEnv.OLLAMA_KV_CACHE_TYPE, 'q8_0');

  // 3. Explicit user env override is always preserved verbatim
  const userOverrideMac = resolveManagedOllamaKvEnv({
    platform: 'darwin',
    arch: 'arm64',
    baseEnv: { OLLAMA_KV_CACHE_TYPE: 'f16', OLLAMA_FLASH_ATTENTION: '0' },
  });
  assert.equal(userOverrideMac.OLLAMA_KV_CACHE_TYPE, 'f16');
  assert.equal(userOverrideMac.OLLAMA_FLASH_ATTENTION, '0');

  // 4. Windows (win32) NEVER auto-enables q8_0 or Flash Attention (even on modern GPUs), preserving explicit user env only
  const winDefault = resolveManagedOllamaKvEnv({
    platform: 'win32',
    arch: 'x64',
    baseEnv: { SystemRoot: 'C:\\Windows', OLLAMA_KV_CACHE_TYPE: '' },
    gpuComputeCap: 8.6,
  });
  assert.equal('OLLAMA_KV_CACHE_TYPE' in winDefault, false);
  assert.equal('OLLAMA_FLASH_ATTENTION' in winDefault, false);

  const winExplicit = resolveManagedOllamaKvEnv({
    platform: 'win32',
    arch: 'x64',
    baseEnv: { OLLAMA_KV_CACHE_TYPE: 'q4_0' },
  });
  assert.equal(winExplicit.OLLAMA_KV_CACHE_TYPE, 'q4_0');

  // 5. Pascal GTX 1080 (sm_61 / <= 6.1) NEVER auto-enables q8_0 or Flash Attention even on Linux!
  for (const pascalCap of [6.1, '6.1', 'sm_61', 'compute_60', 61, 'NVIDIA GeForce GTX 1080']) {
    assert.equal(isPascalOrOlderComputeCap(pascalCap), true, `Expected Pascal detection for ${pascalCap}`);
    const linuxPascal = resolveManagedOllamaKvEnv({
      platform: 'linux',
      arch: 'x64',
      baseEnv: {},
      gpuComputeCap: pascalCap,
    });
    assert.equal(
      'OLLAMA_KV_CACHE_TYPE' in linuxPascal,
      false,
      `Pascal (${pascalCap}) must never auto-enable OLLAMA_KV_CACHE_TYPE=q8_0`,
    );
    assert.equal('OLLAMA_FLASH_ATTENTION' in linuxPascal, false);
  }
  for (const modernCap of [7.5, '8.0', 'sm_86', '8.9', 9.0, 12.0, null]) {
    assert.equal(isPascalOrOlderComputeCap(modernCap), false, `Expected non-Pascal for ${modernCap}`);
  }
});

test('V1.1.5-KV-2: computeLocalKvPrefillTelemetry distinguishes warm KV-prefix hits from cold loads and tokenizer jitter', () => {
  // 1. Warm turn (`loadDurationNs < 500_000_000`) where 4,000-token prefix was reused and only 200-token tail prefilled
  const warmHit = computeLocalKvPrefillTelemetry({
    promptEvalCount: 200,
    promptEvalDurationNs: 250_000_000, // 0.25s -> 800 tok/s
    evalCount: 90,
    evalDurationNs: 1_500_000_000, // 1.5s -> 60 tok/s
    estimatedPromptTokens: 4_200,
    loadDurationNs: 18_000_000, // 18ms warm slot
  });
  assert.equal(warmHit.warm_slot, true);
  assert.equal(warmHit.prefill_tok_per_s, 800);
  assert.equal(warmHit.decode_tok_per_s, 60);
  assert.equal(warmHit.estimated_prefix_reused_tokens, 4_000);
  assert.equal(warmHit.estimated_local_kv_hit_pct, 95.24);

  // 2. Cold model weight load (`loadDurationNs >= 500_000_000`) -> 0 KV reuse claimed even if estimator > promptEvalCount
  const coldLoad = computeLocalKvPrefillTelemetry({
    promptEvalCount: 300,
    promptEvalDurationNs: 600_000_000,
    evalCount: 40,
    evalDurationNs: 1_000_000_000,
    estimatedPromptTokens: 900,
    loadDurationNs: 2_100_000_000, // 2.1s cold weight load
  });
  assert.equal(coldLoad.warm_slot, false);
  assert.equal(coldLoad.estimated_prefix_reused_tokens, 0);
  assert.equal(coldLoad.estimated_local_kv_hit_pct, 0);
  assert.equal(coldLoad.prefill_tok_per_s, 500);
  assert.equal(coldLoad.decode_tok_per_s, 40);

  // 3. Warm turn within <= 64-token BPE estimation jitter -> 0 false-positive KV reuse
  const withinTolerance = computeLocalKvPrefillTelemetry({
    promptEvalCount: 500,
    promptEvalDurationNs: 500_000_000,
    evalCount: 25,
    evalDurationNs: 500_000_000,
    estimatedPromptTokens: 564, // exact +64 boundary -> must NOT trigger (> promptEvalCount + 64 required)
    loadDurationNs: 10_000_000,
  });
  assert.equal(withinTolerance.estimated_prefix_reused_tokens, 0);
  assert.equal(withinTolerance.estimated_local_kv_hit_pct, 0);

  // 4. Empty / aborted turn safety (no NaN or Infinity)
  const empty = computeLocalKvPrefillTelemetry({});
  assert.equal(empty.prefill_tok_per_s, null);
  assert.equal(empty.decode_tok_per_s, null);
  assert.equal(empty.estimated_prefix_reused_tokens, 0);
  assert.equal(empty.estimated_local_kv_hit_pct, 0);
});

test('V1.1.5-KV-3: OllamaClient wires managed daemon KV env, preserves Win32 f16 commit safety, and attaches local_kv_telemetry over real HTTP NDJSON streaming', async () => {
  // 1. Managed daemon spawn env wiring on Apple Silicon vs Windows GTX 1080
  const spawnedCalls = [];
  const macClient = new OllamaClient('http://127.0.0.1:11434', {
    goblinManagedOllama: false,
    platform: 'darwin',
    arch: 'arm64',
    baseEnv: { PATH: '/usr/bin' },
  });
  const macSpawn = macClient.spawnManagedDaemon({
    binaryPath: '/opt/homebrew/bin/ollama',
    systemRamBytes: 24 * GiB,
    spawnFn: (cmd, args, opts) => {
      spawnedCalls.push({ cmd, args, opts });
      return { on() {}, unref() {} };
    },
  });
  assert.equal(macSpawn.started, true);
  assert.equal(macClient._goblinManagedOllama, true);
  assert.equal(macClient.hasManagedQ8KvCache(), true);
  assert.equal(spawnedCalls[0].opts.env.OLLAMA_KV_CACHE_TYPE, 'q8_0');
  assert.equal(spawnedCalls[0].opts.env.OLLAMA_KEEP_ALIVE, '15m');

  const winPascalClient = new OllamaClient('http://127.0.0.1:11434', {
    goblinManagedOllama: true,
    platform: 'win32',
    arch: 'x64',
    baseEnv: { SystemRoot: 'C:\\Windows' },
    gpuComputeCap: 'sm_61',
  });
  const winDry = winPascalClient.spawnManagedDaemon({
    binaryPath: 'C:\\Ollama\\ollama.exe',
    systemRamBytes: 8 * GiB,
    dryRun: true,
  });
  assert.equal(winPascalClient.hasManagedQ8KvCache(), false, 'Win32 sm_61 must NOT assume q8_0 KV cache');
  assert.equal('OLLAMA_KV_CACHE_TYPE' in winDry.env, false);
  assert.equal('OLLAMA_FLASH_ATTENTION' in winDry.env, false);
  assert.equal(winDry.env.OLLAMA_KEEP_ALIVE, '2m');

  // 2. Real HTTP NDJSON streaming server: Turn 1 cold load vs Turn 2 warm slot KV prefix hit
  let chatCallCount = 0;
  const seenChatBodies = [];
  const srv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: [
            {
              name: 'qwen3.5:9b',
              size: 7_100_000_000,
              details: { parameter_size: '9.0B', quantization_level: 'Q4_K_M', family: 'qwen35' },
            },
          ],
        }),
      );
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          capabilities: ['completion', 'tools', 'thinking'],
          details: { parameter_size: '9.0B', quantization_level: 'Q4_K_M', family: 'qwen35' },
          model_info: { 'qwen35.context_length': 262144 },
        }),
      );
    }
    if (req.url === '/api/chat') {
      chatCallCount += 1;
      const body = JSON.parse(raw || '{}');
      seenChatBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ model: 'qwen3.5:9b', message: { role: 'assistant', content: 'Ready.' }, done: false })}\n`);
      const isWarm = chatCallCount >= 2;
      res.end(
        `${JSON.stringify({
          model: 'qwen3.5:9b',
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          load_duration: isWarm ? 14_000_000 : 1_900_000_000,
          prompt_eval_count: isWarm ? 48 : 1_380,
          prompt_eval_duration: isWarm ? 60_000_000 : 1_380_000_000,
          eval_count: 32,
          eval_duration: 640_000_000,
          total_duration: isWarm ? 720_000_000 : 3_950_000_000,
        })}\n`,
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const liveMacClient = new OllamaClient(baseUrl, {
      goblinManagedOllama: true,
      platform: 'darwin',
      arch: 'arm64',
      baseEnv: {},
    });
    const listed = await liveMacClient.listModels();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].kv_cache_type, 'q8_0');

    const sharedSystem = {
      role: 'system',
      content: 'You are VOOL Goblin running locally on Apple Silicon. '.repeat(85),
    };
    assert.ok(estimateMessageTokens(sharedSystem) > 1_200);

    // Turn 1: Cold slot load (load_duration = 1.9s >= 0.5s) -> warm_slot=false, 0 reused tokens
    const turn1 = await liveMacClient.streamChat({
      model: 'qwen3.5:9b',
      messages: [sharedSystem, { role: 'user', content: 'Summarize module architecture.' }],
      options: { num_ctx: 49152 },
    });
    assert.equal(turn1.contentText, 'Ready.');
    assert.equal(turn1.usage.prompt_eval_count, 1_380);
    assert.equal(turn1.usage.eval_count, 32);
    assert.equal(turn1.local_kv_telemetry.warm_slot, false);
    assert.equal(turn1.local_kv_telemetry.estimated_prefix_reused_tokens, 0);
    assert.equal(turn1.local_kv_telemetry.prefill_tok_per_s, 1000);
    assert.equal(turn1.local_kv_telemetry.decode_tok_per_s, 50);
    assert.deepEqual(turn1.usage.local_kv_telemetry, turn1.local_kv_telemetry);

    // Turn 2: Warm slot follow-up -> Ollama only prefills 48 new tail tokens while reusing ~1,350+ prefix KV tokens!
    const turn2 = await liveMacClient.streamChat({
      model: 'qwen3.5:9b',
      messages: [
        sharedSystem,
        { role: 'user', content: 'Summarize module architecture.' },
        { role: 'assistant', content: 'Ready.' },
        { role: 'user', content: 'Now check the KV slot reuse metrics.' },
      ],
      options: { num_ctx: 49152 },
    });
    assert.equal(seenChatBodies[1].options?.estimatedPromptTokens, undefined, 'Internal option must never leak onto wire');
    assert.equal(turn2.usage.prompt_eval_count, 48);
    assert.equal(turn2.local_kv_telemetry.warm_slot, true);
    assert.ok(
      turn2.local_kv_telemetry.estimated_prefix_reused_tokens > 1_200,
      `Expected >1200 reused prefix tokens, got ${turn2.local_kv_telemetry.estimated_prefix_reused_tokens}`,
    );
    assert.ok(
      turn2.local_kv_telemetry.estimated_local_kv_hit_pct > 90,
      `Expected >90% KV cache hit pct, got ${turn2.local_kv_telemetry.estimated_local_kv_hit_pct}`,
    );
    assert.equal(turn2.local_kv_telemetry.prefill_tok_per_s, 800);
    assert.equal(turn2.local_kv_telemetry.decode_tok_per_s, 50);

    // formatProviderCallBreakdown surfaces local_kv_telemetry for ollama calls and null for cloud calls
    const breakdown = formatProviderCallBreakdown([
      {
        call_index: 1,
        role: 'initial',
        provider: 'ollama',
        prompt_tokens_est: 1_500,
        prompt_eval_count: 50,
        eval_count: 40,
        load_duration_ns: 12_000_000,
        prompt_eval_duration_ns: 50_000_000,
        eval_duration_ns: 800_000_000,
        total_duration_ns: 870_000_000,
      },
      {
        call_index: 2,
        role: 'continuation',
        provider: 'openrouter',
        prompt_tokens_est: 1_500,
        prompt_eval_count: 1_500,
        eval_count: 60,
      },
    ]);
    assert.equal(breakdown[0].local_kv_telemetry.estimated_prefix_reused_tokens, 1_450);
    assert.equal(breakdown[0].local_kv_telemetry.estimated_local_kv_hit_pct, 96.67);
    assert.equal(breakdown[1].local_kv_telemetry, null);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('V1.1.5-CTX-4: Cloud >=200K models unlock >=200,000 effective context (eliminating premature 131K synthesis) and 24 GB Apple Silicon unlocks 48K (49,152) local context safely', () => {
  // 1. Cloud >=200K verified models unlock >= 200,000 (no premature 131,072 clamp -> prevents LOG-02 context_headroom_final_synthesis!)
  const claude200k = resolveEffectiveContext({
    provider: 'openrouter',
    modelName: 'anthropic/claude-sonnet-4.6',
    toolsEnabled: true,
    modelInfo: {
      provider: 'openrouter',
      name: 'anthropic/claude-sonnet-4.6',
      context_length: 200_000,
      context_length_verified: true,
    },
  });
  assert.equal(claude200k.effective_context, 200_000);
  assert.equal(claude200k.source, 'model_verified');

  const gemini1m = resolveEffectiveContext({
    provider: 'openrouter',
    modelName: 'google/gemini-2.5-pro',
    toolsEnabled: true,
    modelInfo: {
      provider: 'openrouter',
      name: 'google/gemini-2.5-pro',
      context_length: 1_000_000,
      context_length_verified: true,
    },
  });
  assert.equal(gemini1m.effective_context, 262_144);
  assert.equal(gemini1m.source, 'cloud_practical_cap');

  // Prove a ~155K-token active multi-tool turn FITS inside 200,000 effective_context (whereas old 131,072 forced synthesis)
  const bigToolPayload = 'x'.repeat(150_000 * 3.2);
  const fitAt200k = fitConversationToBudget({
    systemPrompt: 'System instructions',
    historyTurns: [],
    activeMessages: [
      { role: 'user', content: 'Audit all repository modules.' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'fs_read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'tc1', name: 'fs_read', content: bigToolPayload },
    ],
    effectiveContext: claude200k.effective_context,
    outputReserve: 16_384,
    capacityVerified: true,
  });
  const failAt131k = fitConversationToBudget({
    systemPrompt: 'System instructions',
    historyTurns: [],
    activeMessages: [
      { role: 'user', content: 'Audit all repository modules.' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'fs_read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'tc1', name: 'fs_read', content: bigToolPayload },
    ],
    effectiveContext: 131_072,
    outputReserve: 16_384,
    capacityVerified: true,
  });
  assert.equal(fitAt200k.fit, true, '150K tool round must fit cleanly in 200K cloud context');
  assert.equal(failAt131k.fit, false, 'Old 131K cap would have prematurely exhausted headroom');

  // 2. Local 24 GB M4 Mac with 7.1 GB qwen3.5:9b (~27.6% < 45% memory pressure, 262K native ctx) unlocks 49,152 (48K)!
  const qwen9bM4 = {
    provider: 'ollama',
    name: 'qwen3.5:9b',
    size_bytes: 7_100_000_000,
    context_length: 262_144,
    context_length_verified: true,
    goblin_managed_ollama: true,
    kv_cache_type: 'q8_0',
    usable_vram_bytes: Math.round(15.5 * GiB), // Real 24 GB M4 Mac Metal wired limit
    details: { parameter_size: '9.0B' },
  };
  const m4MacCtx = resolveEffectiveContext({
    modelInfo: qwen9bM4,
    provider: 'ollama',
    toolsEnabled: true,
    platform: 'darwin',
    localMemoryBytes: 24 * GiB,
    systemRamBytes: 24 * GiB,
  });
  assert.equal(m4MacCtx.effective_context, 49_152);
  assert.equal(m4MacCtx.source, 'model_practical_cap');

  // Linux 24 GiB host with q8_0 also unlocks 49,152
  const linux24gCtx = resolveEffectiveContext({
    modelInfo: { ...qwen9bM4, usable_vram_bytes: undefined },
    provider: 'ollama',
    platform: 'linux',
    localMemoryBytes: 24 * GiB,
    kvCacheType: 'q8_0',
  });
  assert.equal(linux24gCtx.effective_context, 49_152);

  // 3. Safety guards preserved 100%:
  // - 16 GB Apple Silicon stays 24,576
  const mac16gCtx = resolveEffectiveContext({
    modelInfo: { ...qwen9bM4, usable_vram_bytes: undefined },
    provider: 'ollama',
    platform: 'darwin',
    localMemoryBytes: 16 * GiB,
    systemRamBytes: 16 * GiB,
  });
  assert.equal(mac16gCtx.effective_context, 24_576);

  // - Windows 24 GiB host WITHOUT q8_0 does NOT unlock 49,152 (stays 32,768)
  const win24gNoQ8 = resolveEffectiveContext({
    modelInfo: { ...qwen9bM4, kv_cache_type: null, goblin_managed_ollama: false, usable_vram_bytes: undefined },
    provider: 'ollama',
    platform: 'win32',
    localMemoryBytes: 24 * GiB,
    systemRamBytes: 24 * GiB,
  });
  assert.equal(win24gNoQ8.effective_context, 32_768);

  // - Windows 8 GB host + 8 GB GTX 1080 clamps qwen3.5:9b to 8,192
  const win8g9b = resolveEffectiveContext({
    modelInfo: { ...qwen9bM4, kv_cache_type: null, goblin_managed_ollama: false, usable_vram_bytes: undefined },
    provider: 'ollama',
    platform: 'win32',
    localMemoryBytes: 8_536_457_216,
    systemRamBytes: 8_536_457_216,
  });
  assert.equal(win8g9b.effective_context, 8_192);
  assert.equal(win8g9b.source, 'vram_safe_cap');

  // - Heavy 27B model (16.52 GiB / 24 GiB = 68.8% >= 45% memory pressure) on 24 GiB stays 32,768
  const heavy27b = resolveEffectiveContext({
    modelInfo: {
      provider: 'ollama',
      name: 'qwen3.8:27b',
      size_bytes: Math.round(16.52 * GiB),
      context_length: 131_072,
      context_length_verified: true,
      details: { parameter_size: '27B' },
    },
    provider: 'ollama',
    platform: 'darwin',
    localMemoryBytes: 24 * GiB,
  });
  assert.equal(heavy27b.effective_context, 32_768);

  // - Runtime OOM stepdown cap (8,192) always wins over 48K unlock
  const steppedDownM4 = resolveEffectiveContext({
    modelInfo: qwen9bM4,
    provider: 'ollama',
    platform: 'darwin',
    localMemoryBytes: 24 * GiB,
    runtimeSafeCtxCap: 8_192,
  });
  assert.equal(steppedDownM4.effective_context, 8_192);
  assert.equal(steppedDownM4.source, 'vram_safe_cap');
});
