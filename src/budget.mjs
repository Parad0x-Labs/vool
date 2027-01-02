import crypto from 'node:crypto';
import os from 'node:os';
import { computeHardwareEnvelope, getCachedLocalMemoryBudgetBytes } from './hardware_advisor.mjs';
import { estimateKvAndScratchBytes, resolveZeroSpillLocalNumCtx } from './local/kv_slot_budget.mjs';
import { computeLocalKvPrefillTelemetry } from './local/local_kv_telemetry.mjs';

export function resolveDefaultLocalKeepAlive({
  platform = !process.env.NODE_TEST_CONTEXT ? process.platform : 'darwin',
  systemRamBytes = !process.env.NODE_TEST_CONTEXT ? os.totalmem() : 16 * 1024 ** 3,
} = {}) {
  return platform === 'win32' && systemRamBytes > 0 && systemRamBytes <= 10 * 1024 ** 3 ? '2m' : '15m';
}
/**
 * Conservative, schema-inclusive context budgeter with model-aware output budgets
 * and transparent per-component prompt-token attribution.
 *
 * Core invariant enforced on EVERY trim step and final acceptance check:
 *   systemTokens + keptHistoryTokens + activeTokens + schemaTokens + framingTokens + outputReserve <= effectiveContext
 */
const BYTES_PER_TOKEN = 3.2;
const MESSAGE_OVERHEAD_TOKENS = 6;
const TEMPLATE_FRAMING_TOKENS = 16;
const TOOL_PER_DEF_OVERHEAD = 24;
const IMAGE_ESTIMATE_TOKENS = 1024;
export function estimateTextTokens(text) {
  if (!text) return 0;
  const bytes = Buffer.byteLength(String(text), 'utf8');
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}
export function estimateMessageTokens(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  let total = MESSAGE_OVERHEAD_TOKENS;
  if (typeof msg.content === 'string') {
    total += estimateTextTokens(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        total += estimateTextTokens(part.text);
      } else if (part.type === 'image_url') {
        total += IMAGE_ESTIMATE_TOKENS;
      } else {
        total += estimateTextTokens(JSON.stringify(part));
      }
    }
  } else if (msg.content != null) {
    total += estimateTextTokens(JSON.stringify(msg.content));
  }
  if (Array.isArray(msg.images) && msg.images.length > 0) {
    total += msg.images.length * IMAGE_ESTIMATE_TOKENS;
  }
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    total += estimateTextTokens(JSON.stringify(msg.tool_calls));
  }
  if (msg.name) {
    total += estimateTextTokens(msg.name) + 2;
  }
  if (msg.tool_call_id) {
    total += estimateTextTokens(msg.tool_call_id) + 2;
  }
  return Math.ceil(total);
}
export function estimateToolSchemaTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  const serialized = JSON.stringify(tools);
  return Math.ceil(Buffer.byteLength(serialized, 'utf8') / BYTES_PER_TOKEN) + tools.length * TOOL_PER_DEF_OVERHEAD;
}
function parseParameterBillions(paramSizeStr) {
  if (!paramSizeStr || typeof paramSizeStr !== 'string') return null;
  const m = paramSizeStr.trim().match(/^(\d+(?:\.\d+)?)\s*([BMK])$/i);
  if (!m) return null;
  const val = Number(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === 'B') return val;
  if (unit === 'M') return val / 1000;
  if (unit === 'K') return val / 1_000_000;
  return null;
}
/**
 * Resolves serving context window transparently without hiding unknown limits
 * or imposing a universal arbitrary 8K cap.
 */
