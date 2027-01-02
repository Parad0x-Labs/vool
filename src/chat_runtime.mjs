import os from 'node:os';
import {
  aggregateTurnUsageAndRetries,
  classifyCallReason,
  computeStablePrefixMetrics,
  fitConversationToBudget,
  formatProviderCallBreakdown,
  resolveDefaultLocalKeepAlive,
  resolveEffectiveContext,
  resolveOutputBudget,
  resolveThinkParam,
} from './budget.mjs';
import { buildAttachmentPayloadForTurn, buildPriorAttachmentsInventoryNote } from './attachments.mjs';
import { formatGlobalRulesBlock, nowIso } from './db.mjs';
import { buildCompactLifecycleHistoryNote, buildExecutionSummary } from './tools.mjs';
import {
  ResourceScheduler,
  resolveEffectiveProviderBaseUrl,
  resolveResourceKey,
} from './scheduler.mjs';
import { resolvePersistedTurnErrorCode } from './cloud/vool_cloud_protocol.mjs';
import {
  evaluateThreadKyuState,
  resolveHybridTurnTarget,
  scrubHostHomePathsForCloud,
  shouldFallbackCloudToLocal,
  shouldScrubCloudHistory,
} from './cloud/hybrid_mind_router.mjs';
import { buildHardwareSetupAdvice } from './hardware_advisor.mjs';
import { normalizeOllamaModelTag } from './local/kv_slot_budget.mjs';
import { isCloudProvider } from './config.mjs';
import {
  NON_AUTHORITY_SNAPSHOT_KEYS,
  applyLiveTurnBufferEvent,
  deriveDeterministicTitle,
  isProvisionalGreetingTitle,
} from './tools/chat_live_buffer.mjs';
export { deriveDeterministicTitle, isProvisionalGreetingTitle };

