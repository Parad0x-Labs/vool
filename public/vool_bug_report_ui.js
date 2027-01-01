/**
 * Help, FAQ & Privacy-Scrubbed Bug Report modal UI controller (Issue #58).
 *
 * Strict CSP invariants: zero unsafe HTML/script injection APIs and zero inline style attributes.
 * Kept self-contained (`<= 400` LOC, zero cross-imports) for both browser ESM and VM test harness.
 */

export function mountHelpAndBugReportUi({
  els,
  state,
  api,
  t,
  copyTextSafe,
  writeClipboardText,
  setBanner,
}) {
  let bugReportTargetTurnId = null;
  let bugPreviewDebounceTimer = null;
  let activeFaqCategory = 'all';

  function setHelpDialogTab(tab = 'faq') {
    const isBug = tab === 'bug';
    els.helpTabFaqBtn?.classList.toggle('is-active', !isBug);
    els.helpTabFaqBtn?.setAttribute('aria-selected', String(!isBug));
    els.helpTabBugBtn?.classList.toggle('is-active', isBug);
    els.helpTabBugBtn?.setAttribute('aria-selected', String(isBug));
    els.helpPanelFaq?.classList.toggle('hidden', isBug);
    els.helpPanelBug?.classList.toggle('hidden', !isBug);
  }

  async function refreshScrubbedBugReportPreview() {
    if (!els.bugReportPreview) return;
    try {
      const res = await api('/api/support/prepare-bug-report', {
        method: 'POST',
        body: JSON.stringify({
          chat_id: state.activeChatId || '',
          turn_id: bugReportTargetTurnId || state.turns.at(-1)?.id || '',
          scope: els.bugReportScope?.value || 'selected_turn',
          title: els.bugReportTitle?.value || '',
          description: els.bugReportNotes?.value || '',
        }),
      });
      if (res?.report_markdown) {
        els.bugReportPreview.value = res.report_markdown;
      }
    } catch (err) {
      if (els.bugReportStatus) {
        els.bugReportStatus.textContent = `Could not prepare preview: ${err?.message || 'error'}`;
      }
    }
  }

  function openHelpSupportDialog({ tab = 'faq', turnId = null, scope = 'selected_turn' } = {}) {
    const dlg = els.helpSupportDialog;
    if (!dlg) return;
    bugReportTargetTurnId = turnId || state.turns.at(-1)?.id || null;
    if (els.bugReportScope) {
      els.bugReportScope.value = state.turns.length === 0 && scope !== 'metadata_only' ? 'metadata_only' : scope;
    }
    if (els.bugReportStatus) els.bugReportStatus.textContent = '';
    if (els.bugReportPublicGhLink) els.bugReportPublicGhLink.classList.add('hidden');
    if (els.bugReportPrivateGhLink) els.bugReportPrivateGhLink.classList.add('hidden');
    if (els.bugReportSubmitBtn) els.bugReportSubmitBtn.textContent = t('help.bug_submit');
    setHelpDialogTab(tab);
    if (!dlg.open) dlg.showModal();
    if (tab === 'bug') {
      refreshScrubbedBugReportPreview();
      setTimeout(() => els.bugReportNotes?.focus(), 40);
    }
  }

  function syncFaqToggleAllAria() {
    const acc = els.helpFaqAccordion;
    const btn = els.helpFaqToggleAllBtn;
    if (!acc || !btn) return;
    const visibleItems = [...acc.querySelectorAll(':scope > details.help-faq-item')].filter(
      (d) => !d.classList.contains('hidden'),
    );
    const allOpen = visibleItems.length > 0 && visibleItems.every((d) => d.open);
    btn.setAttribute('aria-expanded', String(allOpen));
  }

  function filterHelpFaqItems() {
    const acc = els.helpFaqAccordion;
    if (!acc) return;
    const q = String(els.helpFaqSearch?.value || '').trim().toLowerCase();
    for (const item of acc.querySelectorAll(':scope > details.help-faq-item')) {
      const cat = item.getAttribute('data-faq-category') || 'all';
      const catOk = activeFaqCategory === 'all' || cat === activeFaqCategory;
      const textOk = !q || String(item.textContent || '').toLowerCase().includes(q);
      const match = catOk && textOk;
      item.classList.toggle('hidden', !match);
      if (match && q) item.open = true;
    }
    syncFaqToggleAllAria();
  }

  els.helpFaqSearch?.addEventListener('input', () => filterHelpFaqItems());
  els.helpFaqCats?.addEventListener('click', (ev) => {
    const chip = ev.target.closest('[data-faq-cat]');
    if (!chip) return;
    activeFaqCategory = chip.getAttribute('data-faq-cat') || 'all';
    for (const btn of els.helpFaqCats.querySelectorAll('[data-faq-cat]')) {
      const active = btn === chip;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    filterHelpFaqItems();
  });
  els.helpFaqToggleAllBtn?.addEventListener('click', () => {
    const acc = els.helpFaqAccordion;
    if (!acc) return;
    const expand = els.helpFaqToggleAllBtn.getAttribute('aria-expanded') !== 'true';
    for (const item of acc.querySelectorAll(':scope > details.help-faq-item')) {
      if (!item.classList.contains('hidden')) item.open = expand;
    }
    syncFaqToggleAllAria();
  });
  els.helpFaqAccordion?.addEventListener('toggle', () => syncFaqToggleAllAria(), { capture: true });
  els.helpSupportCloseX?.addEventListener('click', () => els.helpSupportDialog?.close('close'));
  els.helpTabFaqBtn?.addEventListener('click', () => setHelpDialogTab('faq'));
  els.helpTabBugBtn?.addEventListener('click', () => {
    setHelpDialogTab('bug');
    refreshScrubbedBugReportPreview();
  });
  els.bugReportScope?.addEventListener('change', () => refreshScrubbedBugReportPreview());
  els.bugReportRefreshBtn?.addEventListener('click', () => refreshScrubbedBugReportPreview());
  const scheduleBugPreviewRefresh = () => {
    if (bugPreviewDebounceTimer) clearTimeout(bugPreviewDebounceTimer);
    bugPreviewDebounceTimer = setTimeout(() => refreshScrubbedBugReportPreview(), 280);
  };
  els.bugReportTitle?.addEventListener('input', scheduleBugPreviewRefresh);
  els.bugReportNotes?.addEventListener('input', scheduleBugPreviewRefresh);
  els.bugReportCopyBtn?.addEventListener('click', () => {
    copyTextSafe(els.bugReportPreview?.value || '', els.bugReportCopyBtn);
  });

  const copyBugReportOnGithubClick = () => {
    const md = els.bugReportPreview?.value || '';
    if (!md) return;
    writeClipboardText(md).catch(() => {});
    if (els.bugReportStatus) {
      els.bugReportStatus.textContent = '✓ Copied report — paste below on GitHub if needed.';
    }
    setBanner('Copied report — paste below', { tone: 'info', autoClearMs: 3500 });
  };
  els.bugReportPublicGhLink?.addEventListener('click', copyBugReportOnGithubClick);
  els.bugReportPrivateGhLink?.addEventListener('click', copyBugReportOnGithubClick);

  els.bugReportSubmitBtn?.addEventListener('click', async () => {
    if (!els.bugReportPreview?.value.trim()) return;
    els.bugReportSubmitBtn.disabled = true;
    if (els.bugReportStatus) els.bugReportStatus.textContent = 'Scrubbing & submitting private report…';
    try {
      const res = await api('/api/support/submit-bug-report', {
        method: 'POST',
        body: JSON.stringify({
          title: els.bugReportTitle?.value || 'VOOL Bug Report',
          report_markdown: els.bugReportPreview.value,
        }),
      });
      if (res?.sanitized_markdown) els.bugReportPreview.value = res.sanitized_markdown;
      if (!res?.delivered_remote) {
        await writeClipboardText(res?.sanitized_markdown || els.bugReportPreview.value).catch(() => {});
        if (res?.public_github_issue_url && els.bugReportPublicGhLink) {
          els.bugReportPublicGhLink.href = res.public_github_issue_url;
          els.bugReportPublicGhLink.classList.remove('hidden');
        }
        if (res?.private_github_advisory_url && els.bugReportPrivateGhLink) {
          els.bugReportPrivateGhLink.href = res.private_github_advisory_url;
          els.bugReportPrivateGhLink.classList.remove('hidden');
        }
        if (els.bugReportSubmitBtn) els.bugReportSubmitBtn.textContent = '↻ Re-submit Report';
      } else {
        els.bugReportPublicGhLink?.classList.add('hidden');
        els.bugReportPrivateGhLink?.classList.add('hidden');
        if (els.bugReportSubmitBtn) els.bugReportSubmitBtn.textContent = t('help.bug_submit');
      }
      if (els.bugReportStatus) {
        els.bugReportStatus.textContent = res?.delivered_remote
          ? `✓ Sent privately to VOOL Team triage (#${res.report_id}). Visible only to VOOL team.`
          : `✓ Saved (${res.saved_filename}) & copied report to clipboard — open Prefilled Bug ↗ (auto-filled) or paste into 🔒 Security Advisory ↗ (vulnerabilities only).`;
      }
    } catch (err) {
      if (els.bugReportStatus) els.bugReportStatus.textContent = `✗ ${err?.message || 'Submission failed'}`;
    } finally {
      els.bugReportSubmitBtn.disabled = false;
    }
  });

  return { openHelpSupportDialog };
}
