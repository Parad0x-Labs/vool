/**
 * VOOL Goblin — 3-Gear Local Champion Setup Card UI (`Low Gear` · `Average Gear` · `Big Gear`)
 * & Legacy `qwen2.5-coder*` 1-Click Upgrade Nudge
 *
 * Strictly CSP-clean (`document.createElement` DOM construction only, zero raw HTML injection or inline styles).
 * Renders 1 Crown-Jewel Hero Install Card for the detected Machine Gear plus a collapsed `<details>` Advanced drawer
 * containing vetted secondary choices (never surfacing the `gemma4:e2b` 7.48 GB swap trap on 8 GB Macs), and provides
 * a calm, dismissible 1-click upgrade hint when legacy `qwen2.5-coder*` is active on Local Ollama.
 */

export const LEGACY_QWEN25_CODER_RE = /^qwen2\.5-coder\b/i;
export const STORAGE_DISMISSED_QWEN25_NUDGE_KEY = 'vool_goblin_dismissed_qwen25_nudge_v1';

export function isLegacyQwen25CoderModel(modelName) {
  return LEGACY_QWEN25_CODER_RE.test(String(modelName || '').trim());
}

export function resolveLegacyQwen25UpgradeTarget({ advice = null, installedOllamaModels = [] } = {}) {
  const gear = advice?.gear || null;
  const installedList = Array.isArray(installedOllamaModels)
    ? installedOllamaModels.filter((m) => m && !m.is_embedding && typeof m.name === 'string')
    : [];
  const installedLowerMap = new Map(installedList.map((m) => [m.name.trim().toLowerCase(), m.name.trim()]));

  // Pick the machine's 3-Gear Qwen 3.5 champion (on Big Gear where champion is qwen3.8:27b, prefer an
  // installed qwen3.5:* or qwen3.8:* model first, otherwise offer qwen3.5:9b or the detected gear champion).
  let tag = 'qwen3.5:4b';
  let approxSizeGb = 3.1;
  let gearLabel = gear?.gear_label || '3-Gear Local';
  if (gear?.champion?.tag) {
    if (/^qwen3\.5:/i.test(gear.champion.tag)) {
      tag = gear.champion.tag;
      approxSizeGb = Number(gear.champion.approx_size_gb) || 3.1;
    } else {
      // Big Gear (champion qwen3.8:27b): prefer qwen3.5:9b as the 3-Gear qwen3.5 upgrade unless qwen3.8:27b is already installed
      const exactChampInstalled = installedLowerMap.get(String(gear.champion.tag).toLowerCase());
      if (exactChampInstalled) {
        tag = exactChampInstalled;
        approxSizeGb = Number(gear.champion.approx_size_gb) || 16.5;
      } else {
        tag = 'qwen3.5:9b';
        approxSizeGb = 6.1;
      }
    }
  } else {
    const installedQwen35 = installedList.find((m) => /^qwen3\.5:/i.test(m.name));
    if (installedQwen35) {
      tag = installedQwen35.name.trim();
      approxSizeGb = /:9b\b/i.test(tag) ? 6.1 : /:2b\b/i.test(tag) ? 2.5 : 3.1;
    }
  }

  const matchedInstalled = installedLowerMap.get(tag.toLowerCase()) || null;
  return {
    tag: matchedInstalled || tag,
    approx_size_gb: approxSizeGb,
    gear_id: gear?.gear_id || 'low',
    gear_label: gearLabel,
    already_installed: Boolean(matchedInstalled),
  };
}

export function renderLegacyQwen25UpgradeNudge({
  activeProviderName,
  activeModel,
  advice = null,
  installedOllamaModels = [],
  pullInFlight = false,
  pullModel = '',
  makeEl,
  onSwitchModel,
  onPullModel,
  onDismiss,
  storage = globalThis.localStorage,
}) {
  const cleanModel = String(activeModel || '').trim();
  if (activeProviderName !== 'ollama' || !isLegacyQwen25CoderModel(cleanModel)) {
    return null;
  }
  try {
    const dismissedVal = storage?.getItem?.(STORAGE_DISMISSED_QWEN25_NUDGE_KEY) || '';
    if (dismissedVal === '1' || (dismissedVal && dismissedVal.toLowerCase() === cleanModel.toLowerCase())) {
      return null;
    }
  } catch {
  }

  const target = resolveLegacyQwen25UpgradeTarget({ advice, installedOllamaModels });
  const isPullingTarget =
    Boolean(pullInFlight) && String(pullModel || '').trim().toLowerCase() === target.tag.toLowerCase();

  const strip = makeEl('div', {
    className: 'gpu-spill-warning-strip',
    attrs: {
      role: 'status',
      'data-legacy-qwen25-nudge': cleanModel,
      'data-recommended-qwen35': target.tag,
    },
  });
  strip.appendChild(
    makeEl(
      'span',
      {},
      `Tip: ${cleanModel} is a legacy model that can leak raw tool JSON or trigger tools on greetings. Upgrade to ${target.tag} (${target.gear_label} champion · ~${target.approx_size_gb} GB) for reliable native tool calling.`,
    ),
  );

  const acts = makeEl('div', { className: 'setup-rec-actions' });
  if (target.already_installed) {
    const switchBtn = makeEl(
      'button',
      {
        className: 'btn-primary-sm',
        attrs: { type: 'button', 'data-upgrade-switch-model': target.tag },
      },
      `Switch to ${target.tag}`,
    );
    switchBtn.addEventListener('click', () => onSwitchModel?.(target.tag));
    acts.appendChild(switchBtn);
  } else {
    const pullBtn = makeEl(
      'button',
      {
        className: 'btn-primary-sm',
        attrs: { type: 'button', 'data-upgrade-pull-model': target.tag },
      },
      isPullingTarget
        ? `Downloading ${target.tag}…`
        : `Pull ${target.tag} (~${target.approx_size_gb} GB)`,
    );
    pullBtn.disabled = isPullingTarget;
    pullBtn.addEventListener('click', () => onPullModel?.(target.tag, target.approx_size_gb));
    acts.appendChild(pullBtn);
  }

  const dismissBtn = makeEl(
    'button',
    {
      className: 'btn-sm',
      attrs: { type: 'button', 'data-dismiss-qwen25-nudge': '1' },
    },
    'Dismiss',
  );
  dismissBtn.addEventListener('click', () => {
    try {
      storage?.setItem?.(STORAGE_DISMISSED_QWEN25_NUDGE_KEY, cleanModel);
    } catch {
    }
    strip.remove();
    onDismiss?.(cleanModel);
  });
  acts.appendChild(dismissBtn);
  strip.appendChild(acts);
  return strip;
}

