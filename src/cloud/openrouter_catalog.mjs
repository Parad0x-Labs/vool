export function normalizeOpenRouterModelId(model = '') {
  return String(model || '').trim().replace(/^~+/, '');
}

export function isNonChatOpenRouterModel(m) {
  const id = String(m?.id || '').trim().toLowerCase();
  if (!id) return true;
  const outMods = Array.isArray(m?.architecture?.output_modalities)
    ? m.architecture.output_modalities.map((x) => String(x || '').toLowerCase())
    : [];
  if (outMods.length > 0 && !outMods.includes('text')) return true;
  const modality = String(m?.architecture?.modality || '').toLowerCase();
  const rhs = modality.includes('->') ? modality.split('->')[1] : '';
  if (rhs && !rhs.includes('text')) return true;
  if (/(?:^|\/)(?:lyria(?:[-_0-9.]|$)|whisper(?:[-_0-9.]|$)|tts(?:[-_0-9.]|$)|flux(?:[-_0-9.]|$)|stable-diffusion|dall-e|imagen(?:[-_0-9.]|$)|veo(?:[-_0-9.]|$)|sora(?:[-_0-9.]|$))/i.test(id)) {
    return true;
  }
  if (/(?:^|\/|[-_:])(?:embed|embedding|rerank|bge-|nomic-embed|mxbai-embed|snowflake-arctic-embed)/i.test(id)) {
    return true;
  }
  return false;
}

export function isVerifiedExplicitCacheEndpoint({ baseUrl = '', modelInfo = null } = {}) {
  if (modelInfo?.supports_explicit_cache_control === true) return true;
  const raw = String(baseUrl || '').trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' && (u.hostname === 'openrouter.ai' || u.hostname === 'api.openrouter.ai' || u.hostname === 'cloud.vool.dev')) return true;
  } catch {
    return false;
  }
  return false;
}

export const mkVoolCloudModel = (id, displayName) => Object.freeze({
  provider: 'vool_cloud', name: id, display_name: displayName, maker_slug: 'vool', maker: 'VOOL Spark',
  is_free: false, is_stealth_or_trial: false, pricing_prompt_per_1m: null, pricing_completion_per_1m: null,
  pricing_cache_read_per_1m: null, pricing_cache_write_per_1m: null, digest: null, size_bytes: null,
  details: Object.freeze({ format: 'cloud_api', family: 'vool', parameter_size: null, quantization_level: null, runner: 'vool_cloud' }),
  capabilities: Object.freeze(['completion', 'tools', 'vision', 'thinking']),
  context_length: 200000, tool_context_length: id === 'vool/frontier' ? 160000 : 130000,
  context_length_verified: true, is_embedding: false,
  supports_tools: true, supports_thinking: true, supports_vision: true, supports_explicit_cache_control: true,
});

export const VOOL_CLOUD_DEFAULT_MODELS = Object.freeze([
  mkVoolCloudModel('vool/mind', 'VOOL Mind (Auto)'),
  mkVoolCloudModel('vool/fast', 'VOOL Fast'),
  mkVoolCloudModel('vool/frontier', 'VOOL Frontier'),
]);

export const VOOL_CLOUD_BUILTIN_MODELS = Object.freeze([
  ...VOOL_CLOUD_DEFAULT_MODELS,
  mkVoolCloudModel('vool/auto', 'VOOL Mind (Auto)'),
]);