export function resolveEffectiveContext({
  modelInfo = null,
  modelName = null,
  toolsEnabled = false,
  userCtxOverride = null,
  unknownFallbackCap = 8192,
  provider = null,
  localMemoryBytes = undefined,
  runtimeSafeCtxCap = null,
  platform = undefined,
  systemRamBytes = undefined,
  kvCacheType = undefined,
} = {}) {
  const nativeCtx =
    modelInfo && typeof modelInfo.context_length === 'number' && modelInfo.context_length > 0
      ? Math.floor(modelInfo.context_length)
      : null;
  const verified = Boolean(modelInfo?.context_length_verified && nativeCtx !== null);
  const safeRuntimeCap = Number(runtimeSafeCtxCap ?? modelInfo?.runtime_safe_ctx_cap ?? 0);
  const overrideVal =
    typeof userCtxOverride === 'number' && Number.isFinite(userCtxOverride) && userCtxOverride >= 512
      ? Math.floor(userCtxOverride)
      : null;
  if (overrideVal !== null) {
    let effective = nativeCtx !== null ? Math.min(overrideVal, nativeCtx) : overrideVal;
    if (safeRuntimeCap >= 2048 && effective > safeRuntimeCap) effective = Math.floor(safeRuntimeCap);
    return {
      effective_context: effective,
      native_context_length: nativeCtx,
      capacity_verified: verified,
      source: safeRuntimeCap >= 2048 && overrideVal > safeRuntimeCap ? 'vram_safe_cap' : verified && overrideVal > nativeCtx ? 'model_clamped_override' : 'user_override',
    };
  }
  if (verified && nativeCtx !== null) {
    const pLow = String(provider || modelInfo?.provider || '').toLowerCase();
    const isCloudProv =
      pLow === 'openrouter' ||
      pLow === 'vool_cloud' ||
      pLow === 'cloud' ||
      pLow === 'anthropic' ||
      pLow === 'openai' ||
      pLow === 'google' ||
      pLow === 'gemini';
    if (isCloudProv) {
      const mId = String(modelName || modelInfo?.name || '').trim().toLowerCase();
      const explicitToolCtx =
        toolsEnabled &&
        typeof modelInfo?.tool_context_length === 'number' &&
        Number.isFinite(modelInfo.tool_context_length) &&
        modelInfo.tool_context_length > 0
          ? Math.floor(modelInfo.tool_context_length)
          : null;
      const voolToolCap =
        toolsEnabled && (pLow === 'vool_cloud' || mId.startsWith('vool/'))
          ? explicitToolCtx ??
            (mId === 'vool/frontier'
              ? 160_000
              : /^vool\/(?:mind|auto|fast)$/.test(mId) || !mId
                ? 130_000
                : null)
          : explicitToolCtx;
      const cloudPracticalCap = 262_144;
      const rawCap = voolToolCap ? Math.min(cloudPracticalCap, voolToolCap) : cloudPracticalCap;
      const effective = Math.min(nativeCtx, rawCap);
      return {
        effective_context: effective,
        native_context_length: nativeCtx,
        capacity_verified: true,
        source: voolToolCap && effective < nativeCtx ? 'vool_fleet_tool_cap' : effective < nativeCtx ? 'cloud_practical_cap' : 'model_verified',
      };
    }
    const GiB = 1024 ** 3;
    const paramsB = parseParameterBillions(modelInfo?.details?.parameter_size);
    const modelBytes = Number(modelInfo?.size_bytes ?? modelInfo?.size ?? 0);
    const memBudget = typeof localMemoryBytes === 'number' && localMemoryBytes > 0
      ? localMemoryBytes
      : modelBytes > 0 && !process.env.NODE_TEST_CONTEXT
        ? getCachedLocalMemoryBudgetBytes()
        : 0;
    const usableVramBytes =
      typeof modelInfo?.usable_vram_bytes === 'number' && modelInfo.usable_vram_bytes > 0
        ? modelInfo.usable_vram_bytes
        : !process.env.NODE_TEST_CONTEXT && typeof localMemoryBytes !== 'number'
          ? computeHardwareEnvelope().usableAcceleratorBytes
          : 0;
    const effPlatform = platform ?? (!process.env.NODE_TEST_CONTEXT ? process.platform : null);
    const effSysRam = typeof systemRamBytes === 'number' && systemRamBytes > 0 ? systemRamBytes : (!process.env.NODE_TEST_CONTEXT ? os.totalmem() : 0);
    const effKvCacheType = String(
      kvCacheType ??
        modelInfo?.kv_cache_type ??
        (!process.env.NODE_TEST_CONTEXT ? process.env.OLLAMA_KV_CACHE_TYPE : '') ??
        '',
    )
      .trim()
      .toLowerCase();
    const hasQ8Kv =
      effKvCacheType === 'q8_0' ||
      (Boolean(modelInfo?.goblin_managed_ollama) && effPlatform !== null && effPlatform !== 'win32');

    let { effective, vramClamped } = resolveZeroSpillLocalNumCtx({
      nativeCtx,
      paramsB,
      modelBytes,
      memBudget,
      usableVramBytes,
      kvGeometry: modelInfo?.kv_geometry || null,
      goblinManagedOllama: hasQ8Kv || Boolean(modelInfo?.goblin_managed_ollama),
      effPlatform,
      effSysRam,
      safeRuntimeCap,
      toolsEnabled: Boolean(toolsEnabled),
    });

    // High-headroom Apple Silicon / Linux (or explicit q8_0 KV) 48K (49,152) local context unlock:
    // Requires >= 22 GiB memory pool, non-win32 (unless explicit kvCacheType === 'q8_0'),
    // weight footprint < 45% memory pressure, nativeCtx >= 65,536, and full zero-spill accelerator fit.
    const effectiveHostPool = memBudget > 0 ? memBudget : effSysRam;
    const effectiveWeightBytes =
      modelBytes > 0
        ? modelBytes
        : effectiveHostPool >= 22 * GiB && paramsB !== null && paramsB > 0
          ? Math.round(paramsB * 0.75 * GiB)
          : 0;
    const allowHighHeadroom48k =
      !vramClamped &&
      nativeCtx >= 65_536 &&
      effectiveHostPool >= 22 * GiB &&
      effectiveWeightBytes > 0 &&
      effectiveWeightBytes / effectiveHostPool < 0.45 &&
      (effPlatform !== 'win32' || effKvCacheType === 'q8_0') &&
      !(safeRuntimeCap >= 2048 && safeRuntimeCap < 49_152);

    if (allowHighHeadroom48k && effective < 49_152) {
      const kv48kBytes = estimateKvAndScratchBytes({
        numCtx: 49_152,
        kvGeometry: modelInfo?.kv_geometry || null,
        modelBytes: effectiveWeightBytes,
        goblinManagedOllama: hasQ8Kv,
      });
      const fitsAccelerator = usableVramBytes <= 0 || effectiveWeightBytes + kv48kBytes <= usableVramBytes;
      if (fitsAccelerator) {
        effective = Math.min(nativeCtx, 49_152);
      }
    }

    return {
      effective_context: effective,
      native_context_length: nativeCtx,
      capacity_verified: true,
      source: vramClamped && effective < nativeCtx ? 'vram_safe_cap' : effective < nativeCtx ? 'model_practical_cap' : 'model_verified',
    };
  }
  const pFallback = String(provider || modelInfo?.provider || '').toLowerCase();
  const isCloudFallback = pFallback === 'openrouter' || pFallback === 'vool_cloud';
  return {
    effective_context: Math.floor(isCloudFallback ? Math.max(unknownFallbackCap, 32768) : unknownFallbackCap),
    native_context_length: null,
    capacity_verified: false,
    source: isCloudFallback ? 'cloud_unknown_fallback' : 'unknown_conservative_fallback',
  };
}
/**
 * Model-aware output token budget:
 * - Honors explicit numeric user override when configured.
 * - For thinking models with thinking enabled (`thinkMode !== 'off'`), provides a
 *   generous combined thinking+answer ceiling (up to 6144, clamped to <=45% of
 *   effective context) so multi-step tool turns do not starve visible answers.
 * - For standard models or `thinkMode === 'off'`, keeps a crisp 2048 default.
 */
