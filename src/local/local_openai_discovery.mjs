/**
 * VOOL Goblin — 2-Mode Quiet Local OpenAI Discovery & Strict `local_openai` Wire Compatibility
 *
 * Rules (`<= 400` LOC):
 *   1. Cold-Boot / Window-Focus Quiet Policy (`explicitScan === false`): probes ONLY configured `local_openai_base_url`
 *      (`:1234/v1` + explicit `config.llamaCppBaseUrl` when set in tests) — NEVER scans `:8000/:8080/:8081/:11435`
 *      on background focus polls so Vite/FastAPI dev servers are never spammed or hijacked.
 *   2. Explicit User `"Scan & Connect"` (`explicitScan === true` / `includeDownloads === true`): runs `< 350 ms` parallel
 *      loopback probes across `:1234` (LM Studio MLX-first), `:8080` (`llama-server /props`), `darwin-arm64` `:8000` (`omlx`)
 *      / `:8081` (`mlx_lm.server`), and macOS 26 `:11435` (`FoundationModels`), validating `application/json` + OpenAI `{ data: [{ id }] }`.
 *   3. `local_openai` Wire Compatibility: strips OpenRouter `reasoning` & `session_id`, sends `chat_template_kwargs: { enable_thinking: false }`
 *      when `think === false` (auto-learning unknown-field `400` rejections per origin), and parses `llama-server` `timings`.
 */
import { isLoopbackOpenAiUrl } from '../config.mjs';

function isEmbeddingModelId(id = '') {
  return /(?:^|\/|[-_:])(?:embed|embedding|bge-|nomic-embed|mxbai-embed|snowflake-arctic-embed)/i.test(String(id || ''));
}

export function isValidOpenAiModelsJson(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (Array.isArray(payload.data)) {
    if (payload.data.length === 0) return payload.object === 'list';
    return payload.data.every((m) => m && typeof m === 'object' && typeof m.id === 'string' && m.id.trim().length > 0);
  }
  if (Array.isArray(payload.models) && payload.models.length > 0) {
    return payload.models.every((m) => m && typeof m === 'object' && typeof (m.id || m.name) === 'string');
  }
  return false;
}

export async function probeVerifiedLocalOpenAiEndpoint(
  baseUrl,
  { timeoutMs = 1200, strictContentType = false, fetchImpl = globalThis.fetch } = {},
) {
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!isLoopbackOpenAiUrl(cleanUrl)) {
    return { reachable: false, url: cleanUrl, models: [], modelDetails: [], error: 'non_loopback_blocked' };
  }
  const origin = cleanUrl.replace(/\/v1$/i, '');
  try {
    const res = await fetchImpl(`${cleanUrl}/models`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { reachable: false, url: cleanUrl, models: [], modelDetails: [], error: `HTTP ${res.status}` };
    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (strictContentType && ct && !ct.includes('application/json')) {
      return { reachable: false, url: cleanUrl, models: [], modelDetails: [], error: 'non_json_dev_server' };
    }
    const payload = await res.json().catch(() => null);
    if (!isValidOpenAiModelsJson(payload)) {
      return { reachable: false, url: cleanUrl, models: [], modelDetails: [], error: 'invalid_openai_models_schema' };
    }
    const rawList = Array.isArray(payload.data) ? payload.data : payload.models || [];
    let orderedIds = rawList
      .map((m) => String(m?.id || m?.name || '').trim())
      .filter((id) => id.length > 0 && !isEmbeddingModelId(id));

    let detectedCtx = null;
    if (cleanUrl.includes(':1234')) {
      try {
        const v0 = await fetchImpl(`${origin}/api/v0/models`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(Math.min(450, timeoutMs)),
        });
        if (v0.ok) {
          const v0Json = await v0.json().catch(() => null);
          const v0Data = Array.isArray(v0Json?.data) ? v0Json.data : [];
          const mlxSet = new Set(
            v0Data
              .filter((x) => /mlx/i.test(String(x?.engine || x?.format || x?.arch || '')))
              .map((x) => String(x.id || '').trim()),
          );
          if (mlxSet.size > 0) {
            orderedIds = [...orderedIds].sort((a, b) => (mlxSet.has(b) ? 1 : 0) - (mlxSet.has(a) ? 1 : 0));
          }
        }
      } catch {}
    } else if (cleanUrl.includes(':8080')) {
      try {
        const pr = await fetchImpl(`${origin}/props`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(Math.min(400, timeoutMs)),
        });
        if (pr.ok) {
          const prJson = await pr.json().catch(() => null);
          const nCtx = Number(prJson?.default_generation_settings?.n_ctx);
          if (Number.isFinite(nCtx) && nCtx >= 512) detectedCtx = Math.floor(nCtx);
        }
      } catch {}
    } else if (cleanUrl.includes(':11435')) {
      detectedCtx = 4096;
    }

    return {
      reachable: true,
      url: cleanUrl,
      models: orderedIds,
      detected_context_length: detectedCtx,
      supports_tools: cleanUrl.includes(':11435') ? false : true,
      error: null,
    };
  } catch (err) {
    return { reachable: false, url: cleanUrl, models: [], modelDetails: [], error: err?.message || 'unreachable' };
  }
}

