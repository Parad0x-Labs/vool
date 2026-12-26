import {
  aggregateTurnUsageAndRetries,
  classifyCallReason,
  computeStablePrefixMetrics,
  fitConversationToBudget,
  resolveEffectiveContext,
  resolveOutputBudget,
  resolveThinkParam,
} from './budget.mjs';
import { buildAttachmentPayloadForTurn, buildPriorAttachmentsInventoryNote } from './attachments.mjs';
import { formatGlobalRulesBlock, nowIso } from './db.mjs';
import { buildCompactLifecycleHistoryNote, buildExecutionSummary } from './tools.mjs';
import {
  ResourceScheduler,
  resolveEffectiveCloudBaseUrl,
  resolveEffectiveLocalOpenAiBaseUrl,
  resolveResourceKey,
} from './scheduler.mjs';
import { isCloudProvider } from './config.mjs';

/**
 * Instant deterministic chat title from opening user message.
 * Zero LLM inference; never overwrites a user-renamed title (provenance: derived < user).
 */
export function isProvisionalGreetingTitle(title) {
  const cleaned = String(title || '').trim();
  if (!cleaned || cleaned === 'New chat') return true;
  if (cleaned.length <= 4) return true;
  return /^(?:hi+|hey+|hello+|yo+|gm(?:\s+gm)*|good\s+morning|test(?:ing)?|sup|hola|labas|sveiki)[!?.:,\s]*$/i.test(
    cleaned,
  );
}
export function deriveDeterministicTitle(userText, maxChars = 48) {
  const cleaned = String(userText || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`#>*_\[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'New chat';
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars);
  const lastSpace = sliced.lastIndexOf(' ');
  return (lastSpace >= Math.floor(maxChars * 0.5) ? sliced.slice(0, lastSpace) : sliced).trim() + '…';
}
const NON_AUTHORITY_SNAPSHOT_KEYS = [
  'temperature',
  'max_output_tokens',
  'context_cap_override',
  'think_mode',
  'keep_alive',
  'system_prompt',
  'max_tool_steps',
  'openrouter_base_url',
  'local_openai_base_url',
];

export class ChatRuntime {
  constructor({
    db,
    ollama,
    openRouter = null,
    localOpenAi = null,
    secretStore = null,
    config,
    toolExecutor = null,
    continuity = null,
    localMaxConcurrency = null,
    cloudMaxConcurrency = null,
  }) {
    this.db = db;
    this.ollama = ollama;
    this.openRouter = openRouter;
    this.localOpenAi = localOpenAi;
    this.secretStore = secretStore;
    this.config = config;
    this.toolExecutor = toolExecutor;
    this.continuity = continuity || toolExecutor?.continuity || null;
    this.activeRuns = new Map(); // chatId -> runState (one lifecycle owner per chat)
    this.liveTurnsByChat = new Map(); // chatId -> live streaming snapshot for instant nav/reload restore
    this.eventSubscribers = new Set(); // global multi-chat SSE listeners (/api/events)
    this.modelsCache = null;
    this.modelsCacheAt = 0;
    this.shuttingDown = false;

    this.scheduler = new ResourceScheduler({
      db,
      config,
      localMaxConcurrency,
      cloudMaxConcurrency,
      onStateChange: (info) => {
        if (this.shuttingDown) return;
        this.emitGlobalEvent('scheduler_updated', {
          ...info,
          chats_runtime: this.getAllChatsRuntimeState(),
          scheduler: this.scheduler.getSnapshot(),
        });
      },
    });
    this.scheduler.setHandlers({
      isChatOwnerEligible: (chatId) => !this.getActiveLifecycleOwner(chatId).active,
      dispatchQueuedItem: (item, lease) => this.#dispatchPersistedQueueItem(item, lease),
    });
  }
  // ---- Multi-Chat Event Fan-Out & Live Snapshot Buffer ----
  subscribeEvents(listener) {
    this.eventSubscribers.add(listener);
    return () => {
      this.eventSubscribers.delete(listener);
    };
  }
  emitGlobalEvent(eventName, payload = {}) {
    const safePayload = payload && typeof payload === 'object' ? { ...payload } : {};
    if (!safePayload.ts) safePayload.ts = nowIso();
    for (const listener of this.eventSubscribers) {
      try {
        listener(eventName, safePayload);
      } catch {
        // ignore broken subscriber
      }
    }
  }
  #updateLiveTurnBuffer(chatId, eventName, payload) {
    if (!chatId) return;
    if (eventName === 'turn_queued') {
      const existing = this.liveTurnsByChat.get(chatId);
      const next = existing
        ? {
            ...existing,
            status: 'queued',
            phase: 'queued',
            live_phase_label: payload.position ? `Queued (#${payload.position})` : 'Queued…',
            queue_position: payload.position ?? null,
            resource_key: payload.resource_key || existing.resource_key || null,
          }
        : {
            id: payload.turn_id || 'queued',
            chat_id: chatId,
            seq: payload.seq || null,
            lifecycle_generation: payload.lifecycle_generation ?? this.db.getChatLifecycleGeneration(chatId),
            user_text: payload.user_text || '',
            assistant_text: '',
            thinking_text: '',
            thinking_segments: [],
            provider: payload.provider || 'ollama',
            requested_model: payload.requested_model || null,
            status: 'queued',
            phase: 'queued',
            live_phase_label: payload.position ? `Queued (#${payload.position})` : 'Queued…',
            queue_position: payload.position ?? null,
            resource_key: payload.resource_key || null,
            live_shell_outputs: {},
          };
      this.liveTurnsByChat.set(chatId, next);
      return;
    }
    if (eventName === 'turn_started') {
      const prev = this.liveTurnsByChat.get(chatId);
      const dbTurn = payload.turn_id ? this.db.getTurn(payload.turn_id) : null;
      this.liveTurnsByChat.set(chatId, {
        id: payload.turn_id,
        chat_id: chatId,
        seq: payload.seq ?? dbTurn?.seq ?? prev?.seq ?? null,
        lifecycle_generation: payload.lifecycle_generation ?? dbTurn?.lifecycle_generation ?? this.db.getChatLifecycleGeneration(chatId),
        user_text: dbTurn?.user_text ?? prev?.user_text ?? '',
        assistant_text: payload.continuation_append ? dbTurn?.assistant_text || prev?.assistant_text || '' : '',
        thinking_text: payload.continuation_append ? dbTurn?.thinking_text || prev?.thinking_text || '' : '',
        thinking_segments: payload.continuation_append ? dbTurn?.disposition?.thinking_segments || prev?.thinking_segments || [] : [],
        provider: payload.provider || dbTurn?.provider || 'ollama',
        requested_model: payload.requested_model || dbTurn?.requested_model || null,
        model_digest: payload.model_digest || dbTurn?.model_digest || null,
        status: 'streaming',
        phase: 'streaming',
        live_phase_label: 'Prefilling…',
        queue_position: null,
        resource_key: payload.resource_key || prev?.resource_key || null,
        live_shell_outputs: prev?.live_shell_outputs || {},
      });
      return;
    }
    let cur = this.liveTurnsByChat.get(chatId);
    if (!cur && payload.turn_id) {
      const dbTurn = this.db.getTurn(payload.turn_id);
      if (dbTurn) {
        cur = {
          id: dbTurn.id,
          chat_id: chatId,
          seq: dbTurn.seq,
          lifecycle_generation: dbTurn.lifecycle_generation,
          user_text: dbTurn.user_text,
          assistant_text: dbTurn.assistant_text || '',
          thinking_text: dbTurn.thinking_text || '',
          thinking_segments: Array.isArray(dbTurn.disposition?.thinking_segments)
            ? dbTurn.disposition.thinking_segments.map((s) => ({ ...s }))
            : [],
          provider: dbTurn.provider || 'ollama',
          requested_model: dbTurn.requested_model,
          model_digest: dbTurn.model_digest,
          status: dbTurn.status,
          phase: 'streaming',
          live_phase_label: 'Streaming…',
          queue_position: null,
          resource_key: null,
          live_shell_outputs: {},
        };
        this.liveTurnsByChat.set(chatId, cur);
      }
    }
    if (!cur) return;

    if (eventName === 'phase_change') {
      cur.phase = payload.phase || cur.phase;
      cur.live_phase_label =
        payload.phase === 'prefill'
          ? 'Prefilling…'
          : payload.phase === 'tool'
            ? 'Running tool…'
            : payload.phase === 'rate_limit_backoff'
              ? `Rate-limited (429) — retry #${payload.attempt || 1}…`
              : cur.live_phase_label;
    } else if (eventName === 'tool_call_started') {
      cur.phase = 'tool';
      cur.live_phase_label = `Running ${payload.tool_name || 'tool'}…`;
    } else if (eventName === 'thinking_segment_start') {
      cur.thinking_segments.push({
        segment_index: payload.segment_index || cur.thinking_segments.length + 1,
        label: payload.label || 'Resumed reasoning',
        after_plan_id: payload.after_plan_id || null,
        text: '',
      });
    } else if (eventName === 'thinking_delta') {
      const txt = payload.text || '';
      cur.thinking_text = (cur.thinking_text || '') + txt;
      cur.live_phase_label = 'Reasoning live…';
      const segIdx = payload.segment_index || 1;
      let seg = cur.thinking_segments.find((s) => s.segment_index === segIdx);
      if (!seg) {
        seg = {
          segment_index: segIdx,
          label: segIdx === 1 ? 'Initial reasoning' : 'Resumed reasoning',
          after_plan_id: payload.after_plan_id || null,
          text: '',
        };
        cur.thinking_segments.push(seg);
      }
      seg.text += txt;
    } else if (eventName === 'progress_note') {
      if (payload.text) {
        cur.progress_notes = Array.isArray(cur.progress_notes) ? cur.progress_notes : [];
        cur.progress_notes.push({
          call_index: payload.call_index || cur.progress_notes.length + 1,
          text: String(payload.text).slice(0, 600),
        });
        if (cur.progress_notes.length > 16) cur.progress_notes = cur.progress_notes.slice(-16);
      }
    } else if (eventName === 'assistant_reset') {
      cur.assistant_text = '';
    } else if (eventName === 'content_delta') {
      cur.assistant_text = (cur.assistant_text || '') + (payload.text || '');
      cur.live_phase_label = 'Streaming…';
    } else if (eventName === 'shell_output') {
      if (payload.plan_id && payload.text) {
        const prevOut = cur.live_shell_outputs[payload.plan_id] || '';
        cur.live_shell_outputs[payload.plan_id] = `${prevOut}${payload.text}`.slice(-4000);
      }
    } else if (eventName === 'approval_required') {
      cur.status = 'waiting_approval';
      cur.phase = 'waiting_approval';
      cur.live_phase_label = null;
      this.liveTurnsByChat.delete(chatId);
    } else if (eventName === 'approval_resolved') {
      cur.status = 'streaming';
      cur.phase = 'streaming';
      cur.live_phase_label = payload.plan?.status === 'denied' ? 'Denied — finishing response…' : 'Approved — continuing…';
    } else if (
      eventName === 'turn_done' ||
      eventName === 'turn_cancelled' ||
      eventName === 'turn_error' ||
      eventName === 'turn_needs_continuation'
    ) {
      this.liveTurnsByChat.delete(chatId);
    }
  }
  createTurnEventDispatcher(chatId, localOnEvent = () => {}) {
    return (eventName, payload = {}) => {
      const gen =
        payload?.lifecycle_generation ??
        payload?.turn?.lifecycle_generation ??
        this.activeRuns.get(chatId)?.lifecycleGeneration ??
        this.db.getChatLifecycleGeneration(chatId);
      const turnId =
        payload?.turn_id ??
        payload?.turn?.id ??
        payload?.plan?.turn_id ??
        this.activeRuns.get(chatId)?.turnId ??
        null;
      const enriched = {
        ...payload,
        chat_id: payload?.chat_id || chatId,
        ...(turnId ? { turn_id: turnId } : {}),
        lifecycle_generation: gen,
      };
      this.#updateLiveTurnBuffer(chatId, eventName, enriched);
      try {
        localOnEvent(eventName, enriched);
      } catch {
        // ignore local SSE write failure
      }
      this.emitGlobalEvent(eventName, enriched);
    };
  }
  getLiveTurnForChat(chatId) {
    const cur = this.liveTurnsByChat.get(chatId);
    if (!cur) return null;
    return {
      ...cur,
      thinking_segments: Array.isArray(cur.thinking_segments) ? cur.thinking_segments.map((s) => ({ ...s })) : [],
      live_shell_outputs: { ...(cur.live_shell_outputs || {}) },
    };
  }
  // ---- Non-Authority Generation Settings Snapshot (Authority & Consent ALWAYS Stay Live!) ----
  buildSubmissionSettingsSnapshot(liveSettings) {
    const snap = {};
    for (const k of NON_AUTHORITY_SNAPSHOT_KEYS) {
      if (liveSettings && liveSettings[k] !== undefined) snap[k] = liveSettings[k];
    }
    return snap;
  }
  mergeSubmissionWithLiveSettings(liveSettings, snapshot) {
    const merged = { ...liveSettings };
    if (snapshot && typeof snapshot === 'object') {
      for (const k of NON_AUTHORITY_SNAPSHOT_KEYS) {
        if (snapshot[k] !== undefined) merged[k] = snapshot[k];
      }
    }
    return merged;
  }
  getProviderClient(provider = 'ollama') {
    const p = String(provider || 'ollama').toLowerCase();
    if (p === 'openrouter') {
      if (!this.openRouter) {
        const err = new Error('OpenRouter provider is not initialized on this server.');
        err.statusCode = 400;
        throw err;
      }
      return this.openRouter;
    }
    if (p === 'local_openai') {
      if (!this.localOpenAi) {
        const err = new Error('Local OpenAI provider is not initialized on this server.');
        err.statusCode = 400;
        throw err;
      }
      return this.localOpenAi;
    }
    return this.ollama;
  }
  async getModels({ provider = 'ollama', refresh = false, allowStale = false } = {}) {
    const p = String(provider || 'ollama').toLowerCase();
    if (p === 'openrouter') {
      if (!this.openRouter || !this.openRouter.isConfigured()) {
        return { ok: true, configured: false, models: [], error: null };
      }
      try {
        const models = await this.openRouter.listModels({ refresh, allowStale });
        return { ok: true, configured: true, models, error: null };
      } catch (err) {
        return {
          ok: false,
          configured: true,
          models: [],
          error: this.secretStore ? this.secretStore.redactText(err?.message || 'OpenRouter error') : err?.message,
        };
      }
    }
    if (p === 'local_openai') {
      if (!this.localOpenAi) {
        return { ok: false, configured: false, models: [], error: 'Local OpenAI client unavailable.' };
      }
      try {
        const models = await this.localOpenAi.listModels({ refresh, allowStale, timeoutMs: 2000 });
        return { ok: true, configured: true, base_url: this.localOpenAi.baseUrl, models, error: null };
      } catch (primaryErr) {
        if (!this.config?.localOpenAiBaseUrlOverride) {
          const curUrl = this.localOpenAi.baseUrl;
          const lmDefault = 'http://127.0.0.1:1234/v1';
          const llamaDefault = this.config?.llamaCppBaseUrl || 'http://127.0.0.1:8080/v1';
          const altUrl =
            curUrl === lmDefault ? llamaDefault : curUrl === llamaDefault ? lmDefault : null;
          if (altUrl && altUrl !== curUrl) {
            try {
              this.localOpenAi.setBaseUrl(altUrl);
              const altModels = await this.localOpenAi.listModels({ refresh: true, timeoutMs: 1500 });
              return { ok: true, configured: true, base_url: altUrl, models: altModels, error: null };
            } catch {
              this.localOpenAi.setBaseUrl(curUrl);
            }
          }
        }
        return {
          ok: false,
          configured: true,
          base_url: this.localOpenAi.baseUrl,
          models: [],
          error: primaryErr?.message || 'Unable to connect to local OpenAI server (:1234 / :8080).',
        };
      }
    }
    const stale = Date.now() - this.modelsCacheAt > 15_000;
    if (!refresh && this.modelsCache && !stale) {
      return { ok: true, configured: true, models: this.modelsCache, error: null };
    }
    try {
      const models = await this.ollama.listModels({ refresh });
      this.modelsCache = models;
      this.modelsCacheAt = Date.now();
      return { ok: true, configured: true, models, error: null };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        models: this.modelsCache || [],
        error: err?.message || 'Unable to connect to local Ollama.',
      };
    }
  }
  getCachedModelInfoSync(modelName, provider = 'ollama') {
    if (!modelName) return null;
    const p = String(provider || 'ollama').toLowerCase();
    if (p === 'openrouter') {
      return this.openRouter?.getCachedModel?.(modelName) || null;
    }
    if (p === 'local_openai') {
      return this.localOpenAi?.getCachedModel?.(modelName) || null;
    }
    if (Array.isArray(this.modelsCache)) {
      return this.modelsCache.find((m) => m.name === modelName) || null;
    }
    return null;
  }
  async findModelInfo(modelName, provider = 'ollama', { allowStale = false } = {}) {
    if (!modelName) return null;
    const p = String(provider || 'ollama').toLowerCase();
    if (p === 'openrouter') {
      const cached = this.getCachedModelInfoSync(modelName, 'openrouter');
      if (cached) {
        if (allowStale) {
          this.openRouter?.listModels?.({ allowStale: true }).catch(() => {});
        }
        return cached;
      }
      if (allowStale && Array.isArray(this.openRouter?.modelsCache) && this.openRouter.modelsCache.length > 0) {
        this.openRouter.listModels({ allowStale: true }).catch(() => {});
        return null;
      }
      const res = await this.getModels({ provider: 'openrouter', allowStale });
      return res.models.find((m) => m.name === modelName) || null;
    }
    if (p === 'local_openai') {
      const cached = this.getCachedModelInfoSync(modelName, 'local_openai');
      if (cached) return cached;
      const res = await this.getModels({ provider: 'local_openai', allowStale });
      return res.models.find((m) => m.name === modelName) || null;
    }
    const res = await this.getModels({ provider: p });
    let found = res.models.find((m) => m.name === modelName);
    if (!found && res.ok) {
      const fresh = await this.getModels({ provider: p, refresh: true });
      found = fresh.models.find((m) => m.name === modelName) || null;
    }
    const safeCap = p === 'ollama' ? this.ollama?.getSafeNumCtxCap?.(modelName) : null;
    return found ? (safeCap ? { ...found, runtime_safe_ctx_cap: safeCap } : found) : null;
  }
  isRunning(chatId) {
    return this.activeRuns.has(chatId);
  }
  registerActiveRun(chatId, { turnId, controller, phase = 'streaming', lifecycleGeneration = null }) {
    let resolveSettled;
    const settledPromise = new Promise((resolve) => {
      resolveSettled = resolve;
    });
    const runState = {
      turnId,
      controller,
      cancelled: false,
      phase,
      effectInFlight: phase === 'executing_effect',
      lifecycleGeneration:
        lifecycleGeneration !== null && lifecycleGeneration !== undefined
          ? Number(lifecycleGeneration)
          : this.db.getChatLifecycleGeneration(chatId),
      settledPromise,
      _resolveSettled: resolveSettled,
    };
    this.activeRuns.set(chatId, runState);
    return runState;
  }
  releaseActiveRun(chatId, runState = null) {
    const cur = this.activeRuns.get(chatId);
    if (cur && (!runState || cur === runState)) {
      this.activeRuns.delete(chatId);
      cur._resolveSettled?.();
    } else if (runState) {
      runState._resolveSettled?.();
    }
  }
  /**
   * Authoritative single-owner check for a chat across ALL lifecycle phases:
   * queued (waiting for resource slot), streaming, tool calls, executing an approved effect,
   * waiting_approval, or needs_continuation.
   */
  getActiveLifecycleOwner(chatId) {
    const generation = this.db.getChatLifecycleGeneration(chatId);
    const active = this.activeRuns.get(chatId);
    const allPendingOrExec = this.toolExecutor?.authority
      ? this.toolExecutor.authority.listPendingPlansForChat(chatId)
      : [];
    const pendingPlans = allPendingOrExec.filter((p) => p.status === 'pending');
    const executingPlans = allPendingOrExec.filter((p) => p.status === 'executing');

    if (active) {
      const phase =
        active.effectInFlight || executingPlans.length > 0 ? 'executing_effect' : active.phase || 'streaming';
      const waitInfo = phase === 'queued' ? this.scheduler.getWaitingPositionForChat(chatId) : null;
      return {
        active: true,
        phase,
        turn_id: active.turnId,
        turn_status: phase === 'queued' ? 'queued' : 'streaming',
        pending_plan_ids: pendingPlans.map((p) => p.id),
        executing_plan_ids: executingPlans.map((p) => p.id),
        lifecycle_generation: generation,
        effect_in_flight: Boolean(active.effectInFlight || executingPlans.length > 0),
        global_queue_position: waitInfo?.position ?? null,
        resource_key: waitInfo?.resource_key ?? this.scheduler.getActiveLeaseForChat(chatId)?.resourceKey ?? null,
      };
    }
    if (executingPlans.length > 0) {
      const ownerTurnId = executingPlans[executingPlans.length - 1].turn_id;
      const turn = this.db.getTurn(ownerTurnId);
      return {
        active: true,
        phase: 'executing_effect',
        turn_id: ownerTurnId,
        turn_status: turn?.status || 'streaming',
        pending_plan_ids: pendingPlans.map((p) => p.id),
        executing_plan_ids: executingPlans.map((p) => p.id),
        lifecycle_generation: generation,
        effect_in_flight: true,
        global_queue_position: null,
        resource_key: null,
      };
    }
    const turns = this.db.listTurns(chatId);
    const waitingApproval = [...turns].reverse().find((t) => t.status === 'waiting_approval');
    if (waitingApproval || pendingPlans.length > 0) {
      const ownerTurnId = waitingApproval?.id || pendingPlans[pendingPlans.length - 1]?.turn_id || null;
      return {
        active: true,
        phase: 'waiting_approval',
        turn_id: ownerTurnId,
        turn_status: waitingApproval?.status || 'waiting_approval',
        pending_plan_ids: pendingPlans.map((p) => p.id),
        executing_plan_ids: [],
        lifecycle_generation: generation,
        effect_in_flight: false,
        global_queue_position: null,
        resource_key: null,
      };
    }
    const pausedCont = [...turns].reverse().find((t) => t.status === 'needs_continuation');
    if (pausedCont) {
      return {
        active: true,
        phase: 'needs_continuation',
        turn_id: pausedCont.id,
        turn_status: 'needs_continuation',
        pending_plan_ids: [],
        executing_plan_ids: [],
        lifecycle_generation: generation,
        effect_in_flight: false,
        global_queue_position: null,
        resource_key: null,
      };
    }
    return {
      active: false,
      phase: 'idle',
      turn_id: null,
      turn_status: null,
      pending_plan_ids: [],
      executing_plan_ids: [],
      lifecycle_generation: generation,
      effect_in_flight: false,
      global_queue_position: null,
      resource_key: null,
    };
  }
  getChatRuntimeState(chatId, chatObj = null) {
    const chat = chatObj || this.db.getChat(chatId);
    if (!chat) return null;
    const owner = this.getActiveLifecycleOwner(chatId);
    const queuedItems = this.db.listQueueItems(chatId);
    const autoQueued = queuedItems.filter((q) => q.auto_dispatch);
    const waitInfo = this.scheduler.getWaitingPositionForChat(chatId);
    const activeLease = this.scheduler.getActiveLeaseForChat(chatId);
    const turns = this.db.listTurns(chatId);
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const lastStatus =
      lastTurn?.status === 'failed' && lastTurn?.error_code === 'server_restarted'
        ? 'interrupted'
        : lastTurn?.status || null;

    let phase = owner.phase;
    if (phase === 'idle' && autoQueued.length > 0 && !chat.queue_paused) {
      phase = 'queued';
    }
    return {
      chat_id: chatId,
      phase,
      turn_id: owner.turn_id,
      queued_count: queuedItems.length,
      auto_queued_count: autoQueued.length,
      queue_paused: Boolean(chat.queue_paused),
      global_queue_position: waitInfo?.position ?? owner.global_queue_position ?? null,
      resource_key: activeLease?.resourceKey ?? waitInfo?.resource_key ?? owner.resource_key ?? null,
      waiting_approval: owner.phase === 'waiting_approval',
      pending_plan_count: owner.pending_plan_ids.length,
      last_turn_id: lastTurn?.id || null,
      last_turn_status: lastStatus,
      last_turn_error_code: lastTurn?.error_code || null,
      last_completed_at: lastTurn?.completed_at || null,
      lifecycle_generation: chat.lifecycle_generation,
    };
  }
  getAllChatsRuntimeState() {
    const chats = this.db.listChats(this.config.ownerId);
    const out = {};
    for (const c of chats) {
      out[c.id] = this.getChatRuntimeState(c.id, c);
    }
    return out;
  }
  getSchedulerSnapshot() {
    return {
      ...this.scheduler.getSnapshot(),
      chats_runtime: this.getAllChatsRuntimeState(),
      restart_recovery: this.db.restartRecoverySummary || null,
    };
  }
  /**
   * Called once on server start to safely recover clean never-started `auto_dispatch=1`
   * queued items in chats that were NOT interrupted during process restart.
   */
  recoverQueuedOnStartup() {
    this.scheduler.pump();
  }
  /**
   * Unified async submission API used by the multi-chat UI and deterministic multi-chat tests.
   * Persists immutable submission metadata + monotonic `global_seq` in SQLite, deduplicates
   * rapid duplicate `client_request_id` clicks, and pumps the global deterministic scheduler.
   */
  submitMessageAsync({
    chatId,
    userText = '',
    attachmentIds = [],
    attachmentNames = [],
    clientRequestId = null,
    insertAtFront = false,
  }) {
    const trimmed = String(userText || '').trim();
    const attIds = Array.isArray(attachmentIds) ? attachmentIds.map(String) : [];
    const attNames = Array.isArray(attachmentNames) ? attachmentNames.map(String) : [];
    if (!trimmed && attIds.length === 0) {
      const err = new Error('Message text or attachment is required.');
      err.statusCode = 400;
      throw err;
    }
    const chat = this.db.getChat(chatId);
    if (!chat) {
      const err = new Error('Chat not found.');
      err.statusCode = 404;
      throw err;
    }
    // Idempotency guard for rapid double-click / multi-tab retry of same client_request_id
    if (clientRequestId) {
      const existing = this.db.findQueuedByClientRequestId(chatId, clientRequestId);
      if (existing) {
        return {
          accepted: true,
          deduplicated: true,
          action: existing.status === 'dispatched' ? 'dispatched' : 'queued',
          chat_id: chatId,
          queue_item: existing,
          turn_id: existing.dispatched_turn_id || null,
          active_owner: this.getActiveLifecycleOwner(chatId),
          queue_items: this.db.listQueueItems(chatId),
          chat_runtime: this.getChatRuntimeState(chatId),
          scheduler: this.scheduler.getSnapshot(),
        };
      }
    }
    const liveSettings = this.db.getSettings();
    const pinnedProvider = String(chat.provider || liveSettings.default_provider || 'ollama').toLowerCase();
    const pinnedModel =
      chat.selected_model ||
      (!isCloudProvider(pinnedProvider) &&
      (!liveSettings.default_provider || liveSettings.default_provider === pinnedProvider)
        ? liveSettings.default_model
        : null);
    if (!pinnedModel) {
      const err = new Error(
        pinnedProvider === 'openrouter'
          ? 'No OpenRouter model selected for this chat. Select a model first.'
          : pinnedProvider === 'local_openai'
            ? 'No Local OpenAI model selected for this chat. Start LM Studio / llama-server first.'
            : 'No model selected for this chat. Select an installed Ollama model first.',
      );
      err.statusCode = 400;
      throw err;
    }
    const providerClient = this.getProviderClient(pinnedProvider);
    if (pinnedProvider === 'openrouter' && !providerClient.isConfigured()) {
      const err = new Error('OpenRouter API key is not configured. Configure it in Settings or switch this chat to Local Ollama.');
      err.statusCode = 400;
      throw err;
    }
    // Validate attachment ownership cleanly (ignore any cross-chat attachment IDs)
    const validAttIds = [];
    const validAttNames = [];
    for (let i = 0; i < attIds.length; i++) {
      const att = this.db.getAttachment(attIds[i]);
      if (att && att.chat_id === chatId && !att.turn_id) {
        validAttIds.push(att.id);
        validAttNames.push(attNames[i] || att.filename);
      }
    }
    if (!trimmed && validAttIds.length === 0) {
      const err = new Error('Message text or valid pending attachment for this chat is required.');
      err.statusCode = 400;
      throw err;
    }
    const ownerBefore = this.getActiveLifecycleOwner(chatId);
    const settingsSnapshot = this.buildSubmissionSettingsSnapshot(liveSettings);

    // Explicit user send unpauses the chat's queue so FIFO resumes smoothly
    if (chat.queue_paused) {
      this.db.setChatQueuePaused(chatId, false);
    }
    const item = this.db.enqueueQueueItem({
      chatId,
      text: trimmed,
      attachmentIds: validAttIds,
      attachmentNames: validAttNames,
      ownerTurnId: ownerBefore.turn_id,
      provider: pinnedProvider,
      selectedModel: pinnedModel,
      toolsEnabled: Boolean(chat.tools_enabled),
      webEnabled: Boolean(chat.web_enabled),
      settingsSnapshot,
      autoDispatch: true,
      clientRequestId,
      insertAtFront,
    });
    // Pump global deterministic scheduler synchronously BEFORE broadcasting queue_updated
    // so idle chats transition directly to streaming with ZERO transient "Queued" flash!
    this.scheduler.pump();

    const itemAfter = this.db.getQueueItem(chatId, item.id) || item;
    const ownerAfter = this.getActiveLifecycleOwner(chatId);
    const leaseNow = this.scheduler.getActiveLeaseForChat(chatId);
    const dispatchedNow = itemAfter.status === 'dispatched' || leaseNow?.queueItemId === item.id;
    if (!dispatchedNow) {
      this.emitGlobalEvent('queue_updated', {
        chat_id: chatId,
        queue_items: this.db.listQueueItems(chatId),
        queue_paused: false,
        chat_runtime: this.getChatRuntimeState(chatId),
      });
    }
    const action = dispatchedNow
      ? 'dispatched'
      : ownerBefore.active
        ? 'queued_in_chat'
        : 'queued_for_slot';

    return {
      accepted: true,
      deduplicated: false,
      action,
      chat_id: chatId,
      queue_item: itemAfter,
      turn_id: itemAfter.dispatched_turn_id || (action === 'dispatched' ? ownerAfter.turn_id : null),
      active_owner: ownerAfter,
      queue_items: this.db.listQueueItems(chatId),
      chat_runtime: this.getChatRuntimeState(chatId),
      scheduler: this.scheduler.getSnapshot(),
    };
  }
  resumeQueue(chatId) {
    const chat = this.db.getChat(chatId);
    if (!chat) {
      const err = new Error('Chat not found.');
      err.statusCode = 404;
      throw err;
    }
    this.db.setChatQueuePaused(chatId, false);
    this.db.markAllQueuedAutoDispatch(chatId, true);
    this.emitGlobalEvent('queue_updated', {
      chat_id: chatId,
      queue_items: this.db.listQueueItems(chatId),
      queue_paused: false,
      chat_runtime: this.getChatRuntimeState(chatId),
    });
    this.scheduler.pump();
    return {
      resumed: true,
      chat_id: chatId,
      active_owner: this.getActiveLifecycleOwner(chatId),
      queue_items: this.db.listQueueItems(chatId),
      chat_runtime: this.getChatRuntimeState(chatId),
      scheduler: this.scheduler.getSnapshot(),
    };
  }
  /**
   * Explicit Stop & Send Now for ONE chat: cancels ONLY `chatId`'s active/pending turn,
   * awaits clean quiescence, places the replacement at the front of `chatId`'s FIFO queue
   * (preserving any remaining queued items behind it), and respects the global scheduler!
   */
  async stopAndSendAsync({
    chatId,
    userText = '',
    attachmentIds = [],
    attachmentNames = [],
    fromQueueItemId = null,
    clientRequestId = null,
  }) {
    const chat = this.db.getChat(chatId);
    if (!chat) {
      const err = new Error('Chat not found.');
      err.statusCode = 404;
      throw err;
    }
    let text = String(userText || '').trim();
    let attIds = Array.isArray(attachmentIds) ? attachmentIds.map(String) : [];
    let attNames = Array.isArray(attachmentNames) ? attachmentNames.map(String) : [];

    if (fromQueueItemId) {
      const qItem = this.db.getQueueItem(chatId, fromQueueItemId);
      if (qItem && qItem.status === 'queued') {
        text = qItem.text || text;
        attIds = qItem.attachment_ids?.length ? qItem.attachment_ids : attIds;
        attNames = qItem.attachment_names?.length ? qItem.attachment_names : attNames;
        this.db.deleteQueueItem({ chatId, itemId: fromQueueItemId, reason: 'promoted_stop_and_send' });
      }
    }
    if (!text && attIds.length === 0) {
      const err = new Error('Replacement message text or attachment is required.');
      err.statusCode = 400;
      throw err;
    }
    // Cancel ONLY this chat (never global scheduler) and keep queue unpaused after replacement
    const cancelResult = await this.cancelChatAsync(chatId, {
      reason: 'cancelled_for_replacement',
      pauseQueue: false,
    });
    // Ensure chat still exists after awaiting cancel quiescence
    if (!this.db.getChat(chatId)) {
      const err = new Error('Chat was deleted during cancellation.');
      err.statusCode = 404;
      throw err;
    }
    const submitResult = this.submitMessageAsync({
      chatId,
      userText: text,
      attachmentIds: attIds,
      attachmentNames: attNames,
      clientRequestId,
      insertAtFront: true,
    });
    return {
      ...submitResult,
      cancel_result: cancelResult,
    };
  }
  async shutdown({ waitMs = 1500 } = {}) {
    this.shuttingDown = true;
    this.scheduler.cancelAll('server_shutdown');
    const pendingSettled = [];
    for (const [chatId, active] of Array.from(this.activeRuns.entries())) {
      if (active?.settledPromise) pendingSettled.push(active.settledPromise);
      try {
        this.cancelChat(chatId, { reason: 'server_shutdown' });
      } catch {
        // ignore shutdown cancel errors
      }
    }
    if (pendingSettled.length > 0) {
      let timer = null;
      await Promise.race([
        Promise.allSettled(pendingSettled),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(100, Number(waitMs) || 1500));
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }
  #dispatchPersistedQueueItem(item, lease) {
    if (this.shuttingDown) return false;
    const chat = this.db.getChat(item.chat_id);
    if (!chat) return false;
    if (this.getActiveLifecycleOwner(item.chat_id).active) return false;

    // Launch runTurn asynchronously; runTurn claims activeRuns synchronously BEFORE any await!
    this.runTurn({
      chatId: item.chat_id,
      userText: item.text,
      attachmentIds: item.attachment_ids || [],
      queueItemId: item.id,
      pinnedSubmission: item,
      preacquiredLease: lease,
    }).catch(() => {
      if (!this.shuttingDown) {
        try {
          const curItem = this.db.getQueueItem(item.chat_id, item.id);
          if (curItem && curItem.status === 'queued') {
            this.db.deleteQueueItem({ chatId: item.chat_id, itemId: item.id, reason: 'dispatch_failed' });
            this.emitGlobalEvent('queue_updated', {
              chat_id: item.chat_id,
              queue_items: this.db.listQueueItems(item.chat_id),
              queue_paused: Boolean(this.db.getChat(item.chat_id)?.queue_paused),
            });
          }
        } catch {
          // ignore if DB already closed during shutdown
        }
      }
      lease.release('failed');
    });
    return true;
  }
  #finalizeWaitingTurnsCancelled(chatId, reason = 'cancelled_by_user', targetTurnId = null) {
    const turns = this.db.listTurns(chatId);
    const waiting = turns.filter(
      (t) =>
        (t.status === 'waiting_approval' || t.status === 'needs_continuation') &&
        (!targetTurnId || t.id === targetTurnId),
    );
    const finalized = [];
    for (const wt of waiting) {
      const toolCalls = this.db.listToolCallsForTurn(wt.id);
      const plans = this.toolExecutor?.authority ? this.toolExecutor.authority.listPlansForTurn(wt.id) : [];
      const executionSummary = buildExecutionSummary({
        status: 'cancelled',
        toolCalls,
        plans,
      });
      const lifecycleHistoryNote = buildCompactLifecycleHistoryNote({
        status: 'cancelled',
        errorCode: reason,
        plans,
        toolCalls,
        assistantText: wt.assistant_text || '',
      });
      const providerCalls = this.db.listProviderCallsForTurn(wt.id);
      const prevDisp = wt.disposition && typeof wt.disposition === 'object' ? { ...wt.disposition } : {};
      const rsTiming = prevDisp.resume_state?.timingState || null;
      const sumField = (field, divisor = 1) => {
        const vals = providerCalls.map((c) => c[field]).filter((v) => typeof v === 'number' && Number.isFinite(v));
        if (vals.length === 0) return null;
        return Math.round(vals.reduce((a, b) => a + b, 0) / divisor);
      };
      const providerTotalMs = sumField('total_duration_ns', 1e6);
      const providerLoadMs = sumField('load_duration_ns', 1e6);
      const providerPromptEvalMs = sumField('prompt_eval_duration_ns', 1e6);
      const providerEvalMs = sumField('eval_duration_ns', 1e6);
      const promptEvalCount = sumField('prompt_eval_count', 1);
      const evalCount = sumField('eval_count', 1);
      const activeWorkMs = rsTiming?.prior_active_work_ms ?? sumField('wall_ms', 1) ?? null;
      const waitDelta =
        rsTiming?.paused_at_epoch_ms != null
          ? Math.max(0, Math.round(Date.now() - rsTiming.paused_at_epoch_ms))
          : 0;
      const approvalWaitMs = (rsTiming?.approval_wait_ms || 0) + waitDelta;
      const queueWaitMs = rsTiming?.queue_wait_ms || 0;
      const toolDurs = toolCalls.map((t) => t.duration_ms).filter((v) => typeof v === 'number' && Number.isFinite(v));
      const toolExecMs = toolCalls.length === 0 ? 0 : toolDurs.length > 0 ? toolDurs.reduce((a, b) => a + b, 0) : null;
      const metricsJson = wt.metrics || {
        provider: wt.provider || 'ollama',
        provider_calls: providerCalls.length,
        tool_calls: toolCalls.length,
        tool_calls_ok: toolCalls.filter((t) => t.status === 'ok').length,
        tool_calls_failed: toolCalls.filter((t) => t.status === 'failed').length,
        tool_calls_denied: toolCalls.filter((t) => t.status === 'denied').length,
        retries: providerCalls.filter((c) => c.retry_reason).length,
        ttft_ms: rsTiming?.first_segment_ttft_ms ?? providerCalls[0]?.ttft_ms ?? null,
        first_segment_ttft_ms: rsTiming?.first_segment_ttft_ms ?? providerCalls[0]?.ttft_ms ?? null,
        wall_ms: activeWorkMs,
        active_work_ms: activeWorkMs,
        approval_wait_ms: approvalWaitMs,
        queue_wait_ms: queueWaitMs,
        end_to_end_wall_ms: activeWorkMs !== null ? activeWorkMs + approvalWaitMs + queueWaitMs : null,
        tool_execution_ms: toolExecMs,
        provider_total_ms: providerTotalMs,
        provider_load_ms: providerLoadMs,
        provider_prompt_eval_ms: providerPromptEvalMs,
        provider_eval_ms: providerEvalMs,
        ollama_total_ms: providerTotalMs,
        ollama_load_ms: providerLoadMs,
        orchestration_overhead_ms:
          activeWorkMs !== null && providerTotalMs !== null
            ? Math.max(0, activeWorkMs - providerTotalMs - (toolExecMs || 0))
            : null,
        prompt_eval_count: promptEvalCount,
        eval_count: evalCount,
      };
      delete prevDisp.resume_state;
      prevDisp.pending_plan_id = null;
      prevDisp.record_integrity = 'intact';
      prevDisp.fulfillment = 'cancelled';
      prevDisp.execution_outcome = executionSummary.outcome;
      prevDisp.reason = reason;
      prevDisp.execution_summary = executionSummary;
      if (lifecycleHistoryNote) prevDisp.lifecycle_history_note = lifecycleHistoryNote;

      const cancelMessages = {
        tools_disabled: 'Pending operation invalidated because tools were disabled for this chat (0 files modified).',
        workspace_root_changed: 'Pending operation invalidated because chat workspace changed (0 files modified).',
        extension_disabled_or_revoked: 'Pending extension operation invalidated because the extension or tool authorization was revoked (0 executions).',
        extension_permission_stale: 'Pending extension operation invalidated because extension manifest or schema changed (0 executions).',
      };
      const updated = this.db.updateTurn(wt.id, {
        status: 'cancelled',
        error_code: reason,
        error_message: cancelMessages[reason] || 'Pending operation cancelled by user (0 files modified).',
        continuation_state_json: null,
        metrics_json: metricsJson,
        disposition_json: prevDisp,
        completed_at: nowIso(),
      });
      this.db.recordLifecycleEvent({
        chatId,
        turnId: wt.id,
        eventType: 'turn_cancelled',
        lifecycleGeneration: this.db.getChatLifecycleGeneration(chatId),
        details: {
          previous_status: wt.status,
          reason,
          revoked_plan_ids: plans.filter((p) => p.status === 'cancelled').map((p) => p.id),
        },
      });
      this.emitGlobalEvent('turn_cancelled', {
        chat_id: chatId,
        turn_id: wt.id,
        turn: updated,
        lifecycle_generation: this.db.getChatLifecycleGeneration(chatId),
      });
      finalized.push(updated);
    }
    return finalized;
  }
  finalizeWaitingTurnsCancelled(chatId, reason = 'cancelled_by_user', turnId = null) {
    return this.#finalizeWaitingTurnsCancelled(chatId, reason, turnId);
  }
  cancelChat(chatId, { reason = 'cancelled_by_user', turnId = null, pauseQueue = false } = {}) {
    // Named-turn safety: if caller supplied a specific turnId, verify it still owns this chat
    // so a stale Stop click from another tab can NEVER kill a newer turn!
    if (turnId) {
      const ownerNow = this.getActiveLifecycleOwner(chatId);
      if (!ownerNow.active || (ownerNow.turn_id && ownerNow.turn_id !== turnId)) {
        return {
          cancelled: false,
          reason: 'turn_id_mismatch',
          turn_id: ownerNow.turn_id,
          revoked_plan_ids: [],
          in_flight_plan_ids: [],
          committed_plan_ids: [],
          interrupted_plan_ids: [],
          effect_outcome: 'none',
          lifecycle_generation: ownerNow.lifecycle_generation,
          settled: true,
        };
      }
    }
    if (pauseQueue && this.db.listQueueItems(chatId).length > 0) {
      this.db.setChatQueuePaused(chatId, true);
    }
    const revoked = this.toolExecutor?.authority
      ? this.toolExecutor.authority.revokePendingPlansForChat({ chatId, reason, bumpGeneration: true })
      : {
          revoked_plans: [],
          revoked_plan_ids: [],
          in_flight_plans: [],
          in_flight_plan_ids: [],
          lifecycle_generation: this.db.bumpChatLifecycleGeneration(chatId),
        };
    // Cancel any in-memory scheduler slot waiters belonging ONLY to this chat
    const cancelledWaiters = this.scheduler.cancelWaitersForChat(chatId, reason);

    const active = this.activeRuns.get(chatId);
    if (active) {
      active.cancelled = true;
      this.db.recordLifecycleEvent({
        chatId,
        turnId: active.turnId,
        eventType: 'cancel_requested',
        lifecycleGeneration: revoked.lifecycle_generation,
        details: {
          phase: active.phase,
          effect_in_flight: Boolean(active.effectInFlight || revoked.in_flight_plan_ids.length > 0),
          revoked_plan_ids: revoked.revoked_plan_ids,
          in_flight_plan_ids: revoked.in_flight_plan_ids,
          cancelled_waiters: cancelledWaiters,
        },
      });
      active.controller.abort();
      return {
        cancelled: true,
        turn_id: active.turnId,
        revoked_plan_ids: revoked.revoked_plan_ids,
        in_flight_plan_ids: revoked.in_flight_plan_ids,
        lifecycle_generation: revoked.lifecycle_generation,
        settled: false,
      };
    }
    const finalized = this.#finalizeWaitingTurnsCancelled(chatId, reason, turnId);
    const didCancel = finalized.length > 0 || revoked.revoked_plan_ids.length > 0 || cancelledWaiters > 0;
    const lastTurn = finalized.length > 0 ? finalized[finalized.length - 1] : null;
    if (didCancel || pauseQueue) {
      this.emitGlobalEvent('queue_updated', {
        chat_id: chatId,
        queue_items: this.db.listQueueItems(chatId),
        queue_paused: Boolean(this.db.getChat(chatId)?.queue_paused),
        chat_runtime: this.getChatRuntimeState(chatId),
      });
      this.scheduler.pump();
    }
    return {
      cancelled: didCancel,
      turn_id: lastTurn ? lastTurn.id : null,
      revoked_plan_ids: revoked.revoked_plan_ids,
      in_flight_plan_ids: revoked.in_flight_plan_ids,
      committed_plan_ids: [],
      interrupted_plan_ids: [],
      effect_outcome: revoked.revoked_plan_ids.length > 0 ? 'revoked_before_execution' : 'none',
      lifecycle_generation: revoked.lifecycle_generation,
      settled: true,
      turn: lastTurn,
    };
  }
  /**
   * Explicit async cancellation that atomically revokes uncommitted plans, aborts any
   * in-flight generation or shell command, awaits clean owner quiescence, and returns
   * a truthful terminal/effect receipt before any replacement turn can begin.
   */
  async cancelChatAsync(chatId, { reason = 'cancelled_by_user', turnId = null, pauseQueue = false, waitMs = 15000 } = {}) {
    const activeBefore = this.activeRuns.get(chatId);
    const immediate = this.cancelChat(chatId, { reason, turnId, pauseQueue });
    if (immediate.reason === 'turn_id_mismatch') return immediate;

    if (activeBefore?.settledPromise) {
      let timer = null;
      await Promise.race([
        activeBefore.settledPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(200, Number(waitMs) || 15000));
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    // Reconcile any lingering waiting turns after active run finishes unwinding
    const extraFinalized = this.#finalizeWaitingTurnsCancelled(chatId, reason, turnId);
    const targetTurnId = immediate.turn_id || (extraFinalized.length > 0 ? extraFinalized[extraFinalized.length - 1].id : null);
    const finalTurn = targetTurnId ? this.db.getTurn(targetTurnId) : null;
    const turnPlans = targetTurnId && this.toolExecutor?.authority ? this.toolExecutor.authority.listPlansForTurn(targetTurnId) : [];

    const committedPlanIds = turnPlans.filter((p) => p.status === 'committed').map((p) => p.id);
    const interruptedPlanIds = turnPlans.filter((p) => p.status === 'interrupted').map((p) => p.id);
    const cancelledPlanIds = Array.from(
      new Set([
        ...(immediate.revoked_plan_ids || []),
        ...turnPlans.filter((p) => p.status === 'cancelled').map((p) => p.id),
      ]),
    );

    let effectOutcome = 'none';
    if (interruptedPlanIds.length > 0) effectOutcome = 'interrupted_after_start';
    else if (committedPlanIds.length > 0) effectOutcome = 'already_committed';
    else if (cancelledPlanIds.length > 0) effectOutcome = 'revoked_before_execution';

    this.scheduler.pump();

    return {
      cancelled: Boolean(immediate.cancelled || extraFinalized.length > 0),
      turn_id: targetTurnId,
      revoked_plan_ids: cancelledPlanIds,
      in_flight_plan_ids: immediate.in_flight_plan_ids || [],
      committed_plan_ids: committedPlanIds,
      interrupted_plan_ids: interruptedPlanIds,
      effect_outcome: effectOutcome,
      lifecycle_generation: this.db.getChatLifecycleGeneration(chatId),
      settled: !this.activeRuns.has(chatId),
      turn: finalTurn,
      plans: turnPlans,
    };
  }
  async continueTurn({ chatId, turnId, extraSteps = 8, onEvent = () => {} }) {
    const turn = this.db.getTurn(turnId);
    if (turn && turn.status === 'partial' && turn.error_code === 'output_token_limit') {
      return this.#continueTruncatedOutputTurn({ chatId, turn, onEvent });
    }
    if (!this.toolExecutor) {
      const err = new Error('Tool execution is not enabled on this server.');
      err.statusCode = 400;
      throw err;
    }
    return this.toolExecutor.continuePausedTurn({
      chatId,
      turnId,
      extraSteps,
      chatRuntime: this,
      onEvent,
    });
  }
  /**
   * Continues a text-truncated (`status='partial'`, `error_code='output_token_limit'`) turn
   * with tools disabled (`tools: null`) so NO prior mutations can ever be replayed, appending
   * the continuation seamlessly onto the preserved partial response!
   */
  async #continueTruncatedOutputTurn({ chatId, turn, onEvent = () => {} }) {
    const chat = this.db.getChat(chatId);
    if (!chat) {
      const err = new Error('Chat not found.');
      err.statusCode = 404;
      throw err;
    }
    if (this.activeRuns.has(chatId)) {
      const err = new Error('A response is already generating in this chat.');
      err.statusCode = 409;
      throw err;
    }
    const pinnedProvider = turn.provider || chat.provider || 'ollama';
    const pinnedModel = turn.requested_model;
    const providerClient = this.getProviderClient(pinnedProvider);
    const emit = this.createTurnEventDispatcher(chatId, onEvent);

    // Claim chat lifecycle ownership SYNCHRONOUSLY BEFORE any await (eliminates TOCTOU race!)
    const controller = new AbortController();
    const runState = this.registerActiveRun(chatId, {
      turnId: turn.id,
      controller,
      phase: 'queued',
      lifecycleGeneration: turn.lifecycle_generation,
    });
    let slotLease = null;
    let finalSlotStatus = 'completed';
    try {
      const preSettings = this.db.getSettings();
      const pinnedCloudBaseUrl =
        pinnedProvider === 'openrouter'
          ? resolveEffectiveCloudBaseUrl({ config: this.config, settings: preSettings })
          : pinnedProvider === 'local_openai'
            ? resolveEffectiveLocalOpenAiBaseUrl({
                config: this.config,
                settings: preSettings,
                pinnedBaseUrl: this.localOpenAi?.baseUrl || null,
              })
            : null;
      const resourceKey = resolveResourceKey({
        provider: pinnedProvider,
        config: this.config,
        settings: preSettings,
        pinnedBaseUrl: pinnedCloudBaseUrl,
      });
      try {
        slotLease = await this.scheduler.acquireSlot({
          resourceKey,
          chatId,
          turnId: turn.id,
          kind: 'continuation',
          provider: pinnedProvider,
          model: pinnedModel,
          orderSeq: this.db.nextGlobalSendSeq(),
          signal: controller.signal,
          onQueued: ({ position }) => {
            runState.phase = 'queued';
            emit('turn_queued', {
              chat_id: chatId,
              turn_id: turn.id,
              kind: 'continuation',
              resource_key: resourceKey,
              position,
              provider: pinnedProvider,
              requested_model: pinnedModel,
            });
          },
        });
      } catch (waitErr) {
        if (waitErr?.name === 'AbortError' || runState.cancelled) {
          finalSlotStatus = 'cancelled';
          const saved = this.db.updateTurn(turn.id, {
            status: 'cancelled',
            error_code: 'cancelled_by_user',
            error_message: 'Continuation cancelled while queued.',
            completed_at: nowIso(),
          });
          emit('turn_cancelled', { turn: saved });
          return saved;
        }
        throw waitErr;
      }
      if (!this.db.getChat(chatId)) {
        finalSlotStatus = 'cancelled';
        return null;
      }
      runState.phase = 'streaming';
      const settings = this.db.getSettings();
      const modelInfo = await this.findModelInfo(pinnedModel, pinnedProvider);
      if (pinnedProvider === 'ollama' && typeof this.ollama?.unloadOtherLoadedModels === 'function') {
        await this.ollama.unloadOtherLoadedModels(pinnedModel);
      }
      const priorTurns = this.db.listTurns(chatId).filter((t) => t.seq < turn.seq);
      const priorPartial = String(turn.assistant_text || '');

      const ctxInfo = resolveEffectiveContext({
        modelInfo,
        userCtxOverride: settings.context_cap_override,
        provider: pinnedProvider,
      });
      const thinkParam = resolveThinkParam({ thinkMode: settings.think_mode, toolsEnabled: false, userText: turn.user_text, modelInfo, provider: pinnedProvider });
      const outBudget = resolveOutputBudget({
        modelInfo,
        effectiveContext: ctxInfo.effective_context,
        maxOutputOverride: settings.max_output_tokens,
        thinkMode: settings.think_mode,
        effectiveThink: thinkParam,
        provider: pinnedProvider,
      });
      const activeMessages = [
        { role: 'user', content: turn.user_text },
        { role: 'assistant', content: priorPartial },
        {
          role: 'user',
          content:
            'Your previous response stopped mid-way because it reached the output token limit. Continue seamlessly from exactly where you left off without repeating earlier sections and without calling tools.',
        },
      ];
      const systemPrompt = this.#buildToolDisabledSystemPrompt(settings, pinnedProvider, turn.user_text);
      const budget = fitConversationToBudget({
        systemPrompt,
        historyTurns: priorTurns,
        activeMessages,
        tools: null, // Strictly zero tools -> impossible to replay mutations!
        effectiveContext: ctxInfo.effective_context,
        outputReserve: outBudget.tokens,
        capacityVerified: ctxInfo.capacity_verified,
        ctxSource: ctxInfo.source,
        nativeContextLength: ctxInfo.native_context_length,
        sanitizeCloud: isCloudProvider(pinnedProvider) && !(this.continuity ? (this.continuity.getPolicies(settings).memory_policy !== 'off' && this.continuity.getPolicies(settings).cloud_memory_policy === 'ordinary_only') : (settings.memory_policy !== 'off' && settings.cloud_memory_policy === 'ordinary_only')),
      });
      const startedAt = performance.now();
      this.db.updateTurn(turn.id, { status: 'streaming', error_code: null, error_message: null });
      emit('turn_started', {
        turn_id: turn.id,
        chat_id: chatId,
        seq: turn.seq,
        provider: pinnedProvider,
        requested_model: pinnedModel,
        continuation_append: true,
        resource_key: resourceKey,
      });
      // Ordinary/continuation paths carry ONLY user-supplied system_prompt (never public app-owned
      // static tool instructions), so staticSystemPrefix MUST stay empty and systemPrefixSplit MUST be null.
      const contPrefixMetrics = computeStablePrefixMetrics({
        provider: pinnedProvider,
        endpoint: pinnedProvider !== 'ollama' ? pinnedCloudBaseUrl : this.config.ollamaUrl,
        model: pinnedModel,
        tools: null,
        staticSystemPrefix: '',
      });
      const streamRes = await providerClient.streamChat({
        chatId: chat.id,
        model: pinnedModel,
        modelInfo,
        messages: budget.messages,
        tools: null,
        baseUrl: pinnedCloudBaseUrl,
        cacheMode: isCloudProvider(pinnedProvider) ? settings.provider_prompt_caching || 'auto' : 'off',
        systemPrefixSplit: null,
        beforeAttempt:
          pinnedProvider === 'openrouter'
            ? ({ attempt }) => {
                if (attempt > 0 && typeof providerClient.isConfigured === 'function' && !providerClient.isConfigured()) {
                  const err = new Error('OpenRouter API key was removed before retry.');
                  err.statusCode = 400;
                  err.errorCode = 'provider_not_configured';
                  throw err;
                }
                const liveNow = this.db.getSettings();
                return {
                  cacheMode: liveNow.provider_prompt_caching || 'auto',
                  systemPrefixSplit: null,
                };
              }
            : null,
        options: {
          num_ctx: ctxInfo.effective_context,
          temperature: settings.temperature,
          num_predict: outBudget.tokens,
        },
        keepAlive:
          settings.keep_alive !== null && settings.keep_alive !== undefined && settings.keep_alive !== ''
            ? settings.keep_alive
            : pinnedProvider === 'ollama'
              ? '15m'
              : null,
        think: thinkParam,
        signal: controller.signal,
        onDelta: (delta) => {
          if (delta.type === 'model' && delta.model && !turn.reported_model) { turn.reported_model = delta.model; this.db.updateTurn(turn.id, { reported_model: delta.model }); return; }
          if (runState.cancelled) return;
          if (delta.type === 'thinking') emit('thinking_delta', { turn_id: turn.id, text: delta.text });
          else if (delta.type === 'content') emit('content_delta', { turn_id: turn.id, text: delta.text });
        },
      });
      const combinedText = priorPartial + (streamRes.contentText || '');
      const combinedThinking = [turn.thinking_text, streamRes.thinkingText].filter(Boolean).join('\n\n');
      const stillTruncated = streamRes.completedCleanly && streamRes.doneReason === 'length';
      const nextStatus =
        streamRes.aborted || runState.cancelled
          ? 'cancelled'
          : !streamRes.completedCleanly
            ? 'failed'
            : stillTruncated
              ? 'partial'
              : 'completed';
      finalSlotStatus = nextStatus;
      const nextErrCode =
        nextStatus === 'cancelled'
          ? 'cancelled_by_user'
          : nextStatus === 'failed'
            ? 'stream_disconnected'
            : stillTruncated
              ? 'output_token_limit'
              : null;
      const nextErrMsg =
        stillTruncated
          ? `Continuation also reached the output token cap (${outBudget.tokens} tokens). Click Continue for more.`
          : nextStatus === 'cancelled'
            ? 'Continuation stopped by user (partial response preserved).'
            : nextStatus === 'failed'
              ? 'Provider stream disconnected during continuation.'
              : null;

      const callIndex = this.db.listProviderCallsForTurn(turn.id).length + 1;
      this.db.recordProviderCall({
        turn_id: turn.id,
        chat_id: chatId,
        call_index: callIndex,
        role: 'output_continuation',
        provider: pinnedProvider,
        requested_model: pinnedModel,
        reported_model: streamRes.reportedModel || turn.reported_model,
        model_digest: turn.model_digest,
        num_ctx: ctxInfo.effective_context,
        ctx_source: ctxInfo.source,
        tools_offered_count: 0,
        schema_tokens_est: 0,
        prompt_tokens_est: budget.total_input_tokens_est,
        prompt_eval_count: streamRes.usage.prompt_eval_count,
        prompt_eval_cached_count: streamRes.usage.prompt_eval_cached_count ?? null,
        prompt_eval_uncached_count: streamRes.usage.prompt_eval_uncached_count ?? null,
        cache_write_tokens: streamRes.usage.cache_write_tokens ?? null,
        provider_cost_usd: streamRes.usage.provider_cost_usd ?? null,
        cache_strategy: streamRes.cacheStrategy || null,
        prefix_hash: contPrefixMetrics.prefix_hash,
        estimated_reusable_prefix_tokens: contPrefixMetrics.estimated_reusable_prefix_tokens,
        eval_count: streamRes.usage.eval_count,
        load_duration_ns: streamRes.usage.load_duration_ns,
        prompt_eval_duration_ns: streamRes.usage.prompt_eval_duration_ns,
        eval_duration_ns: streamRes.usage.eval_duration_ns,
        total_duration_ns: streamRes.usage.total_duration_ns,
        ttft_ms: streamRes.ttftMs,
        wall_ms: streamRes.wallMs,
        finish_reason: streamRes.doneReason,
        retry_reason: streamRes.lastRetryReason || null,
        continuation_reason: 'output_token_limit_continuation',
        transport_retry_count: Number(streamRes.retryCount || 0),
        usage_anomaly_json: streamRes.usage.usage_anomaly ? JSON.stringify(streamRes.usage.usage_anomaly) : null,
        status: nextStatus,
        error_message: nextErrMsg,
      });
      const allCalls = this.db.listProviderCallsForTurn(turn.id);
      const agg = aggregateTurnUsageAndRetries(allCalls);
      const prevMetrics = turn.metrics || {};
      const segMs = Math.round(performance.now() - startedAt);
      const nextQueueWait = (prevMetrics.queue_wait_ms || 0) + (slotLease ? slotLease.queueWaitMs : 0);
      const nextActiveWork = (prevMetrics.active_work_ms || prevMetrics.wall_ms || 0) + segMs;
      const nextMetrics = {
        ...prevMetrics,
        provider_calls: allCalls.length,
        retries: agg.transport_retries + agg.semantic_continuations,
        transport_retries: agg.transport_retries,
        tool_continuations: agg.tool_continuations,
        semantic_continuations: agg.semantic_continuations,
        active_work_ms: nextActiveWork,
        wall_ms: nextActiveWork,
        queue_wait_ms: nextQueueWait,
        end_to_end_wall_ms: nextActiveWork + (prevMetrics.approval_wait_ms || 0) + nextQueueWait,
        prompt_eval_count: agg.prompt_eval_count,
        prompt_eval_coverage: agg.prompt_eval_coverage,
        prompt_eval_cached_count: agg.prompt_eval_cached_count,
        prompt_eval_uncached_count: agg.prompt_eval_uncached_count,
        cache_write_tokens: agg.cache_write_tokens,
        cache_usage_coverage: agg.cache_usage_coverage,
        provider_cost_usd: agg.provider_cost_usd,
        provider_cost_coverage: agg.provider_cost_coverage,
        usage_anomalies: agg.usage_anomalies,
        eval_count: agg.eval_count,
        finish_reason: streamRes.doneReason,
        provider_call_breakdown: allCalls.map((c) => {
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
            prefix_hash: c.prefix_hash ?? null,
            estimated_reusable_prefix_tokens: c.estimated_reusable_prefix_tokens ?? null,
            eval_count: c.eval_count,
            ttft_ms: c.ttft_ms,
            wall_ms: c.wall_ms,
            provider_total_ms: c.total_duration_ns != null ? Math.round(c.total_duration_ns / 1e6) : null,
            load_ms: c.load_duration_ns != null ? Math.round(c.load_duration_ns / 1e6) : null,
            prompt_eval_ms: c.prompt_eval_duration_ns != null ? Math.round(c.prompt_eval_duration_ns / 1e6) : null,
            eval_ms: c.eval_duration_ns != null ? Math.round(c.eval_duration_ns / 1e6) : null,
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
        }),
      };
      const nextDisp = {
        ...(turn.disposition || {}),
        fulfillment: nextStatus,
        reason: nextErrCode || 'ok',
        finish_reason: streamRes.doneReason,
        truncated_output: stillTruncated,
        output_token_cap: outBudget.tokens,
      };
      const saved = this.db.updateTurn(turn.id, {
        assistant_text: combinedText,
        thinking_text: combinedThinking,
        status: nextStatus,
        error_code: nextErrCode,
        error_message: nextErrMsg,
        truncated: Boolean(turn.truncated || stillTruncated),
        metrics_json: nextMetrics,
        disposition_json: nextDisp,
        completed_at: nowIso(),
      });
      if (nextStatus === 'cancelled') emit('turn_cancelled', { turn: saved });
      else if (nextStatus === 'failed') emit('turn_error', { turn: saved, error_code: nextErrCode, message: nextErrMsg });
      else emit('turn_done', { turn: saved });
      return saved;
    } finally {
      this.releaseActiveRun(chatId, runState);
      slotLease?.release(finalSlotStatus);
    }
  }
  async runTurn({
    chatId,
    userText,
    attachmentIds = [],
    queueItemId = null,
    pinnedSubmission = null,
    preacquiredLease = null,
    onEvent = () => {},
  }) {
    const trimmed = String(userText || '').trim();
    if (!trimmed && (!Array.isArray(attachmentIds) || attachmentIds.length === 0)) {
      preacquiredLease?.release('rejected');
      const err = new Error('Message cannot be empty.');
      err.statusCode = 400;
      throw err;
    }
    const chatAtSubmit = this.db.getChat(chatId);
    if (!chatAtSubmit) {
      preacquiredLease?.release('skipped');
      const err = new Error('Chat not found.');
      err.statusCode = 404;
      throw err;
    }
    const activeOwner = this.getActiveLifecycleOwner(chatId);
    if (activeOwner.active) {
      preacquiredLease?.release('rejected');
      const err = new Error(
        activeOwner.phase === 'waiting_approval'
          ? 'A pending approval turn owns this chat. Approve, deny, or explicitly cancel it before starting a new turn.'
          : activeOwner.phase === 'executing_effect'
            ? 'An approved operation is currently executing in this chat. Wait for it to finish or cancel it first.'
            : 'A turn already owns this chat. Queue your message or stop the active turn first.',
      );
      err.statusCode = 409;
      err.errorCode = 'chat_owner_active';
      err.activeOwner = activeOwner;
      throw err;
    }
    const initialSettings = this.db.getSettings();
    const pinnedProvider = String(
      pinnedSubmission?.provider || chatAtSubmit.provider || initialSettings.default_provider || 'ollama',
    ).toLowerCase();
    const pinnedModel =
      pinnedSubmission?.selected_model ||
      chatAtSubmit.selected_model ||
      (!isCloudProvider(pinnedProvider) &&
      (!initialSettings.default_provider || initialSettings.default_provider === pinnedProvider)
        ? initialSettings.default_model
        : null);
    if (!pinnedModel) {
      preacquiredLease?.release('rejected');
      const err = new Error(
        pinnedProvider === 'openrouter'
          ? 'No OpenRouter model selected for this chat. Select a model first.'
          : pinnedProvider === 'local_openai'
            ? 'No Local OpenAI model selected for this chat. Start LM Studio / llama-server first.'
            : 'No model selected for this chat. Select an installed Ollama model first.',
      );
      err.statusCode = 400;
      throw err;
    }
    // Strict provider isolation: never fall back silently to cloud or local!
    const providerClient = this.getProviderClient(pinnedProvider);
    if (pinnedProvider === 'openrouter' && !providerClient.isConfigured()) {
      if (queueItemId) {
        const failedTurn = this.db.createTurn({
          chatId,
          userText: trimmed || 'Please inspect the attached file(s).',
          provider: pinnedProvider,
          requestedModel: pinnedModel,
          modelDigest: null,
        });
        this.db.markQueueItemDispatched({ chatId, itemId: queueItemId, dispatchedTurnId: failedTurn.id });
        const savedFail = this.db.updateTurn(failedTurn.id, {
          status: 'failed',
          error_code: 'provider_not_configured',
          error_message: 'OpenRouter API key is not configured. Configure it in Settings or switch this chat to Local Ollama.',
          metrics_json: {
            provider: pinnedProvider,
            provider_calls: 0,
            tool_calls: 0,
            retries: 0,
            wall_ms: 0,
            active_work_ms: 0,
            queue_wait_ms: preacquiredLease ? preacquiredLease.queueWaitMs : 0,
            approval_wait_ms: 0,
            end_to_end_wall_ms: preacquiredLease ? preacquiredLease.queueWaitMs : 0,
          },
          disposition_json: { record_integrity: 'intact', fulfillment: 'failed', reason: 'provider_not_configured' },
          completed_at: nowIso(),
        });
        this.emitGlobalEvent('queue_updated', { chat_id: chatId, queue_items: this.db.listQueueItems(chatId) });
        this.emitGlobalEvent('turn_error', { chat_id: chatId, turn: savedFail, error_code: 'provider_not_configured', message: savedFail.error_message });
        preacquiredLease?.release('failed');
        return savedFail;
      }
      preacquiredLease?.release('rejected');
      const err = new Error('OpenRouter API key is not configured. Configure it in Settings or switch this chat to Local Ollama.');
      err.statusCode = 400;
      throw err;
    }
    const emit = this.createTurnEventDispatcher(chatId, onEvent);

    // Claim chat lifecycle ownership SYNCHRONOUSLY BEFORE any await (eliminates TOCTOU race!)
    const controller = new AbortController();
    const runState = this.registerActiveRun(chatId, {
      turnId: null,
      controller,
      phase: preacquiredLease ? 'streaming' : 'queued',
      lifecycleGeneration: chatAtSubmit.lifecycle_generation,
    });

    let slotLease = preacquiredLease || null;
    let turn = null;
    let modelDigest = null;
    let turnStartedAt = performance.now();
    let queueWaitMs = slotLease ? slotLease.queueWaitMs : 0;
    let finalSlotStatus = 'completed';

    try {
      // Acquire global resource slot deterministically BEFORE building history or calling provider!
      const pinnedCloudBaseUrl =
        pinnedProvider === 'openrouter'
          ? resolveEffectiveCloudBaseUrl({
              config: this.config,
              settings: initialSettings,
              pinnedBaseUrl: pinnedSubmission?.settings_snapshot?.openrouter_base_url || null,
            })
          : pinnedProvider === 'local_openai'
            ? resolveEffectiveLocalOpenAiBaseUrl({
                config: this.config,
                settings: initialSettings,
                pinnedBaseUrl:
                  pinnedSubmission?.settings_snapshot?.local_openai_base_url ||
                  this.localOpenAi?.baseUrl ||
                  null,
              })
            : null;
      const resourceKey =
        slotLease?.resourceKey ||
        resolveResourceKey({
          provider: pinnedProvider,
          config: this.config,
          settings: initialSettings,
          pinnedBaseUrl: pinnedCloudBaseUrl,
        });
      if (!slotLease) {
        try {
          slotLease = await this.scheduler.acquireSlot({
            resourceKey,
            chatId,
            queueItemId,
            kind: 'turn',
            provider: pinnedProvider,
            model: pinnedModel,
            sendSeq: pinnedSubmission?.global_seq ?? null,
            signal: controller.signal,
            onQueued: ({ position }) => {
              runState.phase = 'queued';
              emit('turn_queued', {
                chat_id: chatId,
                queue_item_id: queueItemId,
                user_text: trimmed || 'Please inspect the attached file(s).',
                resource_key: resourceKey,
                position,
                provider: pinnedProvider,
                requested_model: pinnedModel,
              });
            },
          });
          queueWaitMs = slotLease.queueWaitMs;
        } catch (waitErr) {
          if (waitErr?.name === 'AbortError' || runState.cancelled) {
            finalSlotStatus = 'cancelled';
            emit('turn_cancelled', {
              chat_id: chatId,
              cancelled_before_dispatch: true,
              error_code: 'cancelled_by_user',
              message: 'Queued turn cancelled before model inference started.',
            });
            return null;
          }
          throw waitErr;
        }
      }

      // Re-validate chat & live settings AFTER acquiring slot (fresh history, live grants & live cloud consent!)
      const chat = this.db.getChat(chatId);
      if (!chat) {
        finalSlotStatus = 'cancelled';
        return null;
      }
      const liveSettings = this.db.getSettings();
      const settings = this.mergeSubmissionWithLiveSettings(liveSettings, pinnedSubmission?.settings_snapshot);
      if (pinnedProvider === 'openrouter') {
        if (!providerClient.isConfigured()) {
          const err = new Error('OpenRouter API key was removed before dispatch. Configure it in Settings or switch to Local Ollama.');
          err.statusCode = 400;
          throw err;
        }
      }

      const toolsEnabled =
        pinnedSubmission?.tools_enabled !== null && pinnedSubmission?.tools_enabled !== undefined
          ? Boolean(pinnedSubmission.tools_enabled)
          : Boolean(chat.tools_enabled);
      const webEnabled =
        pinnedSubmission?.web_enabled !== null && pinnedSubmission?.web_enabled !== undefined
          ? Boolean(pinnedSubmission.web_enabled)
          : Boolean(chat.web_enabled);
      const effectiveChat = {
        ...chat,
        provider: pinnedProvider,
        selected_model: pinnedModel,
        tools_enabled: toolsEnabled,
        web_enabled: webEnabled,
      };

      runState.phase = 'streaming';
      turnStartedAt = performance.now();

      // Synchronous 0ms cache lookup FIRST so createTurn + markQueueItemDispatched + turn_started
      // execute synchronously BEFORE any network await (eliminating idle "Queued" UI flash!).
      let modelInfo = this.getCachedModelInfoSync(pinnedModel, pinnedProvider);
      modelDigest = modelInfo?.digest || null;

      const effectiveUserText = trimmed || 'Please inspect the attached file(s).';

      // Build history strictly at dispatch time AFTER earlier turns in this chat have finished!
      const priorTurns = this.db.listTurns(chatId);
      const shouldDeriveTitle =
        chat.title_source === 'derived' &&
        (priorTurns.length === 0 ||
          (isProvisionalGreetingTitle(chat.title) &&
            effectiveUserText.trim().length > 10 &&
            !isProvisionalGreetingTitle(effectiveUserText)));
      if (shouldDeriveTitle) {
        const derived = deriveDeterministicTitle(effectiveUserText);
        this.db.updateChat(chatId, { title: derived, title_source: 'derived' });
        this.emitGlobalEvent('chat_updated', { chat_id: chatId, title: derived });
      }

      turn = this.db.createTurn({
        chatId,
        userText: effectiveUserText,
        provider: pinnedProvider,
        requestedModel: pinnedModel,
        modelDigest,
      });
      runState.turnId = turn.id;
      runState.lifecycleGeneration = turn.lifecycle_generation;
      slotLease.updateTurnId(turn.id);

      if (queueItemId) {
        this.db.markQueueItemDispatched({ chatId, itemId: queueItemId, dispatchedTurnId: turn.id });
        this.emitGlobalEvent('queue_updated', {
          chat_id: chatId,
          queue_items: this.db.listQueueItems(chatId),
          queue_paused: Boolean(this.db.getChat(chatId)?.queue_paused),
        });
      }

      this.db.recordLifecycleEvent({
        chatId,
        turnId: turn.id,
        queueItemId: queueItemId || null,
        eventType: 'turn_started',
        lifecycleGeneration: turn.lifecycle_generation,
        details: {
          seq: turn.seq,
          provider: pinnedProvider,
          model: pinnedModel,
          resource_key: resourceKey,
          queue_wait_ms: queueWaitMs,
          tools_enabled: Boolean(toolsEnabled && this.toolExecutor),
        },
      });

      // Bind any pending attachments strictly belonging to THIS chat cleanly
      const boundAttachments = this.db.bindAttachmentsToTurn(chatId, turn.id, attachmentIds);

      if (runState.cancelled) {
        finalSlotStatus = 'cancelled';
        const lifecycleHistoryNote = buildCompactLifecycleHistoryNote({
          status: 'cancelled',
          errorCode: 'cancelled_by_user',
          plans: [],
          toolCalls: [],
          assistantText: '',
        });
        const activeMs = Math.round(performance.now() - turnStartedAt);
        const cancelledEarly = this.db.updateTurn(turn.id, {
          status: 'cancelled',
          error_code: 'cancelled_by_user',
          error_message: 'Generation stopped by user before model inference started.',
          metrics_json: {
            provider: pinnedProvider,
            provider_calls: 0,
            tool_calls: 0,
            retries: 0,
            wall_ms: activeMs,
            active_work_ms: activeMs,
            queue_wait_ms: queueWaitMs,
            approval_wait_ms: 0,
            end_to_end_wall_ms: activeMs + queueWaitMs,
          },
          disposition_json: {
            record_integrity: 'intact',
            fulfillment: 'cancelled',
            reason: 'cancelled_by_user',
            ...(lifecycleHistoryNote ? { lifecycle_history_note: lifecycleHistoryNote } : {}),
          },
          completed_at: nowIso(),
        });
        emit('turn_cancelled', { turn: cancelledEarly });
        return cancelledEarly;
      }

      emit('turn_started', {
        turn_id: turn.id,
        chat_id: chatId,
        seq: turn.seq,
        user_text: effectiveUserText,
        provider: pinnedProvider,
        requested_model: pinnedModel,
        model_digest: modelDigest,
        resource_key: resourceKey,
        queue_wait_ms: queueWaitMs,
        tools_enabled: Boolean(toolsEnabled && this.toolExecutor),
        web_enabled: Boolean(webEnabled && liveSettings.web_access_enabled),
        attachments_count: boundAttachments.length,
      });

      // If model metadata was not yet cached (cold boot), fetch AFTER turn_started so UI never stalls in "Queued"
      if (!modelInfo) {
        modelInfo = await this.findModelInfo(pinnedModel, pinnedProvider, { allowStale: true });
        if (modelInfo?.digest && modelInfo.digest !== modelDigest) {
          modelDigest = modelInfo.digest;
          this.db.updateTurn(turn.id, { model_digest: modelDigest });
        }
      }
      if (pinnedProvider === 'ollama' && typeof this.ollama?.unloadOtherLoadedModels === 'function') {
        await this.ollama.unloadOtherLoadedModels(pinnedModel);
      }

      // Build attachment payload & enforce vision capability gate BEFORE inference
      const attPayload = buildAttachmentPayloadForTurn({
        attachments: boundAttachments,
        modelInfo,
        modelName: pinnedModel,
        toolsEnabled: Boolean(toolsEnabled && this.toolExecutor),
      });
      if (!attPayload.ok) {
        finalSlotStatus = 'failed';
        const activeMs = Math.round(performance.now() - turnStartedAt);
        const failed = this.db.updateTurn(turn.id, {
          status: 'failed',
          error_code: attPayload.error_code,
          error_message: attPayload.message,
          metrics_json: {
            provider: pinnedProvider,
            provider_calls: 0,
            tool_calls: 0,
            retries: 0,
            wall_ms: activeMs,
            active_work_ms: activeMs,
            queue_wait_ms: queueWaitMs,
            approval_wait_ms: 0,
            end_to_end_wall_ms: activeMs + queueWaitMs,
          },
          disposition_json: {
            record_integrity: 'intact',
            fulfillment: 'failed',
            reason: attPayload.error_code,
          },
          completed_at: nowIso(),
        });
        emit('turn_error', { turn: failed, error_code: attPayload.error_code, message: attPayload.message });
        return failed;
      }

      const boundIdSet = new Set(boundAttachments.map((a) => a.id));
      const priorChatAttachments = this.db
        .listAttachmentsForChat(chatId)
        .filter((a) => !boundIdSet.has(a.id) && a.turn_id && a.turn_id !== turn.id);
      const priorAttIndex =
        toolsEnabled && this.toolExecutor && priorChatAttachments.length > 0
          ? buildPriorAttachmentsInventoryNote(priorChatAttachments)
          : '';

      const contentParts = [];
      if (priorAttIndex) contentParts.push(priorAttIndex);
      if (attPayload.textBlocks.length > 0) contentParts.push(attPayload.textBlocks.join('\n\n'));
      if (attPayload.notices.length > 0) contentParts.push(`[Attachment notices:\n- ${attPayload.notices.join('\n- ')}]`);
      contentParts.push(effectiveUserText);

      const activeUserMessage = {
        role: 'user',
        content: contentParts.join('\n\n'),
        ...(attPayload.images.length > 0 ? { images: attPayload.images } : {}),
      };

      // Tool-enabled path: holds resource slot across normal tool continuations, releases when finished or parked!
      if (toolsEnabled && this.toolExecutor) {
        const resTurn = await this.toolExecutor.runToolEnabledTurn({
          chat: effectiveChat,
          turn,
          priorTurns,
          pinnedProvider,
          pinnedModel,
          pinnedCloudBaseUrl,
          providerClient,
          modelInfo,
          settings,
          runState,
          turnStartedAt,
          queueWaitMs,
          initialUserMessage: activeUserMessage,
          onEvent: emit,
        });
        finalSlotStatus = resTurn?.status || 'completed';
        return resTurn;
      }

      // Ordinary chat path (tools disabled): strictly single-model, 1 provider call, 0 tool schemas.
      const ctxInfo = resolveEffectiveContext({
        modelInfo,
        userCtxOverride: settings.context_cap_override,
        provider: pinnedProvider,
      });
      const thinkParam = resolveThinkParam({ thinkMode: settings.think_mode, toolsEnabled: false, userText: effectiveUserText || turn.user_text, modelInfo, provider: pinnedProvider });
      const outBudget = resolveOutputBudget({
        modelInfo,
        effectiveContext: ctxInfo.effective_context,
        maxOutputOverride: settings.max_output_tokens,
        thinkMode: settings.think_mode,
        effectiveThink: thinkParam,
        provider: pinnedProvider,
      });
      const outputReserve = outBudget.tokens;

      const systemPrompt = this.#buildToolDisabledSystemPrompt(settings, pinnedProvider, turn.user_text);
      const budget = fitConversationToBudget({
        systemPrompt,
        historyTurns: priorTurns,
        activeMessages: [activeUserMessage],
        tools: null, // Strictly zero tool schemas in tool-disabled chat
        effectiveContext: ctxInfo.effective_context,
        outputReserve,
        capacityVerified: ctxInfo.capacity_verified,
        ctxSource: ctxInfo.source,
        nativeContextLength: ctxInfo.native_context_length,
        sanitizeCloud: isCloudProvider(pinnedProvider) && !(this.continuity ? (this.continuity.getPolicies(settings).memory_policy !== 'off' && this.continuity.getPolicies(settings).cloud_memory_policy === 'ordinary_only') : (settings.memory_policy !== 'off' && settings.cloud_memory_policy === 'ordinary_only')),
      });

      const budgetSummary = {
        fit: budget.fit,
        reason: budget.reason,
        capacity_verified: budget.capacity_verified,
        ctx_source: budget.ctx_source,
        native_context_length: budget.native_context_length,
        effective_context: budget.effective_context,
        output_reserve: budget.output_reserve,
        output_budget_source: outBudget.source,
        schema_tokens: budget.schema_tokens,
        framing_tokens: budget.framing_tokens,
        system_tokens: budget.system_tokens,
        history_tokens: budget.history_tokens,
        active_tokens: budget.active_tokens,
        total_input_tokens_est: budget.total_input_tokens_est,
        attribution: budget.attribution,
        dropped_turns: budget.dropped_turns,
        kept_turns: budget.kept_turns,
        truncated: budget.truncated,
      };

      if (!budget.fit) {
        finalSlotStatus = 'failed';
        const activeMs = Math.round(performance.now() - turnStartedAt);
        const msg = `Prompt exceeds effective context limit (${budget.total_required_tokens} estimated tokens > ${budget.effective_context} limit including ${budget.output_reserve} output reserve). Start a new chat, shorten the message/attachments, or raise the context limit in Settings.`;
        const failed = this.db.updateTurn(turn.id, {
          status: 'failed',
          error_code: 'context_exhausted',
          error_message: msg,
          truncated: budget.truncated,
          budget_json: budgetSummary,
          metrics_json: {
            provider: pinnedProvider,
            provider_calls: 0,
            tool_calls: 0,
            retries: 0,
            wall_ms: activeMs,
            active_work_ms: activeMs,
            queue_wait_ms: queueWaitMs,
            approval_wait_ms: 0,
            end_to_end_wall_ms: activeMs + queueWaitMs,
          },
          disposition_json: {
            record_integrity: 'intact',
            fulfillment: 'failed',
            reason: 'context_exhausted',
          },
          completed_at: nowIso(),
        });
        emit('turn_error', { turn: failed, error_code: 'context_exhausted', message: msg });
        return failed;
      }

      if (budget.truncated) {
        emit('budget_notice', {
          turn_id: turn.id,
          dropped_turns: budget.dropped_turns,
          kept_turns: budget.kept_turns,
          effective_context: budget.effective_context,
          capacity_verified: budget.capacity_verified,
        });
      }

      emit('phase_change', { turn_id: turn.id, phase: 'prefill', call_index: 1 });
      // Ordinary tools-disabled chat has NO public app-owned static prefix (only optional user
      // settings.system_prompt), so NEVER pass user text as staticSystemPrefix or systemPrefixSplit!
      const primaryPrefixMetrics = computeStablePrefixMetrics({
        provider: pinnedProvider,
        endpoint: pinnedProvider !== 'ollama' ? pinnedCloudBaseUrl : this.config.ollamaUrl,
        model: pinnedModel,
        tools: null,
        staticSystemPrefix: '',
      });
      const runPrimaryStream = (callIdx, thinkVal, msgs = budget.messages) => providerClient.streamChat({
        chatId: chat.id,
        model: pinnedModel,
        modelInfo,
        messages: msgs,
        tools: null,
        baseUrl: pinnedCloudBaseUrl,
        cacheMode: isCloudProvider(pinnedProvider) ? settings.provider_prompt_caching || 'auto' : 'off',
        systemPrefixSplit: null,
        beforeAttempt:
          pinnedProvider === 'openrouter'
            ? ({ attempt }) => {
                if (attempt > 0 && typeof providerClient.isConfigured === 'function' && !providerClient.isConfigured()) {
                  const err = new Error('OpenRouter API key was removed before retry.');
                  err.statusCode = 400;
                  err.errorCode = 'provider_not_configured';
                  throw err;
                }
                const liveNow = this.db.getSettings();
                return { cacheMode: liveNow.provider_prompt_caching || 'auto', systemPrefixSplit: null };
              }
            : null,
        options: { num_ctx: ctxInfo.effective_context, temperature: settings.temperature, num_predict: outputReserve },
        keepAlive:
          settings.keep_alive !== null && settings.keep_alive !== undefined && settings.keep_alive !== ''
            ? settings.keep_alive
            : pinnedProvider === 'ollama' ? '15m' : null,
        think: thinkVal,
        signal: controller.signal,
        onRetry: ({ attempt, status: httpStatus, waitMs }) => {
          emit('phase_change', { turn_id: turn.id, phase: 'rate_limit_backoff', call_index: callIdx, attempt, status: httpStatus, wait_ms: waitMs });
        },
        onDelta: (delta) => {
          if (delta.type === 'model' && delta.model && !turn.reported_model) { turn.reported_model = delta.model; this.db.updateTurn(turn.id, { reported_model: delta.model }); return; }
          if (runState.cancelled) return;
          if (delta.type === 'thinking') emit('thinking_delta', { turn_id: turn.id, text: delta.text });
          else if (delta.type === 'content') emit('content_delta', { turn_id: turn.id, text: delta.text });
        },
      });
      let streamRes = await runPrimaryStream(1, thinkParam);
      let recoveredCall1 = null;
      if (!streamRes.aborted && !runState.cancelled && streamRes.completedCleanly && streamRes.contentText.trim().length === 0 && streamRes.thinkingText.trim().length > 0 && streamRes.doneReason === 'length') {
        recoveredCall1 = streamRes;
        emit('phase_change', { turn_id: turn.id, phase: 'prefill', call_index: 2 });
        const retryRes = await runPrimaryStream(2, false, [...budget.messages, { role: 'user', content: 'Your previous step ended during reasoning with no visible reply. Output only your direct visible answer now.' }]);
        streamRes = { ...retryRes, thinkingText: [recoveredCall1.thinkingText, retryRes.thinkingText].filter(Boolean).join('\n\n') };
      }

      const wallMs = Math.round(performance.now() - turnStartedAt);
      const usage = streamRes.usage;

      let status = 'completed';
      let errorCode = null;
      let errorMessage = null;

      if (streamRes.aborted || runState.cancelled) {
        status = 'cancelled';
        errorCode = 'cancelled_by_user';
        errorMessage = streamRes.contentText.trim()
          ? 'Generation stopped by user (partial response preserved).'
          : 'Generation stopped by user before visible output arrived.';
      } else if (!streamRes.completedCleanly) {
        status = 'failed';
        errorCode = 'stream_disconnected';
        errorMessage = 'Provider stream ended unexpectedly before completion.';
      } else if (streamRes.contentText.trim().length === 0) {
        status = 'failed';
        if (streamRes.thinkingText.trim().length > 0) {
          errorCode = 'empty_thinking_only';
          errorMessage =
            streamRes.doneReason === 'length'
              ? `Model spent all ${outputReserve} output tokens in reasoning before producing a visible answer. Raise Max output tokens or switch Thinking mode to Off in Settings, then retry.`
              : 'Model produced reasoning output but no visible answer (thinking-only completion). Inspect Thinking below or retry.';
        } else {
          errorCode = 'empty_response';
          errorMessage = 'Provider returned an empty stream (often caused by upstream safety filtering or transient stream drop); 0 actions executed.';
        }
      } else if (streamRes.doneReason === 'length') {
        status = 'partial';
        errorCode = 'output_token_limit';
        errorMessage = `Response reached the output token cap (${outputReserve} tokens) and was truncated. Click Continue to generate the rest.`;
      }
      finalSlotStatus = status;

      // Guard if chat was deleted mid-stream
      if (!this.db.getChat(chatId)) {
        return null;
      }

      const callsToRecord = recoveredCall1
        ? [{ sr: recoveredCall1, idx: 1, role: 'primary', st: 'partial', rr: recoveredCall1.lastRetryReason || null, cr: null }, { sr: streamRes, idx: 2, role: 'synthesis', st: status, rr: streamRes.lastRetryReason || 'empty_thinking_only_recovery', cr: 'empty_thinking_only_recovery' }]
        : [{ sr: streamRes, idx: 1, role: 'primary', st: status, rr: streamRes.lastRetryReason || null, cr: null }];
      for (const c of callsToRecord) this.db.recordProviderCall({
        turn_id: turn.id, chat_id: chatId, call_index: c.idx, role: c.role, provider: pinnedProvider, requested_model: pinnedModel, reported_model: c.sr.reportedModel || turn.reported_model,
        model_digest: modelDigest, num_ctx: ctxInfo.effective_context, ctx_source: ctxInfo.source, tools_offered_count: 0, schema_tokens_est: 0, prompt_tokens_est: budget.total_input_tokens_est,
        prompt_eval_count: c.sr.usage.prompt_eval_count, prompt_eval_cached_count: c.sr.usage.prompt_eval_cached_count ?? null, prompt_eval_uncached_count: c.sr.usage.prompt_eval_uncached_count ?? null,
        cache_write_tokens: c.sr.usage.cache_write_tokens ?? null, provider_cost_usd: c.sr.usage.provider_cost_usd ?? null, cache_strategy: c.sr.cacheStrategy || null,
        prefix_hash: primaryPrefixMetrics.prefix_hash, estimated_reusable_prefix_tokens: primaryPrefixMetrics.estimated_reusable_prefix_tokens, eval_count: c.sr.usage.eval_count,
        load_duration_ns: c.sr.usage.load_duration_ns, prompt_eval_duration_ns: c.sr.usage.prompt_eval_duration_ns, eval_duration_ns: c.sr.usage.eval_duration_ns, total_duration_ns: c.sr.usage.total_duration_ns,
        ttft_ms: c.sr.ttftMs, wall_ms: c.sr.wallMs, finish_reason: c.sr.doneReason, retry_reason: c.rr, continuation_reason: c.cr,
        transport_retry_count: Number(c.sr.retryCount || 0), usage_anomaly_json: c.sr.usage.usage_anomaly ? JSON.stringify(c.sr.usage.usage_anomaly) : null, status: c.st, error_message: c.idx === callsToRecord.length ? errorMessage : null,
      });

      const recordedCalls = this.db.listProviderCallsForTurn(turn.id);
      const agg = aggregateTurnUsageAndRetries(recordedCalls);
      const providerTotalMs =
        usage.total_duration_ns !== null ? Math.round(usage.total_duration_ns / 1e6) : null;
      const providerLoadMs =
        usage.load_duration_ns !== null ? Math.round(usage.load_duration_ns / 1e6) : null;
      const providerPromptEvalMs =
        usage.prompt_eval_duration_ns !== null ? Math.round(usage.prompt_eval_duration_ns / 1e6) : null;
      const providerEvalMs =
        usage.eval_duration_ns !== null ? Math.round(usage.eval_duration_ns / 1e6) : null;

      const metrics = {
        provider: pinnedProvider,
        provider_calls: recordedCalls.length,
        tool_calls: 0,
        tool_calls_ok: 0,
        tool_calls_failed: 0,
        retries: agg.transport_retries + agg.semantic_continuations,
        transport_retries: agg.transport_retries,
        tool_continuations: 0,
        semantic_continuations: agg.semantic_continuations,
        ttft_ms: streamRes.ttftMs,
        first_segment_ttft_ms: streamRes.ttftMs,
        wall_ms: wallMs,
        active_work_ms: wallMs,
        queue_wait_ms: queueWaitMs,
        approval_wait_ms: 0,
        end_to_end_wall_ms: wallMs + queueWaitMs,
        tool_execution_ms: 0,
        provider_total_ms: providerTotalMs,
        provider_load_ms: providerLoadMs,
        provider_prompt_eval_ms: providerPromptEvalMs,
        provider_eval_ms: providerEvalMs,
        ollama_total_ms: providerTotalMs,
        ollama_load_ms: providerLoadMs,
        orchestration_overhead_ms:
          providerTotalMs !== null ? Math.max(0, wallMs - providerTotalMs) : null,
        prompt_eval_count: agg.prompt_eval_count,
        prompt_eval_coverage: agg.prompt_eval_coverage,
        prompt_eval_cached_count: agg.prompt_eval_cached_count,
        prompt_eval_uncached_count: agg.prompt_eval_uncached_count,
        cache_write_tokens: agg.cache_write_tokens,
        cache_usage_coverage: agg.cache_usage_coverage,
        provider_cost_usd: agg.provider_cost_usd,
        provider_cost_coverage: agg.provider_cost_coverage,
        usage_anomalies: agg.usage_anomalies,
        estimated_reusable_prefix_tokens: primaryPrefixMetrics.estimated_reusable_prefix_tokens,
        cache_strategy: streamRes.cacheStrategy || null,
        eval_count: agg.eval_count,
        finish_reason: streamRes.doneReason,
        provider_call_breakdown: callsToRecord.map((c) => ({
          call_index: c.idx, role: c.role, provider: pinnedProvider, tools_offered_count: 0, prompt_eval_count: c.sr.usage.prompt_eval_count,
          prompt_eval_cached_count: c.sr.usage.prompt_eval_cached_count ?? null, prompt_eval_uncached_count: c.sr.usage.prompt_eval_uncached_count ?? null,
          cache_write_tokens: c.sr.usage.cache_write_tokens ?? null, provider_cost_usd: c.sr.usage.provider_cost_usd ?? null, usage_anomaly: c.sr.usage.usage_anomaly ?? null,
          cache_strategy: c.sr.cacheStrategy || null, prefix_hash: primaryPrefixMetrics.prefix_hash, estimated_reusable_prefix_tokens: primaryPrefixMetrics.estimated_reusable_prefix_tokens,
          eval_count: c.sr.usage.eval_count, schema_tokens_est: 0, prompt_tokens_est: budget.total_input_tokens_est, ttft_ms: c.sr.ttftMs, wall_ms: c.sr.wallMs,
          provider_total_ms: c.sr.usage.total_duration_ns !== null ? Math.round(c.sr.usage.total_duration_ns / 1e6) : null,
          load_ms: c.sr.usage.load_duration_ns !== null ? Math.round(c.sr.usage.load_duration_ns / 1e6) : null,
          prompt_eval_ms: c.sr.usage.prompt_eval_duration_ns !== null ? Math.round(c.sr.usage.prompt_eval_duration_ns / 1e6) : null,
          eval_ms: c.sr.usage.eval_duration_ns !== null ? Math.round(c.sr.usage.eval_duration_ns / 1e6) : null,
          retry_reason: c.rr, transport_retry_count: Number(c.sr.retryCount || 0), continuation_reason: c.cr,
          retry_kind: c.cr ? 'semantic_continuation' : Number(c.sr.retryCount || 0) > 0 ? 'transport_retry' : null,
        })),
      };

      const lifecycleHistoryNote = buildCompactLifecycleHistoryNote({
        status,
        errorCode,
        plans: [],
        toolCalls: [],
        assistantText: streamRes.contentText,
      });

      const saved = this.db.updateTurn(turn.id, {
        assistant_text: streamRes.contentText,
        thinking_text: streamRes.thinkingText,
        reported_model: streamRes.reportedModel || turn.reported_model,
        model_digest: modelDigest,
        status,
        error_code: errorCode,
        error_message: errorMessage,
        truncated: Boolean(budget.truncated || status === 'partial'),
        budget_json: budgetSummary,
        metrics_json: metrics,
        disposition_json: {
          record_integrity: 'intact',
          model_identity: (streamRes.reportedModel || turn.reported_model) ? 'provider_reported' : 'unavailable',
          fulfillment: status === 'completed' ? 'completed' : status,
          finish_reason: streamRes.doneReason,
          truncated_output: status === 'partial',
          output_token_cap: outputReserve,
          execution_outcome: 'no_tools_used',
          reason: errorCode || 'ok',
          ...(lifecycleHistoryNote ? { lifecycle_history_note: lifecycleHistoryNote } : {}),
          thinking_segments: streamRes.thinkingText
            ? [{ segment_index: 1, label: 'Initial reasoning', after_plan_id: null, text: streamRes.thinkingText }]
            : [],
          execution_summary: {
            transport_status: status,
            outcome: 'no_tools_used',
            total_tool_calls: 0,
            succeeded_count: 0,
            failed_count: 0,
            denied_count: 0,
            cancelled_count: 0,
            mutations_count: 0,
            plans_count: 0,
            file_mutations: [],
            commands: [],
            memory_changes: [],
            config_changes: [],
            reads_and_queries: [],
            failures: [],
            denials: [],
            cancelled_calls: [],
            summary_line: 'No tools executed in this turn.',
            semantic_note: 'Derived strictly from runtime tool records; does not verify unexecuted claims in model prose.',
          },
        },
        completed_at: nowIso(),
      });

      this.db.recordLifecycleEvent({
        chatId,
        turnId: turn.id,
        eventType: status === 'cancelled' ? 'turn_cancelled' : status === 'failed' ? 'turn_failed' : 'turn_completed',
        lifecycleGeneration: turn.lifecycle_generation,
        details: { status, error_code: errorCode || null, queue_wait_ms: queueWaitMs },
      });

      if (status === 'cancelled') {
        emit('turn_cancelled', { turn: saved });
      } else if (status === 'failed') {
        emit('turn_error', { turn: saved, error_code: errorCode, message: errorMessage });
      } else {
        emit('turn_done', { turn: saved });
      }
      return saved;
    } catch (err) {
      finalSlotStatus = 'failed';
      if (!turn) {
        emit('turn_error', {
          chat_id: chatId,
          error_code: err?.errorCode || 'provider_error',
          message: this.secretStore ? this.secretStore.redactText(err?.message || String(err)) : err?.message || String(err),
        });
        throw err;
      }
      if (!this.db.getChat(chatId)) return null;
      const wallMs = Math.round(performance.now() - turnStartedAt);
      const rawErr = err?.message || String(err);
      const errMessage = this.secretStore ? this.secretStore.redactText(rawErr) : rawErr;
      const errCode = err?.errorCode === 'rate_limited' ? 'rate_limited' : 'provider_error';
      this.db.recordProviderCall({
        turn_id: turn.id,
        chat_id: chatId,
        call_index: 1,
        role: 'primary',
        provider: pinnedProvider,
        requested_model: pinnedModel,
        reported_model: null,
        model_digest: modelDigest,
        num_ctx: null,
        ctx_source: null,
        tools_offered_count: 0,
        schema_tokens_est: 0,
        prompt_tokens_est: 0,
        ttft_ms: null,
        wall_ms: wallMs,
        finish_reason: 'error',
        retry_reason: err?.retryCount ? `rate_limit_429_exhausted_${err.retryCount}` : null,
        transport_retry_count: Number(err?.retryCount || 0),
        status: 'failed',
        error_message: errMessage,
      });

      const failed = this.db.updateTurn(turn.id, {
        status: 'failed',
        error_code: errCode,
        error_message: errMessage,
        metrics_json: {
          provider: pinnedProvider,
          provider_calls: 1,
          tool_calls: 0,
          retries: err?.retryCount || 0,
          transport_retries: err?.retryCount || 0,
          tool_continuations: 0,
          semantic_continuations: 0,
          wall_ms: wallMs,
          active_work_ms: wallMs,
          queue_wait_ms: queueWaitMs,
          approval_wait_ms: 0,
          end_to_end_wall_ms: wallMs + queueWaitMs,
        },
        disposition_json: {
          record_integrity: 'intact',
          model_identity: 'unavailable',
          fulfillment: 'failed',
          reason: errCode,
        },
        completed_at: nowIso(),
      });
      emit('turn_error', { turn: failed, error_code: errCode, message: errMessage });
      return failed;
    } finally {
      this.releaseActiveRun(chatId, runState);
      this.liveTurnsByChat.delete(chatId);
      if (!this.shuttingDown) {
        slotLease?.release(finalSlotStatus);
      }
    }
  }

  #buildToolDisabledSystemPrompt(settings, pinnedProvider, userText = '') {
    const rawSysCont = typeof settings.system_prompt === 'string' ? settings.system_prompt.trim() : '';
    const globalRulesCont = formatGlobalRulesBlock(settings);
    const tier1Entries = this.continuity ? this.continuity.getTier1CorePrefix({ ownerId: this.config.ownerId, provider: pinnedProvider, settings }).entries || [] : [];
    const seenKeys = new Set(tier1Entries.map((e) => e.key));
    const tier2Entries = [];
    if (this.continuity) {
      const relevant = this.continuity.retrieveRelevantForTurn({
        ownerId: this.config.ownerId,
        userText: String(userText || ''),
        provider: pinnedProvider,
        settings,
        alreadyInPrefixKeys: seenKeys,
      }).entries || [];
      for (const e of relevant) {
        if (!seenKeys.has(e.key)) {
          seenKeys.add(e.key);
          tier2Entries.push(e);
        }
      }
      if (!isCloudProvider(pinnedProvider) && this.continuity.getPolicies(settings).memory_policy !== 'off') {
        let extraChars = 0;
        for (const e of this.continuity.listActiveRich(this.config.ownerId) || []) {
          if (seenKeys.has(e.key) || e.confirmation_state !== 'explicit') continue;
          const lineLen = e.key.length + e.value.length + 6;
          if (tier2Entries.length >= 6 || extraChars + lineLen > 480) break;
          seenKeys.add(e.key);
          tier2Entries.push({ key: e.key, value: e.value });
          extraChars += lineLen;
        }
      }
    }
    const allMemEntries = [...tier1Entries, ...tier2Entries];
    const tier1Cont = allMemEntries.length > 0 ? `Active owner-stated personal preferences:\n${allMemEntries.map((e) => `- ${e.key}: ${e.value}`).join('\n')}` : '';
    return [rawSysCont, globalRulesCont, tier1Cont].filter(Boolean).join('\n\n');
  }
}