const FAST_THINK_CUE_RE = /(\b(?:step[- ]by[- ]step|prove|derive|debug|analyze|algorithm|theorem|equation|refactor|implement|architect)\b|```|[=<>]{2}|\b\d+\s*[%*/+-]\s*\d+)/i;
export function resolveThinkParam({ thinkMode, toolsEnabled, userText, modelInfo, provider, callIndex = 1, hadToolError = false } = {}) {
  const isCloud = provider === 'openrouter' || provider === 'vool_cloud';
  if (!(modelInfo?.supports_thinking || isCloud)) return undefined;
  if (thinkMode === 'off') return false;
  if (thinkMode === 'fast') {
    if (!toolsEnabled) return FAST_THINK_CUE_RE.test(String(userText || '')) ? undefined : false;
    const isMlxOrSafetensors =
      String(modelInfo?.details?.runner || '').toLowerCase() === 'mlx' ||
      String(modelInfo?.details?.format || '').toLowerCase() === 'safetensors';
    if (!isCloud && !isMlxOrSafetensors && callIndex > 1 && !hadToolError) return false;
  }
  return undefined;
}

export function resolveOutputBudget({
  modelInfo = null,
  effectiveContext = 8192,
  maxOutputOverride = null,
  thinkMode = 'auto',
  effectiveThink,
  provider = null,
} = {}) {
  const ctx = Math.max(512, Math.floor(Number(effectiveContext) || 8192));
  const maxSafeForCtx = Math.max(256, Math.floor(ctx * 0.5));

  const overrideNum =
    maxOutputOverride !== null &&
    maxOutputOverride !== undefined &&
    maxOutputOverride !== '' &&
    maxOutputOverride !== 'auto'
      ? Number(maxOutputOverride)
      : NaN;

  if (Number.isFinite(overrideNum) && overrideNum >= 256) {
    const clamped = Math.max(256, Math.min(Math.floor(overrideNum), maxSafeForCtx));
    return {
      tokens: clamped,
      source: clamped < Math.floor(overrideNum) ? 'user_override_clamped' : 'user_override',
    };
  }

  const isThinkingModel = Boolean(
    modelInfo?.supports_thinking ||
      (Array.isArray(modelInfo?.capabilities) && modelInfo.capabilities.includes('thinking')),
  );
  const pOut = String(provider || modelInfo?.provider || '').toLowerCase();
  const isCloudProvider = pOut === 'openrouter' || pOut === 'vool_cloud';

  if (isCloudProvider) {
    if (thinkMode !== 'off' && effectiveThink !== false && (isThinkingModel || !modelInfo)) {
      const target = Math.min(16384, Math.floor(ctx * 0.35));
      return {
        tokens: Math.max(1024, target),
        source: 'cloud_thinking_auto',
      };
    }
    return {
      tokens: Math.max(512, Math.min(4096, Math.floor(ctx * 0.45))),
      source: 'cloud_standard_auto',
    };
  }

  if (isThinkingModel && thinkMode !== 'off' && effectiveThink !== false) {
    const target = Math.min(4096, Math.floor(ctx * 0.35));
    return {
      tokens: Math.max(512, target),
      source: 'model_aware_thinking_auto',
    };
  }

  return {
    tokens: Math.max(256, Math.min(2048, Math.floor(ctx * 0.45))),
    source: 'model_aware_standard_auto',
  };
}

/**
 * Fits system prompt, prior completed turns, active turn/tool round, tool schemas,
 * and output reserve into effectiveContext using ONE exact inequality everywhere.
 */
export function fitConversationToBudget({
  systemPrompt = '',
  historyTurns = [],
  activeMessages = [],
  tools = null,
  effectiveContext,
  outputReserve = 1024,
  capacityVerified = false,
  ctxSource = 'unknown',
  nativeContextLength = null,
  schemaTokensOverride = null,
  sanitizeCloud = false,
  epochFloorTurnSeq = 0,
  hysteresisRatio = 1.0,
}) {
  const ctxLimit = Math.floor(Number(effectiveContext));
  if (!Number.isFinite(ctxLimit) || ctxLimit <= 0) {
    return {
      fit: false,
      reason: 'invalid_context_limit',
      capacity_verified: Boolean(capacityVerified),
      ctx_source: ctxSource,
      native_context_length: nativeContextLength,
      effective_context: ctxLimit,
      output_reserve: Math.ceil(Number(outputReserve) || 0),
      schema_tokens: 0,
      framing_tokens: TEMPLATE_FRAMING_TOKENS,
      system_tokens: 0,
      history_tokens: 0,
      active_tokens: 0,
      active_user_tokens: 0,
      active_tool_tokens: 0,
      total_input_tokens_est: 0,
      total_required_tokens: 0,
      dropped_turns: 0,
      kept_turns: 0,
      truncated: false,
      attribution: {
        system_tokens: 0,
        schema_tokens: 0,
        framing_tokens: TEMPLATE_FRAMING_TOKENS,
        history_tokens: 0,
        active_user_tokens: 0,
        active_tool_tokens: 0,
      },
      messages: [],
    };
  }

  const reserve = Math.max(0, Math.ceil(Number(outputReserve) || 0));
  const schemaTokens =
    schemaTokensOverride !== null && schemaTokensOverride !== undefined
      ? Math.max(0, Math.ceil(Number(schemaTokensOverride)))
      : estimateToolSchemaTokens(tools);
  const framingTokens = TEMPLATE_FRAMING_TOKENS;

  const sysMsg = systemPrompt ? { role: 'system', content: systemPrompt } : null;
  const systemTokens = sysMsg ? estimateMessageTokens(sysMsg) : 0;

  const protectedActive = Array.isArray(activeMessages) ? activeMessages : [];
  let activeUserTokens = 0;
  let activeToolTokens = 0;
  for (const m of protectedActive) {
    const t = estimateMessageTokens(m);
    if (m.role === 'user') activeUserTokens += t;
    else activeToolTokens += t;
  }
  const activeTokens = activeUserTokens + activeToolTokens;

  // Convert prior terminal turns into atomic message groups so role alternation
  // and tool_calls -> tool_result pairing stay intact during shedding.
  // For completed turns with assistant_text, preserve 100% byte-identical structure;
  // for cancelled/interrupted/failed turns with a persisted compact lifecycle_history_note,
  // include the deterministic receipt so the next turn knows exactly what was cancelled,
  // denied, interrupted, or committed without giant transcripts or extra inference.
  const historyPairs = [];
  for (const turn of historyTurns || []) {
    if (!turn || !turn.user_text) continue;
    const rawAsst = typeof turn.assistant_text === 'string' ? turn.assistant_text : '';
    const hasAssistantText = rawAsst.trim().length > 0;
    const lifecycleNote =
      typeof turn.disposition?.lifecycle_history_note === 'string' &&
      turn.disposition.lifecycle_history_note.trim().length > 0
        ? turn.disposition.lifecycle_history_note.trim()
        : null;
    if (!hasAssistantText && !lifecycleNote) continue;
    const userContent = !sanitizeCloud && typeof turn.disposition?.wire_user_text === 'string' && turn.disposition.wire_user_text ? turn.disposition.wire_user_text : turn.user_text;
    const pairMsgs = [{ role: 'user', content: userContent }];
    if ((hasAssistantText || lifecycleNote) && Array.isArray(turn.tool_history_messages) && turn.tool_history_messages.length > 0) {
      pairMsgs.push(...turn.tool_history_messages);
    }
    const assistantContent = hasAssistantText
      ? lifecycleNote
        ? `${rawAsst}\n\n${lifecycleNote}`
        : rawAsst
      : lifecycleNote;
    pairMsgs.push({ role: 'assistant', content: assistantContent });
    const pairTokens = pairMsgs.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    historyPairs.push({ seq: Number(turn.seq || 0), msgs: pairMsgs, tokens: pairTokens });
  }

  const cleanEpochFloor = Number.isInteger(epochFloorTurnSeq) && epochFloorTurnSeq > 0 ? epochFloorTurnSeq : 0;
  const clampedHysteresis =
    typeof hysteresisRatio === 'number' && Number.isFinite(hysteresisRatio)
      ? Math.min(1.0, Math.max(0.5, hysteresisRatio))
      : 1.0;

  let keptPairs = historyPairs.slice();
  let keptHistoryTokens = keptPairs.reduce((sum, p) => sum + p.tokens, 0);
  let epochOmittedTurns = 0;
  let newlyDroppedTurns = 0;

  if (cleanEpochFloor > 0) {
    while (keptPairs.length > 0 && keptPairs[0].seq > 0 && keptPairs[0].seq < cleanEpochFloor) {
      const dropped = keptPairs.shift();
      keptHistoryTokens -= dropped.tokens;
      epochOmittedTurns += 1;
    }
  }

  const steadyBaseRequired =
    systemTokens + keptHistoryTokens + activeUserTokens + schemaTokens + framingTokens + reserve;
  const isTransientToolSpike = activeToolTokens > 0 && steadyBaseRequired <= ctxLimit;

  const totalRequired = () =>
    systemTokens + keptHistoryTokens + activeTokens + schemaTokens + framingTokens + reserve;

  if (totalRequired() > ctxLimit) {
    const targetLimit =
      !isTransientToolSpike && clampedHysteresis < 1.0
        ? Math.floor(ctxLimit * clampedHysteresis)
        : ctxLimit;
    while (keptPairs.length > 0 && totalRequired() > targetLimit) {
      const dropped = keptPairs.shift();
      keptHistoryTokens -= dropped.tokens;
      newlyDroppedTurns += 1;
    }
  }

  const steadyEpochRatcheted = newlyDroppedTurns > 0 && !isTransientToolSpike;
  const nextEpochFloorSeq = steadyEpochRatcheted
    ? keptPairs.length > 0 && keptPairs[0].seq > 0
      ? keptPairs[0].seq
      : historyPairs.length > 0 && historyPairs[historyPairs.length - 1].seq > 0
        ? historyPairs[historyPairs.length - 1].seq + 1
        : cleanEpochFloor
    : cleanEpochFloor;

  const totalInputEst = systemTokens + keptHistoryTokens + activeTokens + schemaTokens + framingTokens;
  const finalTotalRequired = totalInputEst + reserve;
  const fit = finalTotalRequired <= ctxLimit;

  const messages = [];
  if (sysMsg) messages.push(sysMsg);
  for (const pair of keptPairs) {
    messages.push(...pair.msgs);
  }
  messages.push(...protectedActive);

  return {
    fit,
    reason: fit ? 'fit' : 'context_exhausted',
    capacity_verified: Boolean(capacityVerified),
    ctx_source: ctxSource,
    native_context_length: nativeContextLength,
    effective_context: ctxLimit,
    output_reserve: reserve,
    schema_tokens: schemaTokens,
    framing_tokens: framingTokens,
    system_tokens: systemTokens,
    history_tokens: keptHistoryTokens,
    active_tokens: activeTokens,
    active_user_tokens: activeUserTokens,
    active_tool_tokens: activeToolTokens,
    total_input_tokens_est: totalInputEst,
    total_required_tokens: finalTotalRequired,
    remaining_input_headroom: ctxLimit - finalTotalRequired,
    dropped_turns: newlyDroppedTurns,
    epoch_omitted_turns: epochOmittedTurns,
    steady_epoch_ratcheted: steadyEpochRatcheted,
    kept_turns: keptPairs.length,
    truncated: newlyDroppedTurns > 0,
    ...(nextEpochFloorSeq > 0 ? { epoch_floor_seq: nextEpochFloorSeq } : {}),
    attribution: {
      system_tokens: systemTokens,
      schema_tokens: schemaTokens,
      framing_tokens: framingTokens,
      history_tokens: keptHistoryTokens,
      active_user_tokens: activeUserTokens,
      active_tool_tokens: activeToolTokens,
    },
    messages,
  };
}

/**
 * Classifies a provider_call retry_reason honestly into transport_retry vs semantic_continuation.
 */
export function classifyCallReason(reason) {
  if (!reason || typeof reason !== 'string') return { kind: null, label: null };
  if (/^rate_limit_|^transport_|^http_5\d\d|^network_/.test(reason)) {
    return { kind: 'transport_retry', label: reason };
  }
  return { kind: 'semantic_continuation', label: reason };
}

export function formatProviderCallBreakdown(providerCalls = []) {
  return (Array.isArray(providerCalls) ? providerCalls : []).map((c) => {
    const cr = classifyCallReason(c.retry_reason);
    const tRetries =
      typeof c.transport_retry_count === 'number' && Number.isFinite(c.transport_retry_count)
        ? c.transport_retry_count
        : cr.kind === 'transport_retry'
          ? 1
          : 0;
    const contReason = c.continuation_reason || (cr.kind === 'semantic_continuation' ? cr.label : null);
    return {
      call_index: c.call_index,
      role: c.role,
      provider: c.provider,
      tools_offered_count: c.tools_offered_count,
      schema_tokens_est: c.schema_tokens_est,
      prompt_tokens_est: c.prompt_tokens_est,
      prompt_eval_count: c.prompt_eval_count,
      prompt_eval_cached_count: c.prompt_eval_cached_count ?? null,
      prompt_eval_uncached_count: c.prompt_eval_uncached_count ?? null,
      cache_write_tokens: c.cache_write_tokens ?? null,
      provider_cost_usd: c.provider_cost_usd ?? null,
      usage_anomaly: c.usage_anomaly ?? null,
      cache_strategy: c.cache_strategy ?? null,
      routed_lane: c.routed_lane ?? null,
      cache_shield: c.cache_shield ?? null,
      fuel_mode: c.fuel_mode ?? null,
      route_reason: c.route_reason ?? null,
      prefix_hash: c.prefix_hash ?? null,
      estimated_reusable_prefix_tokens: c.estimated_reusable_prefix_tokens ?? null,
      eval_count: c.eval_count,
      ttft_ms: c.ttft_ms,
      wall_ms: c.wall_ms,
      provider_total_ms: c.total_duration_ns != null ? Math.round(c.total_duration_ns / 1e6) : null,
      load_ms: c.load_duration_ns != null ? Math.round(c.load_duration_ns / 1e6) : null,
      prompt_eval_ms: c.prompt_eval_duration_ns != null ? Math.round(c.prompt_eval_duration_ns / 1e6) : null,
      eval_ms: c.eval_duration_ns != null ? Math.round(c.eval_duration_ns / 1e6) : null,
      local_kv_telemetry:
        c.local_kv_telemetry ??
        (c.provider === 'ollama'
          ? computeLocalKvPrefillTelemetry({
              promptEvalCount: c.prompt_eval_count,
              promptEvalDurationNs: c.prompt_eval_duration_ns,
              evalCount: c.eval_count,
              evalDurationNs: c.eval_duration_ns,
              estimatedPromptTokens: c.prompt_tokens_est,
              loadDurationNs: c.load_duration_ns,
            })
          : null),
      retry_reason: c.retry_reason || null,
      transport_retry_count: tRetries,
      continuation_reason: contReason,
      retry_kind:
        tRetries > 0 && contReason
          ? 'transport_and_continuation'
          : tRetries > 0
            ? 'transport_retry'
            : contReason
              ? 'semantic_continuation'
              : null,
    };
  });
}

/**
 * Computes a privacy-safe hash and token estimate of ONLY the static reusable prefix
 * (provider, endpoint host, model, canonical tool schemas, static system instructions).
 * NEVER includes credentials, API keys, user messages, workspace contents, or personal memories.
 */
export function computeStablePrefixMetrics({
  provider = 'ollama',
  endpoint = '',
  model = '',
  tools = null,
  staticSystemPrefix = '',
} = {}) {
  let endpointOrigin = '';
  try {
    endpointOrigin = endpoint ? new URL(endpoint).origin : '';
  } catch {
    endpointOrigin = '';
  }
  const toolsJson = Array.isArray(tools) && tools.length > 0 ? JSON.stringify(tools) : '';
  const staticSys = typeof staticSystemPrefix === 'string' ? staticSystemPrefix : '';
  const hashInput = JSON.stringify({
    provider: String(provider || ''),
    endpoint_origin: endpointOrigin,
    model: String(model || ''),
    tools_json: toolsJson,
    static_system: staticSys,
  });
  const prefix_hash = crypto.createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 16);
  const schemaTokens = estimateToolSchemaTokens(tools);
  const sysTokens = staticSys ? estimateMessageTokens({ role: 'system', content: staticSys }) : 0;
  return {
    prefix_hash,
    estimated_reusable_prefix_tokens: schemaTokens + sysTokens,
  };
}

/**
 * Validates that an explicit-cache static prefix matches the ACTUAL sanitized outbound
 * system message produced AFTER budgeting. Returns null on any mismatch or when custom
 * user-supplied system instructions are present, preventing fallback/private-tail caching.
 */
export function buildValidatedSafeSystemSplit({
  messages = null,
  candidateStaticPrefix = '',
  explicitCacheEligible = false,
} = {}) {
  if (!explicitCacheEligible) return null;
  if (typeof candidateStaticPrefix !== 'string' || candidateStaticPrefix.length === 0) return null;
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const first = messages[0];
  if (!first || first.role !== 'system' || typeof first.content !== 'string') return null;
  if (first.content === candidateStaticPrefix) {
    return { staticPrefix: candidateStaticPrefix, volatileTail: '' };
  }
  if (first.content.startsWith(`${candidateStaticPrefix}\n\n`)) {
    return {
      staticPrefix: candidateStaticPrefix,
      volatileTail: first.content.slice(candidateStaticPrefix.length + 2),
    };
  }
  return null;
}

function finiteNumOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * Normalizes provider-reported token/cache/cost usage WITHOUT clamping invalid or negative
 * values into seemingly valid counts. Preserves anomalies explicitly for forensic telemetry.
 */
export function normalizeReportedUsage({
  promptTokens = null,
  cachedTokens = null,
  cacheWriteTokens = null,
  providerCostUsd = null,
  evalTokens = null,
} = {}) {
  const rawPrompt = finiteNumOrNull(promptTokens);
  const rawCached = finiteNumOrNull(cachedTokens);
  const rawWrite = finiteNumOrNull(cacheWriteTokens);
  const rawCost = finiteNumOrNull(providerCostUsd);
  const rawEval = finiteNumOrNull(evalTokens);

  const reasons = [];
  let promptOut = rawPrompt;
  let cachedOut = rawCached;
  let writeOut = rawWrite;
  let costOut = rawCost;
  let evalOut = rawEval;

  if (rawPrompt !== null && rawPrompt < 0) {
    reasons.push('negative_prompt_tokens');
    promptOut = null;
  }
  if (rawCached !== null && rawCached < 0) {
    reasons.push('negative_cached_tokens');
    cachedOut = null;
  }
  if (rawWrite !== null && rawWrite < 0) {
    reasons.push('negative_cache_write_tokens');
    writeOut = null;
  }
  if (rawCost !== null && rawCost < 0) {
    reasons.push('negative_provider_cost');
    costOut = null;
  }
  if (rawEval !== null && rawEval < 0) {
    reasons.push('negative_eval_tokens');
    evalOut = null;
  }
  if (promptOut !== null && cachedOut !== null && cachedOut > promptOut) {
    reasons.push('cached_exceeds_gross');
    cachedOut = null;
  }

  const uncachedOut =
    promptOut !== null && cachedOut !== null ? promptOut - cachedOut : null;

  const usage_anomaly =
    reasons.length > 0
      ? {
          reason: reasons[0],
          reasons,
          raw_prompt_eval_count: rawPrompt,
          raw_prompt_eval_cached_count: rawCached,
          raw_cache_write_tokens: rawWrite,
          raw_provider_cost_usd: rawCost,
          raw_eval_count: rawEval,
        }
      : null;

  return {
    prompt_eval_count: promptOut,
    prompt_eval_cached_count: cachedOut,
    prompt_eval_uncached_count: uncachedOut,
    cache_write_tokens: writeOut,
    provider_cost_usd: costOut,
    eval_count: evalOut,
    usage_anomaly,
  };
}

/**
 * Aggregates per-call provider telemetry honestly across all calls in a turn:
 * - Sums REAL per-call `transport_retry_count` (backward-compatible with legacy rows).
 * - Separates ordinary `tool_continuations` from special `semantic_continuations`
 *   (explicit non-transport continuation reasons such as post_denial_final_synthesis or
 *   output_token_limit_continuation).
 * - Never labels partial per-call cache or cost subtotals as complete turn totals;
 *   returns `null` for the full total and exposes explicit `coverage` metadata instead.
 */
export function aggregateTurnUsageAndRetries(providerCalls = []) {
  const calls = Array.isArray(providerCalls) ? providerCalls : [];
  const totalCalls = calls.length;

  let transportRetries = 0;
  let semanticContinuations = 0;
  let toolContinuations = 0;
  const anomalies = [];

  for (const c of calls) {
    const cr = classifyCallReason(c.retry_reason);
    const hasExplicitTransportCount =
      typeof c.transport_retry_count === 'number' && Number.isFinite(c.transport_retry_count);
    if (hasExplicitTransportCount) {
      transportRetries += Math.max(0, Math.floor(c.transport_retry_count));
    } else if (cr.kind === 'transport_retry') {
      transportRetries += 1;
    }

    const contReason =
      c.continuation_reason || (cr.kind === 'semantic_continuation' ? cr.label : null);
    if (contReason) {
      semanticContinuations += 1;
    } else if (c.role === 'continuation') {
      toolContinuations += 1;
    }

    let anom = c.usage_anomaly || null;
    if (!anom && typeof c.usage_anomaly_json === 'string' && c.usage_anomaly_json.trim()) {
      try {
        anom = JSON.parse(c.usage_anomaly_json);
      } catch {
        anom = null;
      }
    }
    if (anom && typeof anom === 'object') {
      anomalies.push({ call_index: c.call_index ?? null, ...anom });
    }
  }

  const promptVals = calls.map((c) => finiteNumOrNull(c.prompt_eval_count)).filter((v) => v !== null);
  const evalVals = calls.map((c) => finiteNumOrNull(c.eval_count)).filter((v) => v !== null);
  const cachedVals = calls.map((c) => finiteNumOrNull(c.prompt_eval_cached_count)).filter((v) => v !== null);
  const uncachedVals = calls.map((c) => finiteNumOrNull(c.prompt_eval_uncached_count)).filter((v) => v !== null);
  const writeVals = calls.map((c) => finiteNumOrNull(c.cache_write_tokens)).filter((v) => v !== null);
  const costVals = calls.map((c) => finiteNumOrNull(c.provider_cost_usd)).filter((v) => v !== null);

  const sumInt = (arr) => arr.reduce((a, b) => a + b, 0);
  const sumUsd = (arr) => Math.round(arr.reduce((a, b) => a + b, 0) * 1e8) / 1e8;

  const billedCalls = calls.filter(
    (c) =>
      !(
        c &&
        c.status &&
        c.status !== 'completed' &&
        c.status !== 'ok' &&
        finiteNumOrNull(c.prompt_eval_count) === null &&
        finiteNumOrNull(c.eval_count) === null &&
        finiteNumOrNull(c.provider_cost_usd) === null
      ),
  );
  const expectedReported = billedCalls.length > 0 ? billedCalls.length : totalCalls;
  const isCloudCall = (c) => c?.provider === 'openrouter' || c?.provider === 'vool_cloud';
  const cloudCalls = billedCalls.filter(isCloudCall);
  const isMixedHybridCalls = cloudCalls.length > 0 && cloudCalls.length < billedCalls.length;
  const expectedCloud = isMixedHybridCalls ? cloudCalls.length : expectedReported;
  const cloudCacheCount = isMixedHybridCalls
    ? cloudCalls.filter((c) => finiteNumOrNull(c.prompt_eval_cached_count) !== null).length
    : cachedVals.length;
  const cloudUncachedCount = isMixedHybridCalls
    ? cloudCalls.filter((c) => finiteNumOrNull(c.prompt_eval_uncached_count) !== null).length
    : uncachedVals.length;
  const cloudWriteCount = isMixedHybridCalls
    ? cloudCalls.filter((c) => finiteNumOrNull(c.cache_write_tokens) !== null).length
    : writeVals.length;
  const cloudCostCount = isMixedHybridCalls
    ? cloudCalls.filter((c) => finiteNumOrNull(c.provider_cost_usd) !== null).length
    : costVals.length;

  const promptComplete = expectedReported > 0 && promptVals.length >= expectedReported;
  const evalComplete = expectedReported > 0 && evalVals.length >= expectedReported;
  const cacheComplete = expectedCloud > 0 && cloudCacheCount >= expectedCloud;
  const uncachedComplete = isMixedHybridCalls
    ? cacheComplete && (promptComplete || cloudUncachedCount >= expectedCloud)
    : expectedReported > 0 && uncachedVals.length >= expectedReported;
  const writeComplete = expectedCloud > 0 && cloudWriteCount >= expectedCloud;
  const costComplete = expectedCloud > 0 && cloudCostCount >= expectedCloud;
  const totalUncachedOut = uncachedComplete
    ? isMixedHybridCalls && promptComplete
      ? Math.max(0, sumInt(promptVals) - sumInt(cachedVals))
      : sumInt(uncachedVals)
    : null;

  const cacheStatus =
    totalCalls === 0 || cachedVals.length === 0
      ? 'unavailable'
      : cacheComplete
        ? 'complete'
        : 'partial';

  const costStatus =
    totalCalls === 0 || costVals.length === 0
      ? 'unavailable'
      : costComplete
        ? 'complete'
        : 'partial';

  return {
    transport_retries: transportRetries,
    semantic_continuations: semanticContinuations,
    tool_continuations: toolContinuations,
    prompt_eval_count: promptVals.length > 0 ? sumInt(promptVals) : null,
    prompt_eval_coverage: {
      status: totalCalls === 0 || promptVals.length === 0 ? 'unavailable' : promptComplete ? 'complete' : 'partial',
      reported_calls: promptVals.length,
      total_calls: totalCalls,
    },
    eval_count: evalVals.length > 0 ? sumInt(evalVals) : null,
    eval_coverage: {
      status: totalCalls === 0 || evalVals.length === 0 ? 'unavailable' : evalComplete ? 'complete' : 'partial',
      reported_calls: evalVals.length,
      total_calls: totalCalls,
    },
    prompt_eval_cached_count: cacheComplete ? sumInt(cachedVals) : null,
    prompt_eval_uncached_count: totalUncachedOut,
    cache_write_tokens: writeComplete ? sumInt(writeVals) : null,
    cache_usage_coverage: {
      status: cacheStatus,
      reported_calls: cachedVals.length,
      total_calls: totalCalls,
      ...(cacheStatus === 'partial'
        ? {
            partial_cached_tokens: sumInt(cachedVals),
            partial_uncached_tokens: uncachedVals.length > 0 ? sumInt(uncachedVals) : null,
            partial_cache_write_tokens: writeVals.length > 0 ? sumInt(writeVals) : null,
          }
        : {}),
      ...(writeVals.length > 0 && !writeComplete
        ? { partial_cache_write_tokens: sumInt(writeVals), write_reported_calls: writeVals.length }
        : {}),
    },
    provider_cost_usd: costComplete ? sumUsd(costVals) : null,
    provider_cost_coverage: {
      status: costStatus,
      reported_calls: costVals.length,
      total_calls: totalCalls,
      ...(costStatus === 'partial' ? { partial_cost_usd: sumUsd(costVals) } : {}),
    },
    usage_anomalies: anomalies,
  };
}
