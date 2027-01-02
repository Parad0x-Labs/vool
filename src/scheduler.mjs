import { nowIso } from './db.mjs';
import { isDirectCloudProvider, resolveDirectProviderBaseUrl } from './cloud/direct_provider_registry.mjs';
/**
 * Deterministic Global Resource Scheduler for VOOL 1.0 GOBLIN (FOUNDATION-013).
 *
 * Single deterministic control point for cross-chat concurrency & fair FIFO dispatch:
 * - Zero LLM inference, zero background planners, zero automatic provider fallback.
 * - Local inference pool (`local:<ollamaUrl>`): default concurrency cap = 1 across ALL
 *   local chats and models sharing the same Ollama instance.
 * - Cloud inference pool (`cloud:<provider>:<baseUrl>`): configurable bounded cap
 *   (default = 2) per provider/account, independent of local pool.
 * - At most ONE runnable turn per chat (same-chat submissions remain strict FIFO).
 * - Eligible runnable tasks (new turns + approved/denied/continued resumptions) are
 *   dispatched in ascending `order_seq` order per resource pool:
 *     * New submissions: `order_seq = send_seq` (persisted monotonic global sequence).
 *     * Resumed approval/continuation turns: `order_seq = ready_seq` (fresh monotonic
 *       sequence at decision/resume time) — never preempts an in-flight call and never
 *       starves chats that were already ready before the human decision.
 *     * Ineligible same-chat follow-ups (behind an active or parked owner turn) are
 *       skipped so they never head-of-line block unrelated chats.
 * - Keeps a runnable turn together across normal tool continuations (KV-cache locality);
 *   releases the slot immediately on completion, failure, cancellation, or human pause.
 */
