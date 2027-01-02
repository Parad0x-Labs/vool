/**
 * VOOL Goblin — Persistent Update Notifier, Semver Cache Guard & Resilient Background Schedule
 *
 * Strictly CSP-clean (`document.createElement` / `makeEl` DOM construction only, zero raw markup injection or inline styles).
 * Prevents 24-hour update-pill restart amnesia by persisting verified `updateInfo` in `localStorage`
 * (`vool_goblin_cached_update_info`), restoring on boot via strict semver comparison (`latest > current`),
 * auto-clearing once `current >= latest`, running a `4s` post-paint check + `60s` offline retry + `6h` live
 * interval, and calmly surfacing updates in `#update-pill`, the top-left version badge, the Notification Bell,
 * and a once-per-version dismissible toast (`vool_goblin_seen_update_toast_ver`).
 */

export const STORAGE_LAST_UPDATE_CHECK_KEY = 'vool_goblin_last_update_check_ms';
export const STORAGE_CACHED_UPDATE_INFO_KEY = 'vool_goblin_cached_update_info';
export const STORAGE_SEEN_UPDATE_TOAST_VER_KEY = 'vool_goblin_seen_update_toast_ver';
export const STORAGE_DISMISSED_UPDATE_NOTIF_VER_KEY = 'vool_goblin_dismissed_update_notif_ver';

export const UPDATE_CHECK_INTERVAL_MS = 24 * 3600 * 1000;
export const UPDATE_BOOT_DELAY_MS = 4_000;
export const UPDATE_OFFLINE_RETRY_MS = 60_000;
export const UPDATE_LIVE_INTERVAL_MS = 6 * 3600 * 1000;

export function parseSemverPartsUi(rawVersion) {
  const s = String(rawVersion || '').trim().replace(/^v/i, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ? m[4].split('.') : [] };
}

export function compareUpdateSemverUi(verA, verB) {
  const a = parseSemverPartsUi(verA), b = parseSemverPartsUi(verB);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const pa = a.prerelease[i], pb = b.prerelease[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa) ? Number(pa) : NaN, nb = /^\d+$/.test(pb) ? Number(pb) : NaN;
    if (Number.isFinite(na) && Number.isFinite(nb)) return na > nb ? 1 : -1;
    if (Number.isFinite(na)) return -1;
    if (Number.isFinite(nb)) return 1;
    return pa > pb ? 1 : -1;
  }
  return 0;
}

function readStorageItem(storage, key) { try { return storage?.getItem?.(key) ?? null; } catch { return null; } }
function writeStorageItem(storage, key, val) { try { storage?.setItem?.(key, String(val)); } catch {} }
function removeStorageItem(storage, key) { try { storage?.removeItem?.(key); } catch {} }

export function persistVerifiedUpdateInfo({ storage = globalThis.localStorage, updateInfo }) {
  if (!updateInfo || typeof updateInfo !== 'object' || !updateInfo.update_available || updateInfo.verified_manifest === false || !parseSemverPartsUi(updateInfo.latest_version)) {
    return false;
  }
  writeStorageItem(storage, STORAGE_CACHED_UPDATE_INFO_KEY, JSON.stringify(updateInfo));
  return true;
}

export function clearCachedUpdateInfo({ storage = globalThis.localStorage } = {}) {
  removeStorageItem(storage, STORAGE_CACHED_UPDATE_INFO_KEY);
}

export function restoreCachedUpdateInfo({ storage = globalThis.localStorage, currentVersion = null } = {}) {
  const raw = readStorageItem(storage, STORAGE_CACHED_UPDATE_INFO_KEY);
  if (!raw) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { removeStorageItem(storage, STORAGE_CACHED_UPDATE_INFO_KEY); return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.update_available || parsed.verified_manifest === false || !parseSemverPartsUi(parsed.latest_version)) {
    removeStorageItem(storage, STORAGE_CACHED_UPDATE_INFO_KEY);
    return null;
  }
  if (currentVersion && parseSemverPartsUi(currentVersion)) {
    if (compareUpdateSemverUi(parsed.latest_version, currentVersion) <= 0) {
      removeStorageItem(storage, STORAGE_CACHED_UPDATE_INFO_KEY);
      return null;
    }
    return { ...parsed, current_version: String(currentVersion).trim().replace(/^v/i, '') };
  }
  return parsed;
}

