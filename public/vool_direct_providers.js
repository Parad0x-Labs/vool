/**
 * Direct BYOK Multi-Provider & $0 Free-Tier Onboarding Frontend Controller (<= 380 LOC, strict CSP DOM-only).
 */

export const DIRECT_PROVIDER_ORDER = ['gemini', 'groq', 'anthropic', 'openai', 'deepseek', 'xai'];

const mkCurated = (provider, name, display_name, ctx, { free = false, thinking = false, vision = false } = {}) => ({
  provider, name, display_name, maker: provider, is_free: free, is_embedding: false,
  context_length: ctx, supports_tools: true, supports_thinking: thinking, supports_vision: vision,
});

export const DIRECT_UI_SPECS = {
  gemini: {
    id: 'gemini', secretKey: 'gemini_api_key', label: 'Google Gemini',
    selectLabel: 'Google Gemini (Direct · $0 Free Tier)', shortLabel: 'Google Gemini ($0 Free Tier)',
    badge: '$0 Free Tier · No Card', freeTier: true, keyUrl: 'https://aistudio.google.com/apikey',
    placeholder: 'AIzaSy… (Google AI Studio key — OS Keychain)', defaultModel: 'gemini-2.5-flash',
    curatedModels: [
      mkCurated('gemini', 'gemini-2.5-flash', 'Gemini 2.5 Flash ($0 Free Tier)', 1048576, { free: true, thinking: true, vision: true }),
      mkCurated('gemini', 'gemini-2.5-pro', 'Gemini 2.5 Pro', 1048576, { thinking: true, vision: true }),
      mkCurated('gemini', 'gemini-2.5-flash-lite', 'Gemini 2.5 Flash-Lite ($0 Free Tier)', 1048576, { free: true, thinking: true, vision: true }),
    ],
  },
  groq: {
    id: 'groq', secretKey: 'groq_api_key', label: 'Groq',
    selectLabel: 'Groq (Direct · $0 Free Tier)', shortLabel: 'Groq ($0 Free Tier)',
    badge: '$0 Free Tier · No Card', freeTier: true, keyUrl: 'https://console.groq.com/keys',
    placeholder: 'gsk_… (Groq Console key — OS Keychain)', defaultModel: 'llama-3.3-70b-versatile',
    curatedModels: [
      mkCurated('groq', 'llama-3.3-70b-versatile', 'Llama 3.3 70B Versatile ($0 Free Tier)', 131072, { free: true }),
      mkCurated('groq', 'qwen/qwen3-32b', 'Qwen3 32B ($0 Free Tier)', 131072, { free: true, thinking: true }),
      mkCurated('groq', 'openai/gpt-oss-120b', 'GPT-OSS 120B ($0 Free Tier)', 131072, { free: true, thinking: true }),
    ],
  },
  anthropic: {
    id: 'anthropic', secretKey: 'anthropic_api_key', label: 'Anthropic',
    selectLabel: 'Anthropic (Direct)', shortLabel: 'Anthropic (Direct · 90% Cache)',
    badge: '90% Prompt Cache', freeTier: false, keyUrl: 'https://console.anthropic.com/settings/keys',
    placeholder: 'sk-ant-… (Anthropic Console key — OS Keychain)', defaultModel: 'claude-sonnet-4-6',
    curatedModels: [
      mkCurated('anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6', 200000, { thinking: true, vision: true }),
      mkCurated('anthropic', 'claude-opus-4-6', 'Claude Opus 4.6', 200000, { thinking: true, vision: true }),
      mkCurated('anthropic', 'claude-haiku-4-5', 'Claude Haiku 4.5', 200000, { vision: true }),
    ],
  },
  openai: {
    id: 'openai', secretKey: 'openai_api_key', label: 'OpenAI',
    selectLabel: 'OpenAI (Direct)', shortLabel: 'OpenAI (Direct)',
    badge: 'Auto Prefix Cache', freeTier: false, keyUrl: 'https://platform.openai.com/api-keys',
    placeholder: 'sk-proj-… (OpenAI key — OS Keychain)', defaultModel: 'gpt-4.1',
    curatedModels: [
      mkCurated('openai', 'gpt-4.1', 'GPT-4.1', 1047576, { vision: true }),
      mkCurated('openai', 'gpt-4.1-mini', 'GPT-4.1 Mini', 1047576, { vision: true }),
      mkCurated('openai', 'o4-mini', 'o4-mini', 200000, { thinking: true, vision: true }),
    ],
  },
  deepseek: {
    id: 'deepseek', secretKey: 'deepseek_api_key', label: 'DeepSeek',
    selectLabel: 'DeepSeek (Direct)', shortLabel: 'DeepSeek (Direct)',
    badge: 'Auto Prefix Cache', freeTier: false, keyUrl: 'https://platform.deepseek.com/api_keys',
    placeholder: 'sk-… (DeepSeek key — OS Keychain)', defaultModel: 'deepseek-chat',
    curatedModels: [
      mkCurated('deepseek', 'deepseek-chat', 'DeepSeek V3 (deepseek-chat)', 128000),
      mkCurated('deepseek', 'deepseek-reasoner', 'DeepSeek R1 (deepseek-reasoner)', 128000, { thinking: true }),
    ],
  },
  xai: {
    id: 'xai', secretKey: 'xai_api_key', label: 'xAI Grok',
    selectLabel: 'xAI Grok (Direct)', shortLabel: 'xAI Grok (Direct)',
    badge: 'Direct API', freeTier: false, keyUrl: 'https://console.x.ai/',
    placeholder: 'xai-… (xAI Console key — OS Keychain)', defaultModel: 'grok-3',
    curatedModels: [
      mkCurated('xai', 'grok-3', 'Grok 3', 131072, { vision: true }),
      mkCurated('xai', 'grok-3-mini', 'Grok 3 Mini', 131072, { thinking: true }),
    ],
  },
};

