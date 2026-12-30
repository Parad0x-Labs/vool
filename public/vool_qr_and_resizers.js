export function initPaneResizers({ els, savePref }) {
  const rootStyle = document.documentElement.style;
  const MIN_MAIN_PANE_PX = 360;
  const loadClamped = (key, min, max) => {
    try {
      const raw = Number(localStorage.getItem(key));
      return Number.isFinite(raw) && raw >= min && raw <= max ? Math.round(raw) : null;
    } catch {
      return null;
    }
  };
  const expEl = () => document.getElementById('explorer-pane');
  const inspEl = () => document.getElementById('inspector-pane');
  const isVisiblePane = (node) => Boolean(node && !node.classList.contains('hidden') && getComputedStyle(node).display !== 'none');
  const readShellBudget = () => {
    const shell = document.getElementById('app-shell') || document.querySelector('.app-shell') || document.body;
    const totalW = shell?.getBoundingClientRect().width || window.innerWidth || 1280;
    const railW = (document.getElementById('nav-rail') || document.querySelector('.nav-rail'))?.getBoundingClientRect().width || 56;
    return Math.max(0, Math.floor(totalW - railW - 12 - MIN_MAIN_PANE_PX));
  };
  const computeDynamicBounds = (which, baseMin, baseMax) => {
    const otherNode = which === 'explorer' ? inspEl() : expEl();
    const otherW = isVisiblePane(otherNode) ? Math.round(otherNode.getBoundingClientRect().width || (which === 'explorer' ? 320 : 244)) : 0;
    const avail = Math.max(120, readShellBudget() - otherW);
    const effMax = Math.max(120, Math.min(baseMax, avail));
    const effMin = Math.min(baseMin, effMax);
    return { min: effMin, max: effMax };
  };
  const savedExp = loadClamped('vool_goblin_explorer_w', 180, 520);
  const savedInsp = loadClamped('vool_goblin_inspector_w', 240, 560);
  const savedSess = loadClamped('vool_goblin_sessions_h', 72, 480);
  if (savedExp) rootStyle.setProperty('--fb-explorer-w', `${savedExp}px`);
  if (savedInsp) rootStyle.setProperty('--fb-inspector-w', `${savedInsp}px`);
  if (savedSess) rootStyle.setProperty('--fb-sessions-max-h', `${savedSess}px`);
  const bindSplitter = ({ el, axis, cssVar, storageKey, min, max, dynamicBounds = null, readCurrent, computeNext }) => {
    if (!el) return null;
    const getBounds = () => (typeof dynamicBounds === 'function' ? dynamicBounds() : { min, max });
    const syncAria = (val) => {
      const b = getBounds();
      el.setAttribute('aria-valuemin', String(b.min));
      el.setAttribute('aria-valuemax', String(b.max));
      el.setAttribute('aria-valuenow', String(Math.max(b.min, Math.min(b.max, Math.round(val)))));
    };
    syncAria(readCurrent());
    const applyVal = (v, { persist = true } = {}) => {
      const b = getBounds();
      const clamped = Math.max(b.min, Math.min(b.max, Math.round(v)));
      rootStyle.setProperty(cssVar, `${clamped}px`);
      if (persist) savePref(storageKey, clamped);
      syncAria(clamped);
      return clamped;
    };
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      el.classList.add('is-dragging');
      document.body.classList.add(axis === 'x' ? 'is-resizing-col' : 'is-resizing-row');
      const startPos = axis === 'x' ? e.clientX : e.clientY;
      const startSize = readCurrent();
      const onMove = (ev) => applyVal(computeNext(startSize, (axis === 'x' ? ev.clientX : ev.clientY) - startPos));
      const onUp = () => {
        el.classList.remove('is-dragging');
        document.body.classList.remove('is-resizing-col', 'is-resizing-row');
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
      };
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    });
    el.addEventListener('dblclick', () => {
      rootStyle.removeProperty(cssVar);
      try { localStorage.removeItem(storageKey); } catch {}
      syncAria(readCurrent());
    });
    el.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 32 : 12;
      if (axis === 'x' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        applyVal(computeNext(readCurrent(), e.key === 'ArrowRight' ? step : -step));
      } else if (axis === 'y' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        applyVal(computeNext(readCurrent(), e.key === 'ArrowDown' ? step : -step));
      }
    });
    return { applyVal, readCurrent };
  };
  const expCtrl = bindSplitter({ el: els.resizerExplorer, axis: 'x', cssVar: '--fb-explorer-w', storageKey: 'vool_goblin_explorer_w', min: 180, max: 520, dynamicBounds: () => computeDynamicBounds('explorer', 180, 520), readCurrent: () => expEl()?.getBoundingClientRect().width || 244, computeNext: (start, delta) => start + delta });
  const inspCtrl = bindSplitter({ el: els.resizerInspector, axis: 'x', cssVar: '--fb-inspector-w', storageKey: 'vool_goblin_inspector_w', min: 240, max: 560, dynamicBounds: () => computeDynamicBounds('inspector', 240, 560), readCurrent: () => inspEl()?.getBoundingClientRect().width || 320, computeNext: (start, delta) => start - delta });
  bindSplitter({ el: els.resizerSessions, axis: 'y', cssVar: '--fb-sessions-max-h', storageKey: 'vool_goblin_sessions_h', min: 72, max: 480, readCurrent: () => els.chatList?.getBoundingClientRect().height || 180, computeNext: (start, delta) => start + delta });
  const clampHorizontalPanes = () => {
    const eNode = expEl(), iNode = inspEl();
    const eVis = isVisiblePane(eNode), iVis = isVisiblePane(iNode);
    if (!eVis && !iVis) return;
    const budget = readShellBudget();
    const ew = eVis ? (eNode.getBoundingClientRect().width || 244) : 0;
    const iw = iVis ? (iNode.getBoundingClientRect().width || 320) : 0;
    if (ew + iw <= budget) return;
    if (iVis && inspCtrl) inspCtrl.applyVal(iw, { persist: false });
    if (eVis && expCtrl) expCtrl.applyVal(eNode.getBoundingClientRect().width || ew, { persist: false });
  };
  clampHorizontalPanes();
  window.addEventListener('resize', clampHorizontalPanes);
}

