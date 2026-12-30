import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  computeHardwareEnvelope,
  getCachedLocalMemoryBudgetBytes,
  probeWindowsRegistryDiscreteGpus,
} from '../../src/local/compute_envelope.mjs';
import { resolveLocalGear } from '../../src/local/gear_catalog.mjs';
import {
  evaluatePostTurnVramSpill,
  extractGgufKvGeometry,
  resolveZeroSpillLocalNumCtx,
} from '../../src/local/kv_slot_budget.mjs';
import { buildHardwareSetupAdvice } from '../../src/hardware_advisor.mjs';
import { resolveEffectiveContext } from '../../src/budget.mjs';
import { createGoblinServer } from '../../src/server.mjs';
import { SecretStore } from '../../src/secrets.mjs';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function closeSrv(srv) {
  return new Promise((resolve) => srv.close(() => resolve()));
}

test('F020-V3-LOCAL-1: Win32 DEVICEMAP\\VIDEO ghost-GPU filter + 64-bit REG_BINARY/REG_QWORD qwMemorySize + asymmetric Win32 rig commit cap', () => {
  const queriedKeys = [];
  const regCalls = (args) => {
    const key = args[1] || '';
    queriedKeys.push(key);
    if (key === 'HKLM\\HARDWARE\\DEVICEMAP\\VIDEO') {
      return [
        'HKEY_LOCAL_MACHINE\\HARDWARE\\DEVICEMAP\\VIDEO',
        '    \\Device\\Video0    REG_SZ    \\Registry\\Machine\\System\\CurrentControlSet\\Control\\Video\\{AAA}\\0000',
        '    \\Device\\Video1    REG_SZ    \\Registry\\Machine\\System\\CurrentControlSet\\Control\\Video\\{BBB}\\0001',
      ].join('\r\n');
    }
    if (key.endsWith('\\{AAA}\\0000')) {
      // 24 GiB = 0x0000000600000000 -> little-endian 8-byte REG_BINARY: 0000000006000000
      return [
        key,
        '    DriverDesc    REG_SZ    AMD Radeon RX 7900 XTX',
        '    MatchingDeviceId    REG_SZ    PCI\\VEN_1002&DEV_744C',
        '    HardwareInformation.qwMemorySize    REG_BINARY    0000000006000000',
      ].join('\r\n');
    }
    if (key.endsWith('\\{BBB}\\0001')) {
      return [
        key,
        '    DriverDesc    REG_SZ    Intel(R) UHD Graphics 770',
        '    MatchingDeviceId    REG_SZ    PCI\\VEN_8086&DEV_4680',
        '    HardwareInformation.qwMemorySize    REG_QWORD    0x80000000',
      ].join('\r\n');
    }
    if (key.endsWith('\\0005')) {
      throw new Error('Historical unplugged Ghost GPU subkey 0005 must NEVER be queried!');
    }
    return '';
  };

  const rxProbe = probeWindowsRegistryDiscreteGpus({ platform: 'win32', regQueryFn: regCalls });
  assert.equal(rxProbe.vramBytes, 24 * GiB, '8-byte LE REG_BINARY qwMemorySize must decode full 24 GiB without uint32 4 GiB wrap');
  assert.equal(rxProbe.backend, 'directml_or_vulkan');
  assert.equal(rxProbe.gpuName, 'AMD Radeon RX 7900 XTX');
  assert.equal(queriedKeys.some((k) => k.endsWith('0005')), false);

  // REG_QWORD 16 GiB Intel Arc A770
  const arcProbe = probeWindowsRegistryDiscreteGpus({
    platform: 'win32',
    regQueryFn: (args) =>
      args[1] === 'HKLM\\HARDWARE\\DEVICEMAP\\VIDEO'
        ? '    \\Device\\Video0    REG_SZ    \\Registry\\Machine\\System\\CurrentControlSet\\Control\\Video\\{ARC}\\0000'
        : [
            '    DriverDesc    REG_SZ    Intel(R) Arc(TM) A770 Graphics',
            '    MatchingDeviceId    REG_SZ    PCI\\VEN_8086&DEV_56A0',
            '    HardwareInformation.qwMemorySize    REG_QWORD    0x400000000',
          ].join('\r\n'),
  });
  assert.equal(arcProbe.vramBytes, 16 * GiB);

  // asymmetric Win32 rig: 8 GB System RAM + 8 GB GTX 1080 -> raw budget stays 8_536_457_216 (V1.0-18 lock),
  // while computeHardwareEnvelope caps usableAcceleratorBytes at 0.62 * 8 GiB = 4.96 GiB -> Low Gear -> qwen3.5:4b!
  const rawGtx1080 = getCachedLocalMemoryBudgetBytes({
    forceRefresh: true,
    platform: 'win32',
    totalRamBytes: 8_536_457_216,
    nvidiaSmiOutput: 'NVIDIA GeForce GTX 1080, 8192, 7500\n',
  });
  assert.equal(rawGtx1080, 8_536_457_216);

  const voolWinAdvice = buildHardwareSetupAdvice({
    platform: 'win32',
    arch: 'x64',
    totalMemBytes: 8 * GiB,
    cpuModel: 'Intel Core i7-6700K',
    nvidiaSmiOutput: 'NVIDIA GeForce GTX 1080, 8192, 7500, 6.1\n',
  });
  assert.equal(voolWinAdvice.hardware.asymmetric_host_ram_tight, true);
  assert.ok(voolWinAdvice.hardware.usable_accelerator_bytes <= 5.0 * GiB);
  assert.equal(voolWinAdvice.gear.gear_id, 'low');
  assert.equal(voolWinAdvice.gear.champion.tag, 'qwen3.5:4b');

  // 4 GB GTX 1650 (< 3.6 GiB usable) auto-steps Low Gear champion down to qwen3.5:2b
  const gtx1650Advice = buildHardwareSetupAdvice({
    platform: 'win32',
    arch: 'x64',
    totalMemBytes: 16 * GiB,
    nvidiaSmiOutput: 'NVIDIA GeForce GTX 1650, 4096, 3500, 7.5\n',
  });
  assert.equal(gtx1650Advice.gear.gear_id, 'low');
  assert.equal(gtx1650Advice.gear.champion.tag, 'qwen3.5:2b');
});