let _ctx = null;

export function isDirectProvider(prov) {
  return Boolean(prov && Object.prototype.hasOwnProperty.call(DIRECT_UI_SPECS, String(prov).toLowerCase()));
}

export function isDirectProviderConfigured(prov, state = _ctx?.state) {
  const sp = DIRECT_UI_SPECS[String(prov || '').toLowerCase()];
  return Boolean(sp && state?.secretsStatus?.[sp.secretKey]);
}

function findSelectOption(selectEl, val) {
  if (!selectEl) return null;
  const kids = selectEl.children ? Array.from(selectEl.children) : [];
  return kids.find((c) => c && c.value === val) || selectEl.querySelector?.(`option[value="${val}"]`) || null;
}

function ensureSelectOptions(selectEl, labelFn) {
  if (!selectEl) return;
  for (const id of DIRECT_PROVIDER_ORDER) {
    const sp = DIRECT_UI_SPECS[id];
    if (!findSelectOption(selectEl, id)) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = labelFn(sp);
      selectEl.appendChild(opt);
    }
  }
}

async function activateDirectProviderOnChat(provId, rawKeyValue = '') {
  if (!_ctx) return false;
  const { state, els, api, setBanner, refreshModels, syncActiveChat, persistDefaultProviderAndModel, updateSecretsStatusUi } = _ctx;
  const sp = DIRECT_UI_SPECS[provId];
  if (!sp) return false;
  const trimmedKey = String(rawKeyValue || '').trim();
  if (trimmedKey) {
    const saved = await api('/api/secrets', { method: 'POST', body: JSON.stringify({ key: sp.secretKey, value: trimmedKey }) });
    if (saved?.secrets_status) state.secretsStatus = saved.secrets_status;
    if (saved?.settings) state.settings = saved.settings;
    updateSecretsStatusUi?.();
  } else if (!isDirectProviderConfigured(provId, state)) {
    setBanner?.(`Paste a ${sp.label} API key first.`);
    return false;
  }
  await refreshModels(true, provId).catch(() => {});
  const avail = (state.providerModels[provId] || []).filter((m) => !m.is_embedding);
  const chosenModel = avail.find((m) => m.name === sp.defaultModel)?.name || avail[0]?.name || sp.defaultModel;
  persistDefaultProviderAndModel?.(provId, chosenModel);
  if (state.activeChatId) {
    await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
      method: 'PATCH', body: JSON.stringify({ routing_mode: 'pinned', provider: provId, selected_model: chosenModel }),
    }).catch(() => {});
    await syncActiveChat?.({ preserveScroll: true });
  }
  setBanner?.(`Connected to ${sp.label} (${chosenModel}) — ready to chat!`);
  els.composerInput?.focus?.();
  return true;
}

