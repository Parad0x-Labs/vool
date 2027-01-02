import { spawn } from 'node:child_process';
import {
  estimateMessageTokens,
  estimateToolSchemaTokens,
  normalizeReportedUsage,
  resolveDefaultLocalKeepAlive,
  resolveEffectiveContext,
} from './budget.mjs';
import { APP_VERSION } from './config.mjs';
import { computeHardwareEnvelope } from './local/compute_envelope.mjs';
import {
  estimateRequiredCommitBytes,
  evaluatePostTurnVramSpill,
  extractGgufKvGeometry,
  getLastRawWindowsFreeVirtualBytes,
  normalizeOllamaModelTag,
  probeWindowsFreeCommitBytesAsync,
} from './local/kv_slot_budget.mjs';
import {
  computeLocalKvPrefillTelemetry,
  isPascalOrOlderComputeCap,
  resolveManagedOllamaKvEnv,
} from './local/local_kv_telemetry.mjs';

export { computeLocalKvPrefillTelemetry, isPascalOrOlderComputeCap, resolveManagedOllamaKvEnv };

const OLLAMA_UA_HEADERS = Object.freeze({ 'User-Agent': `VOOL/${String(APP_VERSION || '0.40.0').split('-')[0]}` });

const THINK_TAG_NAMES = ['think', 'thinking', 'reasoning', 'thought'];
const OPEN_TAGS = THINK_TAG_NAMES.map((n) => `<${n}>`);
const CLOSE_TAGS = THINK_TAG_NAMES.map((n) => `</${n}>`);
const MAX_TAG_LEN = Math.max(...OPEN_TAGS.map((t) => t.length), ...CLOSE_TAGS.map((t) => t.length));

/**
 * Stateful block-boundary scrubber for inline <think>...</think> reasoning blocks.
 * Holds partial tags across token chunk boundaries; only opens a thinking block
 * at stream start or after a newline/whitespace-only prefix so inline prose
 * mentioning `<think>` mid-sentence is never swallowed.
 */
export class StreamingThinkScrubber {
  constructor() {
    this.reset();
  }

  reset() {
    this.inBlock = false;
    this.buf = '';
    this.atLineStart = true;
    this.activeCloseTag = null;
  }

  feed(chunk) {
    if (!chunk) return { visible: '', thinking: '' };
    let buf = this.buf + chunk;
    this.buf = '';
    let visible = '';
    let thinking = '';

    while (buf.length > 0) {
      if (this.inBlock) {
        const lower = buf.toLowerCase();
        const closeTag = this.activeCloseTag;
        const idx = lower.indexOf(closeTag);
        if (idx !== -1) {
          thinking += buf.slice(0, idx);
          buf = buf.slice(idx + closeTag.length);
          // Trim single leading newline immediately after closing tag
          if (buf.startsWith('\r\n')) buf = buf.slice(2);
          else if (buf.startsWith('\n')) buf = buf.slice(1);
          this.inBlock = false;
          this.activeCloseTag = null;
          this.atLineStart = true;
          continue;
        }
        // Check if tail of buf could be a partial prefix of closeTag
        const holdLen = this.#partialSuffixLen(lower, [closeTag]);
        if (holdLen > 0) {
          thinking += buf.slice(0, buf.length - holdLen);
          this.buf = buf.slice(buf.length - holdLen);
          break;
        }
        thinking += buf;
        break;
      }

      // Not inside a thinking block
      const lower = buf.toLowerCase();
      let foundOpen = null;
      for (const tag of OPEN_TAGS) {
        const idx = lower.indexOf(tag);
        if (idx !== -1 && (foundOpen === null || idx < foundOpen.idx)) {
          foundOpen = { idx, tag };
        }
      }

      if (foundOpen) {
        const before = buf.slice(0, foundOpen.idx);
        // Determine if foundOpen sits at a line boundary
        const lineStartBeforeTag =
          before.length === 0
            ? this.atLineStart
            : before.endsWith('\n') || /^\s+$/.test(before.slice(before.lastIndexOf('\n') + 1));

        if (lineStartBeforeTag) {
          if (before) {
            visible += before;
            this.#updateLineStart(before);
          }
          this.inBlock = true;
          this.activeCloseTag = `</${foundOpen.tag.slice(1)}`;
          buf = buf.slice(foundOpen.idx + foundOpen.tag.length);
          continue;
        }
        // Inline mention (not at line start): emit through end of tag as ordinary prose
        const passthrough = buf.slice(0, foundOpen.idx + foundOpen.tag.length);
        visible += passthrough;
        this.#updateLineStart(passthrough);
        buf = buf.slice(passthrough.length);
        continue;
      }

      // Check for potential partial open tag at tail (only matters if at line start or after newline)
      const holdLen = this.#partialSuffixLen(lower, OPEN_TAGS);
      if (holdLen > 0) {
        const head = buf.slice(0, buf.length - holdLen);
        const tail = buf.slice(buf.length - holdLen);
        if (head) {
          visible += head;
          this.#updateLineStart(head);
        }
        this.buf = tail;
        break;
      }

      visible += buf;
      this.#updateLineStart(buf);
      break;
    }

    return { visible, thinking };
  }