test('F020-V3-LOCAL-2: Apple Silicon Unified Metal / Bandwidth Gears + Linux Strix Halo Strict GTT Gate vs DDR4 Laptop', () => {
  const mac8 = buildHardwareSetupAdvice({ platform: 'darwin', arch: 'arm64', totalMemBytes: 8 * GiB, cpuModel: 'Apple M2' });
  assert.equal(mac8.gear.gear_id, 'low');
  assert.equal(mac8.gear.champion.tag, 'qwen3.5:4b');
  assert.equal(mac8.pull_choices[0].alternate_tag, 'gemma4:e2b', 'Legacy V1.0-10 top-level pull_choices field preserved');
  assert.notEqual(mac8.gear.advanced_alternative?.tag, 'gemma4:e2b', 'Gear UI never offers 7.48 GB gemma4:e2b swap trap on 8 GB Mac');

  const mac16 = buildHardwareSetupAdvice({ platform: 'darwin', arch: 'arm64', totalMemBytes: 16 * GiB, cpuModel: 'Apple M3' });
  assert.equal(mac16.gear.gear_id, 'average');
  assert.equal(mac16.gear.champion.tag, 'qwen3.5:9b');

  // 32 GB Base M4 (120 GB/s entry_gpu bandwidth) stays Average Gear for snappy tok/s, while 32 GB M3 Max unlocks Big Gear!
  const mac32Base = buildHardwareSetupAdvice({ platform: 'darwin', arch: 'arm64', totalMemBytes: 32 * GiB, cpuModel: 'Apple M4' });
  assert.equal(mac32Base.gear.gear_id, 'average');
  const mac32Max = buildHardwareSetupAdvice({ platform: 'darwin', arch: 'arm64', totalMemBytes: 32 * GiB, cpuModel: 'Apple M3 Max' });
  assert.equal(mac32Max.gear.gear_id, 'big');
  assert.equal(mac32Max.gear.champion.tag, 'qwen3.8:27b');
  assert.equal(mac32Max.gear.champion.safe_num_ctx, 32768);
  assert.equal(mac32Max.gear.advanced_alternative.tag, 'gemma4:26b');

  const mac64Max = buildHardwareSetupAdvice({ platform: 'darwin', arch: 'arm64', totalMemBytes: 64 * GiB, cpuModel: 'Apple M4 Max' });
  assert.equal(mac64Max.gear.gear_id, 'big');
  assert.equal(mac64Max.gear.advanced_alternative.tag, 'qwen4:35b-a3b');

  // Linux: $400 16 GB Ryzen 5500U DDR4 laptop w/ 512 MiB carveout + 8 GiB GTT MUST stay cpu_or_igpu -> low Gear!
  const tmpDrm = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-drm-v3-'));
  try {
    const laptopDev = path.join(tmpDrm, 'laptop', 'card0', 'device');
    fs.mkdirSync(laptopDev, { recursive: true });
    fs.writeFileSync(path.join(laptopDev, 'mem_info_vram_total'), String(512 * MiB));
    fs.writeFileSync(path.join(laptopDev, 'mem_info_gtt_total'), String(8 * GiB));
    const laptopEnv = computeHardwareEnvelope({
      platform: 'linux',
      arch: 'x64',
      totalMemBytes: 16 * GiB,
      cpuModel: 'AMD Ryzen 5 5500U with Radeon Graphics',
      sysfsDrmDir: path.join(tmpDrm, 'laptop'),
    });
    assert.equal(laptopEnv.isCpuOnly, true);
    assert.equal(resolveLocalGear(laptopEnv).gear_id, 'low');

    // 64 GB Ryzen AI Max+ 395 (Strix Halo) w/ 48 GiB GTT unlocks rocm_unified_gtt -> Big Gear!
    const strixDev = path.join(tmpDrm, 'strix', 'card0', 'device');
    fs.mkdirSync(strixDev, { recursive: true });
    fs.writeFileSync(path.join(strixDev, 'product_name'), 'AMD Ryzen AI Max+ 395 w/ Radeon 8060S');
    fs.writeFileSync(path.join(strixDev, 'mem_info_vram_total'), String(1 * GiB));
    fs.writeFileSync(path.join(strixDev, 'mem_info_gtt_total'), String(48 * GiB));
    const strixEnv = computeHardwareEnvelope({
      platform: 'linux',
      arch: 'x64',
      totalMemBytes: 64 * GiB,
      cpuModel: 'AMD Ryzen AI Max+ 395 w/ Radeon 8060S',
      sysfsDrmDir: path.join(tmpDrm, 'strix'),
    });
    assert.equal(strixEnv.acceleratorBackend, 'rocm_unified_gtt');
    assert.equal(resolveLocalGear(strixEnv).gear_id, 'big');

    // linux-arm64 Unified CUDA (DGX Spark / Jetson Thor) [N/A] nvidia-smi output
    const dgxEnv = computeHardwareEnvelope({
      platform: 'linux',
      arch: 'arm64',
      totalMemBytes: 128 * GiB,
      cpuModel: 'NVIDIA Grace ARM64',
      nvidiaSmiOutput: 'NVIDIA GB10 Grace Blackwell, [N/A], [N/A], 10.0\n',
    });
    assert.equal(dgxEnv.acceleratorBackend, 'cuda_unified');
    assert.equal(resolveLocalGear(dgxEnv).gear_id, 'big');
  } finally {
    fs.rmSync(tmpDrm, { recursive: true, force: true });
  }
});

