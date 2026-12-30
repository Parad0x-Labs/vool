/**
 * VOOL Goblin — Zero-Spill Local `num_ctx` KV-Slot Budgeter, Zero-Reload-Loop `/api/ps` Guard & Async Win32 Commit Probe
 *
 * Capabilities (`<= 400` LOC):
 *   1. Unlocks `32,768` `num_ctx` on Big Gear (`>= 22 GiB` memory budget / `>= 19.5 GiB` usable VRAM) while keeping
 *      locked unit tests (`localMemoryBytes === undefined -> 12,288` for `>12B` & `V1.0-18` `8 GB` GPU `8,192`) green.
 *   2. Exact GGUF KV sizing from `/api/show` `model_info` (`q8_0` `1.0625 B` ONLY when `goblinManagedOllama === true`,
 *      `f16` `2.0 B` on external user-managed Ollama).
 *   3. Zero-reload-loop `/api/ps` VRAM spill detector (`evaluatePostTurnVramSpill`): skips stepdown when
 *      `(modelWeightBytes + 384 MiB) >= usableVramBytes` (`weights_exceed_vram`), else steps down at most once.
 *   4. Async 15s-cached Windows `FreeVirtualMemory` commit probe (`0` event-loop freeze, `windowsHide: true`).
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

const KNOWN_SUFFIXLESS_MODEL_GIB = Object.freeze({
  'command-r': 20.0,
  'command-r-plus': 59.0,
  'deepseek-v3': 380.0,
  'deepseek-r1': 4.7,
  'deepseek-coder-v2': 8.9,
  codestral: 12.6,
  devstral: 14.1,
  'devstral-small-2': 14.1,
  mistral: 4.1,
  'mistral-nemo': 7.1,
  'mistral-small': 13.5,
  'mistral-large': 69.0,
  mixtral: 26.0,
  phi4: 8.5,
  'phi-4': 8.5,
  phi3: 2.3,
  'phi-3': 2.3,
  llama3: 4.7,
  'llama3.1': 4.7,
  'llama3.2': 2.0,
  'llama3.3': 40.0,
  gemma2: 5.4,
  gemma3: 3.3,
  gemma4: 7.5,
  qwq: 19.8,
  qwen3: 5.2,
  'qwen3.5': 6.1,
  'qwen3.8': 16.5,
  yi: 3.5,
  solar: 6.1,
  aya: 4.8,
  nemotron: 42.5,
  olmo2: 4.5,
  starcoder2: 4.0,
});

export function estimateModelWeightBytesFromTag(modelTag, knownSizeBytes = null) {
  if (typeof knownSizeBytes === 'number' && knownSizeBytes > 0) return Math.round(knownSizeBytes);
  const clean = String(modelTag || '').trim().toLowerCase();
  if (!clean) return 0;
  const exactCatalog = {
    'qwen3.5:2b': 2.5,
    'qwen3.5:4b': 3.1,
    'qwen3.5:9b': 6.1,
    'gemma4:e2b': 4.3,
    'gemma4:12b': 7.5,
    'gemma4:26b': 17.4,
    'gpt-oss:20b': 12.9,
    'devstral-small-2:24b': 14.1,
    'qwen3.8:27b': 16.5,
    'qwen3.5:35b': 20.6,
    'qwen4:35b-a3b': 34.4,
  };
  if (exactCatalog[clean]) return Math.round(exactCatalog[clean] * GiB);
  const m = clean.match(/(?:^|[:_-])(\d+(?:\.\d+)?)b\b/i);
  if (m) {
    const paramsB = Number(m[1]);
    if (Number.isFinite(paramsB) && paramsB > 0) return Math.round(paramsB * 0.65 * GiB);
  }
  const stem = normalizeOllamaModelTag(clean).split(':')[0].split('/').pop() || '';
  if (stem && KNOWN_SUFFIXLESS_MODEL_GIB[stem]) {
    return Math.round(KNOWN_SUFFIXLESS_MODEL_GIB[stem] * GiB);
  }
  return 0;
}

let _winCommitCache = { at: 0, bytes: null, details: null, inflight: null };

export function computeEffectiveWindowsSafeCommitBytes({ freeVirtualBytes, freePhysicalBytes = null, totalPhysicalBytes = null } = {}) {
  if (typeof freeVirtualBytes !== 'number' || !Number.isFinite(freeVirtualBytes) || freeVirtualBytes <= 0) return null;
  if (typeof totalPhysicalBytes === 'number' && totalPhysicalBytes > 0 && totalPhysicalBytes < 11.5 * GiB) {
    if (typeof freePhysicalBytes === 'number' && freePhysicalBytes >= 0 && freePhysicalBytes < 1.2 * GiB) {
      return Math.round(Math.min(freeVirtualBytes, freePhysicalBytes + 1.5 * GiB));
    }
    if (freeVirtualBytes < 6.2 * GiB) {
      return Math.round(Math.max(1.6 * GiB, freeVirtualBytes - 1.85 * GiB));
    }
  }
  return Math.round(freeVirtualBytes);
}

export async function probeWindowsFreeCommitBytesAsync({ refresh = false } = {}) {
  if (process.platform !== 'win32') return null;
  const now = Date.now();
  const ttlMs = _winCommitCache.bytes === null ? 2_000 : 15_000;
  if (!refresh && _winCommitCache.at > 0 && now - _winCommitCache.at < ttlMs) {
    return _winCommitCache.bytes;
  }
  if (_winCommitCache.inflight) return _winCommitCache.inflight;
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const psPath = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const bin = fs.existsSync(psPath) ? psPath : 'powershell.exe';
  _winCommitCache.inflight = new Promise((resolve) => {
    execFile(
      bin,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$o = Get-CimInstance Win32_OperatingSystem; "$($o.FreeVirtualMemory)|$($o.FreePhysicalMemory)|$($o.TotalVisibleMemorySize)"',
      ],
      { encoding: 'utf8', timeout: 3500, windowsHide: true },
      (err, stdout) => {
        const parts = err ? [] : String(stdout || '').trim().split('|').map((s) => Number(s.trim()));
        const freeVirt = Number.isFinite(parts[0]) && parts[0] > 0 ? Math.round(parts[0] * 1024) : null;
        const freePhys = Number.isFinite(parts[1]) && parts[1] >= 0 ? Math.round(parts[1] * 1024) : null;
        const totalPhys = Number.isFinite(parts[2]) && parts[2] > 0 ? Math.round(parts[2] * 1024) : null;
        const bytes = computeEffectiveWindowsSafeCommitBytes({
          freeVirtualBytes: freeVirt,
          freePhysicalBytes: freePhys,
          totalPhysicalBytes: totalPhys,
        });
        _winCommitCache = {
          at: Date.now(),
          bytes,
          details: { freeVirtualBytes: freeVirt, freePhysicalBytes: freePhys, totalPhysicalBytes: totalPhys },
          inflight: null,
        };
        resolve(bytes);
      },
    );
  });
  return _winCommitCache.inflight;
}

export function getLastRawWindowsFreeVirtualBytes() {
  return _winCommitCache.details?.freeVirtualBytes ?? null;
}

export function estimateRequiredCommitBytes(
  modelTag,
  knownSizeBytes = null,
  { numCtx = 8192, kvGeometry = null, goblinManagedOllama = false } = {},
) {
  const weightBytes = estimateModelWeightBytesFromTag(modelTag, knownSizeBytes);
  if (weightBytes <= 0) return 0;
  const kvScratch = estimateKvAndScratchBytes({
    numCtx: Math.max(2048, Number(numCtx) || 8192),
    kvGeometry,
    modelBytes: weightBytes,
    goblinManagedOllama,
  });
  return Math.round(weightBytes * 1.03 + kvScratch);
}

export function normalizeOllamaModelTag(tag) {
  const s = String(tag || '').trim().toLowerCase();
  if (!s) return '';
  return s.endsWith(':latest') ? s.slice(0, -7) : s;
}

/**
 * Extracts GGUF KV attention geometry from Ollama `/api/show` `model_info` when present.
 * Returns `null` on mock or minimal responses so existing unit tests remain bit-identical.
 */