function renderSettingsDirectKeysCard() {
  if (!_ctx) return;
  const { state, makeEl, api, setBanner, refreshModels, updateSecretsStatusUi, renderModelSelector, updateComposerState } = _ctx;
  const apiKeysCard = document.getElementById('settings-api-keys-card');
  let card = document.getElementById('direct-byok-keys-card');
  if (!card) {
    card = makeEl('div', { className: 'settings-card', attrs: { id: 'direct-byok-keys-card' } });
    if (apiKeysCard?.parentElement) apiKeysCard.parentElement.insertBefore(card, apiKeysCard);
  }
  card.textContent = '';
  const storageLabel = state.secretsStatus?.storage || 'OS Keychain';
  const savedTotal = DIRECT_PROVIDER_ORDER.filter((id) => isDirectProviderConfigured(id, state)).length;
  const head = makeEl('div', { className: 'settings-card-head' });
  const titleRow = makeEl('div', { className: 'settings-card-title-row' });
  titleRow.append(
    makeEl('h2', {}, 'Direct API Keys (BYOK — Stored in OS Keychain)'),
    makeEl('span', { className: `provider-status-pill ${savedTotal > 0 ? 'is-ok' : 'is-pending'}` }, `${savedTotal}/6 saved`),
  );
  head.append(titleRow, makeEl('p', { className: 'field-help' }, `Connect directly to official endpoints with 0 markup. Keys stay in ${storageLabel}, and Local Memory (KYU) stays excluded from cloud turns by default. Google Gemini and Groq offer $0 free tiers with no credit card.`));
  card.appendChild(head);

  for (const id of DIRECT_PROVIDER_ORDER) {
    const sp = DIRECT_UI_SPECS[id], saved = isDirectProviderConfigured(id, state);
    const row = makeEl('div', { className: 'secret-row secret-row-multi', attrs: { 'data-direct-provider-row': id } });
    const labelChip = makeEl('span', { className: `configured-key-pill${saved ? ' is-saved' : ''}` }, `${saved ? '✓' : '○'} ${sp.freeTier ? `${sp.label} · $0 Free Tier` : `${sp.label} · ${sp.badge}`}`);
    const keyLink = makeEl('a', { className: 'setup-link-chip', attrs: { href: sp.keyUrl, target: '_blank', rel: 'noopener noreferrer' } }, sp.freeTier ? 'Get $0 Key ↗' : 'Get Key ↗');
    const input = makeEl('input', {
      type: 'password', className: 'text-input mono', autocomplete: 'off',
      placeholder: saved ? `Saved in ${storageLabel} — paste to replace` : sp.placeholder,
      attrs: { id: `direct-key-input-${id}`, 'data-direct-key-input': id, 'aria-label': `${sp.label} API key` },
    });
    const saveBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm', attrs: { id: `direct-key-save-${id}`, 'data-direct-save': id } }, saved ? 'Update' : 'Save');
    const useBtn = makeEl('button', { type: 'button', className: 'btn-sm', attrs: { id: `direct-key-use-${id}`, 'data-direct-use': id } }, 'Use in Chat');
    const clearBtn = makeEl('button', { type: 'button', className: 'btn-sm', attrs: { id: `direct-key-clear-${id}`, 'data-direct-clear': id } }, 'Clear');
    useBtn.disabled = !saved;
    clearBtn.disabled = !saved;

    const doSave = async () => {
      const val = input.value.trim();
      if (!val) { setBanner?.(`Paste a ${sp.label} API key first.`); return; }
      saveBtn.disabled = true;
      try {
        const res = await api('/api/secrets', { method: 'POST', body: JSON.stringify({ key: sp.secretKey, value: val }) });
        if (res?.secrets_status) state.secretsStatus = res.secrets_status;
        if (res?.settings) state.settings = res.settings;
        input.value = '';
        updateSecretsStatusUi?.();
        await refreshModels(true, id).catch(() => {});
        setBanner?.(`✓ Saved ${sp.label} key in ${res?.storage || storageLabel}.`);
      } catch (err) { setBanner?.(`✗ ${err?.message || `Failed saving ${sp.label} key`}`); }
      finally { saveBtn.disabled = false; }
    };
    saveBtn.addEventListener('click', doSave);
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); doSave(); } });
    useBtn.addEventListener('click', () => { activateDirectProviderOnChat(id, input.value.trim()).catch((e) => setBanner?.(e?.message || 'Error')); });
    clearBtn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/secrets/${encodeURIComponent(sp.secretKey)}`, { method: 'DELETE' });
        if (res?.secrets_status) state.secretsStatus = res.secrets_status;
        state.providerModels[id] = [...sp.curatedModels];
        updateSecretsStatusUi?.(); renderModelSelector?.(); updateComposerState?.();
        setBanner?.(`Cleared ${sp.label} key from ${storageLabel}.`);
      } catch (err) { setBanner?.(`✗ ${err?.message || 'Failed clearing key'}`); }
    });
    row.append(labelChip, keyLink, input, saveBtn, useBtn, clearBtn);
    card.appendChild(row);
  }
}

export function syncDirectProviderLabelsAndCard() {
  if (!_ctx) return;
  const { els, state } = _ctx;
  ensureSelectOptions(els.providerSelect, (sp) => sp.selectLabel);
  ensureSelectOptions(els.settingDefaultProvider, (sp) => sp.selectLabel);
  for (const id of DIRECT_PROVIDER_ORDER) {
    const sp = DIRECT_UI_SPECS[id], ready = isDirectProviderConfigured(id, state);
    const topOpt = findSelectOption(els.providerSelect, id);
    if (topOpt) topOpt.textContent = ready ? `${sp.selectLabel} ✓` : sp.selectLabel;
    const defOpt = findSelectOption(els.settingDefaultProvider, id);
    if (defOpt) {
      defOpt.disabled = !(ready || state.settings?.default_provider === id);
      defOpt.textContent = ready ? `${sp.selectLabel} — Ready (Saved in Keychain)` : `${sp.selectLabel} — Save key below first`;
    }
  }
  renderSettingsDirectKeysCard();
}

export function syncDirectRefreshModels(prov, data) {
  if (!_ctx || !isDirectProvider(prov)) return;
  const { state, setBanner, activeProvider, refreshModels } = _ctx, sp = DIRECT_UI_SPECS[prov];
  state.directProviderErrors = state.directProviderErrors || {};
  state.directProviderErrors[prov] = data?.error || null;
  state.providerModels[prov] = Array.isArray(data?.models) && data.models.length > 0 ? data.models : [...sp.curatedModels];
  if (activeProvider?.() === prov) {
    if (!isDirectProviderConfigured(prov, state)) {
      setBanner?.(`${sp.label} API key not configured. Paste a key below or in Settings (${state.secretsStatus?.storage || 'OS Keychain'}).`, {
        actionLabel: 'Add Key', onAction: () => focusDirectProviderSettingsInput(prov),
      });
    } else if (data?.error) setBanner?.(`${sp.label} models error: ${data.error}`, { actionLabel: 'Retry', onAction: () => refreshModels(true, prov) });
    else setBanner?.('');
  }
}

export function applyDirectProviderStatusPill(prov, applyPill, storageDesc) {
  if (!_ctx || !isDirectProvider(prov)) return false;
  const { state, els, t } = _ctx, sp = DIRECT_UI_SPECS[prov], err = state.directProviderErrors?.[prov];
  if (!isDirectProviderConfigured(prov, state)) {
    applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-warn', t('topbar.status.key_needed'), `${sp.label} API key not set — click to add it in Settings`);
  } else if (err) {
    applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-err', t('topbar.status.error'), `${sp.label} error: ${err} (click to retry)`);
  } else {
    const pq = Boolean(state.postQuantum?.pq_tls_supported);
    applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-ok', pq ? t('topbar.status.ready_pq') : t('topbar.status.connected'), `${sp.label} Direct connected (${storageDesc}) · Local Memory (KYU) excluded by default`);
  }
  return true;
}

export function focusDirectProviderSettingsInput(prov) {
  if (!_ctx) return;
  _ctx.state.activeSettingsTab = 'model';
  _ctx.setActiveView?.('settings');
  setTimeout(() => document.getElementById(`direct-key-input-${prov}`)?.focus?.(), 60);
}

export function buildDirectFreeTierOnboardingBox() {
  if (!_ctx) return null;
  const { state, makeEl, setBanner } = _ctx;
  const curProv = isDirectProvider(state.activeChat?.provider) ? state.activeChat.provider : 'gemini';
  const box = makeEl('div', { className: 'setup-cloud-inline-row', attrs: { id: 'setup-free-direct-cloud-box' } });
  const titleSpan = makeEl('span', { className: 'setup-rec-note' }, 'Free $0 Cloud Key (Google Gemini / Groq — No Card):');
  const sel = makeEl('select', { className: 'text-input secret-provider-select', attrs: { id: 'setup-direct-free-provider', 'aria-label': 'Select direct BYOK cloud provider' } });
  for (const id of DIRECT_PROVIDER_ORDER) {
    const sp = DIRECT_UI_SPECS[id], readyBit = isDirectProviderConfigured(id, state) ? ' · Saved ✓' : '';
    const opt = makeEl('option', { value: id }, `${sp.shortLabel}${readyBit}`);
    if (id === curProv) opt.selected = true;
    sel.appendChild(opt);
  }
  const initSpec = DIRECT_UI_SPECS[curProv] || DIRECT_UI_SPECS.gemini;
  const getKeyLink = makeEl('a', { className: 'setup-link-chip', attrs: { id: 'setup-direct-free-key-link', href: initSpec.keyUrl, target: '_blank', rel: 'noopener noreferrer' } }, initSpec.freeTier ? 'Get Free Key ↗' : 'Get API Key ↗');
  const keyInput = makeEl('input', {
    type: 'password', id: 'setup-direct-free-key-input', className: 'text-input mono setup-inline-key-input', autocomplete: 'off',
    placeholder: isDirectProviderConfigured(curProv, state) ? 'Key saved — click Start Chat or paste new key' : initSpec.placeholder,
    'aria-label': 'Direct provider API key',
  });
  const goBtn = makeEl('button', { className: 'btn-primary-sm', attrs: { type: 'button', id: 'setup-direct-free-save-btn' } }, isDirectProviderConfigured(curProv, state) ? `Use ${initSpec.label} Now` : 'Save & Start Chat');

  sel.addEventListener('change', () => {
    const sp = DIRECT_UI_SPECS[sel.value] || DIRECT_UI_SPECS.gemini, ready = isDirectProviderConfigured(sp.id, state);
    getKeyLink.href = sp.keyUrl;
    getKeyLink.textContent = sp.freeTier ? 'Get Free Key ↗' : 'Get API Key ↗';
    keyInput.placeholder = ready ? 'Key saved — click Start Chat or paste new key' : sp.placeholder;
    goBtn.textContent = ready && !keyInput.value.trim() ? `Use ${sp.label} Now` : 'Save & Start Chat';
  });
  const submitQuick = async () => {
    goBtn.disabled = true;
    try {
      if (await activateDirectProviderOnChat(sel.value || 'gemini', keyInput.value.trim())) keyInput.value = '';
    } catch (err) { setBanner?.(`✗ ${err?.message || 'Could not save direct key'}`); }
    finally { goBtn.disabled = false; }
  };
  goBtn.addEventListener('click', submitQuick);
  keyInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); submitQuick(); } });
  box.append(titleSpan, sel, getKeyLink, keyInput, goBtn);
  return box;
}

export function initDirectProvidersUi(ctx) {
  _ctx = ctx;
  const { state, els, secretCatalog } = ctx;
  state.directProviderErrors = state.directProviderErrors || {};
  for (const id of DIRECT_PROVIDER_ORDER) {
    const sp = DIRECT_UI_SPECS[id];
    if (!Array.isArray(state.providerModels[id]) || state.providerModels[id].length === 0) state.providerModels[id] = [...sp.curatedModels];
    if (state.providerModelsFetched && state.providerModelsFetched[id] === undefined) state.providerModelsFetched[id] = false;
    if (state.providerModelsInFlight && state.providerModelsInFlight[id] === undefined) state.providerModelsInFlight[id] = null;
    if (Array.isArray(secretCatalog) && !secretCatalog.some((x) => x.key === sp.secretKey)) {
      const idx = secretCatalog.findIndex((x) => x.key === 'custom_ext');
      const entry = { key: sp.secretKey, label: sp.label, shortLabel: sp.selectLabel, statusField: sp.secretKey, placeholder: sp.placeholder };
      if (idx >= 0) secretCatalog.splice(idx, 0, entry); else secretCatalog.push(entry);
    }
    if (els.secretProviderSelect && !findSelectOption(els.secretProviderSelect, sp.secretKey)) {
      const opt = document.createElement('option');
      opt.value = sp.secretKey; opt.textContent = sp.selectLabel;
      const customOpt = findSelectOption(els.secretProviderSelect, 'custom_ext');
      if (customOpt && els.secretProviderSelect.insertBefore) els.secretProviderSelect.insertBefore(opt, customOpt);
      else els.secretProviderSelect.appendChild(opt);
    }
  }
  syncDirectProviderLabelsAndCard();
}