test('F020-V3-LOCAL-3: Big-Gear 32K num_ctx unlock, Managed q8_0 vs External f16 GGUF KV sizing, and 0-reload-loop /api/ps spill guard', () => {
  // Without localMemoryBytes, >12B stays at legacy 12288 (budget.test.mjs lock)
  const legacy27b = resolveEffectiveContext({
    modelInfo: {
      name: 'qwen3.8:27b',
      context_length: 131072,
      context_length_verified: true,
      details: { parameter_size: '27B' },
      size_bytes: Math.round(16.52 * GiB),
    },
    provider: 'ollama',
  });
  assert.equal(legacy27b.effective_context, 12288);

  // With 24 GiB GPU budget, qwen3.8:27b unlocks 32,768 context!
  const big27b = resolveEffectiveContext({
    modelInfo: {
      name: 'qwen3.8:27b',
      context_length: 131072,
      context_length_verified: true,
      details: { parameter_size: '27B' },
      size_bytes: Math.round(16.52 * GiB),
    },
    provider: 'ollama',
    localMemoryBytes: 24 * GiB,
  });
  assert.equal(big27b.effective_context, 32768);

  // Exact GGUF KV geometry: external f16 Ollama requires ~1.88x more KV bytes than Goblin-managed q8_0 Ollama!
  const denseGeom = extractGgufKvGeometry({
    model_info: {
      'llama.block_count': 48,
      'llama.attention.head_count_kv': 8,
      'llama.attention.key_length': 128,
      'llama.attention.value_length': 128,
    },
  });
  assert.ok(denseGeom);
  const tightModelBytes = Math.round(18.9 * GiB);
  const managedCtx = resolveZeroSpillLocalNumCtx({
    nativeCtx: 65536,
    paramsB: 27,
    modelBytes: tightModelBytes,
    memBudget: 24 * GiB,
    usableVramBytes: Math.round(21.2 * GiB),
    kvGeometry: denseGeom,
    goblinManagedOllama: true,
  });
  const externalF16Ctx = resolveZeroSpillLocalNumCtx({
    nativeCtx: 65536,
    paramsB: 27,
    modelBytes: tightModelBytes,
    memBudget: 24 * GiB,
    usableVramBytes: Math.round(21.2 * GiB),
    kvGeometry: denseGeom,
    goblinManagedOllama: false,
  });
  assert.ok(managedCtx.effective >= externalF16Ctx.effective, `Managed q8_0 (${managedCtx.effective}) must fit >= external f16 (${externalF16Ctx.effective})`);

  // Zero-reload-loop /api/ps guard: if weights alone exceed usable VRAM, stepdownTo MUST be null!
  const unfixable = evaluatePostTurnVramSpill({
    psEntry: { size: 17 * GiB, size_vram: 7 * GiB },
    modelWeightBytes: 16.5 * GiB,
    usableVramBytes: 8 * GiB,
    currentNumCtx: 16384,
    alreadySteppedDown: false,
    toolsEnabled: true,
  });
  assert.equal(unfixable.spilled, true);
  assert.equal(unfixable.stepdownTo, null);
  assert.equal(unfixable.reason, 'weights_exceed_vram');

  // Fixable KV-only spill steps down once (16384 -> 8192) and never loops on 2nd check
  const fixable1 = evaluatePostTurnVramSpill({
    psEntry: { size: Math.round(7.4 * GiB), size_vram: Math.round(6.6 * GiB) },
    modelWeightBytes: Math.round(6.1 * GiB),
    usableVramBytes: Math.round(7.2 * GiB),
    currentNumCtx: 16384,
    alreadySteppedDown: false,
    toolsEnabled: true,
  });
  assert.equal(fixable1.spilled, true);
  assert.equal(fixable1.stepdownTo, 12288);
  const fixable2 = evaluatePostTurnVramSpill({
    psEntry: { size: Math.round(7.0 * GiB), size_vram: Math.round(6.6 * GiB) },
    modelWeightBytes: Math.round(6.1 * GiB),
    usableVramBytes: Math.round(7.2 * GiB),
    currentNumCtx: 8192,
    alreadySteppedDown: true,
    toolsEnabled: true,
  });
  assert.equal(fixable2.stepdownTo, null);
  assert.equal(fixable2.reason, 'already_stepped_down');
});

