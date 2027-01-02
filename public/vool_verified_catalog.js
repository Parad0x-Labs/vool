/**
 * In-App 1-Click Verified Extensions Vault UI Controller (<= 380 LOC).
 * Strict CSP compliant: pure createElement / textContent DOM nodes and zero inline styles.
 */

const CATEGORY_PILLS = Object.freeze([
  Object.freeze({ id: 'all', label: 'All' }),
  Object.freeze({ id: 'security', label: 'Privacy & Security' }),
  Object.freeze({ id: 'coding', label: 'Coding & Data' }),
  Object.freeze({ id: 'research', label: 'Research & Docs' }),
  Object.freeze({ id: 'integrations', label: 'Integrations' }),
]);

function mkNode(tag, className = '', text = '') {
  const el = document.createElement(tag);
  if (className) {
    el.className = className;
    for (const tok of className.split(/\s+/)) {
      if (tok) el.classList?.add?.(tok);
    }
  }
  if (text !== '' && text !== null && text !== undefined) {
    el.textContent = String(text);
  }
  return el;
}

function confinementToneClass(badge) {
  if (badge === 'Zero-Network Skill') return 'is-airgap';
  if (badge === 'Seatbelt + Blind Keychain') return 'is-keychain';
  return 'is-sandbox';
}