export function extractGgufKvGeometry(showData) {
  const info = showData?.model_info;
  if (!info || typeof info !== 'object') return null;
  let blockCount = 0;
  let headCountKv = 0;
  let keyLen = 0;
  let valLen = 0;
  let embedLen = 0;
  let headCount = 0;
  let hasSsmOrLinear = false;

  for (const [k, v] of Object.entries(info)) {
    if (/\.ssm\.|linear_attention|gated_deltanet/i.test(k)) hasSsmOrLinear = true;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
    if (k.endsWith('.block_count')) blockCount = Math.floor(v);
    else if (k.endsWith('.attention.head_count_kv')) headCountKv = Math.floor(v);
    else if (k.endsWith('.attention.head_count')) headCount = Math.floor(v);
    else if (k.endsWith('.attention.key_length')) keyLen = Math.floor(v);
    else if (k.endsWith('.attention.value_length')) valLen = Math.floor(v);
    else if (k.endsWith('.embedding_length')) embedLen = Math.floor(v);
  }
  if (!blockCount || !headCountKv) return null;
  const inferredHeadDim = keyLen || (embedLen > 0 && headCount > 0 ? Math.floor(embedLen / headCount) : 128);
  const kDim = keyLen || inferredHeadDim;
  const vDim = valLen || kDim;
  const fullAttnLayers = hasSsmOrLinear ? Math.max(4, Math.ceil(blockCount * 0.35)) : blockCount;
  const recurrentStateBytes = hasSsmOrLinear ? Math.max(0, blockCount - fullAttnLayers) * 16 * MiB : 0;
  return {
    blockCount,
    fullAttnLayers,
    headCountKv,
    kDim,
    vDim,
    recurrentStateBytes,
  };
}

