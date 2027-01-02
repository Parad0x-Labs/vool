/**
 * VOOL Goblin — Managed Ollama KV-Cache Environment Policy & Local Prefill KV-Reuse Telemetry
 *
 * Strictly `<= 400` LOC, `0` external npm dependencies.
 *
 * Responsibilities:
 *   1. `resolveManagedOllamaKvEnv`: Enables `OLLAMA_KV_CACHE_TYPE=q8_0` on Apple Silicon (`darwin`/`arm64`)
 *      and modern `linux` (`x64`/`arm64`) when not overridden by the user, while strictly refusing to
 *      enable `q8_0` or `OLLAMA_FLASH_ATTENTION` on `win32` or NVIDIA Pascal / older GPUs (`<= 6.1` / `sm_61`,
 *      e.g. `GTX 1080`) to preserve PTX JIT & WDDM crash protection.
 *   2. `computeLocalKvPrefillTelemetry`: Computes local prefill & decode tok/s plus slot KV-prefix reuse
 *      estimates (`estimated_prefix_reused_tokens`, `estimated_local_kv_hit_pct`) on warm local turns
 *      (`loadDurationNs < 500_000_000`) where `estimatedPromptTokens > promptEvalCount + 64`.
 */

const WARM_SLOT_MAX_LOAD_NS = 500_000_000; // 500 ms ceiling separating warm slot reuse from cold weight load
const KV_REUSE_TOKEN_TOLERANCE = 64; // Minimum token gap above BPE estimator jitter to attribute prefix KV reuse

const PASCAL_OR_OLDER_GPU_NAME_RE =
  /\b(?:gtx\s*(?:10[35678]0|9[5678]0|7[5678]0)|titan\s*(?:x|xp|black|z)|tesla\s*(?:p(?:4|6|40|100)|m(?:4|40|60)|k[248]0)|quadro\s*(?:p|m|k)\d{3,4}|geforce\s*(?:mx1[135]0|9[23456]0m))\b/i;

/**
 * Returns `true` when `gpuComputeCap` indicates NVIDIA Pascal (`sm_60`/`sm_61`/`sm_62`, compute capability `<= 6.2`)
 * or older (Maxwell/Kepler), where quantized KV / FlashAttention kernels risk PTX JIT crashes or driver resets.
 */
export function isPascalOrOlderComputeCap(gpuComputeCap) {
  if (gpuComputeCap === null || gpuComputeCap === undefined || gpuComputeCap === '') return false;
  if (typeof gpuComputeCap === 'number') {
    if (!Number.isFinite(gpuComputeCap) || gpuComputeCap <= 0) return false;
    if (gpuComputeCap <= 6.2) return true;
    if (gpuComputeCap >= 30 && gpuComputeCap <= 62) return true;
    return false;
  }
  const raw = String(gpuComputeCap).trim();
  if (!raw) return false;
  if (PASCAL_OR_OLDER_GPU_NAME_RE.test(raw)) return true;

  const smMatch = raw.match(/(?:^|\b)(?:sm_|compute_)?(\d+)(?:\.(\d+))?(?:\b|$)/i);
  if (!smMatch) return false;
  if (smMatch[2] !== undefined) {
    const dotted = Number(`${smMatch[1]}.${smMatch[2]}`);
    return Number.isFinite(dotted) && dotted > 0 && dotted <= 6.2;
  }
  const intVal = Number(smMatch[1]);
  if (!Number.isFinite(intVal) || intVal <= 0) return false;
  if (intVal <= 6) return true;
  if (intVal >= 30 && intVal <= 62) return true;
  return false;
}