export function resolveOpenRouterCacheStrategy({ model = '', cacheMode = 'auto', baseUrl = '', modelInfo = null } = {}) {
  if (String(cacheMode || 'auto').toLowerCase() === 'off') {
    return { mode: 'explicit_markers_off', explicit_breakpoints: false, supports_implicit_prefix_cache: false };
  }
  const m = normalizeOpenRouterModelId(model).toLowerCase();
  if (/^vool\/(?:mind|auto|fast|frontier)$/.test(m)) {
    return isVerifiedExplicitCacheEndpoint({ baseUrl, modelInfo })
      ? { mode: 'anthropic_ephemeral_breakpoints', explicit_breakpoints: true, supports_implicit_prefix_cache: true }
      : { mode: 'custom_endpoint_unverified', explicit_breakpoints: false, supports_implicit_prefix_cache: false };
  }
  if (/^anthropic\/claude-/.test(m)) {
    return isVerifiedExplicitCacheEndpoint({ baseUrl, modelInfo })
      ? { mode: 'anthropic_ephemeral_breakpoints', explicit_breakpoints: true, supports_implicit_prefix_cache: false }
      : { mode: 'custom_endpoint_unverified', explicit_breakpoints: false, supports_implicit_prefix_cache: false };
  }
  if (/^google\/gemini/.test(m)) {
    const lacksCacheControlParam =
      Array.isArray(modelInfo?.supported_parameters) &&
      modelInfo.supported_parameters.length > 0 &&
      !modelInfo.supported_parameters.includes('cache_control');
    if (/^google\/gemini-(?:4-|helium|nano-banana)/.test(m) || lacksCacheControlParam) {
      return { mode: 'implicit_prefix_stable_order', explicit_breakpoints: false, supports_implicit_prefix_cache: true };
    }
    return isVerifiedExplicitCacheEndpoint({ baseUrl, modelInfo })
      ? { mode: 'gemini_ephemeral_breakpoints', explicit_breakpoints: true, supports_implicit_prefix_cache: true }
      : { mode: 'custom_endpoint_unverified', explicit_breakpoints: false, supports_implicit_prefix_cache: false };
  }
  if (/^tencent\/hy/.test(m)) {
    return isVerifiedExplicitCacheEndpoint({ baseUrl, modelInfo })
      ? { mode: 'tencent_ephemeral_breakpoints', explicit_breakpoints: true, supports_implicit_prefix_cache: false }
      : { mode: 'custom_endpoint_unverified', explicit_breakpoints: false, supports_implicit_prefix_cache: false };
  }
  if (/^(?:openai|deepseek|qwen|z-ai|moonshotai|minimax|meta|meta-llama|typesafe|nvidia|x-ai|mistralai|cohere|amazon|liquid|stepfun-ai|bytedance|arcee-ai|perplexity|microsoft|ai21)\//.test(m)) {
    return { mode: 'implicit_prefix_stable_order', explicit_breakpoints: false, supports_implicit_prefix_cache: true };
  }
  return { mode: 'none_unsupported', explicit_breakpoints: false, supports_implicit_prefix_cache: false };
}

const MAKER_DISPLAY = {
  anthropic: 'Anthropic (Claude)', openai: 'OpenAI', google: 'Google (Gemini)', qwen: 'Qwen',
  deepseek: 'DeepSeek', 'meta-llama': 'Meta (Llama)', mistralai: 'Mistral', 'x-ai': 'xAI (Grok)',
  cohere: 'Cohere', nvidia: 'NVIDIA', perplexity: 'Perplexity', microsoft: 'Microsoft',
  moonshotai: 'Moonshot (Kimi)', 'z-ai': 'Z.ai (GLM)', minimax: 'MiniMax', amazon: 'Amazon',
  nousresearch: 'Nous Research', openrouter: 'OpenRouter',
};