export function estimateKvAndScratchBytes({
  numCtx,
  kvGeometry = null,
  modelBytes = 0,
  goblinManagedOllama = false,
} = {}) {
  const bytesPerElem = goblinManagedOllama ? 1.0625 : 2.0; // q8_0 vs f16
  const graphScratch = Math.min(768 * MiB, Math.max(320 * MiB, Math.round(modelBytes * 0.04)));
  if (!kvGeometry) {
    const fallbackPerToken = (modelBytes >= 14 * GiB ? 96 * 1024 : 64 * 1024) * (bytesPerElem / 2.0);
    return Math.round(numCtx * fallbackPerToken + graphScratch);
  }
  const kvPerToken = kvGeometry.fullAttnLayers * kvGeometry.headCountKv * (kvGeometry.kDim + kvGeometry.vDim) * bytesPerElem;
  return Math.round(numCtx * kvPerToken + kvGeometry.recurrentStateBytes + graphScratch);
}

/**
 * Computes safe zero-spill `num_ctx` for local Ollama / `local_openai` models.
 * Unlocks `32,768` on Big Gear (`>= 22 GiB` memory budget) when weights + KV + graph fit cleanly.
 */
export function resolveZeroSpillLocalNumCtx({
  nativeCtx,
  paramsB = null,
  modelBytes = 0,
  memBudget = 0,
  usableVramBytes = 0,
  kvGeometry = null,
  goblinManagedOllama = false,
  effPlatform = null,
  effSysRam = 0,
  safeRuntimeCap = 0,
  toolsEnabled = false,
} = {}) {
  const effectiveUsable = usableVramBytes > 0 ? usableVramBytes : memBudget > 0 ? Math.round(memBudget * 0.88) : 0;
  const hasBigMemory = usableVramBytes > 0 ? usableVramBytes >= 19.5 * GiB : memBudget >= 22 * GiB;
  const canUnlockBig32k =
    hasBigMemory &&
    (modelBytes <= 0 ||
      modelBytes + estimateKvAndScratchBytes({ numCtx: 32768, kvGeometry, modelBytes, goblinManagedOllama }) <= effectiveUsable);

  let practicalCap = canUnlockBig32k ? 32768 : paramsB !== null && paramsB > 12 ? 12288 : 24576;
  let vramClamped = false;
  const minFitTier = toolsEnabled ? 8192 : 4096;

  if (modelBytes > 0 && memBudget > 0) {
    if (kvGeometry && usableVramBytes > 0) {
      const tiers = [32768, 24576, 16384, 12288, 8192, 4096].filter((c) => c >= minFitTier && c <= practicalCap);
      let fitTier = Math.min(minFitTier, practicalCap);
      for (const cand of tiers) {
        const totalNeed = modelBytes + estimateKvAndScratchBytes({ numCtx: cand, kvGeometry, modelBytes, goblinManagedOllama });
        if (totalNeed <= usableVramBytes) {
          fitTier = cand;
          break;
        }
      }
      if (fitTier < practicalCap) {
        practicalCap = fitTier;
        vramClamped = true;
      }
    } else if (!canUnlockBig32k) {
      const ratio = modelBytes / memBudget;
      const hwCap = ratio >= 0.7 ? 8192 : ratio >= 0.58 ? 16384 : practicalCap;
      if (hwCap < practicalCap) {
        practicalCap = hwCap;
        vramClamped = true;
      }
    }
  }

  if (effPlatform === 'win32' && effSysRam > 0 && effSysRam <= 10 * GiB && practicalCap > 12288) {
    practicalCap = 12288;
    vramClamped = true;
  }
  if (safeRuntimeCap >= 2048 && safeRuntimeCap < practicalCap) {
    practicalCap = Math.floor(safeRuntimeCap);
    vramClamped = true;
  }
  const effective = Math.min(nativeCtx, practicalCap);
  return { effective, practicalCap, vramClamped };
}