function readNonEmptyEnvString(envObj, key) {
  const val = envObj && typeof envObj === 'object' ? envObj[key] : undefined;
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolves safe environment variables for a Goblin-managed `ollama serve` daemon process:
 *   - `win32` or Pascal `<= 6.1` / `sm_61` (`GTX 1080`): NEVER injects `OLLAMA_KV_CACHE_TYPE=q8_0` or
 *     `OLLAMA_FLASH_ATTENTION`; preserves explicit non-empty user values from `baseEnv` or omits the keys.
 *   - `darwin` (`arm64`) and `linux` (`x64` / `arm64`, non-Pascal): defaults `OLLAMA_KV_CACHE_TYPE` to `'q8_0'`
 *     when not already set by the user in `baseEnv` (does not force `OLLAMA_FLASH_ATTENTION`, matching `ollama.mjs`).
 */
export function resolveManagedOllamaKvEnv({
  platform = process.platform,
  arch = process.arch,
  baseEnv = process.env,
  gpuComputeCap = null,
} = {}) {
  const srcEnv = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
  const out = {};
  for (const [k, v] of Object.entries(srcEnv)) {
    if (v !== undefined) out[k] = v;
  }

  const userKvType = readNonEmptyEnvString(srcEnv, 'OLLAMA_KV_CACHE_TYPE');
  const userFlashAttn = readNonEmptyEnvString(srcEnv, 'OLLAMA_FLASH_ATTENTION');

  const cleanPlatform = String(platform || '').trim().toLowerCase();
  const cleanArch = String(arch || '').trim().toLowerCase();
  const pascalBlocked = isPascalOrOlderComputeCap(gpuComputeCap);
  const isWin32 = cleanPlatform === 'win32';
  const supportsManagedQ8Kv =
    !isWin32 &&
    !pascalBlocked &&
    ((cleanPlatform === 'darwin' && cleanArch === 'arm64') ||
      (cleanPlatform === 'linux' && (cleanArch === 'x64' || cleanArch === 'arm64')));

  if (userKvType) {
    out.OLLAMA_KV_CACHE_TYPE = userKvType;
  } else if (supportsManagedQ8Kv) {
    out.OLLAMA_KV_CACHE_TYPE = 'q8_0';
  } else {
    delete out.OLLAMA_KV_CACHE_TYPE;
  }

  if (userFlashAttn) {
    out.OLLAMA_FLASH_ATTENTION = userFlashAttn;
  } else {
    delete out.OLLAMA_FLASH_ATTENTION;
  }

  return out;
}

function finiteNonNeg(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

/**
 * Computes local Ollama / llama.cpp prefill & decode throughput and slot prefix KV-cache reuse telemetry.
 *
 * When a warm local slot (`0 <= loadDurationNs < 500_000_000`) reports `promptEvalCount` strictly smaller
 * than `estimatedPromptTokens - 64`, llama.cpp reused the shared prefix from its resident KV slot and only
 * evaluated the uncached tail (`promptEvalCount`).
 */
export function computeLocalKvPrefillTelemetry({
  promptEvalCount = null,
  promptEvalDurationNs = null,
  evalCount = null,
  evalDurationNs = null,
  estimatedPromptTokens = null,
  loadDurationNs = null,
} = {}) {
  const pCount = finiteNonNeg(promptEvalCount);
  const pDurNs = finiteNonNeg(promptEvalDurationNs);
  const eCount = finiteNonNeg(evalCount);
  const eDurNs = finiteNonNeg(evalDurationNs);
  const estPrompt = finiteNonNeg(estimatedPromptTokens);
  const loadNs = finiteNonNeg(loadDurationNs);

  const prefillTokPerS =
    pCount !== null && pCount > 0 && pDurNs !== null && pDurNs > 0
      ? round2(pCount / (pDurNs / 1e9))
      : null;

  const decodeTokPerS =
    eCount !== null && eCount > 0 && eDurNs !== null && eDurNs > 0
      ? round2(eCount / (eDurNs / 1e9))
      : null;

  const isWarmSlot = loadNs !== null && loadNs < WARM_SLOT_MAX_LOAD_NS;

  let estimatedPrefixReusedTokens = 0;
  let estimatedLocalKvHitPct = 0;

  if (
    isWarmSlot &&
    pCount !== null &&
    estPrompt !== null &&
    estPrompt > 0 &&
    estPrompt > pCount + KV_REUSE_TOKEN_TOLERANCE
  ) {
    estimatedPrefixReusedTokens = Math.max(0, Math.round(estPrompt - pCount));
    const totalEst = Math.round(estPrompt);
    if (totalEst > 0) {
      estimatedLocalKvHitPct = Math.min(100, Math.max(0, round2((estimatedPrefixReusedTokens / totalEst) * 100)));
    }
  }

  return {
    prefill_tok_per_s: prefillTokPerS,
    decode_tok_per_s: decodeTokPerS,
    estimated_prefix_reused_tokens: estimatedPrefixReusedTokens,
    estimated_local_kv_hit_pct: estimatedLocalKvHitPct,
    estimated_prompt_tokens: estPrompt !== null ? Math.round(estPrompt) : null,
    warm_slot: isWarmSlot,
  };
}
