(function initDesktopBoot() {
  const statusEl = document.getElementById('boot-status');
  const detailEl = document.getElementById('boot-detail');
  const errorEl = document.getElementById('boot-error');

  function setStatus(msg) {
    if (statusEl) statusEl.textContent = msg;
  }

  function setDetail(msg) {
    if (detailEl) detailEl.textContent = msg;
  }

  function showError(msg) {
    setStatus('Unable to start VOOL Goblin runtime');
    if (errorEl) {
      errorEl.textContent = String(msg || 'Unknown startup error');
      errorEl.classList.remove('hidden');
    }
  }

  async function pollRuntime() {
    const invoke = window.__TAURI__?.core?.invoke;
    if (typeof invoke !== 'function') {
      setTimeout(pollRuntime, 80);
      return;
    }
    try {
      const info = await invoke('get_desktop_runtime_info');
      if (info?.error) {
        showError(info.error);
        return;
      }
      if (info?.ready && typeof info.url === 'string' && info.url.startsWith('http://127.0.0.1:')) {
        setStatus('Opening workspace…');
        setDetail(info.url);
        window.location.replace(info.url);
        return;
      }
      if (info?.port) {
        setDetail(`Waiting for local server on 127.0.0.1:${info.port}…`);
      }
    } catch (err) {
      showError(err?.message || String(err));
      return;
    }
    setTimeout(pollRuntime, 80);
  }

  pollRuntime();
})();
