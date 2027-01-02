import { StreamingThinkScrubber } from './ollama.mjs';
import { normalizeReportedUsage } from './budget.mjs';
import { deriveStableChatSessionId } from './cloud/session_identity.mjs';
import {
  buildVoolCloudClientSignalsHeader,
  classifyUpstreamHttpError,
  parseVoolCloudTelemetryHeaders,
} from './cloud/vool_cloud_protocol.mjs';
import {
  applyLocalOpenAiRequestCompat,
  extractLocalOpenAiTimings,
  maybeRecordLocalOpenAiFieldRejection,
} from './local/local_openai_discovery.mjs';
import { APP_VERSION, isLoopbackOpenAiUrl } from './config.mjs';
const VOOL_SEMVER = String(APP_VERSION || '0.40.0').split('-')[0];
export { isLoopbackOpenAiUrl };
import {
  VOOL_CLOUD_BUILTIN_MODELS,
  VOOL_CLOUD_DEFAULT_MODELS,
  isNonChatOpenRouterModel,
  isVerifiedExplicitCacheEndpoint,
  mapOpenRouterCatalogModels,
  mkVoolCloudModel,
  normalizeOpenRouterModelId,
  resolveOpenRouterCacheStrategy,
} from './cloud/openrouter_catalog.mjs';
export {
  VOOL_CLOUD_BUILTIN_MODELS,
  VOOL_CLOUD_DEFAULT_MODELS,
  isNonChatOpenRouterModel,
  isVerifiedExplicitCacheEndpoint,
  normalizeOpenRouterModelId,
  resolveOpenRouterCacheStrategy,
};
const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** OpenRouter-compatible OpenAI Chat Completions streaming provider (shares conversation/tool/permission stack with OllamaClient). */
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
const DIRECT_KEY_MAP = Object.freeze({ gemini: 'gemini_api_key', anthropic: 'anthropic_api_key', openai: 'openai_api_key', groq: 'groq_api_key', deepseek: 'deepseek_api_key', xai: 'xai_api_key' });
const DIRECT_LABEL_MAP = Object.freeze({ gemini: 'Google Gemini', anthropic: 'Anthropic', openai: 'OpenAI', groq: 'Groq', deepseek: 'DeepSeek', xai: 'xAI Grok' });
const MODELS_CACHE_TTL_MS = 15 * 60_000;
export class OpenRouterClient {
  constructor({
    baseUrl = '',
    secretStore,
    db = null,
    providerId = 'openrouter',
    allowKeylessLoopback = false,
    fetchImpl = null,
    appTitle = process.env.VOOL_OPENROUTER_TITLE || DEFAULT_OPENROUTER_TITLE,
    appReferer = process.env.VOOL_OPENROUTER_REFERER || DEFAULT_OPENROUTER_REFERER,
    appCategories = process.env.VOOL_OPENROUTER_CATEGORIES || DEFAULT_OPENROUTER_CATEGORIES,
    retryOptions = {},
  } = {}) {
    this.providerId = String(providerId || 'openrouter').toLowerCase();
    this.db = db || null;
    this.fetchImpl = fetchImpl || null;
    this.allowKeylessLoopback = Boolean(allowKeylessLoopback || this.providerId === 'local_openai');
    const defaultBase =
      this.providerId === 'local_openai'
        ? 'http://127.0.0.1:1234/v1'
        : this.providerId === 'vool_cloud'
          ? 'https://cloud.vool.dev/v1'
          : 'https://openrouter.ai/api/v1';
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
    const keyName = this.providerId === 'vool_cloud' ? 'vool_cloud_token' : DIRECT_KEY_MAP[this.providerId] || 'openrouter_api_key';
    return this.secretStore ? this.secretStore.getSecret(keyName) : null;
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
    if (DIRECT_KEY_MAP[this.providerId]) {
      return {
        'Content-Type': 'application/json',
        'User-Agent': `VOOL/${VOOL_SEMVER}`,
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      };
    }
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
    if (!modelName) return null;
    const pool = Array.isArray(this.modelsCache)
      ? this.modelsCache
      : this.providerId === 'vool_cloud'
        ? VOOL_CLOUD_BUILTIN_MODELS
        : null;
    if (!pool) return null;
    const exact = pool.find((m) => m.name === modelName);
    if (exact) return exact;
    const clean = normalizeOpenRouterModelId(modelName);
    const found = pool.find((m) => normalizeOpenRouterModelId(m.name) === clean);
    if (found) return found;
    return this.providerId === 'vool_cloud' ? VOOL_CLOUD_BUILTIN_MODELS.find((m) => m.name === clean) || null : null;
  }
  async listModels({ refresh = false, allowStale = false, timeoutMs = null } = {}) {
    if (this.providerId === 'vool_cloud') {
      const token = this.getApiKey();
      if (!token) return [...VOOL_CLOUD_DEFAULT_MODELS];
      if (!refresh && this.modelsCache && Date.now() - this.modelsCacheAt <= MODELS_CACHE_TTL_MS) return this.modelsCache;
      try {
        const doFetch = this.fetchImpl || fetch;
        const res = await doFetch(`${this.baseUrl}/models`, {
          headers: this.#headers(token),
          signal: AbortSignal.timeout(typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 6000),
          dispatcher: getCloudHttpsDispatcher(this.baseUrl),
        });
        if (!res.ok) return [...VOOL_CLOUD_DEFAULT_MODELS];
        const payload = await res.json().catch(() => ({}));
        const raw = Array.isArray(payload?.data) ? payload.data : [];
        const mapped = raw.map((m) => {
          const id = String(m.id || '').trim();
          const builtin = VOOL_CLOUD_BUILTIN_MODELS.find((b) => b.name === id);
          return mkVoolCloudModel(id, String(m.name && m.name !== id ? m.name : builtin?.display_name || m.name || id));
        }).filter((m) => m.name);
        const visible = mapped.some((m) => m.name === 'vool/mind') ? mapped.filter((m) => m.name !== 'vool/auto') : mapped;
        this.modelsCache = visible.length > 0 ? visible : [...VOOL_CLOUD_DEFAULT_MODELS];
        this.modelsCacheAt = Date.now();
        return this.modelsCache;
      } catch {
        return [...VOOL_CLOUD_DEFAULT_MODELS];
      }
    }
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
    const doFetch = this.fetchImpl || fetch;
    const res = await doFetch(`${this.baseUrl}/models`, {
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
    const models = mapOpenRouterCatalogModels(rawList, { providerId: this.providerId, baseUrl: this.baseUrl });
    this.modelsCache = models;
    this.modelsCacheAt = Date.now();
    return models;
  }
  formatMessagesForTest(messages, opts = {}) {
    return this.#formatMessages(messages, opts);
  }
  #formatMessages(messages, { strategy = null, systemPrefixSplit = null, cacheMode = 'auto', zdrSessionIsolated = false } = {}) {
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
            id: tc.id || tc.function?.id || `call_${idx + 1}`,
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
          ...(DIRECT_KEY_MAP[this.providerId] || !m.name ? {} : { name: m.name }),
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? {}),
        });
      } else {
        out.push({ role: m.role, content: typeof m.content === 'string' ? m.content : String(m.content ?? '') });
      }
    }
    const allowAutoBp2 =
      Boolean(zdrSessionIsolated) ||
      (!hasPersonalMemoryInTail && !hasPrivateMemoryInPayload && !hasAttachmentInPayload);
    const allowToolBp2 = strategy?.mode === 'anthropic_ephemeral_breakpoints';
    const isParallelToolAt = (arr, i) =>
      arr[i]?.role === 'tool' &&
      (arr[i - 1]?.role === 'tool' ||
        arr[i + 1]?.role === 'tool' ||
        (Array.isArray(arr[i - 1]?.tool_calls) && arr[i - 1].tool_calls.length > 1));
    const isPrivateOrAttachmentToolMsg = (m) =>
      m?.name === 'attachment_read' ||
      (typeof m?.content === 'string' &&
        /\[(?:Relevant (?:local profile notes|personal memory)|Opted-in due follow-up|(?:Chat|Turn) attachment(?::|\s+id=))/i.test(m.content));
    if (useExplicitBreakpoints && hasSafeBreakpoint1 && out.length >= 2 && (normCacheMode === 'conversation' || (normCacheMode === 'auto' && allowAutoBp2))) {
      const lastIdx = out.length - 1;
      const canMarkLastTool = allowToolBp2 && out[lastIdx]?.role === 'tool' && !isPrivateOrAttachmentToolMsg(out[lastIdx]);
      const startIdx = out.length === 2 || canMarkLastTool ? lastIdx : out.length - 2;
      for (let idx = startIdx; idx >= 1; idx -= 1) {
        const msg = out[idx];
        const isAllowedLastParallelTool = allowToolBp2 && idx === lastIdx && msg.role === 'tool';
        if (msg.role === 'tool' && (!allowToolBp2 || (!isAllowedLastParallelTool && isParallelToolAt(out, idx)) || isPrivateOrAttachmentToolMsg(msg))) continue;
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
    const isLocalOpenAi = this.providerId === 'local_openai';
    const isVoolCloud = this.providerId === 'vool_cloud';
    const isDirectOpenAi = Boolean(DIRECT_KEY_MAP[this.providerId]);
    const provDisplayLabel = DIRECT_LABEL_MAP[this.providerId] || (isLocalOpenAi ? 'Local OpenAI' : isVoolCloud ? 'VOOL Spark' : 'OpenRouter');
    const defaultStreamBase = isLocalOpenAi ? 'http://127.0.0.1:1234/v1' : isVoolCloud ? 'https://cloud.vool.dev/v1' : 'https://openrouter.ai/api/v1';
    const pinnedBaseUrl = String(baseUrl || this.baseUrl || defaultStreamBase).trim().replace(/\/+$/, '');
    const isVoolCloudEndpoint = isVoolCloud || /^https?:\/\/cloud\.vool\.dev(?:\/|$)/i.test(pinnedBaseUrl);
    if (isLocalOpenAi && !isLoopbackOpenAiUrl(pinnedBaseUrl)) {
      throw new Error('local_openai base URL must be a local loopback address (127.0.0.1, localhost, or [::1]).');
    }
    const pinnedApiKey = apiKey || this.getApiKey();
    const keylessOk = this.allowKeylessLoopback && isLoopbackOpenAiUrl(pinnedBaseUrl);
    if (!pinnedApiKey && !keylessOk) {
      const err = new Error(
        isVoolCloud
          ? 'VOOL Spark is not configured yet. Click Get VOOL Spark or switch to Local Ollama.'
          : `${provDisplayLabel} API key is not configured. Add it in Settings or switch to Local Ollama.`,
      );
      err.statusCode = 400;
      err.errorCode = 'provider_not_configured';
      throw err;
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
    let currentCacheMode = isLocalOpenAi || isDirectOpenAi ? 'off' : cacheMode;
    let currentSystemPrefixSplit = isLocalOpenAi || isDirectOpenAi ? null : systemPrefixSplit;
    let includeStreamOptions = true;
    let activeStrategy = resolveOpenRouterCacheStrategy({
      model,
      cacheMode: currentCacheMode,
      baseUrl: pinnedBaseUrl,
      modelInfo: effectiveModelInfo,
    });
    let reasoningOverrideMode = !isDirectOpenAi && think === false ? 'none' : null;
    let maxTokensOverride = null;
    let creditClampUsed = false;
    const buildRequestBody = (msgs, tlist, strategy, sysSplit, cMode = currentCacheMode) => {
      const attachSession =
        !isLocalOpenAi &&
        !isDirectOpenAi &&
        String(cMode || 'auto').toLowerCase() !== 'off' &&
        chatId &&
        isVerifiedExplicitCacheEndpoint({ baseUrl: pinnedBaseUrl, modelInfo: effectiveModelInfo });
      const sessionId = attachSession ? deriveStableChatSessionId({ db: this.db, chatId }) : null;
      const zdrSessionIsolated = Boolean(
        sessionId &&
          (isVoolCloud ||
            options?.zdrSessionIsolated ||
            /^https:\/\/cloud\.vool\.dev(?:\/|$)/i.test(pinnedBaseUrl)),
      );
      const b = {
        model,
        messages: this.#formatMessages(msgs, { strategy, systemPrefixSplit: sysSplit, cacheMode: cMode, zdrSessionIsolated }),
        stream: true,
        ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
      };
      const isOpenAiReasoning = this.providerId === 'openai' && /^o[134](?:[-_]|$)/i.test(String(model || ''));
      const omitDefaultTempForVoolMind = (isVoolCloud && options.temperature === 0.7) || isOpenAiReasoning;
      if (typeof options.temperature === 'number' && !omitDefaultTempForVoolMind) b.temperature = options.temperature;
      const tokField = isOpenAiReasoning ? 'max_completion_tokens' : 'max_tokens';
      if (typeof maxTokensOverride === 'number' && maxTokensOverride > 0) b[tokField] = maxTokensOverride;
      else if (typeof options.num_predict === 'number' && options.num_predict > 0) b[tokField] = options.num_predict;
      if (reasoningOverrideMode === 'none') {
        b.reasoning = { effort: 'none', exclude: true };
      } else if (reasoningOverrideMode === 'minimal') {
        b.reasoning = { effort: 'minimal' };
      }
      if (Array.isArray(tlist) && tlist.length > 0) {
        b.tools = tlist;
        b.tool_choice = 'auto';
      }
      if (isLocalOpenAi) {
        applyLocalOpenAiRequestCompat(b, { baseUrl: pinnedBaseUrl, think });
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
      }
      const labelPrefix = provDisplayLabel;
      const text = (friendly || raw || 'Request failed').slice(0, 320);
      const formatted = `${labelPrefix} HTTP ${status}: ${text}`;
      return this.secretStore ? this.secretStore.redactText(formatted) : formatted;
    };
    let reportedModel = null;
    const emptyUsage = () => ({
      prompt_eval_count: null, prompt_eval_cached_count: null, prompt_eval_uncached_count: null,
      cache_write_tokens: null, provider_cost_usd: null, eval_count: null, usage_anomaly: null,
      load_duration_ns: null, prompt_eval_duration_ns: null, eval_duration_ns: null, total_duration_ns: null,
    });
    const abortedReturn = (retriesDone = 0, retryReason = null) => ({
      reportedModel, contentText: '', thinkingText: '', toolCalls: [], doneReason: 'cancelled',
      cacheStrategy: activeStrategy.mode, usage: emptyUsage(), ttftMs: null,
      wallMs: Math.round(performance.now() - started), completedCleanly: false, aborted: true,
      retryCount: retriesDone, lastRetryReason: retryReason,
    });
    let maxRetries = this.retryOptions.maxRetries;
    let retryCount = 0;
    let lastRetryReason = null;
    let res = null;
    let reasoningFallbacksUsed = 0;
    let transientStreamRetries = 0;
    let sendVoolStreamRetryHdr = false;
    let voolStream429Retried = false;
    while (true) {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) {
        return abortedReturn(retryCount, lastRetryReason);
      }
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
      } else if (attempt > 0 && (pinnedApiKey ? !this.getApiKey() : !this.isConfigured())) {
        const err = new Error(isVoolCloud ? 'VOOL Spark token was removed before retry.' : 'OpenRouter API key was removed before retry.');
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
      const clientSignalHdrs = buildVoolCloudClientSignalsHeader({
        isVoolCloud,
        clientResumed: Boolean(options?.clientResumed),
        hybridRescue: Boolean(options?.hybridRescue),
      });
      const resumeLane =
        typeof options?.resumeLane === 'string' && /^(?:fast|mid|frontier)$/.test(options.resumeLane)
          ? options.resumeLane
          : null;
      if (isVoolCloud && resumeLane) {
        let sigObj = {};
        try {
          if (clientSignalHdrs['X-VOOL-Client-Signals']) sigObj = JSON.parse(clientSignalHdrs['X-VOOL-Client-Signals']);
        } catch {}
        sigObj.resume_lane = resumeLane;
        clientSignalHdrs['X-VOOL-Client-Signals'] = JSON.stringify(sigObj);
      }
      const preTtftIdleMs = Math.max(25, Number(options?.preTtftIdleTimeoutMs ?? this.retryOptions?.preTtftIdleTimeoutMs ?? 180_000));
      const postTtftIdleMs = Math.max(25, Number(options?.postTtftIdleTimeoutMs ?? this.retryOptions?.postTtftIdleTimeoutMs ?? 90_000));
      const preFetchAbort = new AbortController();
      let preFetchTimedOut = false;
      const onPreOuterAbort = () => preFetchAbort.abort();
      signal?.addEventListener('abort', onPreOuterAbort, { once: true });
      const preFetchTimer = setTimeout(() => {
        preFetchTimedOut = true;
        preFetchAbort.abort();
      }, preTtftIdleMs);
      preFetchTimer.unref?.();
      try {
        const liveApiKey = apiKey || (isVoolCloud ? this.getApiKey() || pinnedApiKey : pinnedApiKey);
        const doFetch = this.fetchImpl || fetch;
        res = await doFetch(`${pinnedBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            ...this.#headers(liveApiKey),
            ...clientSignalHdrs,
            ...(isVoolCloudEndpoint && sendVoolStreamRetryHdr ? { 'X-VOOL-Stream-Retry': '1' } : {}),
          },
          body: JSON.stringify(body),
          signal: preFetchAbort.signal,
          dispatcher: getCloudHttpsDispatcher(pinnedBaseUrl),
        });
      } catch (err) {
        if (signal?.aborted) {
          return abortedReturn(retryCount, lastRetryReason);
        }
        if (preFetchTimedOut) {
          const idleErr = new Error(
            `${isLocalOpenAi ? 'Local OpenAI' : isVoolCloud ? 'VOOL Spark' : 'OpenRouter'} stream idle timeout: no initial response within ${Math.round(preTtftIdleMs / 1000)}s.`,
          );
          idleErr.statusCode = 504;
          idleErr.errorCode = 'stream_idle_timeout';
          idleErr.retryCount = retryCount;
          throw idleErr;
        }
        if (err?.name === 'AbortError') {
          return abortedReturn(retryCount, lastRetryReason);
        }
        const connMsg = `${isLocalOpenAi ? 'Local OpenAI' : isVoolCloud ? 'VOOL Spark' : 'OpenRouter'} connection failed: ${err?.message || 'network error'}`;
        throw new Error(this.secretStore ? this.secretStore.redactText(connMsg) : connMsg);
      } finally {
        clearTimeout(preFetchTimer);
        signal?.removeEventListener('abort', onPreOuterAbort);
      }
      if (res.status === 429 && attempt < maxRetries) {
        const err429Text = await res.text().catch(() => '');
        const cls429 = classifyUpstreamHttpError(429, err429Text);
        let rawSub429 = null, bodyRetryMs = null;
        try {
          const p429 = JSON.parse(String(err429Text || '').trim());
          const eo = p429?.error && typeof p429.error === 'object' ? p429.error : p429;
          if (typeof eo?.code === 'string') rawSub429 = eo.code.trim().toLowerCase();
          const raSec = Number(eo?.retry_after_s ?? eo?.retry_after ?? eo?.retry_after_seconds ?? p429?.retry_after_s);
          if (Number.isFinite(raSec) && raSec > 0) bodyRetryMs = Math.round(raSec * 1000);
        } catch {}
        const rawRetryAfterMs = this.#parseRetryAfterMs(res.headers?.get?.('retry-after'));
        if (isVoolCloudEndpoint && (cls429.errorCode === 'max_concurrent_streams' || rawSub429 === 'rate_limit_exceeded')) {
          if (voolStream429Retried) {
            const err = new Error(formatOpenRouterError(429, err429Text));
            err.statusCode = 429;
            err.errorCode = cls429.errorCode || 'rate_limited';
            err.retryCount = retryCount;
            throw err;
          }
          voolStream429Retried = true;
          sendVoolStreamRetryHdr = true;
          const hintMs = rawRetryAfterMs ?? bodyRetryMs;
          const waitMs = hintMs !== null && hintMs > 0 ? Math.min(3000, hintMs) : 1500;
          retryCount += 1;
          lastRetryReason = `rate_limit_429_attempt_${retryCount}`;
          try { onRetry?.({ attempt: retryCount, status: 429, waitMs, retryAfterMs: hintMs }); } catch {}
          try { await this.#abortableSleep(waitMs, signal); }
          catch (sleepErr) { if (sleepErr?.name === 'AbortError' || signal?.aborted) return abortedReturn(retryCount, lastRetryReason); throw sleepErr; }
          continue;
        }
        if (cls429.skip429Retry) {
          const err = new Error(formatOpenRouterError(429, err429Text));
          err.statusCode = 429;
          err.errorCode = cls429.errorCode;
          err.retryCount = retryCount;
          throw err;
        }
        if (rawRetryAfterMs !== null && rawRetryAfterMs > this.retryOptions.maxBackoffMs) {
          const waitSec = Math.ceil(rawRetryAfterMs / 1000);
          const capSec = Math.ceil(this.retryOptions.maxBackoffMs / 1000);
          const provLabel = isLocalOpenAi ? 'Local OpenAI' : isVoolCloud ? 'VOOL Spark' : 'OpenRouter';
          const err = new Error(
            `${provLabel} HTTP 429: server requested Retry-After ${waitSec}s, which exceeds the bounded retry window (${capSec}s). Stopped honestly without retrying early.`,
          );
          err.statusCode = 429;
          err.errorCode = 'rate_limited';
          err.retryAfterMs = rawRetryAfterMs;
          err.retryCount = retryCount;
          throw err;
        }
        const expMs = Math.min(this.retryOptions.maxBackoffMs, Math.round(this.retryOptions.baseBackoffMs * Math.pow(2, attempt)));
        const waitMs = rawRetryAfterMs !== null ? rawRetryAfterMs : expMs;
        if (isVoolCloudEndpoint) sendVoolStreamRetryHdr = true;
        retryCount += 1;
        lastRetryReason = `rate_limit_429_attempt_${retryCount}`;
        try { onRetry?.({ attempt: retryCount, status: 429, waitMs, retryAfterMs: rawRetryAfterMs }); } catch {}
        try {
          await this.#abortableSleep(waitMs, signal);
        } catch (sleepErr) {
          if (sleepErr?.name === 'AbortError' || signal?.aborted) return abortedReturn(retryCount, lastRetryReason);
          throw sleepErr;
        }
        continue;
      }
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const clsErr = classifyUpstreamHttpError(res.status, errBody);
        if (
          (isLocalOpenAi || isDirectOpenAi) &&
          res.status === 400 &&
          includeStreamOptions &&
          /stream_options|include_usage/i.test(errBody)
        ) {
          includeStreamOptions = false;
          attempt -= 1;
          continue;
        }
        if (isLocalOpenAi && maybeRecordLocalOpenAiFieldRejection(pinnedBaseUrl, res.status, errBody)) {
          attempt -= 1;
          continue;
        }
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
            isVoolCloud
              ? `${baseErr} — Open Get VOOL Spark to top up or switch to Local Ollama ($0) / BYOK in 1 click.`
              : `${baseErr} — Top up at openrouter.ai/credits or switch the top provider dropdown to Local Ollama ($0) to continue right away.`,
          );
          err.statusCode = 402;
          err.errorCode = clsErr.errorCode || 'insufficient_credits';
          err.retryCount = retryCount;
          throw err;
        }
        const err = new Error(formatOpenRouterError(res.status, errBody));
        err.statusCode = res.status;
        if (res.status === 429) {
          err.errorCode = clsErr.errorCode || 'rate_limited';
          const rawRetryAfterMs = this.#parseRetryAfterMs(res.headers?.get?.('retry-after'));
          if (rawRetryAfterMs !== null) err.retryAfterMs = rawRetryAfterMs;
        } else if (clsErr.errorCode !== 'provider_error') {
          err.errorCode = clsErr.errorCode;
        }
        err.retryCount = retryCount;
        throw err;
      }
      break;
    }
    const voolTelemetry = isVoolCloud ? parseVoolCloudTelemetryHeaders(res?.headers) : null;
    const scrubber = new StreamingThinkScrubber();
    const scrubberHasNativeTrim = 'trimNextLeadingNewline' in scrubber;
    let pendingPostThinkNewlineTrim = false;
    let contentText = '';
    let thinkingText = '';
    let doneReason = null;
    let sawDone = false;
    let aborted = false;
    let idleTimedOut = false;
    let gotFirstSemanticDelta = false;
    let streamErrorMessage = null;
    let streamErrorCode = null;
    let streamErrorSubcode = null;
    let promptTokens = null;
    let cachedPromptTokens = null;
    let cacheWriteTokens = null;
    let providerCostUsd = null;
    let completionTokens = null;
    const toolAcc = new Map(); // index -> { id, name, argsStr }
    const preTtftIdleMs = Math.max(25, Number(options?.preTtftIdleTimeoutMs ?? this.retryOptions?.preTtftIdleTimeoutMs ?? 180_000));
    const postTtftIdleMs = Math.max(25, Number(options?.postTtftIdleTimeoutMs ?? this.retryOptions?.postTtftIdleTimeoutMs ?? 90_000));
    const reader = res.body.getReader();
    let idleTimer = null;
    const armIdleWatchdog = () => {
      if (idleTimer) clearTimeout(idleTimer);
      const limitMs = gotFirstSemanticDelta ? postTtftIdleMs : preTtftIdleMs;
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        reader.cancel().catch(() => {});
      }, limitMs);
      idleTimer.unref?.();
    };
    const markSemanticProgress = () => {
      gotFirstSemanticDelta = true;
      armIdleWatchdog();
    };
    const onBodyOuterAbort = () => {
      aborted = true;
      reader.cancel().catch(() => {});
    };
    signal?.addEventListener('abort', onBodyOuterAbort, { once: true });
    armIdleWatchdog();
    const decoder = new TextDecoder();
    let buffer = '';
    const handleJson = (obj) => {
      if (obj.error) {
        const errObj = typeof obj.error === 'object' ? obj.error : { message: String(obj.error) };
        streamErrorCode = numOrNull(errObj.code);
        streamErrorMessage = formatOpenRouterError(streamErrorCode || 502, JSON.stringify({ error: errObj }));
      }
      if (obj.model && !reportedModel) {
        reportedModel = obj.model;
        onDelta({ type: 'model', model: reportedModel });
      }
      if (obj.usage && typeof obj.usage === 'object') {
        markSemanticProgress();
        const u = obj.usage;
        if (numOrNull(u.prompt_tokens) !== null) promptTokens = u.prompt_tokens;
        if (numOrNull(u.completion_tokens) !== null) completionTokens = u.completion_tokens;
        const reportedCached =
          numOrNull(u.prompt_tokens_details?.cached_tokens) ??
          numOrNull(u.cache_read_input_tokens) ??
          numOrNull(u.prompt_cache_hit_tokens) ??
          numOrNull(u.cached_tokens);
        if (reportedCached !== null) cachedPromptTokens = reportedCached;
        const reportedWrite =
          numOrNull(u.cache_creation_input_tokens) ??
          numOrNull(u.prompt_tokens_details?.cache_write_tokens);
        if (reportedWrite !== null) cacheWriteTokens = reportedWrite;
        if (numOrNull(u.cost) !== null) providerCostUsd = u.cost;
      } else if (isLocalOpenAi && obj.timings) {
        const lt = extractLocalOpenAiTimings(obj);
        if (lt) {
          markSemanticProgress();
          if (lt.promptTokens !== null) promptTokens = lt.promptTokens;
          if (lt.cachedTokens !== null) cachedPromptTokens = lt.cachedTokens;
          if (lt.completionTokens !== null) completionTokens = lt.completionTokens;
        }
      }
      const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
      if (!choice) return;
      if (choice.finish_reason) {
        doneReason = choice.finish_reason;
        markSemanticProgress();
      }
      const delta = choice.delta || {};
      const reasoningDelta = delta.reasoning || delta.reasoning_content || '';
      if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
        markFirstToken();
        markSemanticProgress();
        thinkingText += reasoningDelta;
        onDelta({ type: 'thinking', text: reasoningDelta });
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        const wasInBlock = Boolean(scrubber.inBlock);
        const combinedTail = `${scrubber.buf || ''}${delta.content}`;
        let { visible, thinking } = scrubber.feed(delta.content);
        if (!scrubberHasNativeTrim) {
          if (pendingPostThinkNewlineTrim && visible) {
            if (visible.startsWith('\r\n')) {
              visible = visible.slice(2);
              pendingPostThinkNewlineTrim = false;
            } else if (visible === '\r') {
              visible = '';
            } else if (visible.startsWith('\n')) {
              visible = visible.slice(1);
              pendingPostThinkNewlineTrim = false;
            } else {
              pendingPostThinkNewlineTrim = false;
            }
          } else if (pendingPostThinkNewlineTrim && scrubber.inBlock) {
            pendingPostThinkNewlineTrim = false;
          }
          if (
            (wasInBlock || Boolean(thinking)) &&
            !scrubber.inBlock &&
            !visible &&
            /<\/(?:think|thinking|reasoning|thought)>$/i.test(combinedTail)
          ) {
            pendingPostThinkNewlineTrim = true;
          }
        }
        if (thinking) {
          markFirstToken();
          markSemanticProgress();
          thinkingText += thinking;
          onDelta({ type: 'thinking', text: thinking });
        }
        if (visible) {
          markFirstToken();
          markSemanticProgress();
          contentText += visible;
          onDelta({ type: 'content', text: visible });
        }
      }
      if (Array.isArray(delta.tool_calls)) {
        markFirstToken();
        markSemanticProgress();
        for (const tc of delta.tool_calls) {
          let idx = typeof tc.index === 'number' ? tc.index : 0;
          const existing = toolAcc.get(idx);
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
            markSemanticProgress();
            continue;
          }
          try {
            handleJson(JSON.parse(payloadStr));
          } catch {
          }
        }
      }
      if (idleTimedOut && !signal?.aborted) {
        streamErrorSubcode = 'stream_idle_timeout';
        streamErrorCode = 504;
        const idleSec = Math.max(1, Math.round((gotFirstSemanticDelta ? postTtftIdleMs : preTtftIdleMs) / 1000));
        streamErrorMessage = `${isLocalOpenAi ? 'Local OpenAI' : isVoolCloud ? 'VOOL Spark' : 'OpenRouter'} stream idle timeout (${idleSec}s with no token progress).`;
      } else {
        let { visible, thinking } = scrubber.flush();
        if (!scrubberHasNativeTrim && pendingPostThinkNewlineTrim && visible) {
          if (visible.startsWith('\r\n')) visible = visible.slice(2);
          else if (visible.startsWith('\n')) visible = visible.slice(1);
          pendingPostThinkNewlineTrim = false;
        }
        if (thinking) {
          thinkingText += thinking;
          onDelta({ type: 'thinking', text: thinking });
        }
        if (visible) {
          contentText += visible;
          onDelta({ type: 'content', text: visible });
        }
      }
    } catch (err) {
      const msg = this.secretStore ? this.secretStore.redactText(err?.message || 'OpenRouter stream error') : (err?.message || 'OpenRouter stream error');
      if (signal?.aborted || (err?.name === 'AbortError' && !idleTimedOut)) { aborted = true; doneReason = 'cancelled'; }
      else if (idleTimedOut) {
        streamErrorSubcode = 'stream_idle_timeout';
        streamErrorCode = 504;
        streamErrorMessage = `${isLocalOpenAi ? 'Local OpenAI' : isVoolCloud ? 'VOOL Spark' : 'OpenRouter'} stream idle timeout.`;
      } else if (contentText.trim().length > 0 || (!contentText && toolAcc.size === 0 && transientStreamRetries < 2)) { streamErrorMessage = msg; }
      else { throw new Error(msg); }
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      signal?.removeEventListener('abort', onBodyOuterAbort);
      reader.releaseLock();
    }
    const toolCalls = [];
    if (sawDone && !aborted && !idleTimedOut && !streamErrorMessage && doneReason !== 'error') {
      const sortedIndices = [...toolAcc.keys()].sort((a, b) => a - b);
      for (const idx of sortedIndices) {
        const entry = toolAcc.get(idx);
        if (!entry.name) continue;
        let parsedArgs = {};
        if (entry.argsStr.trim()) {
          try {
            const candidate = JSON.parse(entry.argsStr);
            parsedArgs =
              candidate && typeof candidate === 'object' && !Array.isArray(candidate)
                ? candidate
                : entry.argsStr;
          } catch {
            parsedArgs = entry.argsStr;
          }
        }
        toolCalls.push({ id: entry.id, function: { name: entry.name, arguments: parsedArgs } });
      }
    }
    const completedCleanly =
      !aborted &&
      !idleTimedOut &&
      !streamErrorMessage &&
      doneReason !== 'error' &&
      (toolAcc.size > 0 ? sawDone : sawDone || doneReason !== null);
    const producedNothing = !contentText && !thinkingText && toolCalls.length === 0;
    const producedNoVisibleOrTools = !contentText && toolCalls.length === 0;
    if (!aborted && !idleTimedOut && !completedCleanly && producedNoVisibleOrTools && transientStreamRetries < 2) {
      transientStreamRetries += 1; retryCount += 1; thinkingText = ''; lastRetryReason = 'transient_stream_error_retry';
      if (isVoolCloudEndpoint) sendVoolStreamRetryHdr = true;
      try { await this.#abortableSleep(400 * transientStreamRetries, signal); }
      catch (sleepErr) { if (sleepErr?.name === 'AbortError' || signal?.aborted) return abortedReturn(retryCount, lastRetryReason); throw sleepErr; }
      continue;
    }
    if (!aborted && (streamErrorMessage || doneReason === 'error') && producedNothing) {
      const err = new Error(streamErrorMessage || 'OpenRouter stream terminated with provider error (finish_reason=error).');
      err.statusCode = streamErrorCode || 502;
      if (streamErrorSubcode) err.errorCode = streamErrorSubcode;
      err.retryCount = retryCount;
      throw err;
    }
    const normUsage = normalizeReportedUsage({
      promptTokens, cachedTokens: cachedPromptTokens, cacheWriteTokens, providerCostUsd, evalTokens: completionTokens,
    });
    return {
      reportedModel, contentText, thinkingText, toolCalls,
      doneReason: doneReason || (sawDone ? 'stop' : null),
      cacheStrategy: activeStrategy.mode, voolTelemetry, streamErrorMessage,
      ...(streamErrorSubcode ? { errorCode: streamErrorSubcode } : {}),
      usage: {
        ...emptyUsage(),
        prompt_eval_count: normUsage.prompt_eval_count,
        prompt_eval_cached_count: normUsage.prompt_eval_cached_count,
        prompt_eval_uncached_count: normUsage.prompt_eval_uncached_count,
        cache_write_tokens: normUsage.cache_write_tokens,
        provider_cost_usd: normUsage.provider_cost_usd,
        eval_count: normUsage.eval_count,
        usage_anomaly: normUsage.usage_anomaly,
      },
      ttftMs, wallMs: Math.round(performance.now() - started),
      completedCleanly, aborted, retryCount, lastRetryReason,
    };
    }
  }
}