export async function discoverLocalOpenAiServers({
  lmStudioUrl = 'http://127.0.0.1:1234/v1',
  explicitLlamaCppUrl = null,
  explicitScan = false,
  platform = process.platform,
  arch = process.arch,
  timeoutMs = 1200,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanLm = String(lmStudioUrl || 'http://127.0.0.1:1234/v1').replace(/\/+$/, '');
  const llamaUrl = String(explicitLlamaCppUrl || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');
  const shouldProbeLlama = Boolean(explicitLlamaCppUrl || explicitScan) && llamaUrl.toLowerCase() !== cleanLm.toLowerCase();

  const extraCandidates = [];
  if (explicitScan) {
    if (platform === 'darwin' && arch === 'arm64') {
      extraCandidates.push(
        { key: 'omlx', label: 'oMLX Local Server', url: 'http://127.0.0.1:8000/v1' },
        { key: 'mlx_lm', label: 'Apple MLX Server', url: 'http://127.0.0.1:8081/v1' },
        { key: 'apple_fm', label: 'Apple FoundationModels', url: 'http://127.0.0.1:11435/v1' },
      );
    }
  }
  const filteredExtras = extraCandidates.filter(
    (c) => c.url.toLowerCase() !== cleanLm.toLowerCase() && c.url.toLowerCase() !== llamaUrl.toLowerCase(),
  );

  const [lmStudioProbe, llamaCppProbe, ...extraResults] = await Promise.all([
    probeVerifiedLocalOpenAiEndpoint(cleanLm, { timeoutMs, strictContentType: false, fetchImpl }),
    shouldProbeLlama
      ? probeVerifiedLocalOpenAiEndpoint(llamaUrl, {
          timeoutMs: explicitLlamaCppUrl ? timeoutMs : Math.min(350, timeoutMs),
          strictContentType: !explicitLlamaCppUrl,
          fetchImpl,
        })
      : Promise.resolve({ reachable: false, url: llamaUrl, models: [], error: explicitScan ? 'same_as_primary' : 'skipped_cold_boot' }),
    ...filteredExtras.map((c) =>
      probeVerifiedLocalOpenAiEndpoint(c.url, { timeoutMs: Math.min(320, timeoutMs), strictContentType: true, fetchImpl }).then((r) => ({
        ...r,
        key: c.key,
        label: c.label,
      })),
    ),
  ]);

  const extraReachable = extraResults.find((r) => r.reachable && r.models.length > 0) || null;
  return { lmStudioProbe, llamaCppProbe, extraProbes: extraResults, extraReachable };
}

const _unsupportedLocalFieldsByOrigin = new Map();

export function getRejectedLocalOpenAiFields(baseUrl) {
  const key = String(baseUrl || '').trim().toLowerCase();
  if (!_unsupportedLocalFieldsByOrigin.has(key)) _unsupportedLocalFieldsByOrigin.set(key, new Set());
  return _unsupportedLocalFieldsByOrigin.get(key);
}

export function applyLocalOpenAiRequestCompat(body, { baseUrl = '', think = undefined } = {}) {
  delete body.reasoning;
  delete body.session_id;
  const rejected = getRejectedLocalOpenAiFields(baseUrl);
  if (think === false && !rejected.has('chat_template_kwargs')) {
    body.chat_template_kwargs = { enable_thinking: false };
  }
  if (String(baseUrl).includes(':8080') && !rejected.has('cache_prompt')) {
    body.cache_prompt = true;
  }
  return body;
}

export function maybeRecordLocalOpenAiFieldRejection(baseUrl, status, errBody) {
  if (status !== 400 && status !== 422) return false;
  const txt = String(errBody || '');
  const rejected = getRejectedLocalOpenAiFields(baseUrl);
  if (!rejected.has('chat_template_kwargs') && /chat_template_kwargs|enable_thinking|extra_forbidden|unrecognized|unknown field/i.test(txt)) {
    rejected.add('chat_template_kwargs');
    return true;
  }
  if (!rejected.has('cache_prompt') && /cache_prompt|extra_forbidden|unrecognized|unknown field/i.test(txt)) {
    rejected.add('cache_prompt');
    return true;
  }
  return false;
}

export function extractLocalOpenAiTimings(obj) {
  const t = obj?.timings;
  if (!t || typeof t !== 'object') return null;
  const promptN = typeof t.prompt_n === 'number' && Number.isFinite(t.prompt_n) ? t.prompt_n : null;
  const cacheN = typeof t.cache_n === 'number' && Number.isFinite(t.cache_n) ? t.cache_n : null;
  const predN = typeof t.predicted_n === 'number' && Number.isFinite(t.predicted_n) ? t.predicted_n : null;
  if (promptN === null && cacheN === null && predN === null) return null;
  return {
    promptTokens: promptN !== null && cacheN !== null ? promptN + cacheN : promptN,
    cachedTokens: cacheN,
    completionTokens: predN,
  };
}