export class ChatRuntime {
  constructor({
    db,
    ollama,
    openRouter = null,
    voolCloud = null,
    localOpenAi = null,
    directProviders = null,
    secretStore = null,
    config,
    toolExecutor = null,
    continuity = null,
    localMaxConcurrency = null,
    cloudMaxConcurrency = null,
    hardwareAdviceOverride = null,
  }) {
    this.db = db;
    this.ollama = ollama;
    this.openRouter = openRouter;
    this.voolCloud = voolCloud;
    this.localOpenAi = localOpenAi;
    this.directProviders = directProviders;
    this.secretStore = secretStore;
    this.config = config;
    this.toolExecutor = toolExecutor;
    this.continuity = continuity || toolExecutor?.continuity || null;
    this.hardwareAdviceOverride = hardwareAdviceOverride;
    this._cachedGear = null;
    this._cachedGearAt = 0;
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
  #nextEventOrderStamp() {
    this._monotonicEventSeq = (this._monotonicEventSeq || 0) + 1;
    return { event_seq: this._monotonicEventSeq, ts_ms: Date.now() };
  }
  emitGlobalEvent(eventName, payload = {}) {
    const safePayload = payload && typeof payload === 'object' ? { ...payload } : {};
    if (!safePayload.ts) safePayload.ts = nowIso();
    if (safePayload.event_seq === undefined) Object.assign(safePayload, this.#nextEventOrderStamp());
    for (const listener of this.eventSubscribers) {
      try {
        listener(eventName, safePayload);
      } catch {
        // ignore broken subscriber
      }
    }
  }
  #updateLiveTurnBuffer(chatId, eventName, payload) {
    applyLiveTurnBufferEvent(this.liveTurnsByChat, this.db, chatId, eventName, payload);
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
      const stamp = this.#nextEventOrderStamp();
      const enriched = {
        ...payload,
        chat_id: payload?.chat_id || chatId,
        ...(turnId ? { turn_id: turnId } : {}),
        lifecycle_generation: gen,
        event_seq: payload?.event_seq ?? stamp.event_seq,
        ts_ms: payload?.ts_ms ?? stamp.ts_ms,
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
    if (p === 'vool_cloud') {
      if (!this.voolCloud) throw Object.assign(new Error('VOOL Spark provider is not initialized on this server.'), { statusCode: 400 });
      return this.voolCloud;
    }
    if (this.directProviders?.has(p)) return this.directProviders.get(p);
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
    if (p === 'vool_cloud') {
      if (!this.voolCloud) return { ok: false, configured: false, models: [], error: 'VOOL Spark client unavailable.' };
      const configured = this.voolCloud.isConfigured();
      const models = await this.voolCloud.listModels({ refresh, allowStale });
      return { ok: true, configured, models, error: null };
    }
    if (this.directProviders?.has(p)) {
      const dc = this.directProviders.get(p);
      try {
        return { ok: true, configured: dc.isConfigured(), models: await dc.listModels({ refresh, allowStale }), error: null };
      } catch (err) {
        const msg = err?.message || `${dc.label} error`;
        return { ok: false, configured: dc.isConfigured(), models: dc.getCuratedModels(), error: this.secretStore ? this.secretStore.redactText(msg) : msg };
      }
    }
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
  #getHardwareGear() {
    if (!this._cachedGear || Date.now() - this._cachedGearAt > 60_000) {
      this._cachedGear = buildHardwareSetupAdvice(this.hardwareAdviceOverride || {}).gear || null;
      this._cachedGearAt = Date.now();
    }
    return this._cachedGear;
  }
  getCachedModelInfoSync(modelName, provider = 'ollama') {
    if (!modelName) return null;
    const p = String(provider || 'ollama').toLowerCase();
    if (p === 'vool_cloud') return this.voolCloud?.getCachedModel?.(modelName) || null;
    if (this.directProviders?.has(p)) return this.directProviders.get(p)?.getCachedModel?.(modelName) || null;
    if (p === 'openrouter') return this.openRouter?.getCachedModel?.(modelName) || null;
    if (p === 'local_openai') return this.localOpenAi?.getCachedModel?.(modelName) || null;
    if (Array.isArray(this.modelsCache)) {
      const norm = normalizeOllamaModelTag(modelName);
      return this.modelsCache.find((m) => m.name === modelName || normalizeOllamaModelTag(m.name) === norm) || null;
    }
    return null;
  }
  async findModelInfo(modelName, provider = 'ollama', { allowStale = false } = {}) {
    if (!modelName) return null;
    const p = String(provider || 'ollama').toLowerCase();
    if (p === 'vool_cloud' || this.directProviders?.has(p)) {
      const cached = this.getCachedModelInfoSync(modelName, p);
      if (cached) return cached;
      const res = await this.getModels({ provider: p, allowStale });
      return res.models.find((m) => m.name === modelName) || this.getCachedModelInfoSync(modelName, p) || null;
    }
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
    const norm = p === 'ollama' ? normalizeOllamaModelTag(modelName) : '';
    const matchFn = (m) => m.name === modelName || (norm && normalizeOllamaModelTag(m.name) === norm);
    let found = res.models.find(matchFn);
    if (!found && res.ok) {
      const fresh = await this.getModels({ provider: p, refresh: true });
      found = fresh.models.find(matchFn) || null;
    }
    const safeCap = p === 'ollama' ? this.ollama?.getSafeNumCtxCap?.(found?.name || modelName) : null;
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
    const allPendingOrExec = this.toolExecutor?.authority ? this.toolExecutor.authority.listPendingPlansForChat(chatId) : [];
    const pendingPlans = allPendingOrExec.filter((p) => p.status === 'pending');
    const executingPlans = allPendingOrExec.filter((p) => p.status === 'executing');
    const pendingIds = pendingPlans.map((p) => p.id), execIds = executingPlans.map((p) => p.id);
    const mkOwner = (isAct, phase, turnId, turnStatus, pIds = [], eIds = [], eff = false, qPos = null, rKey = null) => ({
      active: isAct, phase, turn_id: turnId, turn_status: turnStatus, pending_plan_ids: pIds,
      executing_plan_ids: eIds, lifecycle_generation: generation, effect_in_flight: eff,
      global_queue_position: qPos, resource_key: rKey,
    });
    if (active) {
      const phase = active.effectInFlight || executingPlans.length > 0 ? 'executing_effect' : active.phase || 'streaming';
      const waitInfo = phase === 'queued' ? this.scheduler.getWaitingPositionForChat(chatId) : null;
      return mkOwner(true, phase, active.turnId, phase === 'queued' ? 'queued' : 'streaming', pendingIds, execIds,
        Boolean(active.effectInFlight || executingPlans.length > 0), waitInfo?.position ?? null,
        waitInfo?.resource_key ?? this.scheduler.getActiveLeaseForChat(chatId)?.resourceKey ?? null);
    }
    if (executingPlans.length > 0) {
      const ownerTurnId = executingPlans[executingPlans.length - 1].turn_id;
      return mkOwner(true, 'executing_effect', ownerTurnId, this.db.getTurn(ownerTurnId)?.status || 'streaming', pendingIds, execIds, true);
    }
    const turns = this.db.listTurns(chatId);
    const waitingApproval = [...turns].reverse().find((t) => t.status === 'waiting_approval');
    if (waitingApproval || pendingPlans.length > 0) {
      const ownerTurnId = waitingApproval?.id || pendingPlans[pendingPlans.length - 1]?.turn_id || null;
      return mkOwner(true, 'waiting_approval', ownerTurnId, waitingApproval?.status || 'waiting_approval', pendingIds);
    }
    const pausedCont = [...turns].reverse().find((t) => t.status === 'needs_continuation');
    if (pausedCont) return mkOwner(true, 'needs_continuation', pausedCont.id, 'needs_continuation');
    return mkOwner(false, 'idle', null, null);
  }
  getChatRuntimeState(chatId, chatObj = null) {
    const chat = chatObj || this.db.getChat(chatId);
    if (!chat) return null;
    const owner = this.getActiveLifecycleOwner(chatId);
    const queuedItems = this.db.listQueueItems(chatId), autoQueued = queuedItems.filter((q) => q.auto_dispatch);
    const waitInfo = this.scheduler.getWaitingPositionForChat(chatId);
    const activeLease = this.scheduler.getActiveLeaseForChat(chatId);
    const turns = this.db.listTurns(chatId), lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const lastStatus = lastTurn?.status === 'failed' && lastTurn?.error_code === 'server_restarted' ? 'interrupted' : lastTurn?.status || null;
    const phase = owner.phase === 'idle' && autoQueued.length > 0 && !chat.queue_paused ? 'queued' : owner.phase;
    return {
      chat_id: chatId, phase, turn_id: owner.turn_id, queued_count: queuedItems.length, auto_queued_count: autoQueued.length,
      queue_paused: Boolean(chat.queue_paused), global_queue_position: waitInfo?.position ?? owner.global_queue_position ?? null,
      resource_key: activeLease?.resourceKey ?? waitInfo?.resource_key ?? owner.resource_key ?? null,
      waiting_approval: owner.phase === 'waiting_approval', pending_plan_count: owner.pending_plan_ids.length,
      last_turn_id: lastTurn?.id || null, last_turn_status: lastStatus, last_turn_error_code: lastTurn?.error_code || null,
      last_completed_at: lastTurn?.completed_at || null, lifecycle_generation: chat.lifecycle_generation,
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
    retryFromTurnId = null,
    sterileCloudConsult = false,
    confirmSterileDeictic = false,
  }) {
    const trimmed = String(userText || '').trim();
    let attIds = Array.isArray(attachmentIds) ? attachmentIds.map(String) : [];
    const attNames = Array.isArray(attachmentNames) ? attachmentNames.map(String) : [];
    if (retryFromTurnId && attIds.length === 0) {
      attIds = this.db.listAttachmentsForTurn(retryFromTurnId).map((a) => a.id);
    }
    const prevRetryTurn = retryFromTurnId ? this.db.getTurn(retryFromTurnId) : null;
    const effSterileConsult = Boolean(sterileCloudConsult || prevRetryTurn?.disposition?.sterile_cloud_consult);
    if (!trimmed && attIds.length === 0) {
      throw Object.assign(new Error('Message text or attachment is required.'), { statusCode: 400 });
    }
    const chat = this.db.getChat(chatId);
    if (!chat) throw Object.assign(new Error('Chat not found.'), { statusCode: 404 });
    if (clientRequestId) {
      const existing = this.db.findQueuedByClientRequestId(chatId, clientRequestId);
      if (existing) {
        return {
          accepted: true, deduplicated: true, action: existing.status === 'dispatched' ? 'dispatched' : 'queued',
          chat_id: chatId, queue_item: existing, turn_id: existing.dispatched_turn_id || null,
          active_owner: this.getActiveLifecycleOwner(chatId), queue_items: this.db.listQueueItems(chatId),
          chat_runtime: this.getChatRuntimeState(chatId), scheduler: this.scheduler.getSnapshot(),
        };
      }
    }
    const validAttIds = [], validAttNames = [], validAttObjs = [];
    for (let i = 0; i < attIds.length; i++) {
      const att = this.db.getAttachment(attIds[i]);
      if (att && att.chat_id === chatId && (!att.turn_id || Boolean(retryFromTurnId))) {
        validAttIds.push(att.id);
        validAttNames.push(attNames[i] || att.filename);
        validAttObjs.push(att);
      }
    }
    if (!trimmed && validAttIds.length === 0) {
      throw Object.assign(new Error('Message text or valid pending attachment for this chat is required.'), { statusCode: 400 });
    }
    const liveSettings = this.db.getSettings();
    let pinnedProvider = String(chat.provider || liveSettings.default_provider || 'ollama').toLowerCase();
    let pinnedModel =
      chat.selected_model ||
      (pinnedProvider === 'vool_cloud'
        ? 'vool/mind'
        : this.directProviders?.has(pinnedProvider)
          ? (liveSettings.default_provider === pinnedProvider && liveSettings.default_model) || this.directProviders.get(pinnedProvider).defaultModel
          : !isCloudProvider(pinnedProvider) && (!liveSettings.default_provider || liveSettings.default_provider === pinnedProvider)
            ? liveSettings.default_model
            : null);
    if (chat.routing_mode === 'vool_hybrid') {
      const localProv = isCloudProvider(pinnedProvider) ? 'ollama' : pinnedProvider;
      const gear = this.#getHardwareGear();
      const localMod = (!isCloudProvider(pinnedProvider) && pinnedModel) || gear?.champion?.tag || liveSettings.default_model || null;
      const validAttIdSet = new Set(validAttIds);
      const priorChatAtts = this.db.listAttachmentsForChat(chatId).filter((a) => !validAttIdSet.has(a.id) && a.turn_id);
      const hTarget = resolveHybridTurnTarget({
        chat, priorTurns: this.db.listTurns(chatId), allToolCalls: this.db.listToolCallsForChat(chatId),
        userText: trimmed, boundAttachments: validAttObjs, priorChatAttachments: priorChatAtts,
        localModelInfo: this.getCachedModelInfoSync(localMod, localProv), hardwareGear: gear,
        cloudConfigured: Boolean(this.voolCloud?.isConfigured()), cloudUsable: Boolean(this.voolCloud?.isConfigured()),
        settings: liveSettings, sterileCloudConsult: effSterileConsult, confirmSterileDeictic: Boolean(confirmSterileDeictic),
      });
      if (hTarget.needsSterileConfirm) {
        throw Object.assign(new Error('This prompt references earlier chat or file context ("this file / above"), which is excluded in a prompt-only VOOL Mind consult. Confirm prompt-only send or run locally.'), { statusCode: 409, errorCode: 'sterile_deictic_confirm_required' });
      }
      pinnedProvider = hTarget.provider;
      pinnedModel = hTarget.model;
    }
    if (!pinnedModel) {
      throw Object.assign(new Error(
        pinnedProvider === 'openrouter' ? 'No OpenRouter model selected for this chat. Select a model first.'
          : pinnedProvider === 'local_openai' ? 'No Local OpenAI model selected for this chat. Start LM Studio / llama-server first.'
          : 'No model selected for this chat. Select an installed Ollama model first.',
      ), { statusCode: 400 });
    }
    const providerClient = this.getProviderClient(pinnedProvider);
    if (isCloudProvider(pinnedProvider) && !providerClient.isConfigured()) {
      throw Object.assign(new Error(
        pinnedProvider === 'vool_cloud' ? 'VOOL Spark is not configured yet. Click Get VOOL Spark or switch this chat to Local Ollama.'
          : `${providerClient.label || 'OpenRouter'} API key is not configured. Configure it in Settings or switch this chat to Local Ollama.`,
      ), { statusCode: 400 });
    }
    const ownerBefore = this.getActiveLifecycleOwner(chatId);
    const settingsSnapshot = this.buildSubmissionSettingsSnapshot(liveSettings);
    if (chat.queue_paused) this.db.setChatQueuePaused(chatId, false);
    const item = this.db.enqueueQueueItem({
      chatId, text: trimmed, attachmentIds: validAttIds, attachmentNames: validAttNames,
      ownerTurnId: ownerBefore.turn_id, provider: pinnedProvider, selectedModel: pinnedModel,
      toolsEnabled: Boolean(chat.tools_enabled), webEnabled: Boolean(chat.web_enabled),
      settingsSnapshot, autoDispatch: true, clientRequestId, insertAtFront,
      sterileCloudConsult: effSterileConsult, confirmSterileDeictic: Boolean(confirmSterileDeictic),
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
        (t.status === 'waiting_approval' || t.status === 'needs_continuation' || (!this.activeRuns.has(chatId) && t.status === 'streaming')) &&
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
      const agg = aggregateTurnUsageAndRetries(providerCalls);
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
      const activeWorkMs = rsTiming?.prior_active_work_ms ?? sumField('wall_ms', 1) ?? null;
      const waitDelta =
        rsTiming?.paused_at_epoch_ms != null
          ? Math.max(0, Math.round(Date.now() - rsTiming.paused_at_epoch_ms))
          : 0;
      const approvalWaitMs = (rsTiming?.approval_wait_ms || 0) + waitDelta;
      const queueWaitMs = rsTiming?.queue_wait_ms || 0;
      const toolDurs = toolCalls.map((t) => t.duration_ms).filter((v) => typeof v === 'number' && Number.isFinite(v));
      const toolExecMs = toolCalls.length === 0 ? 0 : toolDurs.length > 0 ? toolDurs.reduce((a, b) => a + b, 0) : null;
      const baseMetrics = {
        provider: wt.provider || 'ollama',
        provider_calls: providerCalls.length,
        tool_calls: toolCalls.length,
        tool_calls_ok: toolCalls.filter((t) => t.status === 'ok').length,
        tool_calls_failed: toolCalls.filter((t) => t.status === 'failed').length,
        tool_calls_denied: toolCalls.filter((t) => t.status === 'denied').length,
        retries: agg.transport_retries + agg.semantic_continuations,
        transport_retries: agg.transport_retries,
        tool_continuations: agg.tool_continuations,
        semantic_continuations: agg.semantic_continuations,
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
        provider_call_breakdown: formatProviderCallBreakdown(providerCalls),
      };
      const metricsJson = wt.metrics ? { ...wt.metrics, ...(providerCalls.length > 0 ? baseMetrics : {}) } : baseMetrics;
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
    const uncertainPlanIds = [];
    if (Array.isArray(revoked.in_flight_plans) && revoked.in_flight_plans.length > 0 && this.db.db) {
      const updPlan = this.db.db.prepare(
        `UPDATE operation_plans SET status = 'uncertain', result_json = ? WHERE id = ? AND status = 'executing'`,
      );
      const updTc = this.db.db.prepare(
        `UPDATE tool_calls SET status = 'cancelled', error_code = ? WHERE plan_id = ? AND status IN ('waiting_approval', 'executing', 'pending')`,
      );
      const uncPayload = JSON.stringify({
        ok: false,
        error_code: 'orphaned_executing_plan',
        error: `Orphaned executing plan reconciled to uncertain during cancel (${reason}).`,
      });
      for (const p of revoked.in_flight_plans) {
        const ch = updPlan.run(uncPayload, p.id);
        if (!ch || ch.changes > 0) {
          uncertainPlanIds.push(p.id);
          try { updTc.run(reason, p.id); } catch {}
        }
      }
    }
    const finalized = this.#finalizeWaitingTurnsCancelled(chatId, reason, turnId);
    const didCancel =
      finalized.length > 0 || revoked.revoked_plan_ids.length > 0 || uncertainPlanIds.length > 0 || cancelledWaiters > 0;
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
      in_flight_plan_ids: uncertainPlanIds.length > 0 ? [] : revoked.in_flight_plan_ids,
      committed_plan_ids: [],
      interrupted_plan_ids: uncertainPlanIds,
      uncertain_plan_ids: uncertainPlanIds,
      effect_outcome:
        uncertainPlanIds.length > 0
          ? 'orphaned_marked_uncertain'
          : revoked.revoked_plan_ids.length > 0
            ? 'revoked_before_execution'
            : 'none',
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
      const chat = this.db.getChat(chatId);
      if (
        !turn.disposition?.sterile_cloud_consult &&
        chat?.tools_enabled &&
        this.toolExecutor &&
        typeof this.toolExecutor.continueTruncatedToolTurn === 'function'
      ) {
        return this.toolExecutor.continueTruncatedToolTurn({
          chatId,
          turnId,
          chatRuntime: this,
          onEvent,
        });
      }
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
      const pinnedCloudBaseUrl = resolveEffectiveProviderBaseUrl({
        provider: pinnedProvider,
        config: this.config,
        settings: preSettings,
        localOpenAiBaseUrl: this.localOpenAi?.baseUrl || null,
      });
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
      } else if (
        !process.env.NODE_TEST_CONTEXT &&
        process.platform === 'win32' &&
        os.totalmem() < 11.5 * 1024 ** 3 &&
        isCloudProvider(pinnedProvider) &&
        typeof this.ollama?.unloadOtherLoadedModels === 'function'
      ) {
        await this.ollama.unloadOtherLoadedModels('__cloud_turn__').catch(() => {});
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
      const sanitizeContCloud = shouldScrubCloudHistory(pinnedProvider, settings, this.continuity);
      const contHistoryTurns = isCloudProvider(pinnedProvider) && this.toolExecutor
        ? this.toolExecutor.scrubPriorTurnsForCloud(priorTurns, { sanitizeCloudMemory: sanitizeContCloud, sanitizeCloudSensitiveOnly: !sanitizeContCloud })
        : priorTurns;
      const isSterileCont = Boolean(turn.disposition?.sterile_cloud_consult);
      const isExpCloudCont = isCloudProvider(pinnedProvider) && (settings.provider_prompt_caching || 'auto') !== 'off';
      const contEpochFloorSeq =
        isSterileCont || !isExpCloudCont
          ? 0
          : this.#resolvePersistedEpochFloorSeq(priorTurns, pinnedProvider, ctxInfo.effective_context);
      const systemPrompt = this.#buildToolDisabledSystemPrompt(settings, pinnedProvider, turn.user_text, {
        suppressLocalAutoKyu: Boolean(!isCloudProvider(pinnedProvider) && chat.routing_mode === 'vool_hybrid' && turn.disposition?.kyu_clean),
        skipGlobalRules: isSterileCont,
      });
      const budget = fitConversationToBudget({
        systemPrompt,
        historyTurns: isSterileCont ? [] : contHistoryTurns,
        activeMessages,
        tools: null, // Strictly zero tools -> impossible to replay mutations!
        effectiveContext: ctxInfo.effective_context,
        outputReserve: outBudget.tokens,
        capacityVerified: ctxInfo.capacity_verified,
        ctxSource: ctxInfo.source,
        nativeContextLength: ctxInfo.native_context_length,
        sanitizeCloud: sanitizeContCloud,
        epochFloorTurnSeq: contEpochFloorSeq,
        hysteresisRatio: isExpCloudCont ? 0.72 : 1.0,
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
        beforeAttempt: isCloudProvider(pinnedProvider)
          ? ({ attempt }) => {
              if (attempt > 0 && typeof providerClient.isConfigured === 'function' && !providerClient.isConfigured()) {
                throw Object.assign(new Error(pinnedProvider === 'vool_cloud' ? 'VOOL Spark token was removed before retry.' : `${providerClient.label || 'OpenRouter'} API key was removed before retry.`), { statusCode: 400, errorCode: 'provider_not_configured' });
              }
              const liveNow = this.db.getSettings();
              return { cacheMode: liveNow.provider_prompt_caching || 'auto', systemPrefixSplit: null };
            }
          : null,
        options: {
          num_ctx: ctxInfo.effective_context,
          temperature: settings.temperature,
          num_predict: outBudget.tokens,
          clientResumed: true,
          resumeLane: turn.disposition?.routed_lane || null,
        },
        keepAlive:
          settings.keep_alive !== null && settings.keep_alive !== undefined && settings.keep_alive !== ''
            ? settings.keep_alive
            : pinnedProvider === 'ollama'
              ? resolveDefaultLocalKeepAlive()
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
        turn_id: turn.id, chat_id: chatId, call_index: callIndex, role: 'output_continuation', provider: pinnedProvider,
        requested_model: pinnedModel, reported_model: streamRes.reportedModel || turn.reported_model, model_digest: turn.model_digest,
        num_ctx: ctxInfo.effective_context, ctx_source: ctxInfo.source, tools_offered_count: 0, schema_tokens_est: 0,
        prompt_tokens_est: budget.total_input_tokens_est, prompt_eval_count: streamRes.usage.prompt_eval_count,
        prompt_eval_cached_count: streamRes.usage.prompt_eval_cached_count ?? null, prompt_eval_uncached_count: streamRes.usage.prompt_eval_uncached_count ?? null,
        cache_write_tokens: streamRes.usage.cache_write_tokens ?? null, provider_cost_usd: streamRes.usage.provider_cost_usd ?? null,
        cache_strategy: streamRes.cacheStrategy || null, prefix_hash: contPrefixMetrics.prefix_hash,
        estimated_reusable_prefix_tokens: contPrefixMetrics.estimated_reusable_prefix_tokens, eval_count: streamRes.usage.eval_count,
        load_duration_ns: streamRes.usage.load_duration_ns, prompt_eval_duration_ns: streamRes.usage.prompt_eval_duration_ns,
        eval_duration_ns: streamRes.usage.eval_duration_ns, total_duration_ns: streamRes.usage.total_duration_ns,
        ttft_ms: streamRes.ttftMs, wall_ms: streamRes.wallMs, finish_reason: streamRes.doneReason,
        retry_reason: streamRes.lastRetryReason || null, continuation_reason: 'output_token_limit_continuation',
        transport_retry_count: Number(streamRes.retryCount || 0), usage_anomaly_json: streamRes.usage.usage_anomaly ? JSON.stringify(streamRes.usage.usage_anomaly) : null,
        routed_lane: streamRes.voolTelemetry?.routedLane || null, cache_shield: streamRes.voolTelemetry?.cacheShield || null,
        fuel_mode: streamRes.voolTelemetry?.fuelMode || null, route_reason: streamRes.voolTelemetry?.routeReason || null,
        status: nextStatus, error_message: nextErrMsg,
      });
      const allCalls = this.db.listProviderCallsForTurn(turn.id), agg = aggregateTurnUsageAndRetries(allCalls);
      const prevMetrics = turn.metrics || {}, segMs = Math.round(performance.now() - startedAt);
      const nextQueueWait = (prevMetrics.queue_wait_ms || 0) + (slotLease ? slotLease.queueWaitMs : 0);
      const nextActiveWork = (prevMetrics.active_work_ms || prevMetrics.wall_ms || 0) + segMs;
      const nextMetrics = {
        ...prevMetrics, provider_calls: allCalls.length, retries: agg.transport_retries + agg.semantic_continuations,
        transport_retries: agg.transport_retries, tool_continuations: agg.tool_continuations, semantic_continuations: agg.semantic_continuations,
        active_work_ms: nextActiveWork, wall_ms: nextActiveWork, queue_wait_ms: nextQueueWait,
        end_to_end_wall_ms: nextActiveWork + (prevMetrics.approval_wait_ms || 0) + nextQueueWait,
        prompt_eval_count: agg.prompt_eval_count, prompt_eval_coverage: agg.prompt_eval_coverage,
        prompt_eval_cached_count: agg.prompt_eval_cached_count, prompt_eval_uncached_count: agg.prompt_eval_uncached_count,
        cache_write_tokens: agg.cache_write_tokens, cache_usage_coverage: agg.cache_usage_coverage,
        provider_cost_usd: agg.provider_cost_usd, provider_cost_coverage: agg.provider_cost_coverage,
        usage_anomalies: agg.usage_anomalies, eval_count: agg.eval_count, finish_reason: streamRes.doneReason,
        provider_call_breakdown: formatProviderCallBreakdown(allCalls),
      };
      const contRoutedLane = streamRes.voolTelemetry?.routedLane || turn.disposition?.routed_lane || null;
      const nextDisp = {
        ...(turn.disposition || {}),
        fulfillment: nextStatus,
        reason: nextErrCode || 'ok',
        finish_reason: streamRes.doneReason,
        truncated_output: stillTruncated,
        output_token_cap: outBudget.tokens,
        ...(contRoutedLane ? { routed_lane: contRoutedLane } : {}),
        ...(isExpCloudCont && budget.epoch_floor_seq > 0
          ? { epoch_floor: { seq: budget.epoch_floor_seq, ctx: Number(budget.effective_context || 0) } }
          : {}),
      };
      const saved = this.db.updateTurn(turn.id, {
        assistant_text: combinedText, thinking_text: combinedThinking, status: nextStatus, error_code: nextErrCode,
        error_message: nextErrMsg, truncated: Boolean(turn.truncated || stillTruncated), metrics_json: nextMetrics,
        disposition_json: nextDisp, completed_at: nowIso(),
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
    retryFromTurnId = null,
    sterileCloudConsult = false,
    confirmSterileDeictic = false,
    onEvent = () => {},
  }) {
    const trimmed = String(userText || '').trim();
    let effAttachmentIds = Array.isArray(attachmentIds) ? attachmentIds.map(String) : [];
    if (retryFromTurnId && effAttachmentIds.length === 0) {
      effAttachmentIds = this.db.listAttachmentsForTurn(retryFromTurnId).map((a) => a.id);
    }
    if (!trimmed && effAttachmentIds.length === 0) {
      preacquiredLease?.release('rejected');
      throw Object.assign(new Error('Message cannot be empty.'), { statusCode: 400 });
    }
    const chatAtSubmit = this.db.getChat(chatId);
    if (!chatAtSubmit) {
      preacquiredLease?.release('skipped');
      throw Object.assign(new Error('Chat not found.'), { statusCode: 404 });
    }
    const activeOwner = this.getActiveLifecycleOwner(chatId);
    if (activeOwner.active) {
      preacquiredLease?.release('rejected');
      throw Object.assign(new Error(
        activeOwner.phase === 'waiting_approval' ? 'A pending approval turn owns this chat. Approve, deny, or explicitly cancel it before starting a new turn.'
          : activeOwner.phase === 'executing_effect' ? 'An approved operation is currently executing in this chat. Wait for it to finish or cancel it first.'
          : 'A turn already owns this chat. Queue your message or stop the active turn first.',
      ), { statusCode: 409, errorCode: 'chat_owner_active', activeOwner });
    }
    const initialSettings = this.db.getSettings();
    const prevRetryTurn = retryFromTurnId ? this.db.getTurn(retryFromTurnId) : null;
    const effSterileReq = Boolean(sterileCloudConsult || pinnedSubmission?.sterile_cloud_consult || prevRetryTurn?.disposition?.sterile_cloud_consult);
    const effConfirmDeicticReq = Boolean(confirmSterileDeictic || pinnedSubmission?.confirm_sterile_deictic);
    let pinnedProvider = String(pinnedSubmission?.provider || chatAtSubmit.provider || initialSettings.default_provider || 'ollama').toLowerCase();
    let pinnedModel =
      pinnedSubmission?.selected_model ||
      chatAtSubmit.selected_model ||
      (pinnedProvider === 'vool_cloud' ? 'vool/mind'
        : this.directProviders?.has(pinnedProvider) ? ((initialSettings.default_provider === pinnedProvider && initialSettings.default_model) || this.directProviders.get(pinnedProvider).defaultModel)
        : !isCloudProvider(pinnedProvider) && (!initialSettings.default_provider || initialSettings.default_provider === pinnedProvider)
          ? initialSettings.default_model : null);
    if (chatAtSubmit.routing_mode === 'vool_hybrid' && !pinnedSubmission?.provider) {
      const preAtts = effAttachmentIds.map((id) => this.db.getAttachment(id)).filter((a) => a && a.chat_id === chatId);
      const preAttIdSet = new Set(preAtts.map((a) => a.id));
      const prePriorAtts = this.db.listAttachmentsForChat(chatId).filter((a) => !preAttIdSet.has(a.id) && a.turn_id);
      const gear = this.#getHardwareGear();
      const baseLp = isCloudProvider(pinnedProvider) ? 'ollama' : pinnedProvider;
      const baseLm = (!isCloudProvider(pinnedProvider) && pinnedModel) || gear?.champion?.tag || initialSettings.default_model || null;
      const preH = resolveHybridTurnTarget({
        chat: chatAtSubmit, priorTurns: this.db.listTurns(chatId), allToolCalls: this.db.listToolCallsForChat(chatId),
        userText: trimmed, boundAttachments: preAtts, priorChatAttachments: prePriorAtts, localModelInfo: this.getCachedModelInfoSync(baseLm, baseLp),
        hardwareGear: gear, cloudConfigured: Boolean(this.voolCloud?.isConfigured()), cloudUsable: Boolean(this.voolCloud?.isConfigured()),
        settings: initialSettings, sterileCloudConsult: effSterileReq, confirmSterileDeictic: effConfirmDeicticReq,
      });
      if (preH.needsSterileConfirm) {
        preacquiredLease?.release('rejected');
        throw Object.assign(new Error('This prompt references earlier chat or file context ("this file / above"), which is excluded in a prompt-only VOOL Mind consult. Confirm prompt-only send or run locally.'), { statusCode: 409, errorCode: 'sterile_deictic_confirm_required' });
      }
      pinnedProvider = preH.provider;
      pinnedModel = preH.model;
    }
    if (!pinnedModel) {
      preacquiredLease?.release('rejected');
      throw Object.assign(new Error(
        pinnedProvider === 'openrouter' ? 'No OpenRouter model selected for this chat. Select a model first.'
          : pinnedProvider === 'local_openai' ? 'No Local OpenAI model selected for this chat. Start LM Studio / llama-server first.'
          : 'No model selected for this chat. Select an installed Ollama model first.',
      ), { statusCode: 400 });
    }
    let providerClient = this.getProviderClient(pinnedProvider);
    if (isCloudProvider(pinnedProvider) && !providerClient.isConfigured()) {
      const notCfgMsg =
        pinnedProvider === 'vool_cloud'
          ? 'VOOL Spark is not configured yet. Click Get VOOL Spark or switch this chat to Local Ollama.'
          : `${providerClient.label || 'OpenRouter'} API key is not configured. Configure it in Settings or switch this chat to Local Ollama.`;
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
          error_message: notCfgMsg,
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
          disposition_json: {
            record_integrity: 'intact',
            fulfillment: 'failed',
            reason: 'provider_not_configured',
            ...(effSterileReq ? { sterile_cloud_consult: true } : {}),
          },
          completed_at: nowIso(),
        });
        this.emitGlobalEvent('queue_updated', { chat_id: chatId, queue_items: this.db.listQueueItems(chatId) });
        this.emitGlobalEvent('turn_error', { chat_id: chatId, turn: savedFail, error_code: 'provider_not_configured', message: savedFail.error_message });
        preacquiredLease?.release('failed');
        return savedFail;
      }
      preacquiredLease?.release('rejected');
      const err = new Error(notCfgMsg);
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
      let pinnedCloudBaseUrl = resolveEffectiveProviderBaseUrl({
        provider: pinnedProvider,
        config: this.config,
        settings: initialSettings,
        pinnedBaseUrl:
          pinnedProvider === 'openrouter' ? pinnedSubmission?.settings_snapshot?.openrouter_base_url || null
            : pinnedProvider === 'vool_cloud' ? pinnedSubmission?.settings_snapshot?.vool_cloud_base_url || null
            : pinnedProvider === 'local_openai' ? pinnedSubmission?.settings_snapshot?.local_openai_base_url || null : null,
        localOpenAiBaseUrl: this.localOpenAi?.baseUrl || null,
      });
      let resourceKey = slotLease?.resourceKey || resolveResourceKey({ provider: pinnedProvider, config: this.config, settings: initialSettings, pinnedBaseUrl: pinnedCloudBaseUrl });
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
      const priorTurns = this.db.listTurns(chatId);
      let hybridDecision = null, baseLocalProv = 'ollama', baseLocalModel = null, localModelInfoForHybrid = null;
      if (chat.routing_mode === 'vool_hybrid') {
        const gear = this.#getHardwareGear();
        baseLocalProv = isCloudProvider(chat.provider) ? 'ollama' : String(chat.provider || 'ollama').toLowerCase();
        baseLocalModel = (!isCloudProvider(chat.provider) && chat.selected_model) || gear?.champion?.tag || settings.default_model || null;
        localModelInfoForHybrid = baseLocalModel
          ? (this.getCachedModelInfoSync(baseLocalModel, baseLocalProv) || await this.findModelInfo(baseLocalModel, baseLocalProv, { allowStale: true }))
          : null;
        const dispAtts = effAttachmentIds.map((id) => this.db.getAttachment(id)).filter((a) => a && a.chat_id === chatId);
        const dispAttIdSet = new Set(dispAtts.map((a) => a.id));
        const dispPriorAtts = this.db.listAttachmentsForChat(chatId).filter((a) => !dispAttIdSet.has(a.id) && a.turn_id);
        hybridDecision = resolveHybridTurnTarget({
          chat, priorTurns, allToolCalls: this.db.listToolCallsForChat(chatId),
          userText: trimmed, boundAttachments: dispAtts, priorChatAttachments: dispPriorAtts, localModelInfo: localModelInfoForHybrid,
          hardwareGear: gear, cloudConfigured: Boolean(this.voolCloud?.isConfigured()), cloudUsable: Boolean(this.voolCloud?.isConfigured()),
          settings, sterileCloudConsult: effSterileReq, confirmSterileDeictic: effConfirmDeicticReq,
        });
        if (hybridDecision.needsSterileConfirm) {
          throw Object.assign(new Error('Prompt references earlier chat/file context excluded in prompt-only consult.'), { statusCode: 409, errorCode: 'sterile_deictic_confirm_required' });
        }
        if (hybridDecision.provider !== pinnedProvider || hybridDecision.model !== pinnedModel) {
          pinnedProvider = hybridDecision.provider;
          pinnedModel = hybridDecision.model;
          providerClient = this.getProviderClient(pinnedProvider);
          pinnedCloudBaseUrl = resolveEffectiveProviderBaseUrl({ provider: pinnedProvider, config: this.config, settings, localOpenAiBaseUrl: this.localOpenAi?.baseUrl || null });
          const nextResKey = resolveResourceKey({ provider: pinnedProvider, config: this.config, settings, pinnedBaseUrl: pinnedCloudBaseUrl });
          if (slotLease && nextResKey !== resourceKey) {
            const prevLease = slotLease;
            slotLease = null;
            prevLease.release('retargeted_hybrid');
            try {
              slotLease = await this.scheduler.acquireSlot({
                resourceKey: nextResKey, chatId, queueItemId, kind: 'turn', provider: pinnedProvider,
                model: pinnedModel, sendSeq: pinnedSubmission?.global_seq ?? null, signal: controller.signal,
              });
            } catch (retargetErr) {
              if (retargetErr?.name === 'AbortError' || runState.cancelled) {
                finalSlotStatus = 'cancelled';
                return null;
              }
              throw retargetErr;
            }
            queueWaitMs += slotLease.queueWaitMs;
            resourceKey = nextResKey;
          }
        }
      }
      if (isCloudProvider(pinnedProvider) && !providerClient.isConfigured()) {
        throw Object.assign(new Error(
          pinnedProvider === 'vool_cloud' ? 'VOOL Spark token was removed before dispatch. Configure it or switch to Local Ollama.'
            : `${providerClient.label || 'OpenRouter'} API key was removed before dispatch. Configure it in Settings or switch to Local Ollama.`,
        ), { statusCode: 400 });
      }
      const isSterileConsult = Boolean(hybridDecision?.sterileConsult);
      const toolsEnabled = isSterileConsult
        ? false
        : pinnedSubmission?.tools_enabled !== null && pinnedSubmission?.tools_enabled !== undefined
          ? Boolean(pinnedSubmission.tools_enabled)
          : Boolean(chat.tools_enabled);
      const webEnabled =
        pinnedSubmission?.web_enabled !== null && pinnedSubmission?.web_enabled !== undefined
          ? Boolean(pinnedSubmission.web_enabled)
          : Boolean(chat.web_enabled);
      const effectiveChat = {
        ...chat, provider: pinnedProvider, selected_model: pinnedModel, tools_enabled: toolsEnabled, web_enabled: webEnabled,
      };
      runState.phase = 'streaming';
      turnStartedAt = performance.now();
      let modelInfo = this.getCachedModelInfoSync(pinnedModel, pinnedProvider);
      modelDigest = modelInfo?.digest || null;
      const effectiveUserText = trimmed || 'Please inspect the attached file(s).';
      const shouldDeriveTitle =
        chat.title_source === 'derived' &&
        (priorTurns.length === 0 || (isProvisionalGreetingTitle(chat.title) && effectiveUserText.trim().length > 10 && !isProvisionalGreetingTitle(effectiveUserText)));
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
      if (isSterileConsult || effSterileReq) {
        turn = this.db.updateTurn(turn.id, {
          disposition_json: { ...(turn.disposition || {}), sterile_cloud_consult: true },
        });
      }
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
      const boundAttachments = this.db.bindAttachmentsToTurn(chatId, turn.id, effAttachmentIds);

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
            ...(isSterileConsult || effSterileReq ? { sterile_cloud_consult: true } : {}),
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
        client_request_id: pinnedSubmission?.client_request_id || null,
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
      } else if (
        !process.env.NODE_TEST_CONTEXT &&
        process.platform === 'win32' &&
        os.totalmem() < 11.5 * 1024 ** 3 &&
        isCloudProvider(pinnedProvider) &&
        typeof this.ollama?.unloadOtherLoadedModels === 'function'
      ) {
        await this.ollama.unloadOtherLoadedModels('__cloud_turn__').catch(() => {});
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
            ...(isSterileConsult || effSterileReq ? { sterile_cloud_consult: true } : {}),
          },
          completed_at: nowIso(),
        });
        emit('turn_error', { turn: failed, error_code: attPayload.error_code, message: attPayload.message });
        return failed;
      }

      const boundIdSet = new Set(boundAttachments.map((a) => a.id));
      const allPriorChatAttachments = this.db.listAttachmentsForChat(chatId).filter((a) => !boundIdSet.has(a.id) && a.turn_id && a.turn_id !== turn.id);
      const priorChatAttachments = isSterileConsult ? [] : allPriorChatAttachments;
      const priorAttIndex =
        !isSterileConsult && toolsEnabled && this.toolExecutor && priorChatAttachments.length > 0
          ? buildPriorAttachmentsInventoryNote(priorChatAttachments)
          : '';

      const buildUserMsgForPayload = (ap) => {
        const parts = [];
        if (priorAttIndex) parts.push(priorAttIndex);
        if (ap.textBlocks.length > 0) parts.push(ap.textBlocks.join('\n\n'));
        if (ap.notices.length > 0) parts.push(`[Attachment notices:\n- ${ap.notices.join('\n- ')}]`);
        parts.push(effectiveUserText);
        return { role: 'user', content: parts.join('\n\n'), ...(ap.images.length > 0 ? { images: ap.images } : {}) };
      };
      const activeUserMessage = buildUserMsgForPayload(attPayload);

      const swapLeaseToProvider = async (targetProv, targetMod) => {
        const targetUrl = resolveEffectiveProviderBaseUrl({ provider: targetProv, config: this.config, settings: this.db.getSettings(), localOpenAiBaseUrl: this.localOpenAi?.baseUrl || null });
        const targetKey = resolveResourceKey({ provider: targetProv, config: this.config, settings: this.db.getSettings(), pinnedBaseUrl: targetUrl });
        if (slotLease && targetKey !== resourceKey) {
          const oldLease = slotLease;
          slotLease = null;
          oldLease.release(targetProv === 'vool_cloud' ? 'handed_off_to_cloud' : 'fallback_to_local');
          try {
            slotLease = await this.scheduler.acquireSlot({
              resourceKey: targetKey, chatId, turnId: turn.id, kind: 'turn', provider: targetProv,
              model: targetMod, orderSeq: this.db.nextGlobalSendSeq(), signal: controller.signal,
            });
          } catch (swapErr) {
            if (swapErr?.name === 'AbortError' || runState.cancelled) {
              const abortErr = new Error('Cancelled by user while switching provider slot.');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            throw swapErr;
          }
          queueWaitMs += slotLease.queueWaitMs;
          resourceKey = targetKey;
        }
        return targetUrl;
      };

      // Tool-enabled path: holds resource slot across normal tool continuations, releases when finished or parked!
      if (toolsEnabled && this.toolExecutor) {
        const hybridContext = chat.routing_mode === 'vool_hybrid' && hybridDecision
          ? {
              routingMode: 'vool_hybrid',
              routeReason: hybridDecision.reason,
              suppressLocalAutoKyu: Boolean(hybridDecision.kyuState?.suppressLocalAutoKyu),
              kyuCleanEligible: Boolean(hybridDecision.kyuCleanStamp),
              kyuBlocked: Boolean(hybridDecision.kyuBlocked),
              sterileConsult: false,
              canEscalateRescue: Boolean(!isCloudProvider(pinnedProvider) && !hybridDecision.kyuBlocked && this.voolCloud?.isConfigured()),
              executeCloudRescueHandoff: async (handoff) => {
                const liveNow = this.db.getSettings();
                const liveKyu = evaluateThreadKyuState({
                  chat, priorTurns, allToolCalls: this.db.listToolCallsForChat(chatId),
                  boundAttachments, priorChatAttachments: allPriorChatAttachments,
                  currentUserText: effectiveUserText, settings: liveNow,
                });
                if (liveKyu.blockedForCloud || !this.voolCloud?.isConfigured() || runState.cancelled) return null;
                const cloudUrl = await swapLeaseToProvider('vool_cloud', 'vool/mind');
                pinnedProvider = 'vool_cloud'; pinnedModel = 'vool/mind'; providerClient = this.voolCloud; pinnedCloudBaseUrl = cloudUrl;
                this.db.updateTurn(turn.id, { provider: 'vool_cloud', requested_model: 'vool/mind', reported_model: null });
                const cloudModelInfo = await this.findModelInfo('vool/mind', 'vool_cloud', { allowStale: true });
                emit('assistant_reset', { turn_id: turn.id, hybrid_rescue: true });
                return this.toolExecutor.runToolEnabledTurn({
                  chat: { ...effectiveChat, provider: 'vool_cloud', selected_model: 'vool/mind' },
                  turn: this.db.getTurn(turn.id), priorTurns, pinnedProvider: 'vool_cloud', pinnedModel: 'vool/mind',
                  pinnedCloudBaseUrl: cloudUrl, providerClient: this.voolCloud, modelInfo: cloudModelInfo,
                  settings: liveNow, runState, turnStartedAt, queueWaitMs, onEvent: emit,
                  hybridContext: {
                    routingMode: 'vool_hybrid', routeReason: 'hybrid_tool_rescue',
                    hybridRescuedFrom: handoff.localModel, kyuCleanEligible: true, canEscalateRescue: false,
                  },
                  resumeContext: {
                    activeMessages: handoff.sanitizedActiveMessages,
                    baseInitialUserMessage: handoff.sanitizedActiveMessages[0] || { role: 'user', content: effectiveUserText },
                    pinnedCloudBaseUrl: cloudUrl, step: handoff.step, forwardProgressCount: handoff.forwardProgressCount,
                    totalPromptTokens: handoff.totalPromptTokens, totalEvalTokens: handoff.totalEvalTokens,
                    totalOllamaMs: handoff.totalOllamaMs, firstTtftMs: handoff.firstTtftMs, lastLoadMs: handoff.lastLoadMs,
                    thinkingSegments: handoff.thinkingSegments, timingState: handoff.timingState,
                    failedSignatureCounts: [], failedTargetStreakCounts: [], forceTextOnlyNext: false, dropToolsOnForcedFinal: false,
                    seenWebSignatures: handoff.seenWebSignatures, webResultRegistry: handoff.webResultRegistry,
                    webBudgetState: handoff.webBudgetState, pinnedWebAllowed: handoff.webAllowed,
                    pinnedHasChatAttachments: true, hybridRescue: true, hybridRescuedFrom: handoff.localModel,
                  },
                });
              },
              onPreMutationCloudFailure: pinnedProvider === 'vool_cloud' && baseLocalModel
                ? async (cloudErr) => {
                    const fbModelInfo = localModelInfoForHybrid || await this.findModelInfo(baseLocalModel, baseLocalProv, { allowStale: true });
                    const localAtt = fbModelInfo ? buildAttachmentPayloadForTurn({ attachments: boundAttachments, modelInfo: fbModelInfo, modelName: baseLocalModel, toolsEnabled: true }) : { ok: false };
                    const localEffCtx = fbModelInfo ? resolveEffectiveContext({ modelInfo: fbModelInfo, userCtxOverride: settings.context_cap_override, provider: baseLocalProv }).effective_context : 8192;
                    if (!shouldFallbackCloudToLocal({
                      err: cloudErr, mutationsCount: 0, localReady: Boolean(fbModelInfo),
                      hasUnsupportedLocalModality: !localAtt.ok, estFullTokens: hybridDecision.estFullTokens || 0, localEffectiveCtx: localEffCtx,
                    })) return null;
                    const localUrl = await swapLeaseToProvider(baseLocalProv, baseLocalModel);
                    pinnedProvider = baseLocalProv; pinnedModel = baseLocalModel; providerClient = this.getProviderClient(baseLocalProv); pinnedCloudBaseUrl = localUrl;
                    if (baseLocalProv === 'ollama' && typeof this.ollama?.unloadOtherLoadedModels === 'function') {
                      await this.ollama.unloadOtherLoadedModels(baseLocalModel);
                    }
                    this.db.updateTurn(turn.id, { provider: baseLocalProv, requested_model: baseLocalModel, reported_model: null, model_digest: fbModelInfo?.digest || null });
                    emit('assistant_reset', { turn_id: turn.id, hybrid_fallback_local: true });
                    return this.toolExecutor.runToolEnabledTurn({
                      chat: { ...effectiveChat, provider: baseLocalProv, selected_model: baseLocalModel },
                      turn: this.db.getTurn(turn.id), priorTurns, pinnedProvider: baseLocalProv, pinnedModel: baseLocalModel,
                      pinnedCloudBaseUrl: localUrl, providerClient, modelInfo: fbModelInfo,
                      settings, runState, turnStartedAt, queueWaitMs,
                      initialUserMessage: buildUserMsgForPayload(localAtt), onEvent: emit,
                      hybridContext: {
                        routingMode: 'vool_hybrid', routeReason: 'hybrid_cloud_fallback_local', fallbackFromCloud: true,
                        suppressLocalAutoKyu: Boolean(hybridDecision.kyuState?.suppressLocalAutoKyu),
                        kyuCleanEligible: Boolean(hybridDecision.kyuCleanStamp), canEscalateRescue: false,
                      },
                    });
                  }
                : null,
            }
          : null;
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
          hybridContext,
        });
        finalSlotStatus = resTurn?.status || 'completed';
        return resTurn;
      }

      // Ordinary chat path (tools disabled): strictly single-model, 1 provider call, 0 tool schemas.
      let fallbackFromCloudOrd = false;
      const buildOrdinaryTurnBundle = (prov, modInfo, uMsg) => {
        const cInfo = resolveEffectiveContext({ modelInfo: modInfo, userCtxOverride: settings.context_cap_override, provider: prov });
        const tParam = resolveThinkParam({ thinkMode: settings.think_mode, toolsEnabled: false, userText: effectiveUserText || turn.user_text, modelInfo: modInfo, provider: prov });
        const oBud = resolveOutputBudget({ modelInfo: modInfo, effectiveContext: cInfo.effective_context, maxOutputOverride: settings.max_output_tokens, thinkMode: settings.think_mode, effectiveThink: tParam, provider: prov });
        const sanitizeC = shouldScrubCloudHistory(prov, settings, this.continuity);
        const rawHist = isSterileConsult ? [] : priorTurns;
        const histTurns = isCloudProvider(prov) && this.toolExecutor && rawHist.length > 0
          ? this.toolExecutor.scrubPriorTurnsForCloud(rawHist, { sanitizeCloudMemory: sanitizeC, sanitizeCloudSensitiveOnly: !sanitizeC })
          : rawHist;
        const injectedMemoryEntries = [];
        const sysP = this.#buildToolDisabledSystemPrompt(settings, prov, turn.user_text, {
          suppressLocalAutoKyu: Boolean(!isCloudProvider(prov) && hybridDecision?.kyuState?.suppressLocalAutoKyu),
          skipGlobalRules: isSterileConsult,
          outMemoryEntries: injectedMemoryEntries,
        });
        const isExpCloudOrd = isCloudProvider(prov) && (settings.provider_prompt_caching || 'auto') !== 'off';
        const ordEpochFloor =
          isSterileConsult || !isExpCloudOrd
            ? 0
            : this.#resolvePersistedEpochFloorSeq(priorTurns, prov, cInfo.effective_context);
        const ordActiveMsg =
          isCloudProvider(prov) && typeof uMsg?.content === 'string'
            ? { ...uMsg, content: scrubHostHomePathsForCloud(uMsg.content, { workspaceBase: this.config?.workspaceBase }) }
            : uMsg;
        const bud = fitConversationToBudget({
          systemPrompt: sysP, historyTurns: histTurns, activeMessages: [ordActiveMsg], tools: null,
          effectiveContext: cInfo.effective_context, outputReserve: oBud.tokens,
          capacityVerified: cInfo.capacity_verified, ctxSource: cInfo.source,
          nativeContextLength: cInfo.native_context_length, sanitizeCloud: sanitizeC,
          epochFloorTurnSeq: ordEpochFloor,
          hysteresisRatio: isExpCloudOrd ? 0.72 : 1.0,
        });
        return {
          ctxInfo: cInfo, thinkParam: tParam, outBudget: oBud, outputReserve: oBud.tokens,
          budget: bud, systemPrompt: sysP, injectedMemoryEntries, isExpCloudOrd,
        };
      };
      let ord = buildOrdinaryTurnBundle(pinnedProvider, modelInfo, activeUserMessage);
      let { ctxInfo, thinkParam, outBudget, outputReserve, budget } = ord;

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
        epoch_omitted_turns: budget.epoch_omitted_turns || 0,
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
            ...(isSterileConsult || effSterileReq ? { sterile_cloud_consult: true } : {}),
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
      const runPrimaryStream = async (callIdx, thinkVal, msgs = budget.messages) => {
        let sawThinking = false;
        let sawVisible = false;
        const sr = await providerClient.streamChat({
          chatId: chat.id,
          model: pinnedModel,
          modelInfo,
          messages: msgs,
          tools: null,
          baseUrl: pinnedCloudBaseUrl,
          cacheMode: isCloudProvider(pinnedProvider) ? settings.provider_prompt_caching || 'auto' : 'off',
          systemPrefixSplit: null,
          beforeAttempt: isCloudProvider(pinnedProvider)
            ? ({ attempt }) => {
                if (attempt > 0 && typeof providerClient.isConfigured === 'function' && !providerClient.isConfigured()) {
                  throw Object.assign(new Error(pinnedProvider === 'vool_cloud' ? 'VOOL Spark token was removed before retry.' : `${providerClient.label || 'OpenRouter'} API key was removed before retry.`), { statusCode: 400, errorCode: 'provider_not_configured' });
                }
                const liveNow = this.db.getSettings();
                return { cacheMode: liveNow.provider_prompt_caching || 'auto', systemPrefixSplit: null };
              }
            : null,
          options: { num_ctx: ctxInfo.effective_context, temperature: settings.temperature, num_predict: outputReserve },
          keepAlive:
            settings.keep_alive !== null && settings.keep_alive !== undefined && settings.keep_alive !== ''
              ? settings.keep_alive
              : pinnedProvider === 'ollama' ? resolveDefaultLocalKeepAlive() : null,
          think: thinkVal,
          signal: controller.signal,
          onRetry: ({ attempt, status: httpStatus, waitMs }) => {
            emit('phase_change', { turn_id: turn.id, phase: 'rate_limit_backoff', call_index: callIdx, attempt, status: httpStatus, wait_ms: waitMs });
          },
          onDelta: (delta) => {
            if (delta.type === 'model' && delta.model && !turn.reported_model) { turn.reported_model = delta.model; this.db.updateTurn(turn.id, { reported_model: delta.model }); return; }
            if (runState.cancelled) return;
            if (delta.type === 'thinking') {
              sawThinking = true;
              emit('thinking_delta', { turn_id: turn.id, text: delta.text });
            } else if (delta.type === 'content') {
              let txt = delta.text;
              if (!sawVisible && sawThinking && /^\r?\n/.test(txt)) txt = txt.replace(/^\r?\n/, '');
              if (!txt) return;
              sawVisible = true;
              emit('content_delta', { turn_id: turn.id, text: txt });
            }
          },
        });
        if (sawThinking && typeof sr?.contentText === 'string' && /^\r?\n/.test(sr.contentText)) {
          return { ...sr, contentText: sr.contentText.replace(/^\r?\n/, '') };
        }
        return sr;
      };
      let streamRes;
      try {
        streamRes = await runPrimaryStream(1, thinkParam);
      } catch (cloudOrdErr) {
        const fbInfo = !isSterileConsult && chat.routing_mode === 'vool_hybrid' && pinnedProvider === 'vool_cloud' && baseLocalModel
          ? (localModelInfoForHybrid || await this.findModelInfo(baseLocalModel, baseLocalProv, { allowStale: true }))
          : null;
        const locAtt = fbInfo ? buildAttachmentPayloadForTurn({ attachments: boundAttachments, modelInfo: fbInfo, modelName: baseLocalModel, toolsEnabled: false }) : { ok: false };
        const locEff = fbInfo ? resolveEffectiveContext({ modelInfo: fbInfo, userCtxOverride: settings.context_cap_override, provider: baseLocalProv }).effective_context : 8192;
        if (!fbInfo || !shouldFallbackCloudToLocal({ err: cloudOrdErr, mutationsCount: 0, localReady: true, hasUnsupportedLocalModality: !locAtt.ok, estFullTokens: hybridDecision?.estFullTokens || 0, localEffectiveCtx: locEff })) throw cloudOrdErr;
        const nextOrd = buildOrdinaryTurnBundle(baseLocalProv, fbInfo, buildUserMsgForPayload(locAtt));
        if (!nextOrd.budget.fit) throw cloudOrdErr;
        pinnedCloudBaseUrl = await swapLeaseToProvider(baseLocalProv, baseLocalModel);
        pinnedProvider = baseLocalProv; pinnedModel = baseLocalModel; providerClient = this.getProviderClient(baseLocalProv); modelInfo = fbInfo; modelDigest = fbInfo.digest || null;
        fallbackFromCloudOrd = true;
        this.db.updateTurn(turn.id, { provider: baseLocalProv, requested_model: baseLocalModel, reported_model: null, model_digest: modelDigest });
        ord = nextOrd;
        ({ ctxInfo, thinkParam, outBudget, outputReserve, budget } = ord);
        emit('assistant_reset', { turn_id: turn.id, hybrid_fallback_local: true });
        streamRes = await runPrimaryStream(1, thinkParam, budget.messages);
      }
      if (pinnedProvider === 'ollama') {
        this.ollama?.evaluateSpillAfterTurn?.(pinnedModel, { currentNumCtx: ctxInfo.effective_context, toolsEnabled: false })?.catch?.(() => {});
      }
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
        errorMessage = streamRes.streamErrorMessage || 'Provider stream ended unexpectedly before completion.';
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
        transport_retry_count: Number(c.sr.retryCount || 0), usage_anomaly_json: c.sr.usage.usage_anomaly ? JSON.stringify(c.sr.usage.usage_anomaly) : null,
        routed_lane: c.sr.voolTelemetry?.routedLane || null, cache_shield: c.sr.voolTelemetry?.cacheShield || null,
        fuel_mode: c.sr.voolTelemetry?.fuelMode || null, route_reason: c.sr.voolTelemetry?.routeReason || null,
        status: c.st, error_message: c.idx === callsToRecord.length ? errorMessage : null,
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
        provider: pinnedProvider, provider_calls: recordedCalls.length, tool_calls: 0, tool_calls_ok: 0, tool_calls_failed: 0,
        retries: agg.transport_retries + agg.semantic_continuations, transport_retries: agg.transport_retries,
        tool_continuations: 0, semantic_continuations: agg.semantic_continuations,
        ttft_ms: streamRes.ttftMs, first_segment_ttft_ms: streamRes.ttftMs, wall_ms: wallMs, active_work_ms: wallMs,
        queue_wait_ms: queueWaitMs, approval_wait_ms: 0, end_to_end_wall_ms: wallMs + queueWaitMs, tool_execution_ms: 0,
        provider_total_ms: providerTotalMs, provider_load_ms: providerLoadMs, provider_prompt_eval_ms: providerPromptEvalMs,
        provider_eval_ms: providerEvalMs, ollama_total_ms: providerTotalMs, ollama_load_ms: providerLoadMs,
        orchestration_overhead_ms: providerTotalMs !== null ? Math.max(0, wallMs - providerTotalMs) : null,
        prompt_eval_count: agg.prompt_eval_count, prompt_eval_coverage: agg.prompt_eval_coverage,
        prompt_eval_cached_count: agg.prompt_eval_cached_count, prompt_eval_uncached_count: agg.prompt_eval_uncached_count,
        cache_write_tokens: agg.cache_write_tokens, cache_usage_coverage: agg.cache_usage_coverage,
        provider_cost_usd: agg.provider_cost_usd, provider_cost_coverage: agg.provider_cost_coverage,
        usage_anomalies: agg.usage_anomalies, estimated_reusable_prefix_tokens: primaryPrefixMetrics.estimated_reusable_prefix_tokens,
        cache_strategy: streamRes.cacheStrategy || null, eval_count: agg.eval_count, finish_reason: streamRes.doneReason,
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
          routed_lane: c.sr.voolTelemetry?.routedLane || null, cache_shield: c.sr.voolTelemetry?.cacheShield || null,
          fuel_mode: c.sr.voolTelemetry?.fuelMode || null, route_reason: c.sr.voolTelemetry?.routeReason || null,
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

      const ordInjectedMem = typeof ord?.systemPrompt === 'string' && ord.systemPrompt.includes('Active owner-stated personal preferences:');
      const ordRoutedLane = streamRes.voolTelemetry?.routedLane || null;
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
          ...(ordRoutedLane ? { routed_lane: ordRoutedLane } : {}),
          ...(ord?.isExpCloudOrd && budget.epoch_floor_seq > 0
            ? { epoch_floor: { seq: budget.epoch_floor_seq, ctx: Number(budget.effective_context || 0) } }
            : {}),
          ...(!isCloudProvider(pinnedProvider) && Array.isArray(ord?.injectedMemoryEntries) && ord.injectedMemoryEntries.length > 0
            ? { system_memory_snapshot: ord.injectedMemoryEntries }
            : {}),
          ...(hybridDecision
            ? {
                routing_mode: 'vool_hybrid',
                hybrid_route_reason: fallbackFromCloudOrd ? 'hybrid_cloud_fallback_local' : hybridDecision.reason,
                ...(fallbackFromCloudOrd ? { hybrid_fallback_from_cloud: true } : {}),
                ...(isSterileConsult ? { sterile_cloud_consult: true } : {}),
                ...(hybridDecision.kyuBlocked ? { kyu_blocked: true } : {}),
                ...(hybridDecision.kyuCleanStamp && !ordInjectedMem ? { kyu_clean: true } : {}),
              }
            : {}),
          ...((isSterileConsult || effSterileReq) && !hybridDecision ? { sterile_cloud_consult: true } : {}),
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
            transport_status: status, outcome: 'no_tools_used', total_tool_calls: 0, succeeded_count: 0,
            failed_count: 0, denied_count: 0, cancelled_count: 0, mutations_count: 0, plans_count: 0,
            file_mutations: [], commands: [], memory_changes: [], config_changes: [], reads_and_queries: [],
            failures: [], denials: [], cancelled_calls: [],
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
        this.#pauseChatQueueOnFailedTurn(chatId);
        emit('turn_error', { turn: saved, error_code: errorCode, message: errorMessage });
      } else {
        emit('turn_done', { turn: saved });
      }
      return saved;
    } catch (err) {
      if (err?.name === 'AbortError' || runState.cancelled) {
        finalSlotStatus = 'cancelled';
        if (!turn || !this.db.getChat(chatId)) return null;
        const wallMs = Math.round(performance.now() - turnStartedAt);
        const cancelledTurn = this.db.updateTurn(turn.id, {
          status: 'cancelled',
          error_code: 'cancelled_by_user',
          error_message: 'Generation stopped by user.',
          metrics_json: {
            provider: pinnedProvider, provider_calls: 0, tool_calls: 0, retries: 0,
            wall_ms: wallMs, active_work_ms: wallMs, queue_wait_ms: queueWaitMs, approval_wait_ms: 0, end_to_end_wall_ms: wallMs + queueWaitMs,
          },
          disposition_json: {
            record_integrity: 'intact',
            fulfillment: 'cancelled',
            reason: 'cancelled_by_user',
            ...(effSterileReq || turn?.disposition?.sterile_cloud_consult ? { sterile_cloud_consult: true } : {}),
          },
          completed_at: nowIso(),
        });
        emit('turn_cancelled', { turn: cancelledTurn });
        return cancelledTurn;
      }
      finalSlotStatus = 'failed';
      if (!turn) {
        emit('turn_error', {
          chat_id: chatId,
          error_code: resolvePersistedTurnErrorCode(err),
          message: this.secretStore ? this.secretStore.redactText(err?.message || String(err)) : err?.message || String(err),
        });
        throw err;
      }
      if (!this.db.getChat(chatId)) return null;
      this.#pauseChatQueueOnFailedTurn(chatId);
      const wallMs = Math.round(performance.now() - turnStartedAt);
      const rawErr = err?.message || String(err);
      const errMessage = this.secretStore ? this.secretStore.redactText(rawErr) : rawErr;
      const errCode = resolvePersistedTurnErrorCode(err);
      const existingCalls = this.db.listProviderCallsForTurn?.(turn.id) || [];
      if (existingCalls.length === 0) {
        try {
          this.db.recordProviderCall({
            turn_id: turn.id, chat_id: chatId, call_index: 1, role: 'primary', provider: pinnedProvider, requested_model: pinnedModel,
            reported_model: null, model_digest: modelDigest, num_ctx: null, ctx_source: null, tools_offered_count: 0,
            schema_tokens_est: 0, prompt_tokens_est: 0, ttft_ms: null, wall_ms: wallMs, finish_reason: 'error',
            retry_reason: err?.retryCount ? `rate_limit_429_exhausted_${err.retryCount}` : null,
            transport_retry_count: Number(err?.retryCount || 0), status: 'failed', error_message: errMessage,
          });
        } catch {}
      }
      const failed = this.db.updateTurn(turn.id, {
        status: 'failed', error_code: errCode, error_message: errMessage,
        metrics_json: {
          provider: pinnedProvider, provider_calls: Math.max(1, existingCalls.length), tool_calls: 0, retries: err?.retryCount || 0,
          transport_retries: err?.retryCount || 0, tool_continuations: 0, semantic_continuations: 0,
          wall_ms: wallMs, active_work_ms: wallMs, queue_wait_ms: queueWaitMs, approval_wait_ms: 0,
          end_to_end_wall_ms: wallMs + queueWaitMs,
        },
        disposition_json: {
          record_integrity: 'intact',
          model_identity: 'unavailable',
          fulfillment: 'failed',
          reason: errCode,
          ...(effSterileReq || turn?.disposition?.sterile_cloud_consult ? { sterile_cloud_consult: true } : {}),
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

  #pauseChatQueueOnFailedTurn(chatId) {
    try {
      const q = this.db.listQueueItems?.(chatId) || [];
      if (q.length > 0) {
        this.db.setChatQueuePaused?.(chatId, true);
        this.db.updateChat?.(chatId, { queue_paused: 1 });
        this.emitGlobalEvent('queue_updated', { chat_id: chatId, queue_items: q, queue_paused: true });
      }
    } catch {}
  }

  #resolvePersistedEpochFloorSeq(priorTurns, prov, effectiveContext) {
    if (!isCloudProvider(prov) || !Array.isArray(priorTurns) || priorTurns.length === 0) return 0;
    for (let i = priorTurns.length - 1; i >= 0; i--) {
      const pt = priorTurns[i];
      if (!pt || !isCloudProvider(pt.provider)) break;
      const rawEf = pt.disposition?.epoch_floor;
      const prevEff = Number((typeof rawEf === 'object' ? rawEf?.ctx : 0) || pt.budget?.effective_context || 0);
      if (prevEff > 0 && effectiveContext > prevEff) return 0;
      const ef = Number((typeof rawEf === 'object' ? rawEf?.seq : rawEf) ?? pt.budget?.epoch_floor_seq ?? 0);
      if (Number.isFinite(ef) && ef > 0) return ef;
    }
    return 0;
  }

  #buildToolDisabledSystemPrompt(settings, pinnedProvider, userText = '', { suppressLocalAutoKyu = false, skipGlobalRules = false, outMemoryEntries = null } = {}) {
    const isCloud = isCloudProvider(pinnedProvider);
    const scrubIfCloud = (s) => (isCloud ? scrubHostHomePathsForCloud(s, { workspaceBase: this.config?.workspaceBase }) : s);
    const rawSysCont = skipGlobalRules ? '' : (typeof settings.system_prompt === 'string' ? settings.system_prompt.trim() : '');
    const globalRulesCont = skipGlobalRules
      ? ''
      : formatGlobalRulesBlock(settings, { isCloud });
    if (suppressLocalAutoKyu || skipGlobalRules) {
      return scrubIfCloud([rawSysCont, globalRulesCont].filter(Boolean).join('\n\n'));
    }
    const tier1Entries = this.continuity ? this.continuity.getTier1CorePrefix({ ownerId: this.config.ownerId, provider: pinnedProvider, settings }).entries || [] : [];
    const seenKeys = new Set(tier1Entries.map((e) => e.key));
    const tier2Entries = [];
    if (this.continuity) {
      const relevant = this.continuity.retrieveRelevantForTurn({
        ownerId: this.config.ownerId, userText: String(userText || ''), provider: pinnedProvider, settings, alreadyInPrefixKeys: seenKeys,
      }).entries || [];
      for (const e of relevant) {
        if (!seenKeys.has(e.key)) { seenKeys.add(e.key); tier2Entries.push(e); }
      }
      if (!isCloudProvider(pinnedProvider) && this.continuity.getPolicies(settings).memory_policy !== 'off') {
        let extraChars = 0;
        for (const e of this.continuity.listActiveRich(this.config.ownerId) || []) {
          if (seenKeys.has(e.key) || e.confirmation_state !== 'explicit' || (e.sensitivity !== undefined && e.sensitivity !== 'ordinary')) continue;
          const lineLen = e.key.length + e.value.length + 6;
          if (tier2Entries.length >= 6 || extraChars + lineLen > 480) break;
          seenKeys.add(e.key); tier2Entries.push({ key: e.key, value: e.value }); extraChars += lineLen;
        }
      }
    }
    const allMemEntries = [...tier1Entries, ...tier2Entries];
    if (Array.isArray(outMemoryEntries) && allMemEntries.length > 0) {
      for (const e of allMemEntries) outMemoryEntries.push({ key: e.key, value: e.value });
    }
    const tier1Cont = allMemEntries.length > 0 ? `Active owner-stated personal preferences:\n${allMemEntries.map((e) => `- ${e.key}: ${e.value}`).join('\n')}` : '';
    return scrubIfCloud([rawSysCont, globalRulesCont, tier1Cont].filter(Boolean).join('\n\n'));
  }
}