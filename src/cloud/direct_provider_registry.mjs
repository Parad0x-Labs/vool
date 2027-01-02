/**
 * First-Class Direct BYOK Cloud Provider Registry (<= 360 LOC).
 * Defines metadata, curated default models, environment base-URL overrides, live `/models` normalization,
 * and strict OpenAI-compatible / native Anthropic client wrappers for:
 *   gemini, groq, anthropic, openai, deepseek, xai
 */
import { APP_VERSION, isLoopbackOpenAiUrl } from '../config.mjs';
import { OpenRouterClient, getCloudHttpsDispatcher } from '../openrouter.mjs';
import { isNonChatOpenRouterModel } from './openrouter_catalog.mjs';
import { AnthropicDirectClient, normalizeAnthropicRootUrl } from './anthropic_direct_client.mjs';

const VOOL_SEMVER = String(APP_VERSION || '1.1.6').split('-')[0];
const MODELS_CACHE_TTL_MS = 15 * 60_000;

export const DIRECT_PROVIDER_IDS = Object.freeze(['gemini', 'groq', 'anthropic', 'openai', 'deepseek', 'xai']);
const DIRECT_PROVIDER_SET = new Set(DIRECT_PROVIDER_IDS);

export function isDirectCloudProvider(providerId) {
  return DIRECT_PROVIDER_SET.has(String(providerId || '').trim().toLowerCase());
}

function mkDirectModel(provider, maker, id, displayName, {
  ctx = 128_000,
  supportsTools = true,
  supportsVision = false,
  supportsThinking = false,
  isFree = false,
  explicitCache = false,
} = {}) {
  const caps = ['completion'];
  if (supportsTools) caps.push('tools');
  if (supportsVision) caps.push('vision');
  if (supportsThinking) caps.push('thinking');
  return Object.freeze({
    provider,
    name: id,
    display_name: displayName,
    maker_slug: provider,
    maker,
    is_free: Boolean(isFree),
    is_stealth_or_trial: false,
    pricing_prompt_per_1m: null,
    pricing_completion_per_1m: null,
    pricing_cache_read_per_1m: null,
    pricing_cache_write_per_1m: null,
    digest: null,
    size_bytes: null,
    details: Object.freeze({ format: 'cloud_api', family: provider, parameter_size: null, quantization_level: null, runner: provider }),
    capabilities: Object.freeze(caps),
    context_length: ctx,
    context_length_verified: true,
    is_embedding: false,
    supports_tools: Boolean(supportsTools),
    supports_thinking: Boolean(supportsThinking),
    supports_vision: Boolean(supportsVision),
    supports_explicit_cache_control: Boolean(explicitCache),
  });
}

