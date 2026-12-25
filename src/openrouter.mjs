import crypto from 'node:crypto';
import { StreamingThinkScrubber } from './ollama.mjs';
import { normalizeReportedUsage } from './budget.mjs';
import { APP_VERSION, isLoopbackOpenAiUrl } from './config.mjs';

const VOOL_SEMVER = String(APP_VERSION || '0.40.0').split('-')[0];
const PROCESS_BOOT_SALT = crypto.randomBytes(16).toString('hex');

export { isLoopbackOpenAiUrl };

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
  if (
    /(?:^|\/)(?:lyria(?:[-_0-9.]|$)|whisper(?:[-_0-9.]|$)|tts(?:[-_0-9.]|$)|flux(?:[-_0-9.]|$)|stable-diffusion|dall-e|imagen(?:[-_0-9.]|$)|veo(?:[-_0-9.]|$)|sora(?:[-_0-9.]|$))/i.test(
      id,
    )
  ) {
    return true;
  }
  if (/(?:^|\/|[-_:])(?:embed|embedding|rerank|bge-|nomic-embed|mxbai-embed|snowflake-arctic-embed)/i.test(id)) {
    return true;
  }
  return false;
}

function isVerifiedExplicitCacheEndpoint({ baseUrl = '', modelInfo = null } = {}) {
  if (modelInfo?.supports_explicit_cache_control === true) {
    return true;
  }
  const raw = String(baseUrl || '').trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' && (u.hostname === 'openrouter.ai' || u.hostname === 'api.openrouter.ai')) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Strictly capability-gated prompt caching strategy resolver for OpenRouter-compatible models.
 * - `cacheMode === 'off'`: VOOL emits zero explicit `cache_control` markers (`explicit_markers_off`).
 *   Note: application flags cannot disable external/provider-native implicit caching.
 * - Anthropic Claude models (`anthropic/claude-*`) on VERIFIED endpoints only (official openrouter.ai
 *   or `/models` explicitly advertising `cache_control` / cache pricing): supports explicit
 *   `cache_control: { type: 'ephemeral' }` ONLY on the validated public/app-owned static system prefix.
 * - Custom/unverified OpenRouter-compatible endpoints: zero `cache_control` markers (`custom_endpoint_unverified`).
 * - Implicit-prefix-caching providers (OpenAI, Gemini, DeepSeek, Qwen): benefit from canonical prefix
 *   ordering with zero non-standard flags (`implicit_prefix_stable_order`).
 * - Unknown/custom models: zero `cache_control` flags (`none_unsupported`).
 */
export function resolveOpenRouterCacheStrategy({
  model = '',
  cacheMode = 'auto',
  baseUrl = '',
  modelInfo = null,
} = {}) {
  if (String(cacheMode || 'auto').toLowerCase() === 'off') {
    return {
      mode: 'explicit_markers_off',
      explicit_breakpoints: false,
      supports_implicit_prefix_cache: false,
    };
  }
  const m = normalizeOpenRouterModelId(model).toLowerCase();
  if (/^anthropic\/claude-/.test(m)) {
    return isVerifiedExplicitCacheEndpoint({ baseUrl, modelInfo })
      ? { mode: 'anthropic_ephemeral_breakpoints', explicit_breakpoints: true, supports_implicit_prefix_cache: false }
      : { mode: 'custom_endpoint_unverified', explicit_breakpoints: false, supports_implicit_prefix_cache: false };
  }
  if (/^google\/gemini/.test(m)) {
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
  return {
    mode: 'none_unsupported',
    explicit_breakpoints: false,
    supports_implicit_prefix_cache: false,
  };
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * OpenRouter-compatible OpenAI Chat Completions streaming provider.
 * Implements the exact same runtime interface as OllamaClient so local and
 * optional cloud models share ONE conversation/tool/permission stack.
 *
 * Zero silent cloud fallback: only invoked when the chat's explicit provider is
 * 'openrouter' and a valid key exists in SecretStore.
 */
let _cloudHttpsDispatcher;
export function getCloudHttpsDispatcher(url) {
  if (!String(url || '').startsWith('https://')) return undefined;
  if (_cloudHttpsDispatcher === undefined) {
    try { new Response(); const C = globalThis[Symbol.for('undici.globalDispatcher.1')]?.constructor; _cloudHttpsDispatcher = C ? new C({ keepAliveTimeout: 55_000, keepAliveMaxTimeout: 300_000 }) : null; } catch { _cloudHttpsDispatcher = null; }
  }
  return _cloudHttpsDispatcher || undefined;
}
export const DEFAULT_OPENROUTER_REFERER = 'https://vool.dev';
export const DEFAULT_OPENROUTER_TITLE = 'VOOL';
export const DEFAULT_OPENROUTER_CATEGORIES = 'personal-agent,programming-app';
const MODELS_CACHE_TTL_MS = 15 * 60_000;

export class OpenRouterClient {
  constructor({
    baseUrl = 'https://openrouter.ai/api/v1',
    secretStore,
    providerId = 'openrouter',
    allowKeylessLoopback = false,
    appTitle = process.env.VOOL_OPENROUTER_TITLE || DEFAULT_OPENROUTER_TITLE,
    appReferer = process.env.VOOL_OPENROUTER_REFERER || DEFAULT_OPENROUTER_REFERER,
    appCategories = process.env.VOOL_OPENROUTER_CATEGORIES || DEFAULT_OPENROUTER_CATEGORIES,
    retryOptions = {},
  } = {}) {
    this.providerId = String(providerId || 'openrouter').toLowerCase();
    this.allowKeylessLoopback = Boolean(allowKeylessLoopback || this.providerId === 'local_openai');
    const defaultBase =
      this.providerId === 'local_openai' ? 'http://127.0.0.1:1234/v1' : 'https://openrouter.ai/api/v1';
    const cleanBase = String(baseUrl || defaultBase).replace(/\/+$/, '');
    if (this.providerId === 'local_openai' && !isLoopbackOpenAiUrl(cleanBase)) {
      throw new Error('local_openai base URL must be a local loopback address (127.0.0.1, localhost, or [::1]).');
    }
    this.baseUrl = cleanBase;
    this.secretStore = secretStore;
    this.appTitle = String(appTitle || DEFAULT_OPENROUTER_TITLE).trim() || DEFAULT_OPENROUTER_TITLE;
    this.appReferer = String(appReferer || DEFAULT_OPENROUTER_REFERER).trim() || DEFAULT_OPENROUTER_REFERER;
    this.appCategories =
      String(appCategories || DEFAULT_OPENROUTER_CATEGORIES).trim() || DEFAULT_OPENROUTER_CATEGORIES;
    this.modelsCache = null;
    this.modelsCacheAt = 0;
    this._bgRefreshPromise = null;
    this.retryOptions = {
      maxRetries: Math.max(0, Math.min(4, Number(retryOptions.maxRetries ?? 2))),
      baseBackoffMs: Math.max(10, Number(retryOptions.baseBackoffMs ?? 300)),
      maxBackoffMs: Math.max(50, Number(retryOptions.maxBackoffMs ?? 15_000)),
    };
  }

  #parseRetryAfterMs(headerVal) {
    if (!headerVal) return null;
    const trimmed = String(headerVal).trim();
    if (!trimmed) return null;
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.round(secs * 1000);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return Math.max(0, parsed - Date.now());
    }
    return null;
  }

  #abortableSleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    if (signal?.aborted) {
      const err = new Error('Aborted during rate-limit backoff.');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      const onAbort = () => {
        clearTimeout(timer);
        const err = new Error('Aborted during rate-limit backoff.');
        err.name = 'AbortError';
        reject(err);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  setBaseUrl(url) {
    const clean = String(url || '').trim().replace(/\/+$/, '');
    if (!clean) return;
    if (this.providerId === 'local_openai' && !isLoopbackOpenAiUrl(clean)) {
      throw new Error('local_openai base URL must be a local loopback address (127.0.0.1, localhost, or [::1]).');
    }
    if (clean !== this.baseUrl) {
      this.baseUrl = clean;
      this.modelsCache = null;
      this.modelsCacheAt = 0;
    }
  }

  getApiKey() {
    if (this.providerId === 'local_openai') return null;
    return this.secretStore ? this.secretStore.getSecret('openrouter_api_key') : null;
  }

  isConfigured() {
    if (this.providerId === 'local_openai') {
      return isLoopbackOpenAiUrl(this.baseUrl);
    }
    if (this.allowKeylessLoopback && isLoopbackOpenAiUrl(this.baseUrl)) {
      return true;
    }
    return Boolean(this.getApiKey());
  }

  #headers(apiKey) {
    if (this.providerId === 'local_openai') {
      return {
        'Content-Type': 'application/json',
        'User-Agent': `VOOL/${VOOL_SEMVER}`,
        'X-Client-Name': 'VOOL',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      };
    }
    return {
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      'Content-Type': 'application/json',
      'User-Agent': `VOOL/${VOOL_SEMVER} (+https://vool.dev)`,
      'X-Client-Name': 'VOOL',
      'HTTP-Referer': this.appReferer,
      'X-OpenRouter-Title': this.appTitle,
      'X-OpenRouter-Categories': this.appCategories,
      'X-Title': this.appTitle,
    };
  }

  getCachedModel(modelName) {
    if (!modelName || !Array.isArray(this.modelsCache)) return null;
    const exact = this.modelsCache.find((m) => m.name === modelName);
    if (exact) return exact;
    const clean = normalizeOpenRouterModelId(modelName);
    return (
      this.modelsCache.find((m) => normalizeOpenRouterModelId(m.name) === clean) ||
      null
    );
  }

  async listModels({ refresh = false, allowStale = false, timeoutMs = null } = {}) {
    const effectiveTimeoutMs =
      typeof timeoutMs === 'number' && timeoutMs > 0
        ? timeoutMs
        : this.providerId === 'local_openai'
          ? 2000
          : 10_000;
    if (this.providerId === 'local_openai' && !isLoopbackOpenAiUrl(this.baseUrl)) {
      throw new Error('local_openai base URL must be a local loopback address.');
    }
    const apiKey = this.getApiKey();
    const keylessOk = this.allowKeylessLoopback && isLoopbackOpenAiUrl(this.baseUrl);
    if (!apiKey && !keylessOk) return [];
    const ttlMs = this.providerId === 'local_openai' ? 15_000 : MODELS_CACHE_TTL_MS;
    const stale = Date.now() - this.modelsCacheAt > ttlMs;
    if (!refresh && this.modelsCache) {
      if (!stale) return this.modelsCache;
      if (allowStale) {
        if (!this._bgRefreshPromise) {
          this._bgRefreshPromise = this.listModels({ refresh: true, timeoutMs: effectiveTimeoutMs })
            .catch(() => {})
            .finally(() => {
              this._bgRefreshPromise = null;
            });
        }
        return this.modelsCache;
      }
    }

    const labelPrefix = this.providerId === 'local_openai' ? 'Local OpenAI' : 'OpenRouter';
    const res = await fetch(`${this.baseUrl}/models`, {
      headers: this.#headers(apiKey),
      signal: AbortSignal.timeout(effectiveTimeoutMs),
      dispatcher: getCloudHttpsDispatcher(this.baseUrl),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const msg = `${labelPrefix} /models HTTP ${res.status}: ${txt.slice(0, 200)}`;
      throw new Error(this.secretStore ? this.secretStore.redactText(msg) : msg);
    }
    const payload = await res.json();
    const rawList = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];

    const MAKER_DISPLAY = {
      anthropic: 'Anthropic (Claude)',
      openai: 'OpenAI',
      google: 'Google (Gemini)',
      qwen: 'Qwen',
      deepseek: 'DeepSeek',
      'meta-llama': 'Meta (Llama)',
      mistralai: 'Mistral',
      'x-ai': 'xAI (Grok)',
      cohere: 'Cohere',
      nvidia: 'NVIDIA',
      perplexity: 'Perplexity',
      microsoft: 'Microsoft',
      moonshotai: 'Moonshot (Kimi)',
      'z-ai': 'Z.ai (GLM)',
      minimax: 'MiniMax',
      amazon: 'Amazon',
      nousresearch: 'Nous Research',
      openrouter: 'OpenRouter',
    };

    const filteredRaw =
      this.providerId === 'local_openai' ? rawList : rawList.filter((m) => !isNonChatOpenRouterModel(m));
    const models = filteredRaw.slice(0, 1000).map((m) => {
      const id = String(m.id || '');
      const displayName = String(m.name || id);
      const cleanIdForMaker = normalizeOpenRouterModelId(id);
      const makerSlug = (cleanIdForMaker.includes('/') ? cleanIdForMaker.split('/')[0] : 'openrouter').toLowerCase();
      const makerLabel =
        MAKER_DISPLAY[makerSlug] ||
        makerSlug
          .split(/[-_]+/)
          .filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');
      const promptPrice = m.pricing?.prompt !== undefined && m.pricing?.prompt !== null ? Number(m.pricing.prompt) : NaN;
      const compPrice =
        m.pricing?.completion !== undefined && m.pricing?.completion !== null ? Number(m.pricing.completion) : NaN;
      const promptPer1M = Number.isFinite(promptPrice) && promptPrice >= 0 ? Number((promptPrice * 1e6).toFixed(4)) : null;
      const compPer1M = Number.isFinite(compPrice) && compPrice >= 0 ? Number((compPrice * 1e6).toFixed(4)) : null;
      const isZeroCost = Number.isFinite(promptPrice) && Number.isFinite(compPrice) && promptPrice === 0 && compPrice === 0;
      const isStealthOrTrial = Boolean(
        isZeroCost &&
          !id.endsWith(':free') &&
          (/(?:alpha|beta|stealth|trial|cloaked|preview|free)/i.test(id) ||
            /(?:alpha|beta|stealth|trial|cloaked|free)/i.test(displayName) ||
            makerSlug === 'openrouter'),
      );
      const isFree = Boolean(id.endsWith(':free') || isZeroCost || /\(free\)\s*$/i.test(displayName));
      const ctx = typeof m.context_length === 'number' && m.context_length > 0 ? m.context_length : null;
      const supportedParams = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
      const modality = String(m.architecture?.modality || '').toLowerCase();
      const inputMods = Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : [];
      const supportsTools = supportedParams.length === 0 ? true : supportedParams.includes('tools');
      const supportsVision = inputMods.includes('image') || modality.includes('image');
      const supportsThinking =
        supportedParams.includes('reasoning') || supportedParams.includes('include_reasoning');
      const supportsExplicitCacheControl = Boolean(
        supportedParams.includes('cache_control') ||
          (m.pricing &&
            ((m.pricing.input_cache_read !== undefined && m.pricing.input_cache_read !== null) ||
              (m.pricing.input_cache_write !== undefined && m.pricing.input_cache_write !== null))),
      );

      const caps = ['completion'];
      if (supportsTools) caps.push('tools');
      if (supportsVision) caps.push('vision');
      if (supportsThinking) caps.push('thinking');

      const isLocalOpenAi = this.providerId === 'local_openai';
      const localRunner = !isLocalOpenAi
        ? 'openrouter'
        : this.baseUrl.includes(':1234')
          ? 'lmstudio'
          : this.baseUrl.includes(':8080')
            ? 'llama.cpp'
            : 'local_openai';
      const isEmbedding = isLocalOpenAi
        ? /(?:^|\/|[-_:])(?:embed|embedding|bge-|nomic-embed|mxbai-embed|snowflake-arctic-embed)/i.test(id)
        : false;
      const localCtxRaw = m.context_length ?? m.max_context_length ?? m.n_ctx ?? m.meta?.n_ctx_train ?? null;
      const effectiveCtx =
        typeof localCtxRaw === 'number' && localCtxRaw > 0 ? localCtxRaw : ctx;

      return {
        provider: isLocalOpenAi ? 'local_openai' : 'openrouter',
        name: id,
        display_name: displayName,
        maker_slug: makerSlug,
        maker: isLocalOpenAi
          ? localRunner === 'lmstudio'
            ? 'LM Studio (Local)'
            : localRunner === 'llama.cpp'
              ? 'llama.cpp (Local)'
              : 'Local OpenAI'
          : makerLabel,
        is_free: isLocalOpenAi ? true : isFree,
        is_stealth_or_trial: isLocalOpenAi ? false : isStealthOrTrial,
        pricing_prompt_per_1m: isLocalOpenAi ? 0 : promptPer1M,
        pricing_completion_per_1m: isLocalOpenAi ? 0 : compPer1M,
        digest: null,
        size_bytes: null,
        details: {
          format: isLocalOpenAi ? 'local_openai' : 'cloud_api',
          family: makerSlug,
          parameter_size: null,
          quantization_level: null,
          runner: localRunner,
        },
        capabilities: caps,
        context_length: effectiveCtx,
        context_length_verified: effectiveCtx !== null,
        is_embedding: isEmbedding,
        supports_tools: !isEmbedding && supportsTools,
        supports_thinking: isLocalOpenAi
          ? supportsThinking || /(?:qwen3|deepseek-r1|gpt-oss|qwq|r1)/i.test(id)
          : supportsThinking,
        supports_vision: supportsVision,
        supports_explicit_cache_control: isLocalOpenAi ? false : supportsExplicitCacheControl,
      };
    });

    this.modelsCache = models;
    this.modelsCacheAt = Date.now();
    return models;
  }

  formatMessagesForTest(messages, opts = {}) {
    return this.#formatMessages(messages, opts);
  }

  #formatMessages(messages, { strategy = null, systemPrefixSplit = null, cacheMode = 'auto' } = {}) {
    const useExplicitBreakpoints = Boolean(strategy?.explicit_breakpoints), normCacheMode = String(cacheMode || 'auto').toLowerCase();
    const list = Array.isArray(messages) ? messages : [];
    let hasSafeBreakpoint1 = false, hasVolatileSystemTail = false, hasPersonalMemoryInTail = false;
    const bp2Prefix = list.length <= 2 ? list : list.slice(0, -1);
    const hasPrivateMemoryInPayload = bp2Prefix.some((m) => typeof m?.content === 'string' && /\[(?:Relevant (?:local profile notes|personal memory)|Opted-in due follow-up)/i.test(m.content));
    const hasAttachmentInPayload = bp2Prefix.some((m) => (Array.isArray(m?.images) && m.images.length > 0) || m?.name === 'attachment_read' || (typeof m?.content === 'string' && /\[(?:Chat|Turn) attachment(?::|\s+id=)/i.test(m.content)) || (Array.isArray(m?.content) && m.content.some((p) => p?.type === 'image_url')));

    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      const m = list[i];
      if (i === 0 && m.role === 'system' && useExplicitBreakpoints && typeof m.content === 'string' && m.content.length > 0) {
        const candidate =
          typeof systemPrefixSplit?.staticPrefix === 'string' && systemPrefixSplit.staticPrefix.length > 0
            ? systemPrefixSplit.staticPrefix
            : null;
        const exactMatch =
          candidate !== null &&
          (m.content === candidate || m.content.startsWith(`${candidate}\n\n`));
        if (exactMatch) {
          const tail = m.content.slice(candidate.length).replace(/^\n+/, '');
          hasSafeBreakpoint1 = true; hasVolatileSystemTail = Boolean(tail); hasPersonalMemoryInTail = /Active owner-stated personal preferences:/i.test(tail);
          const blocks = [{ type: 'text', text: candidate, cache_control: { type: 'ephemeral' } }];
          if (tail) blocks.push({ type: 'text', text: tail });
          out.push({ role: 'system', content: blocks });
        } else {
          out.push({ role: 'system', content: m.content });
        }
      } else if (m.role === 'user' && Array.isArray(m.images) && m.images.length > 0) {
        const parts = [];
        if (m.content) parts.push({ type: 'text', text: String(m.content) });
        for (const img of m.images) {
          const mime = img.mime_type || 'image/png';
          const b64 = typeof img === 'string' ? img : img.base64;
          parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } });
        }
        out.push({ role: 'user', content: parts });
      } else if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        out.push({
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.tool_calls.map((tc, idx) => ({
            id: tc.id || `call_${idx + 1}`,
            type: 'function',
            function: {
              name: tc.function?.name || tc.name,
              arguments:
                typeof tc.function?.arguments === 'string'
                  ? tc.function.arguments
                  : JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {}),
            },
          })),
        });
      } else if (m.role === 'tool') {
        out.push({
          role: 'tool',
          tool_call_id: m.tool_call_id || m.id || 'call_1',
          name: m.name || undefined,
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? {}),
        });
      } else {
        out.push({ role: m.role, content: typeof m.content === 'string' ? m.content : String(m.content ?? '') });
      }
    }
    const allowAutoBp2 = !hasPersonalMemoryInTail && !hasPrivateMemoryInPayload && !hasAttachmentInPayload;
    if (useExplicitBreakpoints && hasSafeBreakpoint1 && out.length >= 2 && (normCacheMode === 'conversation' || (normCacheMode === 'auto' && allowAutoBp2))) {
      const startIdx = out.length === 2 ? 1 : out.length - 2;
      for (let idx = startIdx; idx >= 1; idx -= 1) {
        const msg = out[idx];
        if (msg.role === 'tool') continue;
        if (typeof msg.content === 'string' && msg.content.trim().length > 0) { msg.content = [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }]; break; }
        const tb = Array.isArray(msg.content) ? [...msg.content].reverse().find((p) => p?.type === 'text' && typeof p.text === 'string' && p.text.trim().length > 0) : null;
        if (tb) { tb.cache_control = { type: 'ephemeral' }; break; }
      }
    }
    return out;
  }

  async streamChat({
    chatId = null,
    model,
    modelInfo = null,
    messages,
    tools = null,
    think = undefined,
    options = {},
    signal = null,
    baseUrl = null,
    apiKey = null,
    cacheMode = 'auto',
    systemPrefixSplit = null,
    beforeAttempt = null,
    onDelta = () => {},
    onRetry = null,
  }) {
    // Pin destination endpoint and credential per request so concurrent settings updates
    // NEVER redirect an in-flight or 429-backed-off request/payload/key to another host.
    const isLocalOpenAi = this.providerId === 'local_openai';
    const defaultStreamBase = isLocalOpenAi ? 'http://127.0.0.1:1234/v1' : 'https://openrouter.ai/api/v1';
    const pinnedBaseUrl = String(baseUrl || this.baseUrl || defaultStreamBase).trim().replace(/\/+$/, '');
    if (isLocalOpenAi && !isLoopbackOpenAiUrl(pinnedBaseUrl)) {
      throw new Error('local_openai base URL must be a local loopback address (127.0.0.1, localhost, or [::1]).');
    }
    const pinnedApiKey = apiKey || this.getApiKey();
    const keylessOk = this.allowKeylessLoopback && isLoopbackOpenAiUrl(pinnedBaseUrl);
    if (!pinnedApiKey && !keylessOk) {
      throw new Error('OpenRouter API key is not configured. Add it in Settings or switch to Local Ollama.');
    }

    const effectiveModelInfo =
      modelInfo ||
      (pinnedBaseUrl === this.baseUrl ? this.getCachedModel(model) : null);

    const started = performance.now();
    let ttftMs = null;
    const markFirstToken = () => {
      if (ttftMs === null) ttftMs = Math.round(performance.now() - started);
    };

    let currentMessages = messages;
    let currentTools = tools;
    let currentCacheMode = isLocalOpenAi ? 'off' : cacheMode;
    let currentSystemPrefixSplit = isLocalOpenAi ? null : systemPrefixSplit;
    let includeStreamOptions = true;
    let activeStrategy = resolveOpenRouterCacheStrategy({
      model,
      cacheMode: currentCacheMode,
      baseUrl: pinnedBaseUrl,
      modelInfo: effectiveModelInfo,
    });

    let reasoningOverrideMode = think === false ? 'none' : null;
    let maxTokensOverride = null;
    let creditClampUsed = false;
    const buildRequestBody = (msgs, tlist, strategy, sysSplit, cMode = currentCacheMode) => {
      const b = {
        model,
        messages: this.#formatMessages(msgs, { strategy, systemPrefixSplit: sysSplit, cacheMode: cMode }),
        stream: true,
        ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
      };
      if (!isLocalOpenAi && String(cMode || 'auto').toLowerCase() !== 'off' && chatId && isVerifiedExplicitCacheEndpoint({ baseUrl: pinnedBaseUrl, modelInfo: effectiveModelInfo })) {
        b.session_id = crypto.createHash('sha256').update(`${PROCESS_BOOT_SALT}:${chatId}`).digest('hex').slice(0, 24);
      }
      if (typeof options.temperature === 'number') b.temperature = options.temperature;
      if (typeof maxTokensOverride === 'number' && maxTokensOverride > 0) b.max_tokens = maxTokensOverride;
      else if (typeof options.num_predict === 'number' && options.num_predict > 0) b.max_tokens = options.num_predict;
      if (reasoningOverrideMode === 'none') {
        b.reasoning = { effort: 'none', exclude: true };
      } else if (reasoningOverrideMode === 'minimal') {
        b.reasoning = { effort: 'minimal' };
      }
      if (Array.isArray(tlist) && tlist.length > 0) {
        b.tools = tlist;
        b.tool_choice = 'auto';
      }
      return b;
    };

    const formatOpenRouterError = (status, errBody) => {
      const raw = String(errBody || '').trim();
      let friendly = '';
      try {
        const parsed = JSON.parse(raw);
        const errObj = parsed?.error || parsed;
        const metaRaw = typeof errObj?.metadata?.raw === 'string' ? errObj.metadata.raw.trim() : '';
        const providerName = typeof errObj?.metadata?.provider_name === 'string' ? errObj.metadata.provider_name.trim() : '';
        const baseMsg = typeof errObj?.message === 'string' ? errObj.message.trim() : '';
        const remedy = typeof errObj?.metadata?.remedy_hint === 'string' ? errObj.metadata.remedy_hint.trim() : '';
        if (metaRaw) {
          friendly = providerName ? `${metaRaw} (${providerName})` : metaRaw;
        } else if (baseMsg) {
          friendly = remedy ? `${baseMsg} ${remedy}` : baseMsg;
        }
      } catch {
        // non-JSON error body
      }
      const labelPrefix = isLocalOpenAi ? 'Local OpenAI' : 'OpenRouter';
      const text = (friendly || raw || 'Request failed').slice(0, 320);
      const formatted = `${labelPrefix} HTTP ${status}: ${text}`;
      return this.secretStore ? this.secretStore.redactText(formatted) : formatted;
    };

    let reportedModel = null;
    const abortedReturn = (retriesDone = 0, retryReason = null) => ({
      reportedModel,
      contentText: '',
      thinkingText: '',
      toolCalls: [],
      doneReason: 'cancelled',
      cacheStrategy: activeStrategy.mode,
      usage: {
        prompt_eval_count: null,
        prompt_eval_cached_count: null,
        prompt_eval_uncached_count: null,
        cache_write_tokens: null,
        provider_cost_usd: null,
        eval_count: null,
        usage_anomaly: null,
        load_duration_ns: null,
        prompt_eval_duration_ns: null,
        eval_duration_ns: null,
        total_duration_ns: null,
      },
      ttftMs: null,
      wallMs: Math.round(performance.now() - started),
      completedCleanly: false,
      aborted: true,
      retryCount: retriesDone,
      lastRetryReason: retryReason,
    });

    let maxRetries = this.retryOptions.maxRetries;
    let retryCount = 0;
    let lastRetryReason = null;
    let res = null;
    let reasoningFallbacksUsed = 0;
    let transientStreamRetries = 0;

    while (true) {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) {
        return abortedReturn(retryCount, lastRetryReason);
      }
      // Revalidate live cloud consent / API key / payload / cacheMode BEFORE every transmission and retransmission!
      if (typeof beforeAttempt === 'function') {
        const refreshed = await beforeAttempt({
          attempt,
          pinnedBaseUrl,
          messages: currentMessages,
          tools: currentTools,
        });
        if (refreshed?.abort) {
          return abortedReturn(retryCount, lastRetryReason);
        }
        if (Array.isArray(refreshed?.messages)) currentMessages = refreshed.messages;
        if (refreshed?.tools !== undefined) currentTools = refreshed.tools;
        if (refreshed?.cacheMode !== undefined) currentCacheMode = refreshed.cacheMode;
        if (refreshed?.systemPrefixSplit !== undefined) currentSystemPrefixSplit = refreshed.systemPrefixSplit;
      } else if (attempt > 0 && !this.isConfigured()) {
        const err = new Error('OpenRouter API key was removed before retry.');
        err.statusCode = 400;
        err.errorCode = 'provider_not_configured';
        err.retryCount = retryCount;
        throw err;
      }

      activeStrategy = resolveOpenRouterCacheStrategy({
        model,
        cacheMode: currentCacheMode,
        baseUrl: pinnedBaseUrl,
        modelInfo: effectiveModelInfo,
      });
      // P0-2: Reflect honest strategy when explicit breakpoints are intentionally suppressed
      // (e.g. active extensions present in body.tools or custom system_prompt -> empty staticPrefix).
      const hasSafeStaticPrefix =
        typeof currentSystemPrefixSplit?.staticPrefix === 'string' &&
        currentSystemPrefixSplit.staticPrefix.length > 0;
      if (activeStrategy.explicit_breakpoints && !hasSafeStaticPrefix) {
        activeStrategy = {
          mode: Array.isArray(currentTools) && currentTools.length > 0 ? 'explicit_markers_suppressed_unsafe_prefix' : 'below_explicit_floor_no_tools',
          explicit_breakpoints: false,
          supports_implicit_prefix_cache: false,
        };
      }
      const body = buildRequestBody(currentMessages, currentTools, activeStrategy, currentSystemPrefixSplit, currentCacheMode);

      try {
        res = await fetch(`${pinnedBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: this.#headers(pinnedApiKey),
          body: JSON.stringify(body),
          signal,
          dispatcher: getCloudHttpsDispatcher(pinnedBaseUrl),
        });
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          return abortedReturn(retryCount, lastRetryReason);
        }
        const connMsg = `${isLocalOpenAi ? 'Local OpenAI' : 'OpenRouter'} connection failed: ${err?.message || 'network error'}`;
        throw new Error(this.secretStore ? this.secretStore.redactText(connMsg) : connMsg);
      }

      if (res.status === 429 && attempt < maxRetries) {
        await res.text().catch(() => '');
        const rawRetryAfterMs = this.#parseRetryAfterMs(res.headers?.get?.('retry-after'));
        // NEVER clamp a server-requested longer Retry-After down and retry early!
        // Respect Retry-After within the bounded wait budget, or terminate honestly.
        if (rawRetryAfterMs !== null && rawRetryAfterMs > this.retryOptions.maxBackoffMs) {
          const waitSec = Math.ceil(rawRetryAfterMs / 1000);
          const capSec = Math.ceil(this.retryOptions.maxBackoffMs / 1000);
          const err = new Error(
            `OpenRouter HTTP 429: server requested Retry-After ${waitSec}s, which exceeds the bounded retry window (${capSec}s). Stopped honestly without retrying early.`,
          );
          err.statusCode = 429;
          err.errorCode = 'rate_limited';
          err.retryAfterMs = rawRetryAfterMs;
          err.retryCount = retryCount;
          throw err;
        }
        const expMs = Math.min(
          this.retryOptions.maxBackoffMs,
          Math.round(this.retryOptions.baseBackoffMs * Math.pow(2, attempt)),
        );
        const waitMs = rawRetryAfterMs !== null ? rawRetryAfterMs : expMs;
        retryCount += 1;
        lastRetryReason = `rate_limit_429_attempt_${retryCount}`;
        try {
          onRetry?.({ attempt: retryCount, status: 429, waitMs, retryAfterMs: rawRetryAfterMs });
        } catch {
          // ignore
        }
        try {
          await this.#abortableSleep(waitMs, signal);
        } catch (sleepErr) {
          if (sleepErr?.name === 'AbortError' || signal?.aborted) {
            return abortedReturn(retryCount, lastRetryReason);
          }
          throw sleepErr;
        }
        continue;
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        if (
          isLocalOpenAi &&
          res.status === 400 &&
          includeStreamOptions &&
          /stream_options|include_usage/i.test(errBody)
        ) {
          includeStreamOptions = false;
          attempt -= 1;
          continue;
        }
        // Deterministic protocol fallback for endpoints where reasoning cannot be disabled
        // (e.g. OpenRouter HTTP 400: "Reasoning is mandatory for this endpoint and cannot be disabled.")
        if (
          res.status === 400 &&
          reasoningOverrideMode &&
          reasoningFallbacksUsed < 2 &&
          /reasoning.*mandatory|cannot be disabled|invalid.*effort|unsupported.*reasoning|effort.*none/i.test(errBody)
        ) {
          reasoningFallbacksUsed += 1;
          reasoningOverrideMode = reasoningOverrideMode === 'none' ? 'minimal' : null;
          lastRetryReason = 'reasoning_param_fallback';
          attempt -= 1; // protocol fallback, do not consume 429 retry budget
          continue;
        }
        if (res.status === 402 && !isLocalOpenAi) {
          const affordMatch = errBody.match(/can only afford\s+(\d+)/i);
          const affordableTokens = affordMatch ? Number(affordMatch[1]) : 0;
          if (!creditClampUsed && Number.isFinite(affordableTokens) && affordableTokens >= 256) {
            creditClampUsed = true;
            maxTokensOverride = Math.max(256, Math.min(16_384, Math.floor(affordableTokens - 32)));
            lastRetryReason = 'affordability_max_tokens_clamp';
            attempt -= 1;
            continue;
          }
          const baseErr = formatOpenRouterError(402, errBody);
          const err = new Error(
            `${baseErr} — Top up at openrouter.ai/credits or switch the top provider dropdown to Local Ollama ($0) to continue right away.`,
          );
          err.statusCode = 402;
          err.errorCode = 'insufficient_credits';
          err.retryCount = retryCount;
          throw err;
        }
        const err = new Error(formatOpenRouterError(res.status, errBody));
        err.statusCode = res.status;
        if (res.status === 429) {
          err.errorCode = 'rate_limited';
          const rawRetryAfterMs = this.#parseRetryAfterMs(res.headers?.get?.('retry-after'));
          if (rawRetryAfterMs !== null) err.retryAfterMs = rawRetryAfterMs;
        }
        err.retryCount = retryCount;
        throw err;
      }
      break;
    }

    const scrubber = new StreamingThinkScrubber();
    let contentText = '';
    let thinkingText = '';
    let doneReason = null;
    let sawDone = false;
    let aborted = false;
    let streamErrorMessage = null;
    let streamErrorCode = null;
    let promptTokens = null;
    let cachedPromptTokens = null;
    let cacheWriteTokens = null;
    let providerCostUsd = null;
    let completionTokens = null;
    const toolAcc = new Map(); // index -> { id, name, argsStr }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const handleJson = (obj) => {
      if (obj.error && typeof obj.error === 'object') {
        streamErrorCode = numOrNull(obj.error.code);
        streamErrorMessage = formatOpenRouterError(streamErrorCode || 502, JSON.stringify({ error: obj.error }));
      }
      if (obj.model && !reportedModel) {
        reportedModel = obj.model;
        onDelta({ type: 'model', model: reportedModel });
      }
      if (obj.usage && typeof obj.usage === 'object') {
        const u = obj.usage;
        if (numOrNull(u.prompt_tokens) !== null) promptTokens = u.prompt_tokens;
        if (numOrNull(u.completion_tokens) !== null) completionTokens = u.completion_tokens;
        const reportedCached =
          numOrNull(u.prompt_tokens_details?.cached_tokens) ??
          numOrNull(u.cache_read_input_tokens) ??
          numOrNull(u.cached_tokens);
        if (reportedCached !== null) cachedPromptTokens = reportedCached;
        const reportedWrite =
          numOrNull(u.cache_creation_input_tokens) ??
          numOrNull(u.prompt_tokens_details?.cache_write_tokens);
        if (reportedWrite !== null) cacheWriteTokens = reportedWrite;
        if (numOrNull(u.cost) !== null) providerCostUsd = u.cost;
      }
      const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
      if (!choice) return;
      if (choice.finish_reason) doneReason = choice.finish_reason;
      const delta = choice.delta || {};

      const reasoningDelta = delta.reasoning || delta.reasoning_content || '';
      if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
        markFirstToken();
        thinkingText += reasoningDelta;
        onDelta({ type: 'thinking', text: reasoningDelta });
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        const { visible, thinking } = scrubber.feed(delta.content);
        if (thinking) {
          markFirstToken();
          thinkingText += thinking;
          onDelta({ type: 'thinking', text: thinking });
        }
        if (visible) {
          markFirstToken();
          contentText += visible;
          onDelta({ type: 'content', text: visible });
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          let idx = typeof tc.index === 'number' ? tc.index : 0;
          const existing = toolAcc.get(idx);
          // Isolate distinct tool calls if an upstream bridge reuses index 0 with a new tc.id
          if (
            existing &&
            tc.id &&
            existing.id &&
            tc.id !== existing.id &&
            (existing.name || existing.argsStr)
          ) {
            idx = Math.max(-1, ...toolAcc.keys()) + 1;
          }
          if (!toolAcc.has(idx)) {
            toolAcc.set(idx, { id: tc.id || `call_${idx + 1}`, name: '', argsStr: '' });
          }
          const entry = toolAcc.get(idx);
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') entry.argsStr += tc.function.arguments;
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx;
        while ((nlIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          if (!line || line.startsWith(':')) continue;
          if (!line.startsWith('data:')) continue;
          const payloadStr = line.slice(5).trim();
          if (payloadStr === '[DONE]') {
            sawDone = true;
            continue;
          }
          try {
            handleJson(JSON.parse(payloadStr));
          } catch {
            // ignore malformed partial SSE chunk
          }
        }
      }
      const { visible, thinking } = scrubber.flush();
      if (thinking) {
        thinkingText += thinking;
        onDelta({ type: 'thinking', text: thinking });
      }
      if (visible) {
        contentText += visible;
        onDelta({ type: 'content', text: visible });
      }
    } catch (err) {
      const msg = this.secretStore ? this.secretStore.redactText(err?.message || 'OpenRouter stream error') : (err?.message || 'OpenRouter stream error');
      if (err?.name === 'AbortError' || signal?.aborted) { aborted = true; doneReason = 'cancelled'; }
      else if (!contentText && toolAcc.size === 0 && transientStreamRetries < 2) { streamErrorMessage = msg; }
      else { throw new Error(msg); }
    } finally {
      reader.releaseLock();
    }

    const toolCalls = [];
    const sortedIndices = [...toolAcc.keys()].sort((a, b) => a - b);
    for (const idx of sortedIndices) {
      const entry = toolAcc.get(idx);
      if (!entry.name) continue;
      let parsedArgs = {};
      if (entry.argsStr.trim()) {
        try {
          const candidate = JSON.parse(entry.argsStr);
          // Keep non-object JSON or parse failures as raw string so extractToolProposals reports a clean parseError
          // instead of inventing a synthetic `{ _raw }` field that poisons tool handlers and model history.
          parsedArgs =
            candidate && typeof candidate === 'object' && !Array.isArray(candidate)
              ? candidate
              : entry.argsStr;
        } catch {
          parsedArgs = entry.argsStr;
        }
      }
      toolCalls.push({
        id: entry.id,
        function: {
          name: entry.name,
          arguments: parsedArgs,
        },
      });
    }

    const completedCleanly = !aborted && !streamErrorMessage && doneReason !== 'error' && (sawDone || doneReason !== null);
    const producedNothing = !contentText && !thinkingText && toolCalls.length === 0;
    const producedNoVisibleOrTools = !contentText && toolCalls.length === 0;
    if (!aborted && !completedCleanly && producedNoVisibleOrTools && transientStreamRetries < 2) {
      transientStreamRetries += 1;
      retryCount += 1;
      thinkingText = '';
      lastRetryReason = 'transient_stream_error_retry';
      try {
        await this.#abortableSleep(400 * transientStreamRetries, signal);
      } catch (sleepErr) {
        if (sleepErr?.name === 'AbortError' || signal?.aborted) {
          return abortedReturn(retryCount, lastRetryReason);
        }
        throw sleepErr;
      }
      continue;
    }
    if (!aborted && (streamErrorMessage || doneReason === 'error') && producedNothing) {
      const err = new Error(
        streamErrorMessage || 'OpenRouter stream terminated with provider error (finish_reason=error).',
      );
      err.statusCode = streamErrorCode || 502;
      err.retryCount = retryCount;
      throw err;
    }
    const normUsage = normalizeReportedUsage({
      promptTokens,
      cachedTokens: cachedPromptTokens,
      cacheWriteTokens,
      providerCostUsd,
      evalTokens: completionTokens,
    });

    return {
      reportedModel,
      contentText,
      thinkingText,
      toolCalls,
      doneReason: doneReason || (sawDone ? 'stop' : null),
      cacheStrategy: activeStrategy.mode,
      usage: {
        prompt_eval_count: normUsage.prompt_eval_count,
        prompt_eval_cached_count: normUsage.prompt_eval_cached_count,
        prompt_eval_uncached_count: normUsage.prompt_eval_uncached_count,
        cache_write_tokens: normUsage.cache_write_tokens,
        provider_cost_usd: normUsage.provider_cost_usd,
        eval_count: normUsage.eval_count,
        usage_anomaly: normUsage.usage_anomaly,
        load_duration_ns: null,
        prompt_eval_duration_ns: null,
        eval_duration_ns: null,
        total_duration_ns: null,
      },
      ttftMs,
      wallMs: Math.round(performance.now() - started),
      completedCleanly,
      aborted,
      retryCount,
      lastRetryReason,
    };
    }
  }
}