const CP_QR_GF_EXP = new Uint8Array(512), CP_QR_GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) { CP_QR_GF_EXP[i] = x; CP_QR_GF_LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) CP_QR_GF_EXP[i] = CP_QR_GF_EXP[i - 255];
})();
const CP_QR_SPECS = [
  null,
  [26, 7, 1], [44, 10, 1], [70, 15, 1], [100, 20, 1], [134, 26, 1],
  [172, 18, 2], [196, 20, 2], [242, 24, 2], [292, 30, 2],
  [346, 18, 4], [404, 20, 4], [466, 24, 4], [532, 26, 4], [581, 30, 4],
];
const CP_QR_ALIGN = [
  null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66],
];

export function renderCpQrSvg(svgEl, text) {
  if (!svgEl || !text) return;
  const ns = 'http://www.w3.org/2000/svg';
  while (svgEl.firstChild) svgEl.removeChild(svgEl.firstChild);
  const bytes = new TextEncoder().encode(String(text));
  let ver = 0, totCw = 0, ecCw = 0, nBlk = 1;
  for (let v = 1; v < CP_QR_SPECS.length; v++) {
    const [tot, ec, blk] = CP_QR_SPECS[v];
    const lenBits = v >= 10 ? 16 : 8;
    if (bytes.length <= Math.floor(((tot - ec * blk) * 8 - (4 + lenBits)) / 8)) { ver = v; totCw = tot; ecCw = ec; nBlk = blk; break; }
  }
  if (!ver) {
    svgEl.setAttribute('viewBox', '0 0 180 48');
    const fb = document.createElementNS(ns, 'text');
    fb.setAttribute('x', '90'); fb.setAttribute('y', '26'); fb.setAttribute('text-anchor', 'middle');
    fb.setAttribute('font-size', '10'); fb.setAttribute('fill', '#444');
    fb.textContent = 'Copy URI text below to pay';
    svgEl.appendChild(fb);
    return;
  }
  const lenBits = ver >= 10 ? 16 : 8;
  const dataLen = totCw - ecCw * nBlk, bits = [], pushB = (val, l) => { for (let i = l - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  pushB(0b0100, 4); pushB(bytes.length, lenBits); for (const b of bytes) pushB(b, 8);
  pushB(0, Math.min(4, dataLen * 8 - bits.length)); pushB(0, (8 - (bits.length % 8)) % 8);
  for (let p = 0xec; bits.length < dataLen * 8; p ^= 0xfd) pushB(p, 8);
  const data = new Uint8Array(dataLen); for (let i = 0; i < bits.length; i++) data[i >>> 3] |= bits[i] << (7 - (i & 7));
  const gfM = (a, b) => (a && b ? CP_QR_GF_EXP[CP_QR_GF_LOG[a] + CP_QR_GF_LOG[b]] : 0);
  const div = new Uint8Array(ecCw); div[ecCw - 1] = 1; let root = 1;
  for (let i = 0; i < ecCw; i++) { for (let j = 0; j < ecCw; j++) { div[j] = gfM(div[j], root); if (j + 1 < ecCw) div[j] ^= div[j + 1]; } root = gfM(root, 2); }
  const nShort = nBlk - (totCw % nBlk), sData = Math.floor(totCw / nBlk) - ecCw, bD = [], bE = []; let off = 0;
  for (let b = 0; b < nBlk; b++) {
    const sl = data.subarray(off, off + sData + (b < nShort ? 0 : 1)); off += sl.length; bD.push(sl);
    const rem = new Uint8Array(ecCw);
    for (const d of sl) { const f = d ^ rem[0]; rem.copyWithin(0, 1); rem[ecCw - 1] = 0; if (f) for (let j = 0; j < ecCw; j++) rem[j] ^= gfM(div[j], f); }
    bE.push(rem);
  }
  const all = new Uint8Array(totCw); let oi = 0, maxD = sData + (nShort < nBlk ? 1 : 0);
  for (let i = 0; i < maxD; i++) for (let b = 0; b < nBlk; b++) if (i < bD[b].length) all[oi++] = bD[b][i];
  for (let i = 0; i < ecCw; i++) for (let b = 0; b < nBlk; b++) all[oi++] = bE[b][i];
  const sz = ver * 4 + 17, mat = Array.from({ length: sz }, () => new Uint8Array(sz)), isF = Array.from({ length: sz }, () => new Uint8Array(sz));
  const setF = (x, y, dark) => { if (x >= 0 && y >= 0 && x < sz && y < sz) { mat[y][x] = dark ? 1 : 0; isF[y][x] = 1; } };
  const drawFinder = (ox, oy) => { for (let dy = -1; dy <= 7; dy++) for (let dx = -1; dx <= 7; dx++) setF(ox + dx, oy + dy, dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6 && (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4))); };
  drawFinder(0, 0); drawFinder(sz - 7, 0); drawFinder(0, sz - 7);
  for (let i = 8; i < sz - 8; i++) { setF(i, 6, i % 2 === 0); setF(6, i, i % 2 === 0); }
  const ap = CP_QR_ALIGN[ver];
  for (let i = 0; i < ap.length; i++) for (let j = 0; j < ap.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === ap.length - 1) || (i === ap.length - 1 && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) setF(ap[i] + dx, ap[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  for (let i = 0; i < 9; i++) if (i !== 6) { setF(8, i, 0); setF(i, 8, 0); }
  for (let i = 0; i < 8; i++) { setF(sz - 1 - i, 8, 0); if (i < 7) setF(8, sz - 1 - i, 0); }
  setF(8, sz - 8, 1);
  if (ver >= 7) {
    let remV = ver << 12;
    for (let i = 17; i >= 12; i--) if ((remV >>> i) & 1) remV ^= 0x1f25 << (i - 12);
    const vBits = (ver << 12) | remV;
    for (let i = 0; i < 18; i++) { const bit = (vBits >>> i) & 1, a = Math.floor(i / 3), b = (i % 3) + sz - 11; setF(b, a, bit); setF(a, b, bit); }
  }
  let bi = 0, up = true;
  for (let rx = sz - 1; rx >= 1; rx -= 2) {
    if (rx === 6) rx = 5;
    for (let v = 0; v < sz; v++) {
      const y = up ? sz - 1 - v : v;
      for (let c = 0; c < 2; c++) {
        const x = rx - c;
        if (!isF[y][x]) { const bit = bi < all.length * 8 ? (all[bi >>> 3] >>> (7 - (bi & 7))) & 1 : 0; bi++; mat[y][x] = bit ^ ((x + y) % 2 === 0 ? 1 : 0); }
      }
    }
    up = !up;
  }
  let remF = 0b01000 << 10; for (let i = 14; i >= 10; i--) if ((remF >>> i) & 1) remF ^= 0x537 << (i - 10);
  const fmt = ((0b01000 << 10) | remF) ^ 0x5412;
  for (let i = 0; i <= 5; i++) setF(8, i, (fmt >>> i) & 1); setF(8, 7, (fmt >>> 6) & 1); setF(8, 8, (fmt >>> 7) & 1); setF(7, 8, (fmt >>> 8) & 1);
  for (let i = 9; i < 15; i++) setF(14 - i, 8, (fmt >>> i) & 1);
  for (let i = 0; i < 8; i++) setF(sz - 1 - i, 8, (fmt >>> i) & 1);
  for (let i = 8; i < 15; i++) setF(8, sz - 15 + i, (fmt >>> i) & 1);
  svgEl.setAttribute('viewBox', `0 0 ${sz + 2} ${sz + 2}`);
  let d = ''; for (let y = 0; y < sz; y++) for (let x = 0; x < sz; x++) if (mat[y][x]) d += `M${x + 1},${y + 1}h1v1h-1z`;
  const p = document.createElementNS(ns, 'path'); p.setAttribute('d', d); p.setAttribute('fill', '#111'); svgEl.appendChild(p);
}

export function mountPinShortcutsAndAuditUi({ els, state, api, makeEl, setBanner, isWindowsUi }) {
  function renderActionPinSettingsUi() {
    if (!els.actionPinStatusBadge) return;
    const configured = Boolean(state.actionPinConfigured);
    els.actionPinStatusBadge.textContent = configured ? 'Configured (PBKDF2)' : 'Not configured';
    els.actionPinStatusBadge.classList.toggle('status-committed', configured);
    if (els.actionPinCurrentInput) {
      els.actionPinCurrentInput.classList.toggle('hidden', !configured);
      els.actionPinCurrentInput.value = '';
    }
    if (els.actionPinNewInput) els.actionPinNewInput.value = '';
    if (els.actionPinSaveBtn) els.actionPinSaveBtn.textContent = configured ? 'Change PIN' : 'Set PIN';
    if (els.actionPinClearBtn) els.actionPinClearBtn.classList.toggle('hidden', !configured);
  }
  function renderShortcutsSettingsUi() {
    if (!els.shortcutList) return;
    els.shortcutList.textContent = '';
    const map = state.settings?.text_shortcuts && typeof state.settings.text_shortcuts === 'object' ? state.settings.text_shortcuts : {};
    const entries = Object.entries(map);
    if (!entries.length) {
      els.shortcutList.appendChild(makeEl('div', { className: 'field-help' }, 'No personal typing shortcuts configured yet.'));
      return;
    }
    for (const [trig, rep] of entries) {
      const row = makeEl('div', { className: 'shortcut-item-row' });
      row.appendChild(makeEl('span', { className: 'mono wrap-anywhere' }, `${trig} → ${rep}`));
      const rmBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Remove');
      rmBtn.addEventListener('click', async () => {
        const next = { ...(state.settings?.text_shortcuts || {}) };
        delete next[trig];
        const res = await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ text_shortcuts: next }) });
        state.settings = res.settings;
        renderShortcutsSettingsUi();
      });
      row.appendChild(rmBtn);
      els.shortcutList.appendChild(row);
    }
  }
  els.shortcutAddBtn?.addEventListener('click', async () => {
    const trig = String(els.shortcutTriggerInput?.value || '').trim();
    const rep = String(els.shortcutReplacementInput?.value || '').trim();
    if (!trig || /\s/.test(trig) || !rep) {
      if (els.shortcutStatusMsg) els.shortcutStatusMsg.textContent = 'Trigger must be a single token (no spaces) with a non-empty replacement.';
      return;
    }
    try {
      const next = { ...(state.settings?.text_shortcuts || {}), [trig]: rep };
      const res = await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ text_shortcuts: next }) });
      state.settings = res.settings;
      if (els.shortcutTriggerInput) els.shortcutTriggerInput.value = '';
      if (els.shortcutReplacementInput) els.shortcutReplacementInput.value = '';
      if (els.shortcutStatusMsg) els.shortcutStatusMsg.textContent = `Saved shortcut "${trig}".`;
      renderShortcutsSettingsUi();
    } catch (err) {
      if (els.shortcutStatusMsg) els.shortcutStatusMsg.textContent = err.message || 'Could not save shortcut.';
    }
  });
  els.shortcutImportMacosBtn?.addEventListener('click', async () => {
    try {
      const data = await api('/api/system/text-replacements');
      const incoming = data?.replacements && typeof data.replacements === 'object' ? data.replacements : {};
      const count = Object.keys(incoming).length;
      if (!count) {
        if (els.shortcutStatusMsg) els.shortcutStatusMsg.textContent = 'No macOS single-word Text Replacements found.';
        return;
      }
      const merged = { ...incoming, ...(state.settings?.text_shortcuts || {}) };
      const res = await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ text_shortcuts: merged }) });
      state.settings = res.settings;
      if (els.shortcutStatusMsg) els.shortcutStatusMsg.textContent = `Imported ${count} ${isWindowsUi ? 'system' : 'macOS'} Text Replacement(s).`;
      renderShortcutsSettingsUi();
    } catch (err) {
      if (els.shortcutStatusMsg) els.shortcutStatusMsg.textContent = err.message || 'Import failed.';
    }
  });
  els.actionPinSaveBtn?.addEventListener('click', async () => {
    const newPin = String(els.actionPinNewInput?.value || '').trim();
    const curPin = String(els.actionPinCurrentInput?.value || '').trim();
    if (!/^[0-9]{4,6}$/.test(newPin)) {
      els.actionPinNewInput?.setAttribute('aria-invalid', 'true');
      els.actionPinNewInput?.focus();
      const msg = '✗ Action PIN must be 4 to 6 numeric digits (0–9).';
      if (els.actionPinMsg) els.actionPinMsg.textContent = msg;
      setBanner(msg);
      return;
    }
    if (state.actionPinConfigured && !/^[0-9]{4,6}$/.test(curPin)) {
      els.actionPinCurrentInput?.setAttribute('aria-invalid', 'true');
      els.actionPinCurrentInput?.focus();
      const msg = '✗ Enter your current 4–6 digit Action PIN in the first box to change it.';
      if (els.actionPinMsg) els.actionPinMsg.textContent = msg;
      setBanner(msg);
      return;
    }
    try {
      const res = await api('/api/security/action-pin', { method: 'POST', body: JSON.stringify({ current_pin: curPin, new_pin: newPin }) });
      els.actionPinNewInput?.setAttribute('aria-invalid', 'false');
      els.actionPinCurrentInput?.setAttribute('aria-invalid', 'false');
      state.actionPinConfigured = Boolean(res.action_pin_configured);
      renderActionPinSettingsUi();
      const okMsg = '✓ High-Risk Action PIN saved & active in OS Keychain.';
      if (els.actionPinMsg) els.actionPinMsg.textContent = okMsg;
      setBanner(okMsg);
    } catch (err) {
      const failMsg = `✗ ${err.message || 'Failed updating Action PIN.'}`;
      if (els.actionPinMsg) els.actionPinMsg.textContent = failMsg;
      setBanner(failMsg);
    }
  });
  els.actionPinClearBtn?.addEventListener('click', async () => {
    const curPin = String(els.actionPinCurrentInput?.value || '').trim();
    if (state.actionPinConfigured && !/^[0-9]{4,6}$/.test(curPin)) {
      els.actionPinCurrentInput?.setAttribute('aria-invalid', 'true');
      els.actionPinCurrentInput?.focus();
      const msg = '✗ Enter your current 4–6 digit Action PIN to clear it.';
      if (els.actionPinMsg) els.actionPinMsg.textContent = msg;
      setBanner(msg);
      return;
    }
    try {
      const res = await api('/api/security/action-pin', { method: 'POST', body: JSON.stringify({ action: 'clear', current_pin: curPin }) });
      els.actionPinCurrentInput?.setAttribute('aria-invalid', 'false');
      state.actionPinConfigured = Boolean(res.action_pin_configured);
      renderActionPinSettingsUi();
      const okMsg = '✓ High-Risk Action PIN cleared from OS Keychain.';
      if (els.actionPinMsg) els.actionPinMsg.textContent = okMsg;
      setBanner(okMsg);
    } catch (err) {
      const failMsg = `✗ ${err.message || 'Enter current PIN to clear.'}`;
      if (els.actionPinMsg) els.actionPinMsg.textContent = failMsg;
      setBanner(failMsg);
    }
  });
  async function downloadActiveChatAudit(fmt) {
    const chatId = state.activeChatId;
    if (!chatId) return;
    try {
      const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/export?format=${encodeURIComponent(fmt)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bodyText = await res.text();
      const d = new Date(), pad = (n) => String(n).padStart(2, '0');
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
      const blob = new Blob([bodyText], { type: fmt === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vool-audit-${String(chatId || 'chat').slice(-8)}-${stamp}.${fmt}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      if (els.auditExportDialog?.open) els.auditExportDialog.close('downloaded');
    } catch (err) {
      setBanner(`Audit download failed: ${err.message}`);
    }
  }
  els.inspectorDownloadBtn?.addEventListener('click', () => {
    if (!state.activeChatId) { setBanner('Select or start a chat first to download its audit record.'); return; }
    if (els.auditExportMeta) els.auditExportMeta.textContent = `Chat: ${state.activeChat?.title || 'New chat'} (${state.activeChatId}) · ${(state.turns || []).length} turn(s)`;
    els.auditExportDialog?.showModal();
  });
  els.auditCancelBtn?.addEventListener('click', () => els.auditExportDialog?.close('cancel'));
  els.auditDownloadMdBtn?.addEventListener('click', () => downloadActiveChatAudit('md'));
  els.auditDownloadJsonBtn?.addEventListener('click', () => downloadActiveChatAudit('json'));
  return { renderActionPinSettingsUi, renderShortcutsSettingsUi };
}