export function mapOpenRouterCatalogModels(rawList, { providerId = 'openrouter', baseUrl = '' } = {}) {
  const isLocalOpenAi = providerId === 'local_openai';
  const filteredRaw = isLocalOpenAi ? rawList : rawList.filter((m) => !isNonChatOpenRouterModel(m));
  return filteredRaw.slice(0, 1000).map((m) => {
    const id = String(m.id || ''), displayName = String(m.name || id);
    const cleanIdForMaker = normalizeOpenRouterModelId(id);
    const makerSlug = (cleanIdForMaker.includes('/') ? cleanIdForMaker.split('/')[0] : 'openrouter').toLowerCase();
    const makerLabel = MAKER_DISPLAY[makerSlug] || makerSlug.split(/[-_]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    const promptPrice = m.pricing?.prompt != null ? Number(m.pricing.prompt) : NaN;
    const compPrice = m.pricing?.completion != null ? Number(m.pricing.completion) : NaN;
    const cacheReadPrice = m.pricing?.input_cache_read != null ? Number(m.pricing.input_cache_read) : NaN;
    const cacheWritePrice = m.pricing?.input_cache_write != null ? Number(m.pricing.input_cache_write) : NaN;
    const toPer1M = (p) => (Number.isFinite(p) && p >= 0 ? Number((p * 1e6).toFixed(4)) : null);
    const isZeroCost = Number.isFinite(promptPrice) && Number.isFinite(compPrice) && promptPrice === 0 && compPrice === 0;
    const isStealthOrTrial = Boolean(
      isZeroCost && !id.endsWith(':free') &&
        (/(?:alpha|beta|stealth|trial|cloaked|preview|free)/i.test(id) || /(?:alpha|beta|stealth|trial|cloaked|free)/i.test(displayName) || makerSlug === 'openrouter'),
    );
    const isFree = Boolean(id.endsWith(':free') || isZeroCost || /\(free\)\s*$/i.test(displayName));
    const ctx = typeof m.context_length === 'number' && m.context_length > 0 ? m.context_length : null;
    const supportedParams = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
    const modality = String(m.architecture?.modality || '').toLowerCase();
    const inputMods = Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : [];
    const supportsTools = supportedParams.length === 0 ? true : supportedParams.includes('tools');
    const supportsVision = inputMods.includes('image') || modality.includes('image');
    const supportsThinking = supportedParams.includes('reasoning') || supportedParams.includes('include_reasoning');
    const supportsExplicitCacheControl = Boolean(
      supportedParams.includes('cache_control') ||
        (m.pricing && (m.pricing.input_cache_read != null || m.pricing.input_cache_write != null)),
    );
    const caps = ['completion'];
    if (supportsTools) caps.push('tools');
    if (supportsVision) caps.push('vision');
    if (supportsThinking) caps.push('thinking');
    const localRunner = !isLocalOpenAi ? 'openrouter' : baseUrl.includes(':1234') ? 'lmstudio' : baseUrl.includes(':8080') ? 'llama.cpp' : 'local_openai';
    const isEmbedding = isLocalOpenAi ? /(?:^|\/|[-_:])(?:embed|embedding|bge-|nomic-embed|mxbai-embed|snowflake-arctic-embed)/i.test(id) : false;
    const localCtxRaw = m.context_length ?? m.max_context_length ?? m.n_ctx ?? m.meta?.n_ctx_train ?? null;
    const effectiveCtx = typeof localCtxRaw === 'number' && localCtxRaw > 0 ? localCtxRaw : ctx;
    return {
      provider: isLocalOpenAi ? 'local_openai' : 'openrouter',
      name: id, display_name: displayName, maker_slug: makerSlug,
      maker: isLocalOpenAi ? (localRunner === 'lmstudio' ? 'LM Studio (Local)' : localRunner === 'llama.cpp' ? 'llama.cpp (Local)' : 'Local OpenAI') : makerLabel,
      is_free: isLocalOpenAi ? true : isFree,
      is_stealth_or_trial: isLocalOpenAi ? false : isStealthOrTrial,
      pricing_prompt_per_1m: isLocalOpenAi ? 0 : toPer1M(promptPrice),
      pricing_completion_per_1m: isLocalOpenAi ? 0 : toPer1M(compPrice),
      pricing_cache_read_per_1m: isLocalOpenAi ? 0 : toPer1M(cacheReadPrice),
      pricing_cache_write_per_1m: isLocalOpenAi ? 0 : toPer1M(cacheWritePrice),
      digest: null, size_bytes: null,
      details: { format: isLocalOpenAi ? 'local_openai' : 'cloud_api', family: makerSlug, parameter_size: null, quantization_level: null, runner: localRunner },
      capabilities: caps, supported_parameters: supportedParams, context_length: effectiveCtx, context_length_verified: effectiveCtx !== null,
      is_embedding: isEmbedding, supports_tools: !isEmbedding && supportsTools,
      supports_thinking: isLocalOpenAi ? supportsThinking || /(?:qwen3|deepseek-r1|gpt-oss|qwq|r1)/i.test(id) : supportsThinking,
      supports_vision: supportsVision,
      supports_explicit_cache_control: isLocalOpenAi ? false : supportsExplicitCacheControl,
    };
  });
}