/**
 * Post-turn `/api/ps` VRAM spill evaluator with hard anti-reload-loop guard:
 *   - If `(modelWeightBytes + 384 MiB) >= usableVramBytes`, the weights themselves exceed VRAM, so reducing
 *     `num_ctx` would cause an infinite reload loop with zero benefit -> returns `stepdownTo: null, reason: 'weights_exceed_vram'`.
 *   - Otherwise steps down AT MOST ONCE per `(model, digest, vramBucket)` down to `minCtx` (`8192` w/ tools, `4096` chat).
 */
export function evaluatePostTurnVramSpill({
  runningEntry = null,
  psEntry = null,
  modelWeightBytes = 0,
  usableVramBytes = 0,
  currentNumCtx = 8192,
  toolsEnabled = true,
  alreadySteppedDown = false,
} = {}) {
  const entry = runningEntry || psEntry;
  if (
    !entry ||
    typeof entry.size !== 'number' ||
    typeof entry.size_vram !== 'number' ||
    entry.size_vram <= 0
  ) {
    return { spilled: false, stepdownTo: null, reason: null };
  }
  const spilledBytes = entry.size - entry.size_vram;
  if (spilledBytes <= 256 * MiB) {
    return { spilled: false, stepdownTo: null, reason: null };
  }
  const effWeights = modelWeightBytes > 0 ? modelWeightBytes : Math.round(entry.size * 0.85);
  if (usableVramBytes > 0 && effWeights + 384 * MiB >= usableVramBytes) {
    return { spilled: true, spilledBytes, stepdownTo: null, reason: 'weights_exceed_vram' };
  }
  const minCtx = toolsEnabled ? 8192 : 4096;
  if (alreadySteppedDown || currentNumCtx <= minCtx) {
    return { spilled: true, spilledBytes, stepdownTo: null, reason: alreadySteppedDown ? 'already_stepped_down' : 'at_min_ctx' };
  }
  const stepdownTo = currentNumCtx > 16384 ? 16384 : currentNumCtx > 12288 && minCtx <= 12288 ? 12288 : minCtx;
  return {
    spilled: true,
    spilledBytes,
    stepdownTo: Math.max(minCtx, Math.min(stepdownTo, currentNumCtx)),
    reason: 'kv_spill_stepdown_once',
  };
}
