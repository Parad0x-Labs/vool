/**
 * VOOL Mind, VOOL Hybrid & VOOL Spark — Calm Turn Header Pills
 *
 * Strictly CSP-clean (`document.createElement` DOM construction only, zero raw HTML injection or inline styles).
 * Never leaks raw upstream `deepseek/...` or `anthropic/...` slugs into the primary consumer turn header
 * while keeping `formatTurnModelIdentity(turn).receiptText` untouched for forensic receipts (`F018-8`).
 */

function extractLatestVoolCloudTelemetry(turn) {
  const breakdown = Array.isArray(turn?.metrics?.provider_call_breakdown)
    ? turn.metrics.provider_call_breakdown
    : [];
  let routedLane = turn?.disposition?.routed_lane || turn?.metrics?.routed_lane || null;
  let cacheShield = turn?.disposition?.cache_shield || turn?.metrics?.cache_shield || null;
  let fuelMode = turn?.disposition?.fuel_mode || turn?.metrics?.fuel_mode || null;

  for (let i = breakdown.length - 1; i >= 0; i -= 1) {
    const c = breakdown[i];
    if (!routedLane && c?.routed_lane) routedLane = c.routed_lane;
    if (!cacheShield && c?.cache_shield) cacheShield = c.cache_shield;
    if (!fuelMode && c?.fuel_mode) fuelMode = c.fuel_mode;
  }
  return { routedLane, cacheShield, fuelMode };
}

export function formatVoolCloudTurnHeader(turn) {
  if (!turn) return null;
  const disp = turn.disposition || {};
  const isHybrid = disp.routing_mode === 'vool_hybrid';
  if (turn.provider !== 'vool_cloud' && !isHybrid) return null;

  const { routedLane, cacheShield, fuelMode } = extractLatestVoolCloudTelemetry(turn);
  const extraBadges = [];

  if (isHybrid && turn.provider !== 'vool_cloud') {
    const localTag = String(turn.reported_model || turn.requested_model || 'Local').trim();
    if (disp.hybrid_fallback_from_cloud) {
      extraBadges.push({
        text: 'Completed Locally ($0)',
        className: 'continuity-chip vool-mind-shield-chip',
        title: 'VOOL Mind fuel was unavailable — completed automatically on your $0 Local Gear model',
      });
    }
    if (disp.kyu_blocked || disp.hybrid_route_reason === 'hybrid_kyu_local_lock') {
      extraBadges.push({
        text: 'Private Memory Active · Kept 100% Local',
        className: 'continuity-chip vool-mind-shield-chip',
        title: 'Personal memory activity in this thread keeps every turn 100% air-gapped on your machine',
      });
    }
    return {
      primaryLabel: `VOOL Hybrid · $0 Local (${localTag})`,
      shieldBadge: null,
      cruiseBadge: null,
      extraBadges,
    };
  }

  const req = String(turn.requested_model || 'vool/mind').trim().toLowerCase();
  let primaryLabel = isHybrid ? 'VOOL Hybrid · VOOL Mind' : 'VOOL Mind';
  if (!isHybrid && req === 'vool/fast') {
    primaryLabel = 'VOOL Fast';
  } else if (!isHybrid && req === 'vool/frontier') {
    primaryLabel = 'VOOL Frontier';
  } else if (routedLane === 'frontier') {
    primaryLabel = isHybrid ? 'VOOL Hybrid · Frontier' : 'VOOL Mind · Frontier';
  } else if (routedLane === 'fast' || routedLane === 'mid') {
    primaryLabel = isHybrid ? 'VOOL Hybrid · Fast' : 'VOOL Mind · Fast';
  }

  if (disp.hybrid_rescued_from) {
    extraBadges.push({
      text: 'Rescued by VOOL Mind',
      className: 'continuity-chip vool-mind-shield-chip',
      title: `Escalated cleanly from ${disp.hybrid_rescued_from} after consecutive local tool errors`,
    });
  }
  if (disp.sterile_cloud_consult) {
    extraBadges.push({
      text: 'Prompt-Only Consult',
      className: 'continuity-chip vool-mind-shield-chip',
      title: 'Zero thread history, zero tools, and zero private memory were sent on this consult',
    });
  }

  let shieldBadge = null;
  if (cacheShield === '1h') {
    shieldBadge = { text: '1h Shield', title: '1-Hour Coffee-Break KV Cache Shield active' };
  } else if (cacheShield === 'warm') {
    shieldBadge = { text: 'Warm', title: 'Warm sticky KV cache active' };
  }

  const cruiseBadge =
    fuelMode === 'cruise'
      ? { text: 'Cruise', title: 'Reserve Cruise Mode (<= 12% fuel) — stretching VOOL Spark units automatically' }
      : null;

  return {
    primaryLabel,
    shieldBadge,
    cruiseBadge,
    extraBadges,
  };
}

export function appendVoolCloudTurnHeaderNodes(headerEl, turn) {
  const info = formatVoolCloudTurnHeader(turn);
  if (!info) return false;

  const titleSpan = document.createElement('span');
  titleSpan.className = 'vool-mind-turn-label';
  titleSpan.textContent = info.primaryLabel;
  headerEl.appendChild(titleSpan);

  for (const eb of info.extraBadges || []) {
    const b = document.createElement('span');
    b.className = eb.className || 'continuity-chip';
    b.textContent = eb.text;
    if (eb.title) b.title = eb.title;
    headerEl.appendChild(b);
  }

  if (info.shieldBadge) {
    const badge = document.createElement('span');
    badge.className = 'continuity-chip vool-mind-shield-chip';
    badge.textContent = info.shieldBadge.text;
    badge.title = info.shieldBadge.title;
    headerEl.appendChild(badge);
  }

  if (info.cruiseBadge) {
    const cBadge = document.createElement('span');
    cBadge.className = 'status-chip waiting vool-mind-cruise-chip';
    cBadge.textContent = info.cruiseBadge.text;
    cBadge.title = info.cruiseBadge.title;
    headerEl.appendChild(cBadge);
  }

  return true;
}