  flush() {
    const leftover = this.buf;
    this.buf = '';
    if (!leftover) return { visible: '', thinking: '' };
    if (this.inBlock) {
      return { visible: '', thinking: leftover };
    }
    this.#updateLineStart(leftover);
    return { visible: leftover, thinking: '' };
  }

  #updateLineStart(str) {
    for (let i = str.length - 1; i >= 0; i--) {
      const ch = str[i];
      if (ch === '\n') {
        this.atLineStart = true;
        return;
      }
      if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
        this.atLineStart = false;
        return;
      }
    }
  }

  #partialSuffixLen(lowerStr, tags) {
    const maxCheck = Math.min(lowerStr.length, MAX_TAG_LEN - 1);
    for (let len = maxCheck; len >= 1; len--) {
      const suffix = lowerStr.slice(lowerStr.length - len);
      for (const tag of tags) {
        if (tag.startsWith(suffix) && suffix.length < tag.length) {
          return len;
        }
      }
    }
    return 0;
  }
}

function extractContextLength(showData, tagEntry) {
  const candidates = [];
  if (showData?.model_info && typeof showData.model_info === 'object') {
    for (const [k, v] of Object.entries(showData.model_info)) {
      if (k.endsWith('.context_length') && typeof v === 'number' && Number.isFinite(v) && v > 0) {
        candidates.push(Math.floor(v));
      }
    }
  }
  if (typeof tagEntry?.details?.context_length === 'number' && tagEntry.details.context_length > 0) {
    candidates.push(Math.floor(tagEntry.details.context_length));
  }
  return candidates.length > 0 ? candidates[0] : null;
}

export class OllamaClient {
  constructor(
    baseUrl = 'http://127.0.0.1:11434',
    {
      freeCommitProbe = null,
      goblinManagedOllama = false,
      platform = process.platform,
      arch = process.arch,
      baseEnv = process.env,
      gpuComputeCap = null,
    } = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.showCache = new Map();
    this.safeNumCtxByModel = new Map();
    this.steppedDownModels = new Set();
    this.knownModelSizes = new Map();
    this._knownInstalledNames = null;
    this._goblinManagedOllama = Boolean(goblinManagedOllama);
    this._platform = platform;
    this._arch = arch;
    this._baseEnv = baseEnv;
    this._gpuComputeCap = gpuComputeCap;
    this.freeCommitProbe = typeof freeCommitProbe === 'function' ? freeCommitProbe : null;
  }

  resolveManagedDaemonEnv({ platform = this._platform, arch = this._arch, baseEnv = this._baseEnv, gpuComputeCap = this._gpuComputeCap } = {}) {
    return resolveManagedOllamaKvEnv({ platform, arch, baseEnv, gpuComputeCap });
  }

  hasManagedQ8KvCache(overrides = {}) {
    const raw = !this._goblinManagedOllama
      ? (overrides.baseEnv ?? this._baseEnv)?.OLLAMA_KV_CACHE_TYPE
      : this.resolveManagedDaemonEnv(overrides)?.OLLAMA_KV_CACHE_TYPE;
    return String(raw || '').trim().toLowerCase() === 'q8_0';
  }

  spawnManagedDaemon({
    binaryPath = 'ollama', args = ['serve'], extraEnv = null, cwd = undefined,
    platform = this._platform, arch = this._arch, baseEnv = this._baseEnv,
    gpuComputeCap = this._gpuComputeCap, systemRamBytes = undefined, spawnFn = spawn, dryRun = false,
  } = {}) {
    const kvEnv = this.resolveManagedDaemonEnv({ platform, arch, baseEnv, gpuComputeCap });
    const childEnv = {
      ...kvEnv,
      ...(!kvEnv.OLLAMA_NUM_PARALLEL ? { OLLAMA_NUM_PARALLEL: '1' } : {}),
      ...(!kvEnv.OLLAMA_KEEP_ALIVE ? { OLLAMA_KEEP_ALIVE: resolveDefaultLocalKeepAlive({ platform, systemRamBytes }) } : {}),
      ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
    };
    if (dryRun) return { started: true, dry_run: true, command: binaryPath, args, env: childEnv };
    try {
      const child = spawnFn(binaryPath, args, {
        shell: false, detached: platform !== 'win32', stdio: 'ignore', windowsHide: true,
        ...(cwd ? { cwd } : {}), env: childEnv,
      });
      child?.on?.('error', () => {});
      child?.unref?.();
      this._goblinManagedOllama = true;
      return { started: true, dry_run: false, command: binaryPath, args, env: childEnv };
    } catch (err) {
      return { started: false, command: binaryPath, args, env: childEnv, error: err?.message || 'spawn_failed' };
    }
  }

  getSafeNumCtxCap(modelName) {
    return this.safeNumCtxByModel.get(normalizeOllamaModelTag(modelName)) || null;
  }

  clearRuntimeCtxCaps() {
    this.safeNumCtxByModel.clear();
    this.steppedDownModels.clear();
  }