export const DIRECT_PROVIDER_SPECS = Object.freeze({
  gemini: Object.freeze({
    id: 'gemini',
    protocol: 'openai',
    secretKey: 'gemini_api_key',
    envBaseUrl: 'VOOL_DIRECT_GEMINI_BASE_URL',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    label: 'Google Gemini',
    selectLabel: 'Google Gemini (Direct · $0 Free Tier)',
    freeTierBadge: '$0 Free Tier',
    freeTier: true,
    keyUrl: 'https://aistudio.google.com/apikey',
    defaultModel: 'gemini-2.5-flash',
    anchorFastModel: 'gemini-2.5-flash-lite',
    anchorDeepModel: 'gemini-2.5-pro',
    makeModel: (id, disp, opts = {}) => mkDirectModel('gemini', 'Google Gemini', id, disp, { ctx: 1_048_576, supportsVision: true, supportsThinking: true, ...opts }),
    curatedModels: Object.freeze([
      mkDirectModel('gemini', 'Google Gemini', 'gemini-2.5-flash', 'Gemini 2.5 Flash ($0 Free Tier)', { ctx: 1_048_576, supportsVision: true, supportsThinking: true, isFree: true }),
      mkDirectModel('gemini', 'Google Gemini', 'gemini-2.5-pro', 'Gemini 2.5 Pro', { ctx: 1_048_576, supportsVision: true, supportsThinking: true }),
      mkDirectModel('gemini', 'Google Gemini', 'gemini-2.5-flash-lite', 'Gemini 2.5 Flash-Lite ($0 Free Tier)', { ctx: 1_048_576, supportsVision: true, supportsThinking: true, isFree: true }),
    ]),
  }),
  groq: Object.freeze({
    id: 'groq',
    protocol: 'openai',
    secretKey: 'groq_api_key',
    envBaseUrl: 'VOOL_DIRECT_GROQ_BASE_URL',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    label: 'Groq',
    selectLabel: 'Groq (Direct · $0 Free Tier)',
    freeTierBadge: '$0 Free Tier',
    freeTier: true,
    keyUrl: 'https://console.groq.com/keys',
    defaultModel: 'llama-3.3-70b-versatile',
    anchorFastModel: 'llama-3.3-70b-versatile',
    anchorDeepModel: 'openai/gpt-oss-120b',
    makeModel: (id, disp, opts = {}) => mkDirectModel('groq', 'Groq', id, disp, { ctx: 131_072, isFree: true, ...opts }),
    curatedModels: Object.freeze([
      mkDirectModel('groq', 'Groq', 'llama-3.3-70b-versatile', 'Llama 3.3 70B Versatile ($0 Free Tier)', { ctx: 131_072, isFree: true }),
      mkDirectModel('groq', 'Groq', 'qwen/qwen3-32b', 'Qwen3 32B ($0 Free Tier)', { ctx: 131_072, supportsThinking: true, isFree: true }),
      mkDirectModel('groq', 'Groq', 'openai/gpt-oss-120b', 'GPT-OSS 120B ($0 Free Tier)', { ctx: 131_072, supportsThinking: true, isFree: true }),
    ]),
  }),
  anthropic: Object.freeze({
    id: 'anthropic',
    protocol: 'anthropic',
    secretKey: 'anthropic_api_key',
    envBaseUrl: 'VOOL_DIRECT_ANTHROPIC_BASE_URL',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    label: 'Anthropic',
    selectLabel: 'Anthropic (Direct)',
    freeTierBadge: null,
    freeTier: false,
    keyUrl: 'https://console.anthropic.com/settings/keys',
    defaultModel: 'claude-sonnet-4-6',
    anchorFastModel: 'claude-haiku-4-5',
    anchorDeepModel: 'claude-sonnet-4-6',
    makeModel: (id, disp, opts = {}) => mkDirectModel('anthropic', 'Anthropic', id, disp, { ctx: 200_000, supportsVision: true, explicitCache: true, ...opts }),
    curatedModels: Object.freeze([
      mkDirectModel('anthropic', 'Anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6', { ctx: 200_000, supportsVision: true, supportsThinking: true, explicitCache: true }),
      mkDirectModel('anthropic', 'Anthropic', 'claude-opus-4-6', 'Claude Opus 4.6', { ctx: 200_000, supportsVision: true, supportsThinking: true, explicitCache: true }),
      mkDirectModel('anthropic', 'Anthropic', 'claude-haiku-4-5', 'Claude Haiku 4.5', { ctx: 200_000, supportsVision: true, explicitCache: true }),
    ]),
  }),
  openai: Object.freeze({
    id: 'openai',
    protocol: 'openai',
    secretKey: 'openai_api_key',
    envBaseUrl: 'VOOL_DIRECT_OPENAI_BASE_URL',
    defaultBaseUrl: 'https://api.openai.com/v1',
    label: 'OpenAI',
    selectLabel: 'OpenAI (Direct)',
    freeTierBadge: null,
    freeTier: false,
    keyUrl: 'https://platform.openai.com/api-keys',
    defaultModel: 'gpt-4.1',
    anchorFastModel: 'gpt-4.1-mini',
    anchorDeepModel: 'gpt-4.1',
    makeModel: (id, disp, opts = {}) => mkDirectModel('openai', 'OpenAI', id, disp, { ctx: 128_000, ...opts }),
    curatedModels: Object.freeze([
      mkDirectModel('openai', 'OpenAI', 'gpt-4.1', 'GPT-4.1', { ctx: 1_047_576, supportsVision: true }),
      mkDirectModel('openai', 'OpenAI', 'gpt-4.1-mini', 'GPT-4.1 Mini', { ctx: 1_047_576, supportsVision: true }),
      mkDirectModel('openai', 'OpenAI', 'o4-mini', 'o4-mini', { ctx: 200_000, supportsVision: true, supportsThinking: true }),
    ]),
  }),
  deepseek: Object.freeze({
    id: 'deepseek',
    protocol: 'openai',
    secretKey: 'deepseek_api_key',
    envBaseUrl: 'VOOL_DIRECT_DEEPSEEK_BASE_URL',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    label: 'DeepSeek',
    selectLabel: 'DeepSeek (Direct)',
    freeTierBadge: null,
    freeTier: false,
    keyUrl: 'https://platform.deepseek.com/api_keys',
    defaultModel: 'deepseek-chat',
    anchorFastModel: 'deepseek-chat',
    anchorDeepModel: 'deepseek-reasoner',
    makeModel: (id, disp, opts = {}) => mkDirectModel('deepseek', 'DeepSeek', id, disp, { ctx: 128_000, ...opts }),
    curatedModels: Object.freeze([
      mkDirectModel('deepseek', 'DeepSeek', 'deepseek-chat', 'DeepSeek V3 (deepseek-chat)', { ctx: 128_000 }),
      mkDirectModel('deepseek', 'DeepSeek', 'deepseek-reasoner', 'DeepSeek R1 (deepseek-reasoner)', { ctx: 128_000, supportsThinking: true }),
    ]),
  }),
  xai: Object.freeze({
    id: 'xai',
    protocol: 'openai',
    secretKey: 'xai_api_key',
    envBaseUrl: 'VOOL_DIRECT_XAI_BASE_URL',
    defaultBaseUrl: 'https://api.x.ai/v1',
    label: 'xAI Grok',
    selectLabel: 'xAI Grok (Direct)',
    freeTierBadge: null,
    freeTier: false,
    keyUrl: 'https://console.x.ai/',
    defaultModel: 'grok-3',
    anchorFastModel: 'grok-3-mini',
    anchorDeepModel: 'grok-3',
    makeModel: (id, disp, opts = {}) => mkDirectModel('xai', 'xAI Grok', id, disp, { ctx: 131_072, ...opts }),
    curatedModels: Object.freeze([
      mkDirectModel('xai', 'xAI Grok', 'grok-3', 'Grok 3', { ctx: 131_072, supportsVision: true }),
      mkDirectModel('xai', 'xAI Grok', 'grok-3-mini', 'Grok 3 Mini', { ctx: 131_072, supportsThinking: true }),
    ]),
  }),
});