test('F020-V3-LOCAL-4: Quiet cold-boot discovery, anti-dev-server validator, local_openai compat & exact-num_ctx post-pull warm-up', async () => {
  let fakeDevServerHits = 0;
  const fakeViteDevServer = http.createServer((req, res) => {
    fakeDevServerHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body>Vite Dev Server</body></html>');
  });
  await new Promise((r) => fakeViteDevServer.listen(0, '127.0.0.1', r));
  const vitePort = fakeViteDevServer.address().port;

  const localOpenAiBodies = [];
  let rejectedUnknownFieldOnce = false;
  const mockLlamaSrv = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen3.5-9b-mlx', context_length: 16384 }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      localOpenAiBodies.push(body);
      if (body.chat_template_kwargs && !rejectedUnknownFieldOnce) {
        rejectedUnknownFieldOnce = true;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Extra inputs are not permitted: chat_template_kwargs' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ model: 'qwen3.5-9b-mlx', choices: [{ delta: { content: 'Fast MLX reply.' }, finish_reason: 'stop' }], timings: { prompt_n: 24, cache_n: 96, predicted_n: 8 } })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockLlamaSrv.listen(0, '127.0.0.1', r));
  const llamaPort = mockLlamaSrv.address().port;

  const warmCalls = [];
  const mockOllama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size: Math.round(6.1 * GiB), details: { parameter_size: '9B' } }] }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ capabilities: ['completion', 'tools', 'thinking'], model_info: { 'qwen35.context_length': 32768 } }));
      return;
    }
    if (req.url === '/api/pull') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(`${JSON.stringify({ status: 'success', completed: 100, total: 100 })}\n`);
      return;
    }
    if (req.url === '/api/chat') {
      let raw = '';
      for await (const c of req) raw += c;
      warmCalls.push(JSON.parse(raw));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ done: true, message: { role: 'assistant', content: '' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
  const ollamaPort = mockOllama.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v3-local4-'));
  const app = createGoblinServer({
    port: 0,
    host: '127.0.0.1',
    ollamaUrl: `http://127.0.0.1:${ollamaPort}`,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws'),
    secretStore: new SecretStore({ mode: 'memory' }),
  });
  const { url } = await app.start();
  try {
    // 1. HTML Vite server on configured port is rejected cleanly as non-OpenAI (never hijacks models!)
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ local_openai_base_url: `http://127.0.0.1:${vitePort}/v1` }),
    });
    const quietScan = await fetch(`${url}/api/setup/scan-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ include_downloads: false, auto_connect: false }),
    }).then((r) => r.json());
    assert.equal(quietScan.engines.lmstudio.reachable, false, 'HTML Vite dev server must never validate as an OpenAI LLM server');

    // 2. Point local_openai at mockLlamaSrv: think_mode='off' sends chat_template_kwargs, learns 400 strip without burning retry budget, and parses llama-server timings!
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ local_openai_base_url: `http://127.0.0.1:${llamaPort}/v1`, think_mode: 'off' }),
    });
    app.localOpenAi.setBaseUrl(`http://127.0.0.1:${llamaPort}/v1`);
    const loChat = await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'local_openai', selected_model: 'qwen3.5-9b-mlx', tools_enabled: false }),
    }).then((r) => r.json());
    await fetch(`${url}/api/chats/${loChat.chat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Say hi.' }),
    }).then((r) => r.text());
    assert.equal(localOpenAiBodies.length, 2);
    assert.equal(localOpenAiBodies[0].reasoning, undefined, 'OpenRouter reasoning field must never be sent to local_openai');
    assert.deepEqual(localOpenAiBodies[0].chat_template_kwargs, { enable_thinking: false });
    assert.equal(localOpenAiBodies[1].chat_template_kwargs, undefined, '400 rejection auto-strips unknown field and retries cleanly');
    const loDetails = await fetch(`${url}/api/chats/${loChat.chat.id}`).then((r) => r.json());
    assert.equal(loDetails.turns[0].status, 'completed');
    assert.equal(loDetails.turns[0].metrics.prompt_eval_count, 120);
    assert.equal(loDetails.turns[0].metrics.prompt_eval_cached_count, 96);

    // 3. POST /api/ollama/pull warms GPU VRAM slot immediately using Turn 1's exact resolved num_ctx!
    const pullText = await fetch(`${url}/api/ollama/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3.5:9b', confirm_oversized: true }),
    }).then((r) => r.text());
    assert.match(pullText, /event: done/);
    assert.equal(warmCalls.length, 1, 'Post-pull must warm GPU VRAM slot once');
    assert.deepEqual(warmCalls[0].messages, []);
    const expectedTurn1Ctx = resolveEffectiveContext({
      modelInfo: await app.runtime.findModelInfo('qwen3.5:9b', 'ollama'),
      provider: 'ollama',
    }).effective_context;
    assert.equal(warmCalls[0].options?.num_ctx, expectedTurn1Ctx, 'Post-pull warm-up num_ctx must match Turn 1 num_ctx 100%');
  } finally {
    await app.stop();
    await closeSrv(mockOllama);
    await closeSrv(mockLlamaSrv);
    await closeSrv(fakeViteDevServer);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