  async checkHealth(timeoutMs = 1500) {
    try {
      const version = await this.getVersion(timeoutMs);
      return { ok: true, version };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async getVersion(timeoutMs = 3000, { signal = null } = {}) {
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const effSignal = signal ? AbortSignal.any([timeoutSig, signal]) : timeoutSig;
    const res = await fetch(`${this.baseUrl}/api/version`, {
      headers: OLLAMA_UA_HEADERS,
      signal: effSignal,
    });
    if (!res.ok) throw new Error(`Ollama /api/version returned HTTP ${res.status}`);
    const data = await res.json();
    return data?.version || null;
  }

  async listRunning(timeoutMs = 3000) {
    const res = await fetch(`${this.baseUrl}/api/ps`, {
      headers: OLLAMA_UA_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Ollama /api/ps returned HTTP ${res.status}`);
    const data = await res.json();
    return Array.isArray(data?.models)
      ? data.models.map((m) => ({
          name: m.name || m.model,
          digest: m.digest || null,
          size: typeof m.size === 'number' ? m.size : null,
          size_vram: typeof m.size_vram === 'number' ? m.size_vram : null,
          context_length: typeof m.context_length === 'number' ? m.context_length : null,
          expires_at: m.expires_at || null,
        }))
      : [];
  }

  async #ensureKnownModelSize(modelName, timeoutMs = 1500) {
    const norm = normalizeOllamaModelTag(modelName);
    if (!norm || this.knownModelSizes.has(norm)) return this.knownModelSizes.get(norm) || null;
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        headers: OLLAMA_UA_HEADERS,
        signal: AbortSignal.timeout(Math.max(400, timeoutMs)),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        for (const m of Array.isArray(data?.models) ? data.models : []) {
          const nm = String(m?.name || m?.model || '').trim();
          if (nm && typeof m?.size === 'number' && m.size > 0) {
            this.knownModelSizes.set(normalizeOllamaModelTag(nm), m.size);
          }
        }
      }
    } catch {}
    if (!this.knownModelSizes.has(norm)) {
      try {
        const show = await this.showModel(modelName);
        if (typeof show?.size === 'number' && show.size > 0) {
          this.knownModelSizes.set(norm, show.size);
        }
      } catch {}
    }
    return this.knownModelSizes.get(norm) || null;
  }

  async warmModelSlot(modelName, { numCtx = 8192, keepAlive = '15m', timeoutMs = 8000 } = {}) {
    if (!modelName) return { warmed: false };
    try {
      await this.unloadOtherLoadedModels(modelName).catch(() => ({ unloaded: [] }));
      const normModel = normalizeOllamaModelTag(modelName);
      const shouldCheckCommit = Boolean(
        this.freeCommitProbe ||
          (process.platform === 'win32' && (!process.env.NODE_TEST_CONTEXT || this._enableTestCommitProbe) && /:11434\b/.test(this.baseUrl)),
      );
      if (shouldCheckCommit && !this.knownModelSizes.has(normModel)) {
        await this.#ensureKnownModelSize(modelName, 1500);
      }
      let effectiveNumCtx = Number(numCtx) || 8192;
      const knownWeights = this.knownModelSizes.get(normModel) || 0;
      const isSmall4bClass =
        /(?:^|[:\-_/]|\b)(?:0\.5|1|1\.5|1\.7|2|3|4)b(?=$|[:\-_/.]|\b)/i.test(normModel) ||
        (knownWeights > 0 && knownWeights < 4.3 * 1024 ** 3);
      const reqCommitBytes = estimateRequiredCommitBytes(modelName, knownWeights || null, {
        numCtx: effectiveNumCtx,
        goblinManagedOllama: this.hasManagedQ8KvCache(),
      });
      if (shouldCheckCommit && (reqCommitBytes >= 3.8 * 1024 ** 3 || isSmall4bClass)) {
        let alreadyWarm = false;
        try {
          const running = await this.listRunning(700);
          alreadyWarm = running.some((r) => normalizeOllamaModelTag(r?.name) === normModel);
        } catch {}
        if (!alreadyWarm) {
          const freeCommit = this.freeCommitProbe
            ? await this.freeCommitProbe()
            : await probeWindowsFreeCommitBytesAsync();
          const effectiveReqBytes = isSmall4bClass ? Math.max(reqCommitBytes, 4.2 * 1024 ** 3) : reqCommitBytes;
          if (typeof freeCommit === 'number' && freeCommit > 0 && freeCommit < effectiveReqBytes) {
            if (isSmall4bClass && freeCommit > 1.5 * 1024 ** 3) {
              effectiveNumCtx = Math.min(effectiveNumCtx, freeCommit < 3.4 * 1024 ** 3 ? 4096 : 8192);
            } else if (reqCommitBytes >= 3.8 * 1024 ** 3 || (isSmall4bClass && freeCommit <= 1.5 * 1024 ** 3)) {
              return {
                warmed: false,
                skipped_reason: 'insufficient_commit_headroom',
                required_commit_bytes: reqCommitBytes,
                free_commit_bytes: freeCommit,
              };
            }
          }
        }
      }
      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...OLLAMA_UA_HEADERS },
        body: JSON.stringify({ model: modelName, messages: [], stream: false, keep_alive: keepAlive, options: { num_ctx: effectiveNumCtx } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) await res.text().catch(() => '');
      return { warmed: res.ok, num_ctx: effectiveNumCtx };
    } catch {
      return { warmed: false };
    }
  }

  async evaluateSpillAfterTurn(modelName, { currentNumCtx = 8192, toolsEnabled = true, usableVramBytes = 0 } = {}) {
    if (process.env.NODE_TEST_CONTEXT && !this._enableTestSpillProbe) {
      return { spilled: false, stepdownTo: null };
    }
    const norm = normalizeOllamaModelTag(modelName);
    if (!norm) return { spilled: false, stepdownTo: null };
    const effUsable = usableVramBytes > 0 ? usableVramBytes : computeHardwareEnvelope().usableAcceleratorBytes;
    let running = [];
    try { running = await this.listRunning(900); } catch { return { spilled: false, stepdownTo: null }; }
    const entry = running.find((r) => normalizeOllamaModelTag(r?.name) === norm);
    if (!entry) return { spilled: false, stepdownTo: null };
    const stepKey = `${norm}::${entry.digest || ''}::${Math.round(effUsable / (512 * 1024 * 1024))}`;
    const res = evaluatePostTurnVramSpill({
      runningEntry: entry,
      modelWeightBytes: this.knownModelSizes.get(norm) || 0,
      usableVramBytes: effUsable,
      currentNumCtx,
      toolsEnabled,
      alreadySteppedDown: this.steppedDownModels.has(stepKey),
    });
    if (res.stepdownTo) {
      this.steppedDownModels.add(stepKey);
      this.safeNumCtxByModel.set(norm, res.stepdownTo);
    }
    return res;
  }

  async unloadOtherLoadedModels(activeModelName, timeoutMs = 2500) {
    const activeNorm = normalizeOllamaModelTag(activeModelName);
    if (!activeNorm) return { unloaded: [] };
    if (
      Array.isArray(this._knownInstalledNames) &&
      !this._knownInstalledNames.some((n) => normalizeOllamaModelTag(n) !== activeNorm)
    ) {
      return { unloaded: [], skipped_single_installed: true };
    }
    let running = [];
    try {
      running = await this.listRunning(1500);
    } catch {
      return { unloaded: [] };
    }
    const unloaded = [];
    for (const m of running) {
      const name = String(m?.name || '').trim();
      if (!name || normalizeOllamaModelTag(name) === activeNorm) continue;
      try {
        const res = await fetch(`${this.baseUrl}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...OLLAMA_UA_HEADERS },
          body: JSON.stringify({ model: name, prompt: '', keep_alive: 0 }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          await res.text().catch(() => '');
          unloaded.push(name);
        }
      } catch {
        // Non-fatal: mock or older Ollama servers without /api/generate unload must never fail a turn
      }
    }
    return { unloaded };
  }

  async unloadAllLoadedModels(timeoutMs = 2500) {
    let running = [];
    try {
      running = await this.listRunning(1500);
    } catch {
      return { ok: true, unloaded: [] };
    }
    const unloaded = [];
    for (const m of running) {
      const name = String(m?.name || '').trim();
      if (!name) continue;
      try {
        const res = await fetch(`${this.baseUrl}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...OLLAMA_UA_HEADERS },
          body: JSON.stringify({ model: name, prompt: '', keep_alive: 0 }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          await res.text().catch(() => '');
          unloaded.push(name);
        }
      } catch {
        // Non-fatal if engine stopped mid-unload
      }
    }
    return { ok: true, unloaded };
  }

  async showModel(name, digest = null, { refresh = false } = {}) {
    const cacheKey = `${name}::${digest || ''}`;
    if (!refresh && this.showCache.has(cacheKey)) {
      return this.showCache.get(cacheKey);
    }
    const res = await fetch(`${this.baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...OLLAMA_UA_HEADERS },
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    this.showCache.set(cacheKey, data);
    return data;
  }

  async listModels({ refresh = false, timeoutMs = 12000 } = {}) {
    const boundMs = Math.max(400, Math.min(15000, Number(timeoutMs) || 12000));
    const fetchTags = () => fetch(`${this.baseUrl}/api/tags`, { headers: OLLAMA_UA_HEADERS, signal: AbortSignal.timeout(boundMs) });
    let res;
    try {
      res = await fetchTags();
    } catch (err) {
      if (typeof this.autoStartEngineFn === 'function') {
        const woke = await this.autoStartEngineFn().catch(() => false);
        if (woke) {
          res = await fetchTags();
        }
      }
      if (!res) {
        if (boundMs < 5000 || (err?.name !== 'TimeoutError' && err?.name !== 'AbortError')) throw err;
        res = await fetchTags();
      }
    }
    if (!res.ok) {
      throw new Error(`Ollama /api/tags returned HTTP ${res.status}`);
    }
    const data = await res.json();
    const rawModels = Array.isArray(data?.models) ? data.models : [];
    this._knownInstalledNames = rawModels
      .map((m) => String(m?.name || m?.model || '').trim())
      .filter(Boolean);
    for (const m of rawModels) {
      const nm = String(m?.name || m?.model || '').trim();
      if (nm && typeof m?.size === 'number' && m.size > 0) {
        this.knownModelSizes.set(normalizeOllamaModelTag(nm), m.size);
      }
    }

    const enriched = await Promise.all(
      rawModels.map(async (m) => {
        const name = m.name || m.model;
        let show = null;
        try {
          show = await this.showModel(name, m.digest, { refresh });
        } catch {
          show = null;
        }
        const capabilities = Array.isArray(show?.capabilities)
          ? show.capabilities
          : Array.isArray(m.capabilities)
            ? m.capabilities
            : null;
        const details = {
          format: show?.details?.format || m.details?.format || null,
          family: show?.details?.family || m.details?.family || null,
          parameter_size: show?.details?.parameter_size || m.details?.parameter_size || null,
          quantization_level: show?.details?.quantization_level || m.details?.quantization_level || null,
          runner: show?.details?.runner || m.details?.runner || null,
        };
        const contextLength = extractContextLength(show, m);
        const supportsTools = Array.isArray(capabilities) ? capabilities.includes('tools') : null;
        const supportsThinking = Array.isArray(capabilities) ? capabilities.includes('thinking') : null;
        const supportsVision = Array.isArray(capabilities) ? capabilities.includes('vision') : null;
        const isEmbedding = Array.isArray(capabilities)
          ? capabilities.includes('embedding') && !capabilities.includes('completion')
          : false;

        const isMlxRunner =
          String(details.runner || '').toLowerCase() === 'mlx' ||
          String(details.format || '').toLowerCase() === 'safetensors';
        const managedEnv = this._goblinManagedOllama && !isMlxRunner ? this.resolveManagedDaemonEnv() : null;
        const rawUserKv =
          typeof this._baseEnv?.OLLAMA_KV_CACHE_TYPE === 'string' && this._baseEnv.OLLAMA_KV_CACHE_TYPE.trim()
            ? this._baseEnv.OLLAMA_KV_CACHE_TYPE.trim().toLowerCase()
            : null;
        const kvCacheType = isMlxRunner
          ? 'f16'
          : managedEnv?.OLLAMA_KV_CACHE_TYPE
            ? String(managedEnv.OLLAMA_KV_CACHE_TYPE).trim().toLowerCase()
            : rawUserKv;

        const baseItem = {
          provider: 'ollama',
          name,
          digest: m.digest || null,
          size: typeof m.size === 'number' ? m.size : null,
          size_bytes: typeof m.size === 'number' ? m.size : null,
          modified_at: m.modified_at || null,
          capabilities,
          details,
          context_length: contextLength,
          context_length_verified: contextLength !== null,
          supports_tools: supportsTools,
          supports_thinking: supportsThinking,
          supports_vision: supportsVision,
          is_embedding: isEmbedding,
          metadata_verified: show !== null,
          kv_geometry: extractGgufKvGeometry(show),
          goblin_managed_ollama: Boolean(this._goblinManagedOllama && !isMlxRunner),
          kv_cache_type: kvCacheType,
          runtime_safe_ctx_cap: this.getSafeNumCtxCap(name),
        };
        return {
          ...baseItem,
          effective_context_cap: contextLength !== null ? resolveEffectiveContext({ modelInfo: baseItem }).effective_context : null,
        };
      }),
    );

    return enriched;
  }

  async streamChat({
    model,
    messages,
    tools = null,
    options = {},
    keepAlive = null,
    think = undefined,
    signal = undefined,
    onDelta = null,
  }) {
    const normalizedMessages = (messages || []).map((m) => {
      if (!m || typeof m !== 'object') return m;
      let next = m.content === null || m.content === undefined ? { ...m, content: '' } : m;
      if (Array.isArray(next.images) && next.images.length > 0) {
        next = { ...next, images: next.images.map((img) => (typeof img === 'string' ? img : img.base64)).filter(Boolean) };
      }
      if (Array.isArray(next.tool_calls) && next.tool_calls.length > 0) {
        next = {
          ...next,
          tool_calls: next.tool_calls.map((tc) => {
            const rawArgs = tc?.function?.arguments;
            if (typeof rawArgs !== 'string') return tc;
            let parsedArgs = {};
            try { const p = JSON.parse(rawArgs); if (p && typeof p === 'object' && !Array.isArray(p)) parsedArgs = p; } catch {}
            return { ...tc, function: { ...tc.function, arguments: parsedArgs } };
          }),
        };
      }
      return next;
    });
    const body = {
      model,
      messages: normalizedMessages,
      stream: true,
    };
    if (Array.isArray(tools) && tools.length > 0) {
      body.tools = tools;
    }
    const cleanOptions = {};
    for (const [k, v] of Object.entries(options || {})) {
      if (
        v !== undefined &&
        v !== null &&
        k !== 'clientResumed' &&
        k !== 'hybridRescue' &&
        k !== 'resumeLane' &&
        k !== 'estimatedPromptTokens'
      ) {
        cleanOptions[k] = v;
      }
    }
    const estimatedPromptTokens =
      typeof options?.estimatedPromptTokens === 'number' &&
      Number.isFinite(options.estimatedPromptTokens) &&
      options.estimatedPromptTokens > 0
        ? Math.round(options.estimatedPromptTokens)
        : (Array.isArray(normalizedMessages)
            ? normalizedMessages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0)
            : 0) +
          (Array.isArray(tools) && tools.length > 0 ? estimateToolSchemaTokens(tools) : 0) +
          16;
    const memoSafeCtx = this.getSafeNumCtxCap(model);
    if (memoSafeCtx && Number(cleanOptions.num_ctx) > memoSafeCtx) {
      cleanOptions.num_ctx = memoSafeCtx;
    }
    if (Object.keys(cleanOptions).length > 0) {
      body.options = cleanOptions;
    }
    if (keepAlive !== undefined && keepAlive !== null && keepAlive !== '') {
      body.keep_alive = keepAlive;
    }
    if (think !== undefined) {
      body.think = think;
    }

    const startedAt = performance.now();
    const normModel = normalizeOllamaModelTag(model);
    const shouldCheckCommit = Boolean(
      this.freeCommitProbe ||
        (process.platform === 'win32' && !process.env.NODE_TEST_CONTEXT && /:11434\b/.test(this.baseUrl)),
    );
    if (shouldCheckCommit && !this.knownModelSizes.has(normModel)) {
      await this.#ensureKnownModelSize(model, 1500);
    }
    const knownWeights = this.knownModelSizes.get(normModel) || 0;
    const isSmall4bClass =
      /(?:^|[:\-_/]|\b)(?:0\.5|1|1\.5|1\.7|2|3|4)b(?=$|[:\-_/.]|\b)/i.test(normModel) ||
      (knownWeights > 0 && knownWeights < 4.3 * 1024 ** 3);
    const curCtx = Number(cleanOptions.num_ctx) || 8192;
    const reqCommitBytes = estimateRequiredCommitBytes(model, knownWeights || null, {
      numCtx: curCtx,
      goblinManagedOllama: this.hasManagedQ8KvCache(),
    });
    if (shouldCheckCommit && (reqCommitBytes >= 4.2 * 1024 ** 3 || isSmall4bClass)) {
      let alreadyWarm = false;
      try {
        const running = await this.listRunning(700);
        alreadyWarm = running.some((r) => normalizeOllamaModelTag(r?.name) === normModel);
      } catch {}
      if (!alreadyWarm) {
        const freeCommit = this.freeCommitProbe ? await this.freeCommitProbe() : await probeWindowsFreeCommitBytesAsync();
        const effectiveReqBytes = isSmall4bClass ? Math.max(reqCommitBytes, 4.2 * 1024 ** 3) : reqCommitBytes;
        if (typeof freeCommit === 'number' && freeCommit > 0 && freeCommit < effectiveReqBytes) {
          if (isSmall4bClass && freeCommit > 1.5 * 1024 ** 3) {
            const stepFloorGib = !this.freeCommitProbe && process.platform === 'win32' ? 2.2 : 3.4;
            const minPreCallCtx = Array.isArray(tools) && tools.length > 0 ? 8192 : 4096;
            cleanOptions.num_ctx = Math.min(curCtx, freeCommit < stepFloorGib * 1024 ** 3 ? minPreCallCtx : 8192);
            body.options = cleanOptions;
          } else if (reqCommitBytes >= 4.2 * 1024 ** 3 || (isSmall4bClass && freeCommit <= 1.5 * 1024 ** 3)) {
            const reqGib = (reqCommitBytes / 1024 ** 3).toFixed(1);
            const freeGib = (freeCommit / 1024 ** 3).toFixed(1);
            const switchHint = isSmall4bClass ? 'Close' : 'Switch to qwen3.5:4b (100% GPU), close';
            throw new Error(
              `Prevented Windows out-of-memory desktop freeze: ${model} requires ~${reqGib} GB free Windows commit, ` +
                `but only ${freeGib} GB is free while browsers/apps are open. ${switchHint} heavy browser tabs, ` +
                `or set Windows Pagefile to System-Managed.`,
            );
          }
        }
      }
    }
    let ttftMs = null, contentText = '', thinkingText = '', reportedModel = null, doneReason = null, finalChunk = null;
    let toolCalls = [];
    const scrubber = new StreamingThinkScrubber();
    const readErrDetail = async (r) => {
      try {
        const text = await r.text();
        try { return JSON.parse(text)?.error || text; } catch { return text; }
      } catch { return ''; }
    };

    let res;
    try {
      res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...OLLAMA_UA_HEADERS },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        const usage = emptyUsage(estimatedPromptTokens);
        return { aborted: true, contentText, thinkingText, toolCalls, reportedModel, doneReason: 'cancelled', ttftMs, wallMs: Math.round(performance.now() - startedAt), local_kv_telemetry: usage.local_kv_telemetry, usage };
      }
      if (typeof this.autoStartEngineFn === 'function') {
        const woke = await this.autoStartEngineFn({ signal }).catch(() => false);
        if (woke && !signal?.aborted) {
          res = await fetch(`${this.baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...OLLAMA_UA_HEADERS },
            body: JSON.stringify(body),
            signal,
          }).catch((retryErr) => {
            throw new Error(`Cannot reach Ollama at ${this.baseUrl}: ${retryErr?.message || String(retryErr)}`);
          });
        }
      }
      if (!res) {
        throw new Error(`Cannot reach Ollama at ${this.baseUrl}: ${err?.message || String(err)}`);
      }
    }

    if (!res.ok) {
      let detail = await readErrDetail(res);
      const initialCtx = Number(body.options?.num_ctx) || 0;
      const isUnrecoverableCommitOrHostOom = /CUDA_Host|cpu_buffer_type_alloc_buffer|after projector CPU offload retry|0xc0000409|context_buffer/i.test(detail || '');
      const isOomOrLoad500 =
        !isUnrecoverableCommitOrHostOom &&
        res.status >= 500 &&
        initialCtx > 4096 &&
        (!detail || /llama-server|projector|out of memory|\boom\b|alloc|cuda|vram|memory|ggml|terminated|startup failed/i.test(detail));
      if (isOomOrLoad500) {
        for (const nextCtx of [8192, 4096].filter((c) => c < initialCtx)) {
          if (signal?.aborted) {
            const usage = emptyUsage(estimatedPromptTokens);
            return { aborted: true, contentText, thinkingText, toolCalls, reportedModel, doneReason: 'cancelled', ttftMs, wallMs: Math.round(performance.now() - startedAt), effectiveNumCtx: body.options?.num_ctx ?? null, local_kv_telemetry: usage.local_kv_telemetry, usage };
          }
          body.options = { ...body.options, num_ctx: nextCtx };
          try {
            const retryRes = await fetch(`${this.baseUrl}/api/chat`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...OLLAMA_UA_HEADERS },
              body: JSON.stringify(body),
              signal,
            });
            if (retryRes.ok) {
              this.safeNumCtxByModel.set(normalizeOllamaModelTag(model), nextCtx);
              res = retryRes;
              break;
            }
            res = retryRes;
            detail = await readErrDetail(retryRes);
            if (retryRes.status < 500 || /CUDA_Host|cpu_buffer_type_alloc_buffer|after projector CPU offload retry|0xc0000409|context_buffer/i.test(detail || '')) break;
          } catch (retryErr) {
            if (retryErr?.name === 'AbortError' || signal?.aborted) {
              return { aborted: true, contentText, thinkingText, toolCalls, reportedModel, doneReason: 'cancelled', ttftMs, wallMs: Math.round(performance.now() - startedAt), effectiveNumCtx: body.options?.num_ctx ?? null, usage: emptyUsage() };
            }
            break;
          }
        }
      }
      if (signal?.aborted) {
        return { aborted: true, contentText, thinkingText, toolCalls, reportedModel, doneReason: 'cancelled', ttftMs, wallMs: Math.round(performance.now() - startedAt), effectiveNumCtx: body.options?.num_ctx ?? null, usage: emptyUsage() };
      }
      if (!res.ok) {
        const hint = isUnrecoverableCommitOrHostOom
          ? ` (System RAM / Windows commit exhausted loading model weights — ${isSmall4bClass ? 'close heavy tabs,' : 'switch to qwen3.5:4b, close heavy tabs,'} or set Windows Pagefile to System-Managed.)`
          : '';
        throw new Error(`Ollama /api/chat failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}${hint}`);
      }
    }

    if (!res.body) {
      throw new Error('Ollama /api/chat returned an empty response body.');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let lineBuf = '';

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let chunk;
      try {
        chunk = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (chunk.error) {
        throw new Error(`Ollama stream error: ${chunk.error}`);
      }
      if (chunk.model && !reportedModel) {
        reportedModel = chunk.model;
      }
      const msg = chunk.message || {};
      if (typeof msg.thinking === 'string' && msg.thinking.length > 0) {
        if (ttftMs === null) ttftMs = Math.round(performance.now() - startedAt);
        thinkingText += msg.thinking;
        if (onDelta) onDelta({ type: 'thinking', text: msg.thinking });
      }
      if (typeof msg.content === 'string' && msg.content.length > 0) {
        const { visible, thinking } = scrubber.feed(msg.content);
        if (thinking) {
          if (ttftMs === null) ttftMs = Math.round(performance.now() - startedAt);
          thinkingText += thinking;
          if (onDelta) onDelta({ type: 'thinking', text: thinking });
        }
        if (visible) {
          if (ttftMs === null) ttftMs = Math.round(performance.now() - startedAt);
          contentText += visible;
          if (onDelta) onDelta({ type: 'content', text: visible });
        }
      }
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        if (ttftMs === null) ttftMs = Math.round(performance.now() - startedAt);
        toolCalls.push(...msg.tool_calls);
      }
      if (chunk.done === true) {
        finalChunk = chunk;
        doneReason = chunk.done_reason || 'stop';
        if (chunk.model) reportedModel = chunk.model;
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        lineBuf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = lineBuf.indexOf('\n')) !== -1) {
          const line = lineBuf.slice(0, nl);
          lineBuf = lineBuf.slice(nl + 1);
          processLine(line);
        }
      }
      lineBuf += decoder.decode();
      if (lineBuf.trim()) {
        processLine(lineBuf);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        const flushed = scrubber.flush();
        if (flushed.thinking) {
          thinkingText += flushed.thinking;
          if (onDelta) onDelta({ type: 'thinking', text: flushed.thinking });
        }
        if (flushed.visible) {
          contentText += flushed.visible;
          if (onDelta) onDelta({ type: 'content', text: flushed.visible });
        }
        try { await reader.cancel(); } catch {}
        const usage = extractUsage(finalChunk, estimatedPromptTokens);
        return { aborted: true, contentText, thinkingText, toolCalls, reportedModel, doneReason: 'cancelled', ttftMs, wallMs: Math.round(performance.now() - startedAt), effectiveNumCtx: body.options?.num_ctx ?? null, local_kv_telemetry: usage.local_kv_telemetry, usage };
      }
      throw err;
    }

    const flushed = scrubber.flush();
    if (flushed.thinking) { thinkingText += flushed.thinking; if (onDelta) onDelta({ type: 'thinking', text: thinking }); }
    if (flushed.visible) { contentText += flushed.visible; if (onDelta) onDelta({ type: 'content', text: visible }); }
    if (
      !this.freeCommitProbe &&
      !process.env.NODE_TEST_CONTEXT &&
      process.platform === 'win32' &&
      toolCalls.length === 0 &&
      doneReason !== 'length' &&
      /:11434\b/.test(this.baseUrl)
    ) {
      try {
        await probeWindowsFreeCommitBytesAsync({ refresh: true });
        const rawVirt = getLastRawWindowsFreeVirtualBytes();
        if (typeof rawVirt === 'number' && rawVirt > 0 && rawVirt < 800 * 1024 ** 2) {
          await fetch(`${this.baseUrl}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...OLLAMA_UA_HEADERS },
            body: JSON.stringify({ model, prompt: '', keep_alive: 0 }),
            signal: AbortSignal.timeout(2500),
          });
          await new Promise((r) => setTimeout(r, 450));
        }
      } catch {}
    }

    const usage = extractUsage(finalChunk, estimatedPromptTokens);
    return {
      aborted: false, contentText, thinkingText, toolCalls, reportedModel,
      doneReason: doneReason || (finalChunk ? 'stop' : 'unexpected_eof'),
      completedCleanly: Boolean(finalChunk && finalChunk.done === true),
      ttftMs, wallMs: Math.round(performance.now() - startedAt),
      effectiveNumCtx: body.options?.num_ctx ?? null,
      cacheStrategy: 'ollama_native_prefix_kv',
      local_kv_telemetry: usage.local_kv_telemetry,
      usage,
    };
  }
}

