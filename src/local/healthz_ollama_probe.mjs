/**
 * Per-instance bounded `/healthz` Ollama reachability cache (Issue #64)
 * and boot-time local Ollama auto-wake policy gate (Issue #66).
 */

export function shouldAutoStartOllamaOnBoot(db) {
  try {
    const settings = db?.getSettings?.() || {};
    const defaultProvider = String(settings.default_provider || 'ollama').trim().toLowerCase();
    if (defaultProvider === 'ollama') return true;
    const chats = db?.listChats?.() || [];
    return chats.some((c) => !c?.archived && !c?.archived_at && c?.routing_mode === 'vool_hybrid');
  } catch {
    return false;
  }
}

export function createHealthzOllamaProbe({
  ollama,
  getOllamaUrl,
  ttlMs = 10_000,
  fastBudgetMs = 120,
  fullTimeoutMs = 1_500,
} = {}) {
  const state = {
    url: null,
    reachable: false,
    version: null,
    checkedAt: 0,
    inFlight: null,
    inFlightStartedAt: 0,
    ac: null,
    disposed: false,
  };
  const raceTimers = new Set();

  const currentUrl = () => String(getOllamaUrl?.() || ollama?.baseUrl || '').replace(/\/+$/, '');

  function invalidate() {
    state.checkedAt = 0;
    state.url = null;
    if (state.ac) {
      try { state.ac.abort(); } catch {}
      state.ac = null;
    }
    state.inFlight = null;
    state.inFlightStartedAt = 0;
  }

  function dispose() {
    state.disposed = true;
    for (const tm of raceTimers) clearTimeout(tm);
    raceTimers.clear();
    invalidate();
  }

  function startBackgroundProbe(targetUrl) {
    if (state.inFlight && state.url === targetUrl) return state.inFlight;
    if (state.ac) {
      try { state.ac.abort(); } catch {}
    }
    const ac = new AbortController();
    state.ac = ac;
    state.url = targetUrl;
    state.inFlightStartedAt = Date.now();
    const promise = (async () => {
      try {
        const version = await ollama.getVersion(fullTimeoutMs, { signal: ac.signal });
        if (!state.disposed && !ac.signal.aborted && currentUrl() === targetUrl) {
          state.url = targetUrl;
          state.reachable = true;
          state.version = version || null;
          state.checkedAt = Date.now();
        }
        return { reachable: true, version: version || null };
      } catch {
        if (!state.disposed && !ac.signal.aborted && currentUrl() === targetUrl) {
          state.url = targetUrl;
          state.reachable = false;
          state.version = null;
          state.checkedAt = Date.now();
        }
        return { reachable: false, version: null };
      } finally {
        if (state.inFlight === promise) {
          state.inFlight = null;
          state.inFlightStartedAt = 0;
        }
        if (state.ac === ac) state.ac = null;
      }
    })();
    state.inFlight = promise;
    return promise;
  }

  async function probe({ deep = false } = {}) {
    if (state.disposed) return { reachable: false, version: null };
    const targetUrl = currentUrl();
    if (state.url && state.url !== targetUrl) {
      invalidate();
    }
    if (deep) {
      invalidate();
      return startBackgroundProbe(targetUrl);
    }
    const now = Date.now();
    if (state.checkedAt > 0 && state.url === targetUrl && now - state.checkedAt < ttlMs) {
      return { reachable: state.reachable, version: state.version };
    }
    // If an in-flight probe already exceeded fastBudgetMs, return last known state immediately (0 ms stall)
    if (state.inFlight && state.url === targetUrl && now - state.inFlightStartedAt >= fastBudgetMs) {
      return {
        reachable: state.checkedAt > 0 ? state.reachable : false,
        version: state.checkedAt > 0 ? state.version : null,
      };
    }
    const bg = startBackgroundProbe(targetUrl);
    let timer = null;
    try {
      const budgetRace = new Promise((resolve) => {
        timer = setTimeout(() => {
          if (timer) raceTimers.delete(timer);
          timer = null;
          resolve({
            reachable: state.checkedAt > 0 && state.url === targetUrl ? state.reachable : false,
            version: state.checkedAt > 0 && state.url === targetUrl ? state.version : null,
            timedOutFast: true,
          });
        }, fastBudgetMs);
        timer.unref?.();
        raceTimers.add(timer);
      });
      const res = await Promise.race([bg, budgetRace]);
      return { reachable: Boolean(res.reachable), version: res.version || null };
    } finally {
      if (timer) {
        clearTimeout(timer);
        raceTimers.delete(timer);
      }
    }
  }

  return { probe, invalidate, dispose };
}
