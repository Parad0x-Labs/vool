/**
 * Native Anthropic Direct `/v1/messages` & `/v1/models` Streaming Client (<= 380 LOC).
 * Speaks native `x-api-key` + `anthropic-version: 2023-06-01`, attaches `cache_control: { type: 'ephemeral' }`
 * on tool schemas, static system prefix, and rolling conversation history, and normalizes SSE + usage.
 */
import { APP_VERSION, isLoopbackOpenAiUrl } from '../config.mjs';
import { normalizeReportedUsage } from '../budget.mjs';
import { StreamingThinkScrubber } from '../ollama.mjs';
import { classifyUpstreamHttpError } from './vool_cloud_protocol.mjs';
import { getCloudHttpsDispatcher } from '../openrouter.mjs';

const VOOL_SEMVER = String(APP_VERSION || '1.1.6').split('-')[0];
const ANTHROPIC_VERSION = '2023-06-01';
const MODELS_CACHE_TTL_MS = 15 * 60_000;
const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const sanitizeToolId = (id, idx = 1) => String(id || `toolu_${idx}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || `toolu_${idx}`;
const PRIVATE_MEM_RE = /\[(?:Relevant (?:local profile notes|personal memory)|Opted-in due follow-up|(?:Chat|Turn) attachment(?::|\s+id=))/i;

export function normalizeAnthropicRootUrl(rawUrl = 'https://api.anthropic.com/v1') {
  return String(rawUrl || 'https://api.anthropic.com/v1').trim().replace(/\/+$/, '').replace(/\/v1$/i, '') || 'https://api.anthropic.com';
}

export function formatAnthropicPayload(messages = [], tools = null, { cacheMode = 'auto', systemPrefixSplit = null } = {}) {
  const normCache = String(cacheMode || 'auto').toLowerCase(), useCache = normCache !== 'off';
  const sysTexts = [], rawTurns = [], toolIdMap = new Map();
  let tcSeq = 0;

  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system') {
      const txt = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((b) => b?.text || '').join('\n') : String(m.content ?? '');
      if (txt) sysTexts.push(txt);
    } else if (m.role === 'user') {
      const blocks = [];
      if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p?.type === 'text' && p.text) blocks.push({ type: 'text', text: String(p.text) });
          else if (p?.type === 'image_url' && typeof p.image_url?.url === 'string') {
            const dm = p.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
            if (dm) blocks.push({ type: 'image', source: { type: 'base64', media_type: dm[1], data: dm[2] } });
          }
        }
      } else {
        for (const img of Array.isArray(m.images) ? m.images : []) {
          const b64 = typeof img === 'string' ? img : img?.base64;
          if (b64) blocks.push({ type: 'image', source: { type: 'base64', media_type: img?.mime_type || 'image/png', data: b64 } });
        }
        const txt = typeof m.content === 'string' ? m.content : String(m.content ?? '');
        if (txt || blocks.length === 0) blocks.push({ type: 'text', text: txt || ' ' });
      }
      if (blocks.length > 0) rawTurns.push({ role: 'user', content: blocks, _rawMsg: m });
    } else if (m.role === 'assistant') {
      const blocks = [], txt = typeof m.content === 'string' ? m.content : '';
      if (txt.trim()) blocks.push({ type: 'text', text: txt });
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        tcSeq += 1;
        const origId = String(tc?.id || tc?.function?.id || `toolu_${tcSeq}`), safeId = sanitizeToolId(origId, tcSeq);
        toolIdMap.set(origId, safeId);
        const fnName = String(tc?.function?.name || tc?.name || '').trim();
        if (!fnName) continue;
        const rawArgs = tc?.function?.arguments ?? tc?.arguments ?? {};
        let parsedInput = {};
        if (typeof rawArgs === 'string') {
          try { const p = JSON.parse(rawArgs); parsedInput = p && typeof p === 'object' && !Array.isArray(p) ? p : { value: p }; }
          catch { parsedInput = rawArgs.trim() ? { raw: rawArgs } : {}; }
        } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) parsedInput = rawArgs;
        blocks.push({ type: 'tool_use', id: safeId, name: fnName, input: parsedInput });
      }
      if (blocks.length > 0) rawTurns.push({ role: 'assistant', content: blocks, _rawMsg: m });
    } else if (m.role === 'tool') {
      tcSeq += 1;
      const origId = String(m.tool_call_id || m.id || `toolu_${tcSeq}`);
      const safeId = toolIdMap.get(origId) || sanitizeToolId(origId, tcSeq);
      const strOut = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? {});
      rawTurns.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: safeId, content: strOut || ' ' }], _rawMsg: m });
    }
  }

  const coalesced = [];
  for (const item of rawTurns) {
    const prev = coalesced[coalesced.length - 1];
    const isPriv = PRIVATE_MEM_RE.test(JSON.stringify(item.content)) || item._rawMsg?.name === 'attachment_read';
    if (prev && prev.role === item.role) {
      prev.content.push(...item.content);
      prev._mergedPrivate = Boolean(prev._mergedPrivate || isPriv);
    } else coalesced.push({ role: item.role, content: item.content.map((b) => ({ ...b })), _mergedPrivate: isPriv });
  }
  for (let i = 0; i < coalesced.length; i += 1) {
    if (coalesced[i].role !== 'user') continue;
    const prevAsst = i > 0 && coalesced[i - 1]?.role === 'assistant' ? coalesced[i - 1] : null;
    const validIds = new Set((prevAsst?.content || []).filter((b) => b.type === 'tool_use').map((b) => b.id));
    coalesced[i].content = coalesced[i].content.map((b) =>
      b.type === 'tool_result' && !validIds.has(b.tool_use_id)
        ? { type: 'text', text: typeof b.content === 'string' ? b.content : JSON.stringify(b.content) }
        : b,
    );
  }
  if (coalesced.length === 0) coalesced.push({ role: 'user', content: [{ type: 'text', text: ' ' }], _mergedPrivate: false });
  else if (coalesced[0].role !== 'user') coalesced.unshift({ role: 'user', content: [{ type: 'text', text: '(conversation context)' }], _mergedPrivate: false });

  let anthTools = null;
  if (Array.isArray(tools) && tools.length > 0) {
    anthTools = tools.map((t) => {
      const fn = t?.function || t;
      if (!fn?.name) return null;
      const params = fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} };
      return { name: String(fn.name), ...(fn.description ? { description: String(fn.description) } : {}), input_schema: { type: 'object', ...params } };
    }).filter(Boolean);
    if (useCache && anthTools.length > 0) anthTools[anthTools.length - 1] = { ...anthTools[anthTools.length - 1], cache_control: { type: 'ephemeral' } };
  }

  const combinedSys = sysTexts.join('\n\n');
  let systemBlocks, hasPersonalMemInTail = false;
  if (combinedSys.length > 0) {
    const cand = typeof systemPrefixSplit?.staticPrefix === 'string' && systemPrefixSplit.staticPrefix.length > 0 ? systemPrefixSplit.staticPrefix : null;
    if (useCache && cand && (combinedSys === cand || combinedSys.startsWith(`${cand}\n\n`))) {
      const tail = combinedSys.slice(cand.length).replace(/^\n+/, '');
      hasPersonalMemInTail = /Active owner-stated personal preferences:/i.test(tail);
      systemBlocks = [{ type: 'text', text: cand, cache_control: { type: 'ephemeral' } }, ...(tail ? [{ type: 'text', text: tail }] : [])];
    } else if (useCache && !/Active owner-stated personal preferences:/i.test(combinedSys)) {
      systemBlocks = [{ type: 'text', text: combinedSys, cache_control: { type: 'ephemeral' } }];
    } else systemBlocks = [{ type: 'text', text: combinedSys }];
  }

  const prefixSlice = coalesced.length <= 2 ? coalesced : coalesced.slice(0, -1);
  const hasPrivateInHistory = hasPersonalMemInTail || prefixSlice.some((m) => m._mergedPrivate);
  if (useCache && coalesced.length >= 1 && (normCache === 'conversation' || (normCache === 'auto' && !hasPrivateInHistory))) {
    const lastIdx = coalesced.length - 1;
    const targetIdx = coalesced.length === 1 || coalesced[lastIdx].content.some((b) => b.type === 'tool_result') ? lastIdx : Math.max(0, lastIdx - 1);
    for (let idx = targetIdx; idx >= 0; idx -= 1) {
      if (normCache === 'auto' && coalesced[idx]._mergedPrivate) continue;
      const blocks = coalesced[idx].content;
      for (let bi = blocks.length - 1; bi >= 0; bi -= 1) {
        const blk = blocks[bi];
        if ((blk.type === 'text' && String(blk.text || '').trim()) || blk.type === 'tool_result' || blk.type === 'tool_use') {
          blocks[bi] = { ...blk, cache_control: { type: 'ephemeral' } };
          idx = -1; break;
        }
      }
    }
  }

  return {
    system: systemBlocks,
    messages: coalesced.map(({ role, content }) => ({ role, content })),
    tools: anthTools,
    cacheStrategy: useCache ? 'anthropic_ephemeral_breakpoints' : 'explicit_markers_off',
  };
}

export class AnthropicDirectClient {
  constructor({ spec, resolveBaseUrl, secretStore, fetchImpl = null, retryOptions = {} } = {}) {
    Object.assign(this, { providerId: 'anthropic', spec, label: spec.label, secretKey: spec.secretKey, defaultModel: spec.defaultModel, _resolveBaseUrl: resolveBaseUrl, secretStore, fetchImpl, modelsCache: null, modelsCacheAt: 0, _cachedBaseUrl: null });
    this.retryOptions = {
      maxRetries: Math.max(0, Math.min(3, Number(retryOptions.maxRetries ?? 2))),
      baseBackoffMs: Math.max(10, Number(retryOptions.baseBackoffMs ?? 300)),
      maxBackoffMs: Math.max(50, Number(retryOptions.maxBackoffMs ?? 12_000)),
    };
  }
  get baseUrl() { return this._resolveBaseUrl(); }
  invalidateModelsCache() { this.modelsCache = null; this.modelsCacheAt = 0; }
  getCuratedModels() { return [...this.spec.curatedModels]; }
  getApiKey() { return this.secretStore ? this.secretStore.getSecret(this.secretKey) : null; }
  isConfigured() { return Boolean(this.getApiKey()) || Boolean(this.spec.allowKeylessLoopback && isLoopbackOpenAiUrl(this.baseUrl)); }
  #headers(apiKey) {
    return { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': `VOOL/${VOOL_SEMVER}`, 'anthropic-version': ANTHROPIC_VERSION, ...(apiKey ? { 'x-api-key': apiKey } : {}) };
  }
  getCachedModel(modelName) {
    if (!modelName) return null;
    const target = String(modelName).trim(), pool = Array.isArray(this.modelsCache) ? this.modelsCache : this.spec.curatedModels;
    return pool.find((m) => m.name === target) || this.spec.curatedModels.find((m) => m.name === target) || null;
  }
  async listModels({ refresh = false, timeoutMs = 6000 } = {}) {
    const curBase = this.baseUrl;
    if (this._cachedBaseUrl && this._cachedBaseUrl !== curBase) this.invalidateModelsCache();
    this._cachedBaseUrl = curBase;
    const apiKey = this.getApiKey();
    if (!apiKey) return this.getCuratedModels();
    if (!refresh && this.modelsCache && Date.now() - this.modelsCacheAt <= MODELS_CACHE_TTL_MS) return this.modelsCache;
    const root = normalizeAnthropicRootUrl(curBase), doFetch = this.fetchImpl || fetch;
    const res = await doFetch(`${root}/v1/models`, { method: 'GET', headers: this.#headers(apiKey), signal: AbortSignal.timeout(typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 6000), dispatcher: getCloudHttpsDispatcher(root) });
    if (!res.ok) {
      const msg = `Anthropic /v1/models HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`;
      throw new Error(this.secretStore ? this.secretStore.redactText(msg) : msg);
    }
    const payload = await res.json().catch(() => ({})), byId = new Map();
    for (const cm of this.spec.curatedModels) byId.set(cm.name, cm);
    for (const item of Array.isArray(payload?.data) ? payload.data : []) {
      const id = String(item?.id || '').trim();
      if (!id) continue;
      const cur = byId.get(id);
      if (cur && item.display_name && item.display_name !== cur.display_name) byId.set(id, { ...cur, display_name: String(item.display_name) });
      else if (!cur) byId.set(id, this.spec.makeModel(id, String(item.display_name || id), { supportsThinking: /opus-4|sonnet-4|3-7-sonnet/i.test(id) }));
    }
    this.modelsCache = [...byId.values()];
    this.modelsCacheAt = Date.now();
    return this.modelsCache;
  }
  async streamChat({
    model, messages, tools = null, options = {}, signal = null, baseUrl = null, apiKey = null,
    cacheMode = 'auto', systemPrefixSplit = null, beforeAttempt = null, onDelta = () => {}, onRetry = null,
  } = {}) {
    const root = normalizeAnthropicRootUrl(baseUrl || this.baseUrl || this.spec.defaultBaseUrl);
    const pinnedKey = apiKey || this.getApiKey();
    if (!pinnedKey) throw Object.assign(new Error('Anthropic API key is not configured. Add it in Settings or switch to Local Ollama.'), { statusCode: 400, errorCode: 'provider_not_configured' });
    const started = performance.now();
    let ttftMs = null;
    const markFirst = () => { if (ttftMs === null) ttftMs = Math.round(performance.now() - started); };
    const emptyUsage = () => ({
      prompt_eval_count: null, prompt_eval_cached_count: null, prompt_eval_uncached_count: null,
      cache_write_tokens: null, provider_cost_usd: null, eval_count: null, usage_anomaly: null,
      load_duration_ns: null, prompt_eval_duration_ns: null, eval_duration_ns: null, total_duration_ns: null,
    });
    const abortedReturn = (retries = 0, reason = null, strat = 'anthropic_ephemeral_breakpoints') => ({
      reportedModel: null, contentText: '', thinkingText: '', toolCalls: [], doneReason: 'cancelled',
      cacheStrategy: strat, usage: emptyUsage(), ttftMs: null, wallMs: Math.round(performance.now() - started),
      completedCleanly: false, aborted: true, retryCount: retries, lastRetryReason: reason,
    });

    let curMessages = messages, curTools = tools, curCacheMode = cacheMode, curSplit = systemPrefixSplit;
    let retryCount = 0, lastRetryReason = null, res = null, activeCacheStrategy = 'anthropic_ephemeral_breakpoints';
    for (let attempt = 0; attempt <= this.retryOptions.maxRetries; attempt += 1) {
      if (signal?.aborted) return abortedReturn(retryCount, lastRetryReason, activeCacheStrategy);
      if (typeof beforeAttempt === 'function') {
        const ref = await beforeAttempt({ attempt, pinnedBaseUrl: root, messages: curMessages, tools: curTools });
        if (ref?.abort) return abortedReturn(retryCount, lastRetryReason, activeCacheStrategy);
        if (Array.isArray(ref?.messages)) curMessages = ref.messages;
        if (ref?.tools !== undefined) curTools = ref.tools;
        if (ref?.cacheMode !== undefined) curCacheMode = ref.cacheMode;
        if (ref?.systemPrefixSplit !== undefined) curSplit = ref.systemPrefixSplit;
      }
      const fmt = formatAnthropicPayload(curMessages, curTools, { cacheMode: curCacheMode, systemPrefixSplit: curSplit });
      activeCacheStrategy = fmt.cacheStrategy;
      const maxTokens = typeof options.num_predict === 'number' && options.num_predict > 0 ? Math.min(32_768, options.num_predict) : 4096;
      const reqBody = { model, max_tokens: maxTokens, stream: true, ...(fmt.system ? { system: fmt.system } : {}), messages: fmt.messages, ...(Array.isArray(fmt.tools) && fmt.tools.length > 0 ? { tools: fmt.tools } : {}), ...(typeof options.temperature === 'number' ? { temperature: Math.min(1, Math.max(0, options.temperature)) } : {}) };
      try {
        res = await (this.fetchImpl || fetch)(`${root}/v1/messages`, { method: 'POST', headers: this.#headers(apiKey || this.getApiKey() || pinnedKey), body: JSON.stringify(reqBody), signal: signal || AbortSignal.timeout(180_000), dispatcher: getCloudHttpsDispatcher(root) });
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') return abortedReturn(retryCount, lastRetryReason, activeCacheStrategy);
        const msg = `Anthropic connection failed: ${err?.message || 'network error'}`;
        throw new Error(this.secretStore ? this.secretStore.redactText(msg) : msg);
      }
      if (res.status === 429 && attempt < this.retryOptions.maxRetries) {
        await res.text().catch(() => '');
        const waitMs = Math.min(this.retryOptions.maxBackoffMs, Math.round(this.retryOptions.baseBackoffMs * Math.pow(2, attempt)));
        retryCount += 1; lastRetryReason = `rate_limit_429_attempt_${retryCount}`;
        try { onRetry?.({ attempt: retryCount, status: 429, waitMs, retryAfterMs: null }); } catch {}
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      if (!res.ok) {
        const errTxt = await res.text().catch(() => ''), cls = classifyUpstreamHttpError(res.status, errTxt);
        let friendly = errTxt.trim();
        try { const p = JSON.parse(friendly); friendly = p?.error?.message || p?.message || friendly; } catch {}
        const fmt = `Anthropic HTTP ${res.status}: ${friendly.slice(0, 320)}`;
        const err = new Error(this.secretStore ? this.secretStore.redactText(fmt) : fmt);
        err.statusCode = res.status;
        if (res.status === 429) err.errorCode = cls.errorCode || 'rate_limited';
        else if (cls.errorCode !== 'provider_error') err.errorCode = cls.errorCode;
        err.retryCount = retryCount;
        throw err;
      }
      break;
    }

    const scrubber = new StreamingThinkScrubber(), toolBlocks = new Map(), reader = res.body.getReader(), decoder = new TextDecoder();
    let reportedModel = null, contentText = '', thinkingText = '', doneReason = null, sawDone = false, aborted = false;
    let streamErrorMessage = null, streamErrorCode = null, inUncached = null, cacheRead = null, cacheWrite = null, outTokens = null, buffer = '';
    const onOuterAbort = () => { aborted = true; reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    const captureUsage = (u) => {
      if (!u || typeof u !== 'object') return;
      if (numOrNull(u.input_tokens) !== null) inUncached = u.input_tokens;
      if (numOrNull(u.cache_read_input_tokens) !== null) cacheRead = u.cache_read_input_tokens;
      if (numOrNull(u.cache_creation_input_tokens) !== null) cacheWrite = u.cache_creation_input_tokens;
      if (numOrNull(u.output_tokens) !== null) outTokens = u.output_tokens;
    };
    const handleEventObj = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      if (obj.type === 'error' || obj.error) {
        streamErrorCode = 502;
        streamErrorMessage = `Anthropic stream error: ${String((obj.error || obj)?.message || 'upstream error').slice(0, 260)}`;
      } else if (obj.type === 'message_start') {
        if (obj.message?.model && !reportedModel) { reportedModel = String(obj.message.model); onDelta({ type: 'model', model: reportedModel }); }
        captureUsage(obj.message?.usage);
      } else if (obj.type === 'content_block_start') {
        const idx = typeof obj.index === 'number' ? obj.index : 0, cb = obj.content_block || {};
        if (cb.type === 'tool_use') {
          markFirst();
          const hasInit = cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length > 0;
          toolBlocks.set(idx, { id: cb.id || `toolu_${idx + 1}`, name: String(cb.name || ''), jsonBuf: '', initialInput: hasInit ? cb.input : null });
        } else if (cb.type === 'thinking' && cb.thinking) { markFirst(); thinkingText += cb.thinking; onDelta({ type: 'thinking', text: cb.thinking }); }
        else if (cb.type === 'text' && cb.text) { markFirst(); contentText += cb.text; onDelta({ type: 'content', text: cb.text }); }
      } else if (obj.type === 'content_block_delta') {
        const idx = typeof obj.index === 'number' ? obj.index : 0, d = obj.delta || {};
        if (d.type === 'thinking_delta' && d.thinking) { markFirst(); thinkingText += d.thinking; onDelta({ type: 'thinking', text: d.thinking }); }
        else if (d.type === 'text_delta' && d.text) {
          const { visible, thinking } = scrubber.feed(d.text);
          if (thinking) { markFirst(); thinkingText += thinking; onDelta({ type: 'thinking', text: thinking }); }
          if (visible) { markFirst(); contentText += visible; onDelta({ type: 'content', text: visible }); }
        } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
          markFirst();
          if (!toolBlocks.has(idx)) toolBlocks.set(idx, { id: `toolu_${idx + 1}`, name: '', jsonBuf: '', initialInput: null });
          toolBlocks.get(idx).jsonBuf += d.partial_json;
        }
      } else if (obj.type === 'message_delta') {
        const sr = obj.delta?.stop_reason;
        if (sr) doneReason = sr === 'max_tokens' ? 'length' : sr === 'tool_use' ? 'tool_calls' : 'stop';
        captureUsage(obj.usage);
      } else if (obj.type === 'message_stop') sawDone = true;
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const payloadStr = line.slice(5).trim();
          if (!payloadStr || payloadStr === '[DONE]') { sawDone = true; continue; }
          try { handleEventObj(JSON.parse(payloadStr)); } catch {}
        }
      }
      if (buffer.trim().startsWith('data:')) { try { handleEventObj(JSON.parse(buffer.trim().slice(5).trim())); } catch {} }
      const fl = scrubber.flush();
      if (fl.thinking) { thinkingText += fl.thinking; onDelta({ type: 'thinking', text: fl.thinking }); }
      if (fl.visible) { contentText += fl.visible; onDelta({ type: 'content', text: fl.visible }); }
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') { aborted = true; doneReason = 'cancelled'; }
      else streamErrorMessage = this.secretStore ? this.secretStore.redactText(err?.message || 'Anthropic stream error') : (err?.message || 'Anthropic stream error');
    } finally {
      signal?.removeEventListener('abort', onOuterAbort);
      reader.releaseLock();
    }

    const toolCalls = [];
    if (!aborted && !streamErrorMessage && (sawDone || doneReason !== null)) {
      for (const idx of [...toolBlocks.keys()].sort((a, b) => a - b)) {
        const tb = toolBlocks.get(idx);
        if (!tb.name) continue;
        let parsedArgs = tb.initialInput || {};
        if (tb.jsonBuf.trim()) {
          try { const p = JSON.parse(tb.jsonBuf); parsedArgs = p && typeof p === 'object' && !Array.isArray(p) ? p : tb.jsonBuf; }
          catch { parsedArgs = tb.jsonBuf; }
        }
        toolCalls.push({ id: tb.id, function: { name: tb.name, arguments: parsedArgs } });
      }
    }
    if (!aborted && streamErrorMessage && !contentText && !thinkingText && toolCalls.length === 0) {
      throw Object.assign(new Error(streamErrorMessage), { statusCode: streamErrorCode || 502 });
    }
    const hasAnyIn = inUncached !== null || cacheRead !== null || cacheWrite !== null;
    const grossPrompt = hasAnyIn ? (inUncached || 0) + (cacheRead || 0) + (cacheWrite || 0) : null;
    const normUsage = normalizeReportedUsage({
      promptTokens: grossPrompt,
      cachedTokens: cacheRead !== null ? cacheRead : (hasAnyIn && cacheWrite !== null ? 0 : null),
      cacheWriteTokens: cacheWrite, providerCostUsd: null, evalTokens: outTokens,
    });
    return {
      reportedModel, contentText, thinkingText, toolCalls, doneReason: doneReason || (sawDone ? 'stop' : null),
      cacheStrategy: activeCacheStrategy, voolTelemetry: null, streamErrorMessage,
      usage: { ...emptyUsage(), ...normUsage },
      ttftMs, wallMs: Math.round(performance.now() - started),
      completedCleanly: !aborted && !streamErrorMessage && (sawDone || doneReason !== null),
      aborted, retryCount, lastRetryReason,
    };
  }
}