function emptyUsage(estimatedPromptTokens = null) {
  return {
    prompt_eval_count: null, prompt_eval_cached_count: null, prompt_eval_uncached_count: null,
    cache_write_tokens: null, provider_cost_usd: null, eval_count: null, usage_anomaly: null,
    load_duration_ns: null, prompt_eval_duration_ns: null, eval_duration_ns: null, total_duration_ns: null,
    local_kv_telemetry: computeLocalKvPrefillTelemetry({ estimatedPromptTokens }),
  };
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function extractUsage(chunk, estimatedPromptTokens = null) {
  if (!chunk || typeof chunk !== 'object') return emptyUsage(estimatedPromptTokens);
  const rawCached =
    chunk.prompt_eval_cached_count !== undefined
      ? chunk.prompt_eval_cached_count
      : chunk.cached_tokens !== undefined
        ? chunk.cached_tokens
        : chunk.cache_tokens;
  const norm = normalizeReportedUsage({
    promptTokens: chunk.prompt_eval_count, cachedTokens: rawCached,
    cacheWriteTokens: null, providerCostUsd: null, evalTokens: chunk.eval_count,
  });
  const loadDurationNs = numOrNull(chunk.load_duration), promptEvalDurationNs = numOrNull(chunk.prompt_eval_duration);
  const evalDurationNs = numOrNull(chunk.eval_duration), totalDurationNs = numOrNull(chunk.total_duration);
  return {
    prompt_eval_count: norm.prompt_eval_count, prompt_eval_cached_count: norm.prompt_eval_cached_count,
    prompt_eval_uncached_count: norm.prompt_eval_uncached_count, cache_write_tokens: null, provider_cost_usd: null,
    eval_count: norm.eval_count, usage_anomaly: norm.usage_anomaly,
    load_duration_ns: loadDurationNs, prompt_eval_duration_ns: promptEvalDurationNs,
    eval_duration_ns: evalDurationNs, total_duration_ns: totalDurationNs,
    local_kv_telemetry: computeLocalKvPrefillTelemetry({
      promptEvalCount: norm.prompt_eval_count, promptEvalDurationNs,
      evalCount: norm.eval_count, evalDurationNs, estimatedPromptTokens, loadDurationNs,
    }),
  };
}
