/**
 * VOOL Migrate v1.2 — Strict-CSP 1-Click Agent Migration & Receipt Card (`<= 380` LOC)
 * Pure `document.createElement` DOM construction (zero raw HTML sinks, zero dynamic code evaluation, zero cold-boot reads).
 */

const ECOSYSTEM_OPTIONS = [
  { id: 'openclaw', label: 'OpenClaw (~/.openclaw)' },
  { id: 'hermes', label: 'Hermes (~/.hermes)' },
  { id: 'claude', label: 'Claude (~/.claude + Desktop)' },
  { id: 'codex', label: 'Codex (~/.codex)' },
];

function mk(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clearNode(node) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

function buildStatTile(label, valueText) {
  const tile = mk('div', 'vool-migrate-stat');
  tile.append(mk('span', 'vool-migrate-stat-k', label), mk('strong', 'vool-migrate-stat-v mono', valueText));
  return tile;
}

export function mountVoolMigrateUi({ api, copyTextSafe, openSettings, onApplied } = {}) {
  if (typeof document === 'undefined' || typeof api !== 'function') return null;
  const host = document.getElementById('vool-migrate-mount');
  if (!host) return null;
  clearNode(host);

  const card = mk('div', 'settings-card vool-migrate-card');
  card.id = 'vool-migrate-card';

  const head = mk('div', 'settings-card-head');
  const titleRow = mk('div', 'settings-card-title-row');
  titleRow.appendChild(mk('h2', '', 'Import from OpenClaw, Hermes, Claude, or Codex (10s Switch)'));
  head.append(
    titleRow,
    mk(
      'p',
      'field-help',
      'On-demand local scan only (0 background filesystem reads). Previews KYU memories (cloud egress: exclude_all), clean vs. quarantined skills, ask-gated MCP servers, and plaintext .env keys before importing.',
    ),
  );
  card.appendChild(head);

  const sourcesRow = mk('div', 'vool-migrate-sources-row');
  const sourceChecks = new Map();
  for (const opt of ECOSYSTEM_OPTIONS) {
    const lbl = mk('label', 'vool-migrate-source-chip');
    const cb = mk('input');
    cb.type = 'checkbox';
    cb.checked = true;
    cb.dataset.migrateSource = opt.id;
    sourceChecks.set(opt.id, cb);
    lbl.append(cb, mk('span', '', opt.label));
    sourcesRow.appendChild(lbl);
  }
  card.appendChild(sourcesRow);

  const pathRow = mk('div', 'vool-migrate-path-row');
  const customFromInput = mk('input', 'text-input mono vool-migrate-path-input');
  customFromInput.type = 'text';
  customFromInput.id = 'vool-migrate-from-input';
  customFromInput.placeholder = 'Optional custom folder path (leave blank to auto-detect selected ecosystems)';
  customFromInput.autocomplete = 'off';
  customFromInput.spellcheck = false;

  const scanBtn = mk('button', 'btn-primary-sm', 'Scan & Preview Import');
  scanBtn.type = 'button';
  scanBtn.id = 'vool-migrate-scan-btn';
  pathRow.append(customFromInput, scanBtn);
  card.appendChild(pathRow);

  const statusMsg = mk('p', 'field-help mono');
  statusMsg.id = 'vool-migrate-status';
  statusMsg.setAttribute('role', 'status');
  statusMsg.setAttribute('aria-live', 'polite');
  card.appendChild(statusMsg);

  const previewBox = mk('div', 'vool-migrate-preview-box hidden');
  previewBox.id = 'vool-migrate-preview-box';
  card.appendChild(previewBox);

  const receiptBox = mk('div', 'vool-migrate-receipt-box hidden');
  receiptBox.id = 'vool-migrate-receipt-box';
  card.appendChild(receiptBox);

  host.appendChild(card);

  const getSelectedSources = () => {
    const active = [];
    for (const [id, cb] of sourceChecks.entries()) if (cb.checked) active.push(id);
    return active.length > 0 ? active : ECOSYSTEM_OPTIONS.map((x) => x.id);
  };

  const renderReceiptCard = (receiptObj) => {
    clearNode(receiptBox);
    if (!receiptObj || !receiptObj.summary_text) {
      receiptBox.classList.add('hidden');
      return;
    }
    receiptBox.classList.remove('hidden');
    const rHead = mk('div', 'vool-migrate-receipt-head');
    rHead.appendChild(mk('span', 'vool-migrate-receipt-title', '✓ VOOL Security & Cost Receipt'));
    const copyBtn = mk('button', 'btn-sm', 'Copy Receipt');
    copyBtn.type = 'button';
    copyBtn.id = 'vool-migrate-copy-receipt-btn';
    copyBtn.addEventListener('click', () => {
      if (typeof copyTextSafe === 'function') {
        copyTextSafe(receiptObj.summary_text, copyBtn);
      } else if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(receiptObj.summary_text).then(() => {
          copyBtn.textContent = 'Copied';
          setTimeout(() => { copyBtn.textContent = 'Copy Receipt'; }, 1400);
        }).catch(() => {});
      }
    });
    rHead.appendChild(copyBtn);
    const pre = mk('pre', 'vool-migrate-receipt-text mono', receiptObj.summary_text);
    pre.id = 'vool-migrate-receipt-text';
    receiptBox.append(rHead, pre);
  };

  const renderScanPreview = (report) => {
    clearNode(previewBox);
    previewBox.classList.remove('hidden');
    const c = report.counts || {};
    const detected = Array.isArray(report.detected_sources) && report.detected_sources.length > 0
      ? report.detected_sources.join(', ')
      : 'none detected';

    const stats = mk('div', 'vool-migrate-stats-grid');
    stats.append(
      buildStatTile('Detected Sources', detected),
      buildStatTile('KYU Memories & Rules', `${c.memories_found || 0} facts · ${c.rules_found || 0} rules`),
      buildStatTile('Clean Skills', `${c.clean_skills_found || 0} ready`),
      buildStatTile('MCP Servers (ask-gated)', `${c.clean_mcps_found || 0} found`),
      buildStatTile('.env Keys to Vault', `${c.keys_found || 0} key(s)`),
      buildStatTile('Quarantined Risky Skills', `${c.quarantined_skills_found || 0} blocked`),
    );
    previewBox.appendChild(stats);

    const quarantinedSkills = (report.skills || []).filter((s) => s.quarantined);
    const quarantinedMcps = (report.mcp_servers || []).filter((m) => m.quarantined);
    if (quarantinedSkills.length > 0 || quarantinedMcps.length > 0) {
      const warnBox = mk('div', 'vool-migrate-warn-box');
      warnBox.appendChild(
        mk(
          'div',
          'vool-migrate-warn-title',
          `⚠ Quarantined ${quarantinedSkills.length} risky skill(s) — blocked from silent execution`,
        ),
      );
      const ul = mk('ul', 'vool-migrate-list mono');
      for (const q of quarantinedSkills) {
        ul.appendChild(
          mk('li', '', `${q.display_name || q.id} [${q.source}]: ${(q.quarantine_reasons || []).join(' | ')}`),
        );
      }
      for (const m of quarantinedMcps) {
        ul.appendChild(
          mk('li', '', `MCP ${m.server_name} [${m.source}]: ${(m.quarantine_reasons || []).join(' | ')}`),
        );
      }
      warnBox.appendChild(ul);
      previewBox.appendChild(warnBox);
    }

    const keys = Array.isArray(report.vault_keys) ? report.vault_keys : [];
    if (keys.length > 0) {
      const keyWrap = mk('div', '');
      keyWrap.appendChild(mk('div', 'field-label', 'Plaintext keys ready to vault into OS Keychain (masked):'));
      const keyList = mk('ul', 'vool-migrate-list mono');
      for (const k of keys.slice(0, 12)) {
        keyList.appendChild(
          mk('li', '', `${k.env_name} (${k.source}/${k.origin}) → ${k.masked_preview}`),
        );
      }
      keyWrap.appendChild(keyList);
      previewBox.appendChild(keyWrap);
    }

    const optsRow = mk('div', 'vool-migrate-opts-row');
    const mkOpt = (id, labelTxt, defaultChecked = true) => {
      const l = mk('label', 'checkbox-row');
      const cb = mk('input');
      cb.type = 'checkbox';
      cb.id = id;
      cb.checked = defaultChecked;
      l.append(cb, mk('span', '', labelTxt));
      optsRow.appendChild(l);
      return cb;
    };
    const optMem = mkOpt('vool-mig-opt-mem', 'Memories & rules (KYU exclude_all)', true);
    const optSkills = mkOpt('vool-mig-opt-skills', 'Clean skills', true);
    const optMcps = mkOpt('vool-mig-opt-mcps', 'MCP servers (ask-gated)', true);
    const optKeys = mkOpt('vool-mig-opt-keys', 'Vault .env keys into Keychain', true);
    previewBox.appendChild(optsRow);

    const actRow = mk('div', 'modal-actions modal-actions-start');
    const applyBtn = mk('button', 'btn-primary-sm', 'Import & Vault into VOOL');
    applyBtn.type = 'button';
    applyBtn.id = 'vool-migrate-apply-btn';
    applyBtn.addEventListener('click', async () => {
      if (applyBtn.disabled) return;
      applyBtn.disabled = true;
      applyBtn.textContent = 'Importing & Vaulting…';
      statusMsg.textContent = 'Importing into local KYU SQLite & OS Keychain…';
      try {
        const fromVal = customFromInput.value.trim();
        const res = await api('/api/migrate/apply', {
          method: 'POST',
          body: JSON.stringify({
            sources: getSelectedSources(),
            ...(fromVal ? { from_dir: fromVal } : {}),
            import_memories: optMem.checked,
            import_skills: optSkills.checked,
            import_mcps: optMcps.checked,
            vault_keys: optKeys.checked,
          }),
        });
        const ac = res.counts || {};
        statusMsg.textContent = `✓ Imported ${ac.memories_imported || 0} memories, ${ac.clean_skills_imported || 0} clean skills, ${ac.mcps_imported || 0} MCPs, vaulted ${ac.keys_vaulted || 0} keys (quarantined ${ac.skills_quarantined || 0}).`;
        renderReceiptCard(res.receipt);
        if (typeof onApplied === 'function') onApplied(res);
      } catch (err) {
        statusMsg.textContent = `✗ ${err?.message || 'Import failed.'}`;
      } finally {
        applyBtn.disabled = false;
        applyBtn.textContent = 'Import & Vault into VOOL';
      }
    });
    actRow.appendChild(applyBtn);
    previewBox.appendChild(actRow);
  };

  const runScan = async () => {
    if (scanBtn.disabled) return;
    scanBtn.disabled = true;
    scanBtn.textContent = 'Scanning…';
    statusMsg.textContent = 'Running dry-run scan & static security audit (0 files modified)…';
    try {
      const fromVal = customFromInput.value.trim();
      const res = await api('/api/migrate/scan', {
        method: 'POST',
        body: JSON.stringify({
          sources: getSelectedSources(),
          ...(fromVal ? { from_dir: fromVal } : {}),
        }),
      });
      statusMsg.textContent = `Dry-run complete · 0 changes written. Review detected items below.`;
      renderScanPreview(res);
    } catch (err) {
      statusMsg.textContent = `✗ ${err?.message || 'Scan failed.'}`;
    } finally {
      scanBtn.disabled = false;
      scanBtn.textContent = 'Scan & Preview Import';
    }
  };

  scanBtn.addEventListener('click', runScan);

  const obCloseX = document.getElementById('onboarding-close-x');
  if (obCloseX && obCloseX.parentElement && !document.getElementById('onboarding-import-agent-btn')) {
    const obImportBtn = mk('button', 'btn-sm vool-migrate-ob-btn', 'Import Existing Agent');
    obImportBtn.type = 'button';
    obImportBtn.id = 'onboarding-import-agent-btn';
    obImportBtn.title = 'Import memories, skills, MCP servers, and API keys from OpenClaw, Hermes, Claude, or Codex';
    obImportBtn.addEventListener('click', () => {
      document.getElementById('onboarding-dialog')?.close?.('migrate');
      if (typeof openSettings === 'function') openSettings();
      card.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      runScan();
    });
    obCloseX.parentElement.insertBefore(obImportBtn, obCloseX);
  }

  return { runScan };
}