export function renderLocalGearChoicesSection({
  advice,
  choices = [],
  makeEl,
  renderPullOrQueueButton,
}) {
  const gear = advice?.gear || null;
  const wrap = makeEl('div', { className: 'setup-recs-grid setup-gear-layout' });

  if (!gear || !gear.champion) {
    for (const choice of choices) {
      const boxClass = choice.primary
        ? 'setup-rec-box is-best'
        : choice.optional_heavy
          ? 'setup-rec-box is-optional-heavy'
          : 'setup-rec-box';
      const box = makeEl('div', { className: boxClass });
      box.append(
        makeEl('span', { className: 'setup-rec-kicker' }, choice.badge),
        makeEl('span', { className: 'setup-rec-tag' }, `${choice.tag} (~${choice.approx_size_gb} GB)`),
        makeEl('span', { className: 'setup-rec-note' }, choice.note),
      );
      const recActs = makeEl('div', { className: 'setup-rec-actions' });
      recActs.appendChild(renderPullOrQueueButton(choice.tag, choice.approx_size_gb, Boolean(choice.primary)));
      box.appendChild(recActs);
      wrap.appendChild(box);
    }
    return wrap;
  }

  const champ = gear.champion;
  const heroBox = makeEl('div', {
    className: 'setup-rec-box is-best setup-gear-hero-box',
    attrs: { 'data-machine-gear': gear.gear_id },
  });
  const kickerRow = makeEl('div', { className: 'setup-actions-row' });
  kickerRow.append(
    makeEl('span', { className: 'setup-hw-badge' }, gear.gear_badge || gear.gear_label),
    makeEl('span', { className: 'setup-rec-kicker' }, '★ Recommended for This Machine · $0 Local'),
  );
  heroBox.append(
    kickerRow,
    makeEl('span', { className: 'setup-rec-tag' }, `${champ.tag} (~${champ.approx_size_gb} GB · ${Math.round((champ.safe_num_ctx || 8192) / 1024)}K ctx)`),
    makeEl('span', { className: 'setup-rec-note' }, champ.note),
  );
  if (gear.expectation_note) {
    heroBox.appendChild(makeEl('span', { className: 'field-help' }, gear.expectation_note));
  }
  const heroActs = makeEl('div', { className: 'setup-rec-actions' });
  heroActs.appendChild(renderPullOrQueueButton(champ.tag, champ.approx_size_gb, true));
  heroBox.appendChild(heroActs);
  wrap.appendChild(heroBox);

  const renderedTags = new Set([String(champ.tag).toLowerCase()]);
  const altItems = [];
  if (gear.advanced_alternative?.tag && !renderedTags.has(String(gear.advanced_alternative.tag).toLowerCase())) {
    renderedTags.add(String(gear.advanced_alternative.tag).toLowerCase());
    altItems.push({
      tag: gear.advanced_alternative.tag,
      label: gear.advanced_alternative.label || gear.advanced_alternative.tag,
      approx_size_gb: gear.advanced_alternative.approx_size_gb,
      note: gear.advanced_alternative.note,
    });
  }
  for (const c of choices) {
    if (!c?.tag || c.tag === 'gemma4:e2b') continue;
    const low = String(c.tag).toLowerCase();
    if (renderedTags.has(low)) continue;
    renderedTags.add(low);
    altItems.push({
      tag: c.tag,
      label: c.badge || c.tag,
      approx_size_gb: c.approx_size_gb,
      note: c.note,
    });
  }

  if (altItems.length > 0) {
    const advDrawer = document.createElement('details');
    advDrawer.className = 'setup-advanced-gear-drawer';
    const primaryAlt = altItems[0];
    advDrawer.appendChild(
      makeEl(
        'summary',
        { className: 'setup-rec-kicker' },
        `Advanced: alternative local model for this machine (${primaryAlt.tag} · ~${primaryAlt.approx_size_gb} GB)`,
      ),
    );
    for (const item of altItems) {
      const altBox = makeEl('div', { className: 'setup-rec-box is-optional-heavy' });
      altBox.append(
        makeEl('span', { className: 'setup-rec-tag' }, `${item.tag} (~${item.approx_size_gb} GB)`),
        makeEl('span', { className: 'setup-rec-note' }, item.note || item.label),
      );
      const altActs = makeEl('div', { className: 'setup-rec-actions' });
      altActs.appendChild(renderPullOrQueueButton(item.tag, item.approx_size_gb, false));
      altBox.appendChild(altActs);
      advDrawer.appendChild(altBox);
    }
    wrap.appendChild(advDrawer);
  }

  return wrap;
}