export function normalizeResourceUrl(rawUrl, fallback = '') {
  const s = String(rawUrl || fallback || '').trim().replace(/\/+$/, '');
  return s.toLowerCase();
}
export function resolveEffectiveCloudBaseUrl({ config = {}, settings = {}, pinnedBaseUrl = null } = {}) {
  const raw =
    (config.openRouterBaseUrlOverride
      ? config.openRouterBaseUrl
      : pinnedBaseUrl || settings.openrouter_base_url || config.openRouterBaseUrl) ||
    'https://openrouter.ai/api/v1';
  return String(raw).trim().replace(/\/+$/, '');
}
export function resolveEffectiveVoolCloudBaseUrl({ config = {}, settings = {}, pinnedBaseUrl = null } = {}) {
  const raw =
    (config.voolCloudBaseUrlOverride
      ? config.voolCloudBaseUrl
      : pinnedBaseUrl || settings.vool_cloud_base_url || config.voolCloudBaseUrl) ||
    'https://cloud.vool.dev/v1';
  return String(raw).trim().replace(/\/+$/, '');
}
export function resolveEffectiveLocalOpenAiBaseUrl({ config = {}, settings = {}, pinnedBaseUrl = null } = {}) {
  const raw =
    (config.localOpenAiBaseUrlOverride
      ? config.localOpenAiBaseUrl
      : pinnedBaseUrl || settings.local_openai_base_url || config.localOpenAiBaseUrl) ||
    'http://127.0.0.1:1234/v1';
  return String(raw).trim().replace(/\/+$/, '');
}
export function resolveEffectiveProviderBaseUrl({
  provider = 'ollama',
  config = {},
  settings = {},
  pinnedBaseUrl = null,
  localOpenAiBaseUrl = null,
} = {}) {
  const p = String(provider || 'ollama').toLowerCase();
  if (p === 'openrouter') return resolveEffectiveCloudBaseUrl({ config, settings, pinnedBaseUrl });
  if (p === 'vool_cloud') return resolveEffectiveVoolCloudBaseUrl({ config, settings, pinnedBaseUrl });
  if (isDirectCloudProvider(p)) return resolveDirectProviderBaseUrl(p, { env: config?.env, overrides: config, pinnedBaseUrl });
  if (p === 'local_openai') {
    return resolveEffectiveLocalOpenAiBaseUrl({ config, settings, pinnedBaseUrl: pinnedBaseUrl || localOpenAiBaseUrl });
  }
  return null;
}
export function resolveResourceKey({ provider = 'ollama', config = {}, settings = {}, pinnedBaseUrl = null } = {}) {
  const p = String(provider || 'ollama').toLowerCase();
  if (p === 'ollama') {
    const base = normalizeResourceUrl(config.ollamaUrl || 'http://127.0.0.1:11434');
    return `local:${base}`;
  }
  if (p === 'local_openai') {
    const base = normalizeResourceUrl(resolveEffectiveLocalOpenAiBaseUrl({ config, settings, pinnedBaseUrl }));
    return `local:openai:${base}`;
  }
  if (p === 'vool_cloud') {
    const base = normalizeResourceUrl(resolveEffectiveVoolCloudBaseUrl({ config, settings, pinnedBaseUrl }));
    return `cloud:vool_cloud:${base}`;
  }
  if (isDirectCloudProvider(p)) {
    const base = normalizeResourceUrl(resolveDirectProviderBaseUrl(p, { env: config?.env, overrides: config, pinnedBaseUrl }));
    return `cloud:${p}:${base}`;
  }
  const base = normalizeResourceUrl(resolveEffectiveCloudBaseUrl({ config, settings, pinnedBaseUrl }));
  return `cloud:${p}:${base}`;
}
export function isLocalResourceKey(resourceKey) {
  return String(resourceKey || '').startsWith('local:');
}
export class ResourceScheduler {
  constructor({ db, config, localMaxConcurrency = null, cloudMaxConcurrency = null, onStateChange = () => {} }) {
    this.db = db;
    this.config = config;
    this.overrideLocalCap = localMaxConcurrency;
    this.overrideCloudCap = cloudMaxConcurrency;
    this.onStateChange = onStateChange;
    this.pools = new Map();
    this.waiters = [];
    this.dispatchLedger = [];
    this.dispatchCounter = 0;
    this.slotCounter = 0;
    this.dispatchQueuedItemHandler = null;
    this.isChatOwnerEligibleHandler = null;
    this._pumping = false;
    this._pumpQueued = false;
  }
  getResourceLimit(resourceKey) {
    const settings = this.db.getSettings();
    if (isLocalResourceKey(resourceKey)) {
      const raw = this.overrideLocalCap ?? settings.local_max_concurrency ?? 1;
      const n = Math.floor(Number(raw));
      return Number.isFinite(n) && n >= 1 ? Math.min(4, n) : 1;
    }
    const raw = this.overrideCloudCap ?? settings.cloud_max_concurrency ?? 2;
    const n = Math.floor(Number(raw));
    return Number.isFinite(n) && n >= 1 ? Math.min(8, n) : 2;
  }
  #ensurePool(resourceKey) {
    let pool = this.pools.get(resourceKey);
    if (!pool) {
      pool = {
        resourceKey,
        kind: isLocalResourceKey(resourceKey) ? 'local' : 'cloud',
        active: new Map(),
        peakConcurrency: 0,
      };
      this.pools.set(resourceKey, pool);
    }
    return pool;
  }
  #recordLedgerEntry(entry) {
    this.dispatchLedger.push(entry);
    if (this.dispatchLedger.length > 500) {
      this.dispatchLedger.splice(0, this.dispatchLedger.length - 500);
    }
    return entry;
  }
  setHandlers({ dispatchQueuedItem, isChatOwnerEligible }) {
    this.dispatchQueuedItemHandler = dispatchQueuedItem || null;
    this.isChatOwnerEligibleHandler = isChatOwnerEligible || null;
  }
  /**
   * Acquires a concurrency slot for `resourceKey`.
   * Resolves with `{ slotId, resourceKey, queueWaitMs, dispatchSeq, release }` when granted,
   * or rejects with an AbortError if `signal` aborts while queued.
   */
  acquireSlot({
    resourceKey,
    chatId,
    turnId = null,
    queueItemId = null,
    kind = 'turn',
    provider = 'ollama',
    model = null,
    sendSeq = null,
    orderSeq = null,
    enqueuedMonoMs = null,
    signal = null,
    onQueued = null,
  }) {
    const effectiveOrderSeq =
      orderSeq !== null && orderSeq !== undefined
        ? Number(orderSeq)
        : sendSeq !== null && sendSeq !== undefined
          ? Number(sendSeq)
          : this.db.nextGlobalSendSeq();
    const waitStartMono = enqueuedMonoMs !== null && enqueuedMonoMs !== undefined ? enqueuedMonoMs : performance.now();
    const queuedAtIso = nowIso();
    if (signal?.aborted) {
      const err = new Error('Cancelled while waiting for scheduler slot.');
      err.name = 'AbortError';
      err.errorCode = 'cancelled_by_user';
      return Promise.reject(err);
    }
    const pool = this.#ensurePool(resourceKey);
    const limit = this.getResourceLimit(resourceKey);
    const hasEarlierCandidate = this.#getEligibleCandidates(resourceKey).some(
      (c) => c.orderSeq < effectiveOrderSeq,
    );
    if (pool.active.size < limit && !hasEarlierCandidate) {
      const lease = this.#grantSlot(pool, {
        chatId,
        turnId,
        queueItemId,
        kind,
        provider,
        model,
        sendSeq: sendSeq ?? effectiveOrderSeq,
        orderSeq: effectiveOrderSeq,
        queuedAtIso,
        queueWaitMs: Math.max(0, Math.round(performance.now() - waitStartMono)),
      });
      this.onStateChange({ reason: 'slot_acquired', resource_key: resourceKey, chat_id: chatId, turn_id: turnId });
      return Promise.resolve(lease);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        id: `wait_${++this.slotCounter}`,
        resourceKey,
        chatId,
        turnId,
        queueItemId,
        kind,
        provider,
        model,
        sendSeq: sendSeq ?? effectiveOrderSeq,
        orderSeq: effectiveOrderSeq,
        waitStartMono,
        queuedAtIso,
        signal,
        cancelled: false,
        granted: false,
        resolve,
        reject,
        onAbort: null,
      };
      if (signal) {
        waiter.onAbort = () => {
          if (waiter.granted || waiter.cancelled) return;
          waiter.cancelled = true;
          this.waiters = this.waiters.filter((w) => w !== waiter);
          const err = new Error('Cancelled while waiting in scheduler queue.');
          err.name = 'AbortError';
          err.errorCode = 'cancelled_by_user';
          this.onStateChange({ reason: 'waiter_cancelled', resource_key: resourceKey, chat_id: chatId, turn_id: turnId });
          this.pump(resourceKey);
          reject(err);
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
      this.waiters.sort((a, b) => a.orderSeq - b.orderSeq);
      const pos = this.getWaitingPositionForChat(chatId, resourceKey);
      try {
        onQueued?.({ resourceKey, position: pos, orderSeq: effectiveOrderSeq });
      } catch {
      }
      this.onStateChange({ reason: 'waiter_queued', resource_key: resourceKey, chat_id: chatId, turn_id: turnId, position: pos });
      queueMicrotask(() => this.pump(resourceKey));
    });
  }
  #grantSlot(pool, meta) {
    const slotId = `slot_${++this.slotCounter}`;
    const dispatchSeq = ++this.dispatchCounter;
    const dispatchedAtIso = nowIso();
    const lease = {
      slotId,
      dispatchSeq,
      resourceKey: pool.resourceKey,
      chatId: meta.chatId,
      turnId: meta.turnId,
      queueItemId: meta.queueItemId,
      kind: meta.kind,
      provider: meta.provider,
      model: meta.model,
      sendSeq: meta.sendSeq,
      orderSeq: meta.orderSeq,
      queuedAt: meta.queuedAtIso,
      dispatchedAt: dispatchedAtIso,
      queueWaitMs: meta.queueWaitMs,
      released: false,
      ledgerEntry: null,
      updateTurnId: (tid) => {
        lease.turnId = tid;
        if (lease.ledgerEntry) lease.ledgerEntry.turn_id = tid;
      },
      release: (status = 'completed') => {
        this.releaseSlot(lease, status);
      },
    };
    pool.active.set(slotId, lease);
    if (pool.active.size > pool.peakConcurrency) {
      pool.peakConcurrency = pool.active.size;
    }
    lease.ledgerEntry = this.#recordLedgerEntry({
      dispatch_seq: dispatchSeq,
      send_seq: meta.sendSeq,
      order_seq: meta.orderSeq,
      kind: meta.kind,
      chat_id: meta.chatId,
      turn_id: meta.turnId,
      queue_item_id: meta.queueItemId,
      resource_key: pool.resourceKey,
      provider: meta.provider,
      model: meta.model,
      queued_at: meta.queuedAtIso,
      dispatched_at: dispatchedAtIso,
      finished_at: null,
      queue_wait_ms: meta.queueWaitMs,
      active_in_pool_at_dispatch: pool.active.size,
      peak_in_pool_so_far: pool.peakConcurrency,
      status: 'running',
    });
    return lease;
  }
  releaseSlot(lease, status = 'completed') {
    if (!lease || lease.released) return;
    lease.released = true;
    const pool = this.pools.get(lease.resourceKey);
    if (pool) {
      pool.active.delete(lease.slotId);
    }
    if (lease.ledgerEntry) {
      lease.ledgerEntry.finished_at = nowIso();
      lease.ledgerEntry.status = status;
    }
    this.onStateChange({
      reason: 'slot_released',
      resource_key: lease.resourceKey,
      chat_id: lease.chatId,
      turn_id: lease.turnId,
      status,
    });
    this.pump(lease.resourceKey);
  }
  /**
   * Cancels any in-memory slot waiters belonging to `chatId` (e.g., on chat stop or chat deletion).
   */
  cancelWaitersForChat(chatId, reason = 'cancelled_by_user') {
    const affectedPools = new Set();
    let cancelledCount = 0;
    const remaining = [];
    for (const w of this.waiters) {
      if (w.chatId === chatId && !w.granted && !w.cancelled) {
        w.cancelled = true;
        if (w.signal && w.onAbort) {
          try {
            w.signal.removeEventListener('abort', w.onAbort);
          } catch {
          }
        }
        affectedPools.add(w.resourceKey);
        cancelledCount += 1;
        const err = new Error(`Cancelled while waiting in scheduler queue (${reason}).`);
        err.name = 'AbortError';
        err.errorCode = reason;
        try {
          w.reject(err);
        } catch {
        }
      } else if (!w.cancelled && !w.granted) {
        remaining.push(w);
      }
    }
    this.waiters = remaining;
    if (cancelledCount > 0) {
      this.onStateChange({ reason: 'chat_waiters_cancelled', chat_id: chatId, cancelled_count: cancelledCount });
      for (const rk of affectedPools) this.pump(rk);
    }
    return cancelledCount;
  }
  hasActiveOrWaitingForChat(chatId) {
    for (const pool of this.pools.values()) {
      for (const lease of pool.active.values()) {
        if (lease.chatId === chatId && !lease.released) return true;
      }
    }
    return this.waiters.some((w) => !w.cancelled && !w.granted && w.chatId === chatId);
  }
  getActiveLeaseForChat(chatId) {
    for (const pool of this.pools.values()) {
      for (const lease of pool.active.values()) {
        if (lease.chatId === chatId && !lease.released) return lease;
      }
    }
    return null;
  }
  getWaiterForChat(chatId) {
    return this.waiters.find((w) => !w.cancelled && !w.granted && w.chatId === chatId) || null;
  }
  /**
   * Computes a unified ordered waiting list for a resourceKey (combining in-memory waiters
   * AND eligible head-of-chat persisted auto_dispatch queue items) so UI badges and
   * deterministic dispatch always agree 100%.
   */
  #getEligibleCandidates(filterResourceKey = null) {
    const settings = this.db.getSettings();
    const candidates = [];
    for (const w of this.waiters) {
      if (w.cancelled || w.granted) continue;
      if (filterResourceKey && w.resourceKey !== filterResourceKey) continue;
      candidates.push({
        source: 'waiter',
        resourceKey: w.resourceKey,
        orderSeq: w.orderSeq,
        sendSeq: w.sendSeq,
        chatId: w.chatId,
        turnId: w.turnId,
        queueItemId: w.queueItemId,
        kind: w.kind,
        waiter: w,
      });
    }
    if (this.dispatchQueuedItemHandler) {
      const headItems = this.db.listHeadAutoDispatchQueueItems();
      for (const item of headItems) {
        if (item.chat_queue_paused) continue;
        if (this.hasActiveOrWaitingForChat(item.chat_id)) continue;
        if (this.isChatOwnerEligibleHandler && !this.isChatOwnerEligibleHandler(item.chat_id)) continue;
        const provider = item.provider || item.chat_provider || settings.default_provider || 'ollama';
        const pinnedBaseUrl = resolveEffectiveProviderBaseUrl({
          provider,
          config: this.config,
          settings: item.settings_snapshot || settings,
        });
        const resourceKey = resolveResourceKey({ provider, config: this.config, settings, pinnedBaseUrl });
        if (filterResourceKey && resourceKey !== filterResourceKey) continue;
        candidates.push({
          source: 'persisted_queue',
          resourceKey,
          orderSeq: Number(item.global_seq || item.position || 0),
          sendSeq: Number(item.global_seq || item.position || 0),
          chatId: item.chat_id,
          turnId: null,
          queueItemId: item.id,
          kind: 'turn',
          item,
          provider,
        });
      }
    }
    candidates.sort((a, b) => {
      if (a.orderSeq !== b.orderSeq) return a.orderSeq - b.orderSeq;
      return String(a.chatId).localeCompare(String(b.chatId));
    });
    return candidates;
  }
  getWaitingPositionForChat(chatId, filterResourceKey = null) {
    const cands = this.#getEligibleCandidates(filterResourceKey);
    const byPool = new Map();
    for (const c of cands) {
      const idx = (byPool.get(c.resourceKey) || 0) + 1;
      byPool.set(c.resourceKey, idx);
      if (c.chatId === chatId) {
        return { position: idx, resource_key: c.resourceKey, order_seq: c.orderSeq };
      }
    }
    return null;
  }
  /**
   * Pumps eligible tasks into available resource pool slots deterministically.
   * Safe to call re-entrantly; coalesces nested triggers synchronously.
   */
  pump(targetResourceKey = null) {
    if (this._pumping) {
      this._pumpQueued = true;
      return;
    }
    this._pumping = true;
    try {
      let progress = true;
      while (progress) {
        progress = false;
        const candidates = this.#getEligibleCandidates(targetResourceKey);
        for (const cand of candidates) {
          const pool = this.#ensurePool(cand.resourceKey);
          const limit = this.getResourceLimit(cand.resourceKey);
          if (pool.active.size >= limit) continue;
          if (cand.source === 'waiter') {
            const w = cand.waiter;
            if (w.cancelled || w.granted) continue;
            if (w.signal?.aborted) {
              w.onAbort?.();
              continue;
            }
            w.granted = true;
            this.waiters = this.waiters.filter((x) => x !== w);
            if (w.signal && w.onAbort) {
              try {
                w.signal.removeEventListener('abort', w.onAbort);
              } catch {
              }
            }
            const lease = this.#grantSlot(pool, {
              chatId: w.chatId,
              turnId: w.turnId,
              queueItemId: w.queueItemId,
              kind: w.kind,
              provider: w.provider,
              model: w.model,
              sendSeq: w.sendSeq,
              orderSeq: w.orderSeq,
              queuedAtIso: w.queuedAtIso,
              queueWaitMs: Math.max(0, Math.round(performance.now() - w.waitStartMono)),
            });
            this.onStateChange({
              reason: 'waiter_dispatched',
              resource_key: cand.resourceKey,
              chat_id: w.chatId,
              turn_id: w.turnId,
            });
            w.resolve(lease);
            progress = true;
            break;
          }
          if (cand.source === 'persisted_queue' && this.dispatchQueuedItemHandler) {
            const item = cand.item;
            if (this.hasActiveOrWaitingForChat(item.chat_id)) continue;
            if (this.isChatOwnerEligibleHandler && !this.isChatOwnerEligibleHandler(item.chat_id)) continue;
            const enqueuedMs = item.created_at ? Date.parse(item.created_at) : NaN;
            const queueWaitMs = Number.isFinite(enqueuedMs) ? Math.max(0, Math.round(Date.now() - enqueuedMs)) : 0;
            const lease = this.#grantSlot(pool, {
              chatId: item.chat_id,
              turnId: null,
              queueItemId: item.id,
              kind: 'turn',
              provider: cand.provider,
              model: item.selected_model || item.chat_selected_model || null,
              sendSeq: cand.sendSeq,
              orderSeq: cand.orderSeq,
              queuedAtIso: item.created_at || nowIso(),
              queueWaitMs,
            });
            try {
              const launched = this.dispatchQueuedItemHandler(item, lease);
              if (launched === false) {
                this.releaseSlot(lease, 'skipped');
                continue;
              }
            } catch {
              this.releaseSlot(lease, 'failed');
              continue;
            }
            this.onStateChange({
              reason: 'queued_item_dispatched',
              resource_key: cand.resourceKey,
              chat_id: item.chat_id,
              queue_item_id: item.id,
            });
            progress = true;
            break;
          }
        }
      }
    } finally {
      this._pumping = false;
      if (this._pumpQueued) {
        this._pumpQueued = false;
        queueMicrotask(() => this.pump(null));
      }
    }
  }
  cancelAll(reason = 'server_shutdown') {
    const allWaiters = this.waiters.slice();
    this.waiters = [];
    for (const w of allWaiters) {
      if (w.granted || w.cancelled) continue;
      w.cancelled = true;
      if (w.signal && w.onAbort) {
        try {
          w.signal.removeEventListener('abort', w.onAbort);
        } catch {
        }
      }
      const err = new Error(`Scheduler shutting down (${reason}).`);
      err.name = 'AbortError';
      err.errorCode = reason;
      try {
        w.reject(err);
      } catch {
      }
    }
  }
  getSnapshot() {
    const settings = this.db.getSettings();
    const localKey = resolveResourceKey({ provider: 'ollama', config: this.config, settings });
    const cloudKey = resolveResourceKey({ provider: 'openrouter', config: this.config, settings });
    this.#ensurePool(localKey);
    this.#ensurePool(cloudKey);
    const eligibleCands = this.#getEligibleCandidates(null);
    const waitingByPool = new Map();
    for (const c of eligibleCands) {
      if (!waitingByPool.has(c.resourceKey)) waitingByPool.set(c.resourceKey, []);
      waitingByPool.get(c.resourceKey).push({
        position: waitingByPool.get(c.resourceKey).length + 1,
        source: c.source,
        chat_id: c.chatId,
        turn_id: c.turnId,
        queue_item_id: c.queueItemId,
        kind: c.kind,
        order_seq: c.orderSeq,
        send_seq: c.sendSeq,
      });
    }
    const pools = {};
    for (const [rk, pool] of this.pools.entries()) {
      const waitingList = waitingByPool.get(rk) || [];
      pools[rk] = {
        resource_key: rk,
        kind: pool.kind,
        limit: this.getResourceLimit(rk),
        active_count: pool.active.size,
        peak_concurrency: pool.peakConcurrency,
        queued_count: waitingList.length,
        active: Array.from(pool.active.values()).map((l) => ({
          slot_id: l.slotId,
          dispatch_seq: l.dispatchSeq,
          chat_id: l.chatId,
          turn_id: l.turnId,
          queue_item_id: l.queueItemId,
          kind: l.kind,
          provider: l.provider,
          model: l.model,
          order_seq: l.orderSeq,
          queue_wait_ms: l.queueWaitMs,
          dispatched_at: l.dispatchedAt,
        })),
        waiting: waitingList,
      };
    }
    return {
      policy: {
        local_max_concurrency: this.getResourceLimit(localKey),
        cloud_max_concurrency: this.getResourceLimit(cloudKey),
        order_rule: 'global_fifo_by_send_seq_for_new_turns_and_ready_seq_for_resumed_continuations',
        preemption: false,
        cross_provider_fallback: false,
      },
      pools,
      dispatch_ledger: this.dispatchLedger.slice(-200),
    };
  }
}