export function createUpdateNotifierController({
  state, els, makeEl, t, api,
  fetchImpl = (...args) => globalThis.fetch(...args),
  storage = globalThis.localStorage,
  doc = globalThis.document,
  isEmbed = false,
  dmgMountLabel = 'Open Verified Installer (.dmg)',
  revealDownloadedUpdate,
  syncDockAndBellBadge,
}) {
  let bootDelayTimer = null, offlineRetryTimer = null, liveIntervalTimer = null;
  const getCurrentVersion = () => String(state.provenance?.version || state.updateInfo?.current_version || '1.1.6').trim().replace(/^v/i, '');

  function renderUpdatePillUi() {
    const info = state.updateInfo, curVer = getCurrentVersion();
    const hasUpdate = Boolean(info && info.update_available && parseSemverPartsUi(info.latest_version) && compareUpdateSemverUi(info.latest_version, curVer) > 0);
    if (doc?.querySelectorAll) {
      doc.querySelectorAll('.brand-tag').forEach((el) => { el.textContent = `v${curVer}`; });
    }
    if (els.brandVersionPill && els.brandUpdateTarget) {
      if (hasUpdate) {
        els.brandUpdateTarget.textContent = ` → v${info.latest_version}`;
        els.brandUpdateTarget.classList.remove('hidden');
        els.brandVersionPill.classList.add('has-update');
        els.brandVersionPill.title = `Signed update v${info.latest_version} available — click to download & verify`;
        els.brandVersionPill.setAttribute('aria-label', `Signed VOOL update available: v${curVer} to v${info.latest_version}`);
      } else {
        els.brandUpdateTarget.textContent = '';
        els.brandUpdateTarget.classList.add('hidden');
        els.brandVersionPill.classList.remove('has-update');
        els.brandVersionPill.title = `VOOL v${curVer}`;
        els.brandVersionPill.setAttribute('aria-label', `VOOL version v${curVer}`);
      }
    }
    if (!els.updatePill) return;
    if (!hasUpdate) {
      els.updatePill.classList.add('hidden');
      els.updatePill.textContent = '';
      return;
    }
    const shortVer = info.short_version || info.latest_version;
    els.updatePill.textContent = t('topbar.update_pill', { ver: shortVer });
    els.updatePill.title = `Signed update v${info.latest_version} available — click to download & verify`;
    els.updatePill.classList.remove('hidden');
  }

  function hasUnreadUpdateNotification() {
    const info = state.updateInfo, curVer = getCurrentVersion();
    if (!info || !info.update_available || !parseSemverPartsUi(info.latest_version)) return false;
    if (compareUpdateSemverUi(info.latest_version, curVer) <= 0) return false;
    return readStorageItem(storage, STORAGE_DISMISSED_UPDATE_NOTIF_VER_KEY) !== info.latest_version;
  }

  function dismissUpdateNotification({ resync = true } = {}) {
    const ver = state.updateInfo?.latest_version;
    if (ver) writeStorageItem(storage, STORAGE_DISMISSED_UPDATE_NOTIF_VER_KEY, ver);
    if (resync) syncDockAndBellBadge?.();
  }

  function buildUpdateNotificationPopoverItem({ hidePopover } = {}) {
    if (!hasUnreadUpdateNotification()) return null;
    const info = state.updateInfo, curVer = getCurrentVersion();
    const card = makeEl('div', { className: 'notif-item', attrs: { 'data-update-notif-version': info.latest_version } });
    const head = makeEl('div', { className: 'notif-item-head' });
    head.append(makeEl('span', {}, 'VOOL Update Available'), makeEl('span', { className: 'mono' }, `v${curVer} → v${info.latest_version}`));
    const body = makeEl('div', { className: 'notif-item-body' }, `Signed release v${info.latest_version} is verified and ready to install (100% of local chats, memory, skills & Vault preserved).`);
    const acts = makeEl('div', { className: 'notif-item-actions' });
    const openBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm' }, 'View & Install');
    openBtn.addEventListener('click', () => { hidePopover?.(); openUpdateDialog(); });
    const dismBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Dismiss');
    dismBtn.addEventListener('click', () => dismissUpdateNotification({ resync: true }));
    acts.append(openBtn, dismBtn);
    card.append(head, body, acts);
    return card;
  }

  function maybeShowOncePerVersionUpdateToast() {
    if (isEmbed || !els.reminderToastHost) return false;
    const info = state.updateInfo, curVer = getCurrentVersion();
    if (!info || !info.update_available || !parseSemverPartsUi(info.latest_version) || compareUpdateSemverUi(info.latest_version, curVer) <= 0) return false;
    if (readStorageItem(storage, STORAGE_SEEN_UPDATE_TOAST_VER_KEY) === info.latest_version) return false;
    writeStorageItem(storage, STORAGE_SEEN_UPDATE_TOAST_VER_KEY, info.latest_version);
    for (const prev of els.reminderToastHost.querySelectorAll('[data-update-toast-version]')) prev.remove();
    while (els.reminderToastHost.children.length >= 3) els.reminderToastHost.firstElementChild.remove();

    const toast = makeEl('div', { className: 'reminder-toast', attrs: { 'data-update-toast-version': info.latest_version } });
    const head = makeEl('div', { className: 'reminder-toast-head' });
    const titleEl = makeEl('span', { className: 'reminder-toast-title' }, `VOOL v${info.latest_version} Available`);
    const closeBtn = makeEl('button', { type: 'button', className: 'icon-btn reminder-toast-close', 'aria-label': 'Dismiss update notice' }, '×');
    let timer = null;
    const removeToast = () => { if (timer) { clearTimeout(timer); timer = null; } toast.remove(); };
    closeBtn.addEventListener('click', removeToast);
    head.append(titleEl, closeBtn);
    const bodyEl = makeEl('div', { className: 'reminder-toast-body' }, `Signed update v${curVer} → v${info.latest_version} is ready. Your chats, memories, skills, and Vault stay 100% intact.`);
    const acts = makeEl('div', { className: 'reminder-toast-actions' });
    const viewBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm' }, 'View Update');
    viewBtn.addEventListener('click', () => { removeToast(); openUpdateDialog(); });
    const laterBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Later');
    laterBtn.addEventListener('click', removeToast);
    acts.append(viewBtn, laterBtn);
    toast.append(head, bodyEl, acts);
    const armTimer = (ms = 18_000) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (typeof toast.matches === 'function' && toast.matches(':focus-within')) { armTimer(2_000); return; }
        removeToast();
      }, ms);
    };
    armTimer(18_000);
    els.reminderToastHost.appendChild(toast);
    return true;
  }

  function renderUpdateDialogContent() {
    if (!els.updateDialogContent) return;
    const info = state.updateInfo;
    els.updateDialogContent.textContent = '';
    if (!info) return;
    const box = makeEl('div', { className: 'update-modal-box' });
    box.appendChild(makeEl('p', { className: 'field-help' }, `Current: v${info.current_version || getCurrentVersion()} → Available: v${info.latest_version}${info.published_at ? ` (${info.published_at.slice(0, 10)})` : ''}`));
    box.appendChild(makeEl('span', { className: 'update-verify-badge' }, 'Ed25519 Manifest Signature Verified · Zero Telemetry'));
    box.appendChild(makeEl('div', { className: 'update-preserve-banner' }, info.preservation_notice || '100% of your chats, memories, skills, Vault backups, and Keychain secrets in VOOL-Goblin are preserved across updates.'));
    if (info.notes_summary) box.appendChild(makeEl('div', { className: 'update-notes-box' }, info.notes_summary));
    if (state.updateError) box.appendChild(makeEl('p', { className: 'setup-warn-note' }, state.updateError));
    const actions = makeEl('div', { className: 'modal-actions modal-actions-start' });
    if (!state.updateDownloaded) {
      const dlBtn = makeEl('button', { className: 'btn-primary-sm', attrs: { type: 'button' } }, state.updateDownloading ? t('update.downloading') : t('update.download_verify', { file: info.platform_asset?.filename || 'package' }));
      dlBtn.disabled = state.updateDownloading;
      dlBtn.addEventListener('click', () => downloadSignedUpdate());
      actions.appendChild(dlBtn);
    } else {
      box.appendChild(makeEl('span', { className: 'update-verify-badge' }, `Verified SHA-256: ${String(state.updateDownloaded.sha256 || '').slice(0, 16)}… (${state.updateDownloaded.filename})`));
      const dlName = String(state.updateDownloaded.filename || '').toLowerCase();
      const isSmartPatch = dlName.endsWith('.vpatch.gz');
      if (isSmartPatch || dlName.endsWith('.dmg') || dlName.endsWith('.exe')) {
        const btnLabel = isSmartPatch ? 'Apply Smart Patch & Reload (~1s)' : 'Install & Relaunch VOOL';
        const applyBtn = makeEl('button', { className: 'btn-primary-sm', attrs: { type: 'button' } }, btnLabel);
        applyBtn.addEventListener('click', async () => {
          applyBtn.disabled = true;
          applyBtn.textContent = isSmartPatch ? 'Applying Patch…' : 'Installing & Relaunching…';
          try {
            const r = await api('/api/updates/apply', { method: 'POST', body: JSON.stringify({ filename: state.updateDownloaded.filename }) });
            if (!r?.ok) throw new Error(r?.error || 'apply_failed');
            if (isSmartPatch) setTimeout(() => globalThis.location?.reload?.(), 1350);
          } catch {
            applyBtn.disabled = false;
            applyBtn.textContent = btnLabel;
            if (!isSmartPatch) {
              api('/api/updates/reveal', { method: 'POST', body: JSON.stringify({ filename: state.updateDownloaded.filename, open_installer: true }) }).catch(() => revealDownloadedUpdate());
            }
          }
        });
        actions.appendChild(applyBtn);
        if (dlName.endsWith('.dmg')) {
          const mountBtn = makeEl('button', { className: 'btn-sm', attrs: { type: 'button' } }, dmgMountLabel);
          mountBtn.addEventListener('click', () => api('/api/updates/reveal', { method: 'POST', body: JSON.stringify({ filename: state.updateDownloaded.filename, open_installer: true }) }).catch(() => revealDownloadedUpdate()));
          actions.appendChild(mountBtn);
        }
      }
      const revBtn = makeEl('button', { className: isSmartPatch || dlName.endsWith('.dmg') || dlName.endsWith('.exe') ? 'btn-sm' : 'btn-primary-sm', attrs: { type: 'button' } }, t('update.open_reveal'));
      revBtn.addEventListener('click', () => revealDownloadedUpdate());
      actions.appendChild(revBtn);
    }
    const closeBtn = makeEl('button', { className: 'btn-sm', attrs: { type: 'button' } }, t('update.close'));
    closeBtn.addEventListener('click', () => els.updateDialog?.close());
    actions.appendChild(closeBtn);
    box.appendChild(actions);
    els.updateDialogContent.appendChild(box);
  }

  function openUpdateDialog() {
    if (!els.updateDialog || !state.updateInfo) return;
    renderUpdateDialogContent();
    if (!els.updateDialog.open) els.updateDialog.showModal();
  }

  async function downloadSignedUpdate() {
    if (state.updateDownloading) return;
    state.updateDownloading = true;
    state.updateError = null;
    renderUpdateDialogContent();
    try {
      const res = await fetchImpl('/api/updates/download', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || !data.verified) throw new Error(data.error || `Verification failed (${data.error_code || res.status})`);
      state.updateDownloaded = data;
    } catch (err) {
      state.updateError = `Download / verification rejected: ${err?.message || 'Unknown error'}`;
    } finally {
      state.updateDownloading = false;
      renderUpdateDialogContent();
    }
  }

  function syncSurfaces({ allowToast = true } = {}) {
    renderUpdatePillUi();
    syncDockAndBellBadge?.();
    if (allowToast) maybeShowOncePerVersionUpdateToast();
  }

  function hydrateFromCacheOnBoot(currentVersion = null) {
    const curVer = String(currentVersion || getCurrentVersion()).trim().replace(/^v/i, '');
    const restored = restoreCachedUpdateInfo({ storage, currentVersion: curVer });
    state.updateInfo = restored;
    syncSurfaces({ allowToast: true });
    return restored;
  }

  async function runUpdateCheck({ silent = false } = {}) {
    try {
      const res = await fetchImpl(`/api/updates/check${silent ? '?silent=1' : ''}`);
      const data = await res.json().catch(() => ({}));
      if (data?.checked) writeStorageItem(storage, STORAGE_LAST_UPDATE_CHECK_KEY, Date.now());
      if (data?.ok && data.update_available) {
        state.updateInfo = data;
        state.updateDownloaded = null;
        state.updateError = null;
        persistVerifiedUpdateInfo({ storage, updateInfo: data });
        if (!silent) writeStorageItem(storage, STORAGE_SEEN_UPDATE_TOAST_VER_KEY, data.latest_version);
        syncSurfaces({ allowToast: silent });
        if (!silent) {
          if (els.updateCheckStatus) els.updateCheckStatus.textContent = `Signed update v${data.latest_version} is available!`;
          openUpdateDialog();
        }
        return data;
      }
      if (data?.ok && data.checked && !data.update_available) {
        clearCachedUpdateInfo({ storage });
        writeStorageItem(storage, 'vool_goblin_up_to_date_ver', String(data.current_version || getCurrentVersion()).trim().replace(/^v/i, ''));
        if (state.updateInfo) { state.updateInfo = null; syncSurfaces({ allowToast: false }); }
      }
      if (!silent && els.updateCheckStatus) {
        els.updateCheckStatus.textContent = data?.ok
          ? `VOOL is up to date (v${data.current_version || getCurrentVersion()}).`
          : `Update check unavailable: ${data?.error || 'offline or unreachable'}`;
      }
      return data;
    } catch {
      if (!silent && els.updateCheckStatus) els.updateCheckStatus.textContent = 'Update check unavailable while offline.';
      return null;
    }
  }

  async function maybeRunBackgroundUpdateCheck({ bypassThrottle = false, allowOfflineRetry = true, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
    if (state.settings && state.settings.check_updates === false) return { skipped: 'disabled' };
    const lastRaw = Number(readStorageItem(storage, STORAGE_LAST_UPDATE_CHECK_KEY) || '0');
    if (!bypassThrottle && Number.isFinite(lastRaw) && lastRaw > 0 && Date.now() - lastRaw < UPDATE_CHECK_INTERVAL_MS) {
      if (!state.updateInfo) hydrateFromCacheOnBoot(getCurrentVersion());
      if (state.updateInfo || readStorageItem(storage, 'vool_goblin_up_to_date_ver') === getCurrentVersion()) {
        return { skipped: 'throttled_24h', updateInfo: state.updateInfo };
      }
    }
    const res = await runUpdateCheck({ silent: true });
    if (allowOfflineRetry && (!res || res.checked === false) && !res?.disabled) {
      if (offlineRetryTimer) clearTimeoutFn(offlineRetryTimer);
      offlineRetryTimer = setTimeoutFn(() => {
        offlineRetryTimer = null;
        if (state.settings && state.settings.check_updates === false) return;
        runUpdateCheck({ silent: true }).catch(() => {});
      }, UPDATE_OFFLINE_RETRY_MS);
    }
    return res;
  }

  function disposeTimers({ clearTimeoutFn = clearTimeout, clearIntervalFn = clearInterval } = {}) {
    if (bootDelayTimer) { clearTimeoutFn(bootDelayTimer); bootDelayTimer = null; }
    if (offlineRetryTimer) { clearTimeoutFn(offlineRetryTimer); offlineRetryTimer = null; }
    if (liveIntervalTimer) { clearIntervalFn(liveIntervalTimer); liveIntervalTimer = null; }
  }

  function scheduleBackgroundUpdateChecks({ setTimeoutFn = setTimeout, setIntervalFn = setInterval, clearTimeoutFn = clearTimeout, clearIntervalFn = clearInterval } = {}) {
    disposeTimers({ clearTimeoutFn, clearIntervalFn });
    bootDelayTimer = setTimeoutFn(() => {
      bootDelayTimer = null;
      maybeRunBackgroundUpdateCheck({ bypassThrottle: false, allowOfflineRetry: true, setTimeoutFn, clearTimeoutFn }).catch(() => {});
    }, UPDATE_BOOT_DELAY_MS);
    liveIntervalTimer = setIntervalFn(() => {
      maybeRunBackgroundUpdateCheck({ bypassThrottle: true, allowOfflineRetry: true, setTimeoutFn, clearTimeoutFn }).catch(() => {});
    }, UPDATE_LIVE_INTERVAL_MS);
  }

  return {
    renderUpdatePillUi, renderUpdateDialogContent, openUpdateDialog, downloadSignedUpdate,
    runUpdateCheck, maybeRunBackgroundUpdateCheck, scheduleBackgroundUpdateChecks,
    hydrateFromCacheOnBoot, hasUnreadUpdateNotification, dismissUpdateNotification,
    buildUpdateNotificationPopoverItem, maybeShowOncePerVersionUpdateToast, disposeTimers,
  };
}
