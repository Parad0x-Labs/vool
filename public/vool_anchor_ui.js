/**
 * VOOL Anchor — Pure-DOM Strict-CSP Receipt Gate & `"Second Opinion"` Turn Bar (`<= 200` LOC)
 * Pure `document.createElement` construction only (zero raw markup injection or dynamic code execution).
 */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function renderAnchorReviewDetails(container, review) {
  while (container.firstChild) container.removeChild(container.firstChild);
  if (!review || typeof review !== 'object') {
    container.classList.add('hidden');
    return;
  }
  container.classList.remove('hidden');
  const verdict = String(review.verdict || 'uncertain');
  container.dataset.anchorVerdict = verdict;

  const head = el('div', 'vool-anchor-card-head');
  const badgeText =
    verdict === 'verified'
      ? '✓ Anchor Verified'
      : verdict === 'defect_found'
        ? '⚠ Defect Flagged'
        : '• Review Note';
  const badge = el(
    'span',
    `vool-anchor-verdict-pill is-${verdict === 'verified' ? 'ok' : verdict === 'defect_found' ? 'warn' : 'neutral'}`,
    badgeText,
  );
  const metaParts = [review.critic_model || 'VOOL Anchor'];
  if (typeof review.latency_ms === 'number') metaParts.push(`${review.latency_ms}ms`);
  if (review.kyu_protected) metaParts.push('KYU Offline Shield');
  const meta = el('span', 'vool-anchor-meta', metaParts.join(' · '));
  head.append(badge, meta);
  container.appendChild(head);

  if (review.summary) {
    container.appendChild(el('div', 'vool-anchor-summary', review.summary));
  }

  const issues = Array.isArray(review.issues) ? review.issues : [];
  if (issues.length > 0) {
    const list = el('ul', 'vool-anchor-issues');
    for (const item of issues) {
      const li = el('li', `vool-anchor-issue is-${item.severity === 'high' ? 'high' : 'medium'}`);
      li.appendChild(el('strong', 'vool-anchor-issue-sum', item.summary || 'Flagged issue'));
      if (item.evidence) {
        li.appendChild(el('span', 'vool-anchor-issue-ev', ` — ${item.evidence}`));
      }
      list.appendChild(li);
    }
    container.appendChild(list);
  }
}

export function buildAnchorTurnBar({ turn, api, onUpdated } = {}) {
  if (!turn || typeof turn !== 'object') return null;
  if (turn.status !== 'completed' && turn.status !== 'partial') return null;
  if (!turn.assistant_text || !String(turn.assistant_text).trim()) return null;

  const ledger = turn.disposition?.evidence_ledger || null;
  const existingReview = turn.disposition?.anchor_review || null;
  const contradicted = Number(ledger?.contradicted_count || 0);
  const verifiedReceipts = Number(ledger?.verified_count || 0);

  const wrap = el('div', 'vool-anchor-wrap');
  wrap.dataset.anchorTurnId = turn.id;

  const row = el('div', 'vool-anchor-bar');
  if (contradicted > 0) {
    const warnPill = el(
      'span',
      'vool-anchor-receipt-pill is-warn',
      `⚠ ${contradicted} receipt mismatch${contradicted === 1 ? '' : 'es'}`,
    );
    warnPill.title = (ledger.claims || [])
      .filter((c) => c.status === 'contradicted_by_receipt')
      .map((c) => c.detail)
      .join(' | ');
    row.appendChild(warnPill);
  } else if (verifiedReceipts > 0) {
    row.appendChild(
      el(
        'span',
        'vool-anchor-receipt-pill is-ok',
        `✓ ${verifiedReceipts} receipt${verifiedReceipts === 1 ? '' : 's'} verified`,
      ),
    );
  }

  const card = el('div', 'vool-anchor-card hidden');
  if (existingReview) {
    renderAnchorReviewDetails(card, existingReview);
  }

  const btn = el(
    'button',
    'vool-anchor-btn',
    existingReview ? '↻ Re-check Second Opinion' : '⚓ Second Opinion',
  );
  btn.type = 'button';
  btn.dataset.anchorVerifyBtn = turn.id;
  btn.title = 'Run detached VOOL Anchor receipt & zero-false-alarm Second Opinion check';

  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (btn.disabled) return;
    btn.disabled = true;
    const prevLabel = btn.textContent;
    btn.textContent = 'Checking…';
    try {
      const res = await api(`/api/turns/${encodeURIComponent(turn.id)}/verify`, {
        method: 'POST',
        body: JSON.stringify({ deep: Boolean(e.shiftKey) }),
      });
      if (res?.anchor_review) {
        if (!turn.disposition) turn.disposition = {};
        turn.disposition.anchor_review = res.anchor_review;
        if (res.evidence_ledger) turn.disposition.evidence_ledger = res.evidence_ledger;
        renderAnchorReviewDetails(card, res.anchor_review);
        btn.textContent = '↻ Re-check Second Opinion';
        if (typeof onUpdated === 'function') onUpdated(res);
      } else {
        btn.textContent = prevLabel;
      }
    } catch (err) {
      renderAnchorReviewDetails(card, {
        verdict: 'uncertain',
        critic_model: 'VOOL Anchor',
        summary: err?.message || 'Second Opinion check could not complete.',
        issues: [],
      });
      btn.textContent = prevLabel;
    } finally {
      btn.disabled = false;
    }
  });

  row.appendChild(btn);
  wrap.append(row, card);
  return wrap;
}