export function filterVerifiedCatalogItems(items, { category = 'all', query = '' } = {}) {
  const list = Array.isArray(items) ? items : [];
  const cat = String(category || 'all').trim().toLowerCase();
  const q = String(query || '').trim().toLowerCase();
  return list.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (cat !== 'all' && item.category !== cat) return false;
    if (!q) return true;
    const hay = [
      item.id,
      item.display_name,
      item.category,
      item.confinement_badge,
      item.summary,
      item.required_secret?.key || '',
      item.required_secret?.label || '',
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

export function createVerifiedCatalogController({
  api,
  setExtensionsStatus = null,
  setBanner = null,
  refreshExtensions = null,
} = {}) {
  const uiState = {
    items: [],
    activeCategory: 'all',
    searchQuery: '',
    busyIds: new Set(),
    statusText: '',
    statusError: false,
    mounted: false,
  };

  let rootCard = null;
  let pillsRow = null;
  let searchInput = null;
  let statusLine = null;
  let gridBox = null;

  const setVaultStatus = (msg, isError = false) => {
    uiState.statusText = msg || '';
    uiState.statusError = Boolean(isError);
    if (statusLine) {
      statusLine.textContent = uiState.statusText;
      statusLine.classList.toggle('is-error', uiState.statusError);
      statusLine.classList.toggle('hidden', !uiState.statusText);
    }
  };

  const ensureMounted = () => {
    const mountHost = document.getElementById('ext-verified-catalog-mount');
    if (!mountHost) return false;
    if (uiState.mounted && rootCard && rootCard.parentNode === mountHost) return true;

    rootCard = mkNode('div', 'settings-card vcat-panel');
    rootCard.id = 'ext-verified-vault-card';

    const hdr = mkNode('div', 'vcat-head');
    const titleWrap = mkNode('div', 'vcat-title-wrap');
    const titleRow = mkNode('div', 'vcat-title-row');
    titleRow.append(
      mkNode('h2', 'vcat-heading', 'Verified VOOL Vault (1-Click Audited Skills — Zero Supply-Chain Malware)'),
      mkNode('span', 'vcat-badge vcat-badge-publisher mono', 'Parad0x Labs Audited · 0 Telemetry'),
    );
    titleWrap.append(
      titleRow,
      mkNode(
        'p',
        'field-help',
        'Pre-audited 1-click local skills bundled offline inside VOOL. Uninstalled or disabled skills add 0 bytes and 0 tokens to prompts.',
      ),
    );
    hdr.appendChild(titleWrap);

    const toolbar = mkNode('div', 'vcat-toolbar');
    pillsRow = mkNode('div', 'vcat-pills');
    pillsRow.setAttribute('role', 'group');
    pillsRow.setAttribute('aria-label', 'Verified VOOL Vault categories');

    searchInput = mkNode('input', 'text-input vcat-search');
    searchInput.id = 'ext-catalog-search';
    searchInput.type = 'search';
    searchInput.autocomplete = 'off';
    searchInput.placeholder = 'Search verified skills (devscrub, sqlite, playwright, github)…';
    searchInput.setAttribute('aria-label', 'Filter verified extensions catalog');
    searchInput.addEventListener('input', () => {
      uiState.searchQuery = searchInput.value || '';
      renderCatalog();
    });

    toolbar.append(pillsRow, searchInput);

    statusLine = mkNode('div', 'field-help mono vcat-status hidden');
    statusLine.setAttribute('role', 'status');
    statusLine.setAttribute('aria-live', 'polite');

    gridBox = mkNode('div', 'vcat-grid');
    gridBox.id = 'ext-verified-catalog-grid';

    rootCard.append(hdr, toolbar, statusLine, gridBox);
    mountHost.replaceChildren(rootCard);
    uiState.mounted = true;
    return true;
  };

  const handleToggleInstall = async (item) => {
    if (!api || uiState.busyIds.has(item.id)) return;
    uiState.busyIds.add(item.id);
    renderCatalog();
    const installing = !item.installed;
    try {
      const endpoint = installing ? '/api/extensions/catalog/install' : '/api/extensions/catalog/uninstall';
      const payload = installing ? { id: item.id, enable: true } : { id: item.id };
      const res = await api(endpoint, { method: 'POST', body: JSON.stringify(payload) });
      if (res?.item) {
        uiState.items = uiState.items.map((it) => (it.id === item.id ? res.item : it));
      }
      const msg = installing
        ? `✓ Installed & enabled verified skill "${item.display_name}" (${item.id}).`
        : `Removed verified skill "${item.display_name}" (${item.id}).`;
      setVaultStatus(msg, false);
      setExtensionsStatus?.(msg, false);
      if (typeof refreshExtensions === 'function') {
        await refreshExtensions();
      }
    } catch (err) {
      const errMsg = err?.message || `Failed ${installing ? 'installing' : 'removing'} "${item.id}".`;
      setVaultStatus(errMsg, true);
      setExtensionsStatus?.(errMsg, true);
    } finally {
      uiState.busyIds.delete(item.id);
      renderCatalog();
    }
  };

  const handleSaveSecret = async (item, inputEl, saveBtn) => {
    const reqSec = item.required_secret;
    if (!api || !reqSec?.key) return;
    const val = String(inputEl.value || '').trim();
    if (!val) {
      inputEl.focus?.();
      return;
    }
    saveBtn.disabled = true;
    try {
      await api('/api/secrets', {
        method: 'POST',
        body: JSON.stringify({ key: reqSec.key, value: val }),
      });
      inputEl.value = '';
      uiState.items = uiState.items.map((it) =>
        it.required_secret?.key === reqSec.key ? { ...it, secret_configured: true } : it,
      );
      const msg = `✓ Saved ${reqSec.key} to OS Keychain (value never exposed to chat).`;
      setVaultStatus(msg, false);
      setExtensionsStatus?.(msg, false);
      setBanner?.(msg, { autoClearMs: 4000 });
      if (typeof refreshExtensions === 'function') {
        await refreshExtensions();
      } else {
        renderCatalog();
      }
    } catch (err) {
      const errMsg = err?.message || `Failed saving ${reqSec.key} to OS Keychain.`;
      setVaultStatus(errMsg, true);
      setExtensionsStatus?.(errMsg, true);
    } finally {
      saveBtn.disabled = false;
    }
  };

  const renderPills = () => {
    if (!pillsRow) return;
    const totalCount = uiState.items.length || 12;
    const buttons = CATEGORY_PILLS.map((cat) => {
      const label = cat.id === 'all' ? `All (${totalCount})` : cat.label;
      const active = uiState.activeCategory === cat.id;
      const btn = mkNode('button', `vcat-pill${active ? ' is-active' : ''}`, label);
      btn.type = 'button';
      btn.dataset.catalogCat = cat.id;
      btn.setAttribute('aria-pressed', String(active));
      btn.addEventListener('click', () => {
        uiState.activeCategory = cat.id;
        renderCatalog();
      });
      return btn;
    });
    pillsRow.replaceChildren(...buttons);
  };

  const buildCardNode = (item) => {
    const busy = uiState.busyIds.has(item.id);
    const card = mkNode('article', `vcat-card${item.installed ? ' is-installed' : ''}`);
    card.dataset.catalogId = item.id;
    card.dataset.catalogCategory = item.category;

    const topRow = mkNode('div', 'vcat-card-top');
    const titleBox = mkNode('div', 'vcat-card-titles');
    titleBox.append(
      mkNode('strong', 'vcat-card-name', item.display_name),
      mkNode('code', 'scope-badge mono', item.id),
      mkNode('span', 'scope-badge mono', `v${item.version}`),
    );

    const actionBtn = mkNode(
      'button',
      item.installed ? 'btn-sm vcat-btn-installed' : 'btn-primary-sm',
      busy ? (item.installed ? 'Removing…' : 'Installing…') : item.installed ? 'Installed ✓ (Remove)' : '1-Click Install',
    );
    actionBtn.type = 'button';
    actionBtn.disabled = busy;
    actionBtn.dataset.catalogAction = item.installed ? 'uninstall' : 'install';
    actionBtn.dataset.catalogTarget = item.id;
    actionBtn.addEventListener('click', () => handleToggleInstall(item));

    topRow.append(titleBox, actionBtn);

    const badgesRow = mkNode('div', 'vcat-badges-row');
    badgesRow.append(
      mkNode('span', `vcat-badge ${confinementToneClass(item.confinement_badge)}`, item.confinement_badge),
      mkNode('span', 'vcat-badge vcat-badge-publisher', item.publisher),
    );
    if (item.required_secret) {
      const secText = item.secret_configured
        ? `Keychain Ready · ${item.required_secret.key}`
        : `${item.required_secret.optional ? 'Optional Keychain' : 'Blind Keychain'} · ${item.required_secret.key}`;
      badgesRow.appendChild(
        mkNode('span', `vcat-badge mono ${item.secret_configured ? 'is-secret-ok' : 'is-secret-need'}`, secText),
      );
    } else {
      badgesRow.appendChild(mkNode('span', 'vcat-badge mono is-airgap', 'No API Key Needed'));
    }

    const summaryEl = mkNode('p', 'vcat-summary', item.summary);
    card.append(topRow, badgesRow, summaryEl);

    if (item.required_secret) {
      const secRow = mkNode('div', 'vcat-secret-row');
      const inp = mkNode('input', 'text-input mono vcat-secret-input');
      inp.type = 'password';
      inp.autocomplete = 'off';
      inp.dataset.catalogSecretKey = item.required_secret.key;
      inp.placeholder = item.secret_configured
        ? `${item.required_secret.key} saved in OS Keychain — paste to replace`
        : item.required_secret.placeholder || `Paste ${item.required_secret.key}…`;
      inp.setAttribute('aria-label', item.required_secret.label || item.required_secret.key);

      const saveKeyBtn = mkNode('button', 'btn-sm vcat-save-key-btn', 'Save Key to OS Keychain');
      saveKeyBtn.type = 'button';
      saveKeyBtn.dataset.catalogSaveKey = item.required_secret.key;
      saveKeyBtn.addEventListener('click', () => handleSaveSecret(item, inp, saveKeyBtn));

      secRow.append(inp, saveKeyBtn);
      card.appendChild(secRow);
    }

    return card;
  };

  const renderCatalog = () => {
    if (!ensureMounted() || !gridBox) return;
    renderPills();
    const visible = filterVerifiedCatalogItems(uiState.items, {
      category: uiState.activeCategory,
      query: uiState.searchQuery,
    });
    if (visible.length === 0) {
      gridBox.replaceChildren(
        mkNode('div', 'field-help vcat-empty', 'No verified skills match the current filter.'),
      );
      return;
    }
    gridBox.replaceChildren(...visible.map(buildCardNode));
  };

  const refresh = async () => {
    if (!ensureMounted() || !api) return uiState.items;
    try {
      const data = await api('/api/extensions/catalog');
      if (Array.isArray(data?.catalog)) {
        uiState.items = data.catalog;
      }
      renderCatalog();
    } catch (err) {
      setVaultStatus(err?.message || 'Unable to load Verified VOOL Vault catalog.', true);
    }
    return uiState.items;
  };

  return { refresh, render: renderCatalog, getItems: () => uiState.items };
}
