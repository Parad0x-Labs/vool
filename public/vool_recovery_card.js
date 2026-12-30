/**
 * VOOL Spark — 1-Click Failed-Turn Recovery Actions (`402` Top-Up / `$0` Local AI Switch / `max_concurrent_streams` / `262K` Context)
 *
 * Strictly CSP-clean (`document.createElement` DOM construction only, zero raw HTML injection or inline styles).
 * Appends alongside the existing `Retry` button so `UI03` attachment-retry probes remain 100% intact.
 */

const FUEL_DEPLETED_CODES = new Set([
  'insufficient_credits',
  'pass_unfunded',
  'pass_expired',
  'pass_merged',
  'frontier_bank_depleted',
  'daily_fast_depleted',
]);

export function buildVoolCloudRecoveryRow({
  turn,
  isRunning = false,
  localChampionTag = null,
  onOpenSparkModal = null,
  onSwitchToLocal = null,
}) {
  if (!turn || turn.status !== 'failed') return null;
  const code = String(turn.error_code || '').trim().toLowerCase();
  const msg = String(turn.error_message || '');
  const isVoolCloud = turn.provider === 'vool_cloud';

  const isFuelCode = FUEL_DEPLETED_CODES.has(code) || (isVoolCloud && /HTTP\s+402|0%\s+fuel|Add VOOL Spark/i.test(msg));
  const isAuthRevoked = code === 'invalid_pass_token' || code === 'session_revoked' || code === 'pass_revoked';
  const isConcurrencyCap = code === 'max_concurrent_streams' || /concurrent streams active/i.test(msg);
  const isContextCap = code === 'context_length_exceeded' || /context ceiling|context_length_exceeded/i.test(msg);
  const isPayloadCap = code === 'payload_too_large' || code === 'request_too_large' || /HTTP\s+413|payload_too_large/i.test(msg);

  if (!isFuelCode && !isAuthRevoked && !isConcurrencyCap && !isContextCap && !isPayloadCap) return null;

  const row = document.createElement('div');
  row.className = 'approval-actions vool-recovery-actions';
  row.dataset.recoveryCode = code || 'cloud_error';

  if (isFuelCode || isAuthRevoked) {
    if (typeof onOpenSparkModal === 'function') {
      const topUpBtn = document.createElement('button');
      topUpBtn.type = 'button';
      topUpBtn.className = 'btn-primary-sm';
      topUpBtn.dataset.recoveryAction = 'open_spark';
      topUpBtn.textContent = isAuthRevoked
        ? 'Reconnect VOOL Spark'
        : code === 'pass_unfunded'
          ? 'Add VOOL Spark Credits'
          : 'Top Up VOOL Spark';
      topUpBtn.disabled = Boolean(isRunning);
      topUpBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpenSparkModal();
      });
      row.appendChild(topUpBtn);
    }
    if (typeof onSwitchToLocal === 'function') {
      const localBtn = document.createElement('button');
      localBtn.type = 'button';
      localBtn.className = 'btn-sm';
      localBtn.dataset.recoveryAction = 'switch_local';
      localBtn.textContent = localChampionTag ? `Continue Locally ($0 · ${localChampionTag})` : 'Switch to $0 Local AI';
      localBtn.disabled = Boolean(isRunning);
      localBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onSwitchToLocal();
      });
      row.appendChild(localBtn);
    }
    return row.childNodes.length > 0 ? row : null;
  }

  const note = document.createElement('span');
  note.className = 'field-help';
  note.textContent = isConcurrencyCap
    ? 'Another stream on this VOOL Spark pass is currently active — wait a few seconds, then click Retry.'
    : isPayloadCap
      ? 'This request exceeded the cloud payload size limit — remove or shrink large attachments, then click Retry.'
      : 'This thread reached the 262K cloud context limit — start a new chat or trim large attachments, then retry.';
  row.appendChild(note);
  return row;
}