export function getDirectProviderSpec(providerId) {
  return DIRECT_PROVIDER_SPECS[String(providerId || '').trim().toLowerCase()] || null;
}

export function getDirectProviderSpecBySecretKey(secretKey) {
  const clean = String(secretKey || '').trim();
  return Object.values(DIRECT_PROVIDER_SPECS).find((s) => s.secretKey === clean) || null;
}

export function resolveDirectProviderBaseUrl(providerId, { env = process.env, overrides = {}, pinnedBaseUrl = null } = {}) {
  const spec = getDirectProviderSpec(providerId);
  if (!spec) return null;
  const ov = overrides?.directBaseUrls?.[spec.id] || overrides?.[`${spec.id}BaseUrl`] || null;
  const envVal = (env && env[spec.envBaseUrl]) || process.env[spec.envBaseUrl] || '';
  let raw = String(pinnedBaseUrl || ov || envVal || spec.defaultBaseUrl).trim().replace(/\/+$/, '');
  if (spec.protocol === 'openai') {
    try {
      const u = new URL(raw);
      if (!u.pathname || u.pathname === '/') raw = `${raw}/v1`;
    } catch {}
  }
  return raw;
}

export function normalizeDirectLiveModels(spec, rawList = []) {
  const byId = new Map();
  for (const cm of spec.curatedModels) byId.set(cm.name, cm);
  const items = Array.isArray(rawList) ? rawList : [];
  for (const item of items) {
    let id = String(item?.id || item?.name || '').trim();
    if (!id) continue;
    if (spec.id === 'gemini') id = id.replace(/^models\//i, '');
    if (isNonChatOpenRouterModel({ id }) || /(?:^|[-_/])(?:tts|whisper|moderation|babbage|davinci|dall-e|gpt-image|omni-moderation|realtime|transcribe|aqa|text-embedding)/i.test(id)) {
      continue;
    }
    const existing = byId.get(id);
    if (existing) {
      const liveCtx = Number(item?.context_window || item?.context_length || item?.input_token_limit || 0);
      if (liveCtx > 0 && liveCtx !== existing.context_length) {
        byId.set(id, { ...existing, context_length: liveCtx });
      }
      continue;
    }
    const liveCtx = Number(item?.context_window || item?.context_length || item?.input_token_limit || 0) || undefined;
    const disp = String(item?.display_name || item?.name || id).replace(/^models\//i, '');
    const supportsThinking = /(?:^|[-_/])(?:o1|o3|o4|reasoner|r1|qwq|qwen3|gpt-oss|gemini-2\.5|grok-3-mini)/i.test(id);
    const supportsVision = /(?:gemini|gpt-4o|gpt-4\.1|vision|grok-2-vision|claude)/i.test(id);
    byId.set(id, spec.makeModel(id, disp, { ...(liveCtx ? { ctx: liveCtx } : {}), supportsThinking, supportsVision }));
  }
  return [...byId.values()];
}

export class DirectOpenAiProviderClient {
  constructor({ spec, resolveBaseUrl, secretStore, db = null, fetchImpl = null, retryOptions = {} } = {}) {
    this.providerId = spec.id;
    this.spec = spec;
    this.label = spec.label;
    this.secretKey = spec.secretKey;
    this.defaultModel = spec.defaultModel;
    this._resolveBaseUrl = resolveBaseUrl;
    this.secretStore = secretStore;
    this.fetchImpl = fetchImpl;
    this.modelsCache = null;
    this.modelsCacheAt = 0;
    this._cachedBaseUrl = null;
    this._openAiClient = new OpenRouterClient({
      baseUrl: this._resolveBaseUrl(),
      secretStore,
      db,
      providerId: spec.id,
      fetchImpl,
      retryOptions,
    });
  }
  get baseUrl() { return this._resolveBaseUrl(); }
  invalidateModelsCache() {
    this.modelsCache = null;
    this.modelsCacheAt = 0;
    this._openAiClient.modelsCache = null;
    this._openAiClient.modelsCacheAt = 0;
  }
  getCuratedModels() { return [...this.spec.curatedModels]; }
  getApiKey() { return this.secretStore ? this.secretStore.getSecret(this.secretKey) : null; }
  isConfigured() {
    const curBase = this.baseUrl;
    return Boolean(this.getApiKey()) || Boolean(this.spec.allowKeylessLoopback && isLoopbackOpenAiUrl(curBase));
  }
  getCachedModel(modelName) {
    if (!modelName) return null;
    const target = String(modelName).trim();
    const pool = Array.isArray(this.modelsCache) ? this.modelsCache : this.spec.curatedModels;
    return pool.find((m) => m.name === target) || this.spec.curatedModels.find((m) => m.name === target) || null;
  }
  async listModels({ refresh = false, timeoutMs = 6000 } = {}) {
    const curBase = this.baseUrl;
    if (this._cachedBaseUrl && this._cachedBaseUrl !== curBase) this.invalidateModelsCache();
    this._cachedBaseUrl = curBase;
    this._openAiClient.setBaseUrl(curBase);
    const apiKey = this.getApiKey();
    if (!apiKey) return this.getCuratedModels();
    if (!refresh && this.modelsCache && Date.now() - this.modelsCacheAt <= MODELS_CACHE_TTL_MS) return this.modelsCache;
    const doFetch = this.fetchImpl || fetch;
    const res = await doFetch(`${curBase}/models`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': `VOOL/${VOOL_SEMVER}`,
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 6000),
      dispatcher: getCloudHttpsDispatcher(curBase),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const msg = `${this.label} /models HTTP ${res.status}: ${txt.slice(0, 200)}`;
      throw new Error(this.secretStore ? this.secretStore.redactText(msg) : msg);
    }
    const payload = await res.json().catch(() => ({}));
    const rawList = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
    this.modelsCache = normalizeDirectLiveModels(this.spec, rawList);
    this.modelsCacheAt = Date.now();
    return this.modelsCache;
  }
  async streamChat(opts = {}) {
    const effectiveBase = String(opts.baseUrl || this.baseUrl || this.spec.defaultBaseUrl).trim().replace(/\/+$/, '');
    this._openAiClient.setBaseUrl(effectiveBase);
    return this._openAiClient.streamChat({
      ...opts,
      baseUrl: effectiveBase,
      apiKey: opts.apiKey || this.getApiKey(),
      cacheMode: 'off',
      systemPrefixSplit: null,
    });
  }
}

export async function verifyDirectProviderApiKey(secretKey, rawValue, { env = process.env, overrides = {}, fetchImpl = fetch } = {}) {
  const spec = getDirectProviderSpecBySecretKey(secretKey);
  if (!spec) return null;
  const cleanVal = String(rawValue || '').trim();
  const base = resolveDirectProviderBaseUrl(spec.id, { env, overrides });
  const endpoint = spec.protocol === 'anthropic' ? `${normalizeAnthropicRootUrl(base)}/v1/models` : `${base}/models`;
  const headers = spec.protocol === 'anthropic'
    ? { Accept: 'application/json', 'User-Agent': `VOOL/${VOOL_SEMVER}`, 'x-api-key': cleanVal, 'anthropic-version': '2023-06-01' }
    : { Accept: 'application/json', 'User-Agent': `VOOL/${VOOL_SEMVER}`, Authorization: `Bearer ${cleanVal}` };
  const r = await fetchImpl(endpoint, { method: 'GET', headers, signal: AbortSignal.timeout(5000) });
  return {
    valid: r.ok,
    status_label: r.ok ? `✓ Working ${spec.label} key${spec.freeTierBadge ? ` (${spec.freeTierBadge})` : ''}` : `✗ ${spec.label} key rejected (HTTP ${r.status})`,
  };
}

export function createDirectProviderClients({ secretStore, db = null, env = process.env, overrides = {}, fetchImpl = null } = {}) {
  const map = new Map();
  for (const id of DIRECT_PROVIDER_IDS) {
    const spec = DIRECT_PROVIDER_SPECS[id];
    const resolveBaseUrl = () => resolveDirectProviderBaseUrl(id, { env, overrides });
    const client = spec.protocol === 'anthropic'
      ? new AnthropicDirectClient({ spec, resolveBaseUrl, secretStore, fetchImpl: overrides?.[`${id}FetchImpl`] || fetchImpl, retryOptions: overrides?.directRetryOptions || {} })
      : new DirectOpenAiProviderClient({ spec, resolveBaseUrl, secretStore, db, fetchImpl: overrides?.[`${id}FetchImpl`] || fetchImpl, retryOptions: overrides?.directRetryOptions || {} });
    map.set(id, client);
  }
  return map;
}
