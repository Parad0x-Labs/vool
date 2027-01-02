/**
 * VOOL CLI v1.2 — Zero-Jargon 4-Choice Wizard, VOOL Spark, 2026-12-29 Gift Redemption, Gear & Doctor (`< 400` LOC)
 */
import { APP_VERSION } from '../config.mjs';
import { sanitizeTerminalText } from './cli_ansi_ui.mjs';
import { parseSparkTierSelection, shouldAutoOpenSparkBrowser } from './cli_args.mjs';

export const GIFT_TERMS_VERSION = '2026-12-29';
export const PAIR_POLL_INTERVAL_MS = 1500;
export const PAIR_POLL_MAX_ATTEMPTS = 600; // Full 15-minute pairing TTL (600 * 1.5s = 900s)

function extractCleanGiftCode(raw) {
  let s = String(raw || '').trim();
  const idx = s.indexOf('gift=');
  if (idx >= 0) { try { s = decodeURIComponent(s.slice(idx + 5).split('&')[0] || ''); } catch {} }
  return s.trim();
}

export async function pullLocalChampionWithProgress(bridge, modelTag, ui) {
  const s = ui.errStyle;
  const safeTag = sanitizeTerminalText(modelTag, { singleLine: true });
  ui.stderr.write(`${s.cyan('⬇')} Pulling local model ${s.bold(safeTag)} (100% local, $0 inference)…\n`);
  let pullErr = null, lastPct = -1;

  await bridge.streamSse('/api/ollama/pull', { model: modelTag }, (ev, data) => {
    if (ev === 'error') { pullErr = data?.error || 'Local model pull failed.'; return; }
    if (ev !== 'progress') return;
    const pct = typeof data?.percent === 'number' ? Math.max(0, Math.min(100, Math.round(data.percent))) : null;
    const status = sanitizeTerminalText(data?.status || 'Downloading…', { singleLine: true });
    if (ui.stderr.isTTY && ui.stdout.isTTY && !ui.jsonMode) {
      const filled = pct !== null ? Math.round((pct / 100) * 20) : 0;
      const bar = pct !== null ? `[${'█'.repeat(filled)}${'░'.repeat(20 - filled)}] ${String(pct).padStart(3, ' ')}%` : '[⋯]';
      ui.stderr.write(`\r\x1b[2K  ${s.cyan(bar)} ${s.dim(status.slice(0, 56))}`);
    } else if (pct !== null && pct !== lastPct && pct % 25 === 0) {
      lastPct = pct;
      ui.stderr.write(`  [${pct}%] ${status}\n`);
    }
  });
  if (ui.stderr.isTTY && ui.stdout.isTTY && !ui.jsonMode) ui.stderr.write('\n');
  if (pullErr) {
    ui.stderr.write(`${s.red('✗')} ${sanitizeTerminalText(pullErr, { singleLine: true })}\n`);
    return { ok: false, error: pullErr };
  }
  await bridge.request('PATCH', '/api/settings', { default_provider: 'ollama', default_model: modelTag, default_routing_mode: 'pinned', onboarding_completed: true });
  ui.stderr.write(`${s.green('✓')} Local Champion ${s.bold(safeTag)} is ready.\n`);
  return { ok: true, model: modelTag };
}

export async function runVoolGearCommand({ bridge, args, ui }) {
  const [advRes, scanRes] = await Promise.all([
    bridge.request('GET', '/api/setup/hardware-advice'),
    bridge.request('POST', '/api/setup/scan-local', { auto_connect: false }),
  ]);
  const advice = advRes.json || {}, scan = scanRes.json || {};
  const hw = advice.hardware || {}, gear = advice.gear || advice.local_gear || {}, champ = gear.champion || {};
  const installed = Array.isArray(scan.engines?.ollama?.models) ? scan.engines.ollama.models : [];
  const champInstalled = champ.tag ? installed.some((m) => String(m.name || m).split(':')[0] === champ.tag.split(':')[0] || m.name === champ.tag) : false;

  if (args.json) {
    ui.emitJsonl({
      type: 'gear_report', gear_id: gear.gear_id || 'low', gear_label: gear.gear_label || 'Low Gear', gear_badge: gear.gear_badge || null,
      hardware: { platform: hw.platform, arch: hw.arch, cpu_model: hw.cpu_model || null, total_ram_gb: hw.total_ram_gb ?? null, gpu_model: hw.gpu_model || null, gpu_vram_gb: hw.gpu_vram_gb ?? null, gpu_backend: hw.gpu_backend || null },
      recommended_model: champ.tag || null, approx_size_gb: champ.approx_size_gb ?? null,
      installed: champInstalled, ollama_reachable: Boolean(scan.engines?.ollama?.reachable), pull_command: champ.tag ? 'vool gear --pull' : null,
    });
    return 0;
  }

  const s = ui.style, clean = (v) => sanitizeTerminalText(v ?? '', { singleLine: true });
  const vramGb = hw.gpu_vram_gb ?? hw.vram_gb ?? hw.dedicated_vram_gb ?? null;
  const vramPart = vramGb != null ? `${vramGb} GB · ` : '';
  const accel = hw.gpu_model ? `${clean(hw.gpu_model)} (${vramPart}${clean(hw.gpu_backend || 'GPU')})` : hw.gpu_backend === 'apple_metal_unified' ? 'Apple Silicon Unified Metal GPU' : 'CPU / Integrated GPU';
  ui.stdout.write(`${s.bold('VOOL 3-Gear Hardware Envelope')}\n`);
  ui.stdout.write(`  Tier:        ${s.cyan(clean(gear.gear_badge || gear.gear_label || 'Low Gear'))}\n`);
  ui.stdout.write(`  CPU / RAM:   ${clean(hw.cpu_model || hw.arch || process.arch)} · ${hw.total_ram_gb ?? '?'} GB RAM\n`);
  ui.stdout.write(`  Accelerator: ${accel}\n`);
  ui.stdout.write(`  Champion:    ${s.bold(clean(champ.tag || 'qwen3.5:4b'))} (~${champ.approx_size_gb ?? 3.1} GB) — ${clean(champ.label || '3-Gear Local Champion')}\n`);
  ui.stdout.write(`  Pull Status: ${champInstalled ? s.green('✓ Installed locally') : s.yellow('Not pulled yet — run: vool gear --pull')}\n`);

  if (args.pull && champ.tag) return (await pullLocalChampionWithProgress(bridge, champ.tag, ui)).ok ? 0 : 1;
  return 0;
}

export async function runEmailOtpLogin({ bridge, emailArg = null, ui }) {
  const s = ui.errStyle;
  const email = (emailArg || (await ui.reader.readLine('Enter your email for VOOL Spark 6-digit OTP: ', ui.stderr)) || '').trim();
  if (!email || !email.includes('@')) { ui.stderr.write(`${s.red('✗')} Valid email address is required.\n`); return 1; }
  const startRes = await bridge.request('POST', '/api/vool-cloud/auth/email/start', { email });
  if (!startRes.ok || !startRes.json?.ok || !startRes.json?.challenge_id) {
    ui.stderr.write(`${s.red('✗')} Failed to send OTP: ${sanitizeTerminalText(startRes.json?.error || startRes.json?.message || `HTTP ${startRes.status}`, { singleLine: true })}\n`);
    return 1;
  }
  ui.stderr.write(`${s.green('✓')} Sent 6-digit code to ${sanitizeTerminalText(email, { singleLine: true })}.\n`);
  const otp = ((await ui.reader.readLine('Enter 6-digit OTP code: ', ui.stderr)) || '').trim().replace(/\s+/g, '');
  if (!otp) { ui.stderr.write(`${s.red('✗')} OTP verification cancelled.\n`); return 1; }
  const verRes = await bridge.request('POST', '/api/vool-cloud/auth/email/verify', { challenge_id: startRes.json.challenge_id, otp_code: otp });
  if (!verRes.ok || !verRes.json?.ok) {
    ui.stderr.write(`${s.red('✗')} OTP verification failed: ${sanitizeTerminalText(verRes.json?.error || verRes.json?.message || `HTTP ${verRes.status}`, { singleLine: true })}\n`);
    return 1;
  }
  await bridge.request('PATCH', '/api/settings', { default_provider: 'vool_cloud', default_model: 'vool/mind', default_routing_mode: 'pinned', onboarding_completed: true });
  ui.stderr.write(`${s.green('✓')} Signed in to VOOL Spark (${Number(verRes.json.pass?.units_remaining ?? 0).toLocaleString('en-US')} Units) · Active mode: VOOL Mind.\n`);
  return 0;
}

export async function runGiftRedeemCommand({ bridge, rawCodeArg = null, ui, args = {} }) {
  const s = ui.errStyle;
  let rawInput = extractCleanGiftCode(rawCodeArg);
  if (!rawInput) {
    if (!ui.stdin?.isTTY) {
      ui.stderr.write(`${s.red('✗')} Provide a VOOL Spark gift code (vool spark redeem <code-or-link>).\n`);
      return 1;
    }
    rawInput = extractCleanGiftCode(await ui.reader.readHiddenSecret('Paste VOOL Spark Gift Code (hidden): ', ui.stderr));
  }
  if (!rawInput) { ui.stderr.write(`${s.red('✗')} No VOOL Spark gift code entered.\n`); return 1; }

  let prevRes = await bridge.request('POST', '/api/vool-cloud/gifts/preview', { gift_code: rawInput });
  if (prevRes.status === 404 && prevRes.json?.error === 'Not found.') {
    prevRes = await bridge.request('POST', '/api/vool-cloud/gift/preview', { gift_code: rawInput });
  }
  if (!prevRes.ok || !prevRes.json?.ok) {
    ui.stderr.write(`${s.red('✗')} Gift preview failed: ${sanitizeTerminalText(prevRes.json?.message || prevRes.json?.error || `HTTP ${prevRes.status}`, { singleLine: true })}\n`);
    return 1;
  }

  const packName = sanitizeTerminalText(prevRes.json.pack_name || `VOOL Spark Gift Card ($${prevRes.json.pack_usdc || '?'})`, { singleLine: true });
  const unitsFmt = Number(prevRes.json.spark_units || 0).toLocaleString('en-US');
  ui.stderr.write(
    `\n${s.bold('VOOL Spark Gift Card Preview')}\n` +
    `  Pack:   ${s.cyan(packName)} (+${unitsFmt} VOOL Spark · Never expires)\n` +
    `  Terms:  ${s.bold(`TERMS_VERSION = "${GIFT_TERMS_VERSION}"`)} (https://vool.dev/terms — durable-medium notice)\n` +
    `  Notice: Instant digital delivery into non-transferable VOOL Spark compute credits in OS Keychain;\n` +
    `          one-time final sale / non-refundable once redeemed.\n`,
  );

  if (args.consentYes === true) {
    ui.stderr.write(`${s.green('✓')} Accepted TERMS_VERSION "${GIFT_TERMS_VERSION}" via --accept-terms.\n`);
  } else if (!ui.stdin?.isTTY) {
    ui.stderr.write(`${s.red('✗')} Non-interactive session (!stdin.isTTY): pass --accept-terms after reviewing TERMS_VERSION "${GIFT_TERMS_VERSION}" to redeem.\n`);
    return 1;
  } else {
    const confirmAns = await ui.reader.readLine(`Accept TERMS_VERSION "${GIFT_TERMS_VERSION}" (instant delivery & final-sale consent) and redeem now? [y/N]: `, ui.stderr);
    if (!confirmAns || !/^y(?:es)?$/i.test(confirmAns.trim())) {
      ui.stderr.write(`${s.yellow('✗')} Gift redemption cancelled (explicit "${GIFT_TERMS_VERSION}" consent required; code was NOT redeemed).\n`);
      return 1;
    }
  }

  const payload = { gift_code: rawInput, consent_accepted: true, terms_version: GIFT_TERMS_VERSION };
  let redRes = await bridge.request('POST', '/api/vool-cloud/gifts/redeem', payload);
  if (redRes.status === 404 && redRes.json?.error === 'Not found.') {
    redRes = await bridge.request('POST', '/api/vool-cloud/gift/redeem', payload);
  }
  if (!redRes.ok || !redRes.json?.ok) {
    ui.stderr.write(`${s.red('✗')} Gift redemption failed: ${sanitizeTerminalText(redRes.json?.message || redRes.json?.error || `HTTP ${redRes.status}`, { singleLine: true })}\n`);
    return 1;
  }

  const curSettings = (await bridge.request('GET', '/api/settings')).json?.settings || {};
  if (!curSettings.default_model) {
    await bridge.request('PATCH', '/api/settings', { default_provider: 'vool_cloud', default_model: 'vool/mind', onboarding_completed: true });
  }

  const added = Number(redRes.json.spark_units_added || 0), totalRem = Number(redRes.json.pass?.units_remaining ?? added);
  if (args.json) {
    ui.emitJsonl({
      type: 'gift_redeemed', ok: true, terms_version: GIFT_TERMS_VERSION, gift_id: redRes.json.gift_id || null,
      spark_units_added: added, units_remaining: totalRem, created_new_pass: Boolean(redRes.json.created_new_pass), never_expires: true,
    });
  } else {
    ui.stdout.write(`${ui.style.green('✓')} Redeemed +${added.toLocaleString('en-US')} VOOL Spark into OS Keychain (${totalRem.toLocaleString('en-US')} Units available · never expires).\n`);
  }
  return 0;
}

export async function runHeadlessPairPoll({
  bridge, ui, wait = false, tier = 'pro', amountUsdc = null, dryRun = true,
  pollMaxAttempts = PAIR_POLL_MAX_ATTEMPTS, pollIntervalMs = PAIR_POLL_INTERVAL_MS,
}) {
  const reqBody = { dry_run: Boolean(dryRun), tier: tier || 'pro', ...(amountUsdc ? { amount_usdc: amountUsdc } : {}) };
  const pairRes = await bridge.request('POST', '/api/vool-cloud/pair/start', reqBody);
  if (!pairRes.ok || !pairRes.json?.ok || !pairRes.json?.pair_url) return null;
  const info = {
    pair_code: pairRes.json.pair_code, verify_tag: pairRes.json.verify_tag || null,
    pair_url: pairRes.json.pair_url, expires_at: pairRes.json.expires_at || null,
    tier: reqBody.tier, ...(amountUsdc ? { amount_usdc: amountUsdc } : {}), browser_opened: !reqBody.dry_run,
  };
  if (!wait) return info;

  const hdr = !reqBody.dry_run ? 'Opened VOOL Spark checkout in your browser (or open on any device):' : 'Open this URL on any phone/laptop browser to pair this terminal:';
  ui.stderr.write(`\n${hdr}\n  ${ui.errStyle.cyan(sanitizeTerminalText(info.pair_url, { singleLine: true }))}\n`);
  if (info.verify_tag) ui.stderr.write(`  Verify Tag:  ${ui.errStyle.bold(sanitizeTerminalText(info.verify_tag, { singleLine: true }))}\n`);
  ui.startSpinner('Waiting up to 15m for browser checkout/pairing confirmation (Ctrl+C to cancel)…');
  try {
    for (let i = 0; i < pollMaxAttempts; i += 1) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      const poll = await bridge.request('POST', '/api/vool-cloud/pair/poll', {});
      if (poll.json?.paired) {
        ui.stopSpinner();
        await bridge.request('PATCH', '/api/settings', { default_provider: 'vool_cloud', default_model: 'vool/mind', default_routing_mode: 'pinned', onboarding_completed: true });
        ui.stderr.write(`${ui.errStyle.green('✓')} Paired VOOL Spark (${Number(poll.json.pass?.units_remaining ?? 0).toLocaleString('en-US')} Units available).\n`);
        return { ...info, paired: true, pass: poll.json.pass };
      }
      if (poll.json?.confirm_overwrite_required) {
        ui.stopSpinner();
        const ans = await ui.reader.readLine(`Replace active funded VOOL Spark pass (${poll.json.existing_units_remaining || 0} Units) on this machine? [y/N]: `, ui.stderr);
        const fin = await bridge.request('POST', '/api/vool-cloud/pair/poll', ans && /^y(?:es)?$/i.test(ans.trim()) ? { confirm_overwrite: true } : { cancel_overwrite: true });
        return fin.json?.paired ? { ...info, paired: true, pass: fin.json.pass } : info;
      }
      if (poll.json?.active === false) break;
    }
  } finally {
    ui.stopSpinner();
  }
  ui.stderr.write(`${ui.errStyle.yellow('✗')} VOOL Spark browser pairing session expired after 15 minutes — run 'vool spark buy' or 'vool spark pair' to start a fresh session.\n`);
  return { ...info, expired: true };
}

export async function runVoolSparkCommand({ bridge, args, ui, env = process.env, pollOpts = null }) {
  const action = String(args.subArgs[0] || 'status').toLowerCase();
  if (action === 'otp') return runEmailOtpLogin({ bridge, emailArg: args.email || args.subArgs[1] || null, ui });
  if (action === 'buy' || action === 'login' || action === 'pair') {
    if (action === 'login' && (args.email || String(args.subArgs[1] || '').includes('@'))) {
      return runEmailOtpLogin({ bridge, emailArg: args.email || args.subArgs[1] || null, ui });
    }
    const tierSpec = parseSparkTierSelection(args.subArgs.slice(1), args.tier);
    if (!tierSpec.ok) {
      ui.stderr.write(`${ui.errStyle.red('[ERROR]')} ${sanitizeTerminalText(tierSpec.error, { singleLine: true })}\n`);
      return 2;
    }
    const noWait = Boolean(args.noWait || args.subArgs.includes('--no-wait'));
    const wait = !args.json && Boolean(ui.stdin?.isTTY) && !noWait;
    const dryRun = !shouldAutoOpenSparkBrowser({ stdin: ui.stdin, env, args });
    const info = await runHeadlessPairPoll({ bridge, ui, wait, tier: tierSpec.tier, amountUsdc: tierSpec.amount_usdc, dryRun, ...(pollOpts || {}) });
    if (args.json) { ui.emitJsonl({ type: 'spark_pair', ok: Boolean(info?.pair_url), ...(info || {}) }); return info?.pair_url ? 0 : 1; }
    if (!wait && info?.pair_url) {
      ui.stdout.write(`  Pair URL:    ${ui.style.cyan(sanitizeTerminalText(info.pair_url, { singleLine: true }))}\n`);
      if (info.verify_tag) ui.stdout.write(`  Verify Tag:  ${ui.style.bold(sanitizeTerminalText(info.verify_tag, { singleLine: true }))}\n`);
      return 0;
    }
    return info?.paired ? 0 : 1;
  }
  if (action === 'redeem') return runGiftRedeemCommand({ bridge, rawCodeArg: args.subArgs[1] || null, ui, args });
  if (action.startsWith('vool-gift-') || action.includes('gift=')) return runGiftRedeemCommand({ bridge, rawCodeArg: args.subArgs[0], ui, args });
  if (action === 'signout' || action === 'logout') {
    const r = await bridge.request('POST', '/api/vool-cloud/signout', {});
    if (!r.ok || !r.json?.ok) { ui.stderr.write(`${ui.errStyle.red('✗')} Sign-out failed: ${sanitizeTerminalText(r.json?.error || `HTTP ${r.status}`, { singleLine: true })}\n`); return 1; }
    if (args.json) ui.emitJsonl({ type: 'spark_signout', ok: true, configured: false });
    else ui.stdout.write(`${ui.style.green('✓')} Signed out of VOOL Spark on this device.\n`);
    return 0;
  }
  if (action === 'rotate-key') {
    const r = await bridge.request('POST', '/api/vool-cloud/rotate-key', {});
    if (!r.ok || !r.json?.ok) { ui.stderr.write(`${ui.errStyle.red('✗')} Key rotation failed: ${sanitizeTerminalText(r.json?.message || r.json?.error || `HTTP ${r.status}`, { singleLine: true })}\n`); return 1; }
    if (args.json) ui.emitJsonl({ type: 'spark_key_rotated', ok: true, rotated: true, revoked_credentials_count: Number(r.json.revoked_credentials_count || 1) });
    else ui.stdout.write(`${ui.style.green('✓')} Rotated VOOL Spark device key in OS Keychain.\n`);
    return 0;
  }
  if (action !== 'status') {
    ui.stderr.write(`${ui.errStyle.red('[ERROR]')} Unknown spark subcommand "${sanitizeTerminalText(action, { singleLine: true })}". Expected: status, buy, pair, login, otp, redeem, rotate-key, or signout.\n`);
    return 2;
  }

  const [stRes, setRes] = await Promise.all([bridge.request('GET', '/api/vool-cloud/status'), bridge.request('GET', '/api/settings')]);
  const st = stRes.json || {}, settings = setRes.json?.settings || {}, pass = st.pass;
  const rawMode = settings.default_routing_mode === 'vool_hybrid' ? 'VOOL Hybrid' : settings.default_provider === 'vool_cloud' ? 'VOOL Mind' : settings.default_provider || 'local';
  const activeMode = sanitizeTerminalText(rawMode, { singleLine: true });
  if (args.json) {
    ui.emitJsonl({ type: 'spark_status', configured: Boolean(st.configured), active_mode: activeMode, pass: pass || null, pair_url: null, pair_code: null, verify_tag: null });
    return 0;
  }
  const s = ui.style;
  ui.stdout.write(`${s.bold('VOOL Spark Status')}\n  Active Mode: ${s.cyan(activeMode)}\n`);
  if (st.configured && pass) {
    const safeTier = sanitizeTerminalText(String(pass.tier || 'starter').toUpperCase(), { singleLine: true });
    const uRem = Number(pass.units_remaining || 0), uTot = Number(pass.units_total || 0);
    const pct = uTot > 0 ? Math.max(0, Math.min(100, Math.round(pass.overall_pct_remaining ?? ((uRem / uTot) * 100)))) : 0;
    ui.stdout.write(uTot <= 0
      ? `  Balance:     ${s.yellow('0 VOOL Spark')} (Account linked · 0% fuel — top up or redeem a Gift Card below)\n`
      : `  Balance:     ${s.green(`${uRem.toLocaleString('en-US')} / ${uTot.toLocaleString('en-US')} VOOL Spark`)} (${safeTier} · ${pct}% fuel)\n`);
  } else {
    ui.stdout.write(`  Balance:     ${s.yellow('Not signed in yet')} (run 'vool spark otp', 'vool spark pair', or 'vool spark redeem <code-or-link>')\n`);
  }
  ui.stdout.write(`  Top-Up / Gift: https://vool.dev/spark\n`);
  return 0;
}

export async function runFirstRunSetupWizard({ bridge, ui }) {
  const s = ui.errStyle;
  const [setRes, advRes, scanRes] = await Promise.all([bridge.request('GET', '/api/settings'), bridge.request('GET', '/api/setup/hardware-advice'), bridge.request('POST', '/api/setup/scan-local', { auto_connect: false })]);
  const settingsInfo = setRes.json || {}, gear = advRes.json?.gear || advRes.json?.local_gear || {}, champTag = gear.champion?.tag || 'qwen3.5:4b', scan = scanRes.json || {};
  const detected = [
    settingsInfo.vool_cloud_configured ? 'VOOL Spark ✓' : null,
    settingsInfo.openrouter_configured ? 'OpenRouter Key ✓' : null,
    scan.ready ? `Local (${scan.ready_model}) ✓` : scan.engines?.ollama?.reachable ? 'Local Ollama ✓' : null,
  ].filter(Boolean);

  ui.stderr.write(`\n${s.bold(`Welcome to VOOL CLI v${APP_VERSION}`)} · Detected ${s.cyan(gear.gear_badge || gear.gear_label || '3-Gear Workstation')}\n`);
  if (detected.length > 0) ui.stderr.write(`  Existing setup found: ${s.green(detected.join(' · '))}\n`);
  ui.stderr.write(
    `\n  ${s.bold('[1]')} VOOL Mind (Adaptive Cloud — sign in via 6-digit Email OTP, headless browser pair code, or redeem a VOOL-GIFT-... card)\n` +
    `  ${s.bold('[2]')} VOOL Hybrid ($0 Local Hands + VOOL Mind Cloud Brain — auto-selects your machine's 3-Gear Local Champion: ${champTag})\n` +
    `  ${s.bold('[3]')} $0 Pure Local (100% offline, 0 WAN packets — 1-key in-terminal progress bar to start/pull ${champTag})\n` +
    `  ${s.bold('[4]')} BYOK OpenRouter (masked hidden-echo paste straight into OS Keychain — never stored in shell history or argv!)\n\n`,
  );

  const pick = await ui.reader.readSingleChoiceKey('Choose [1-4]: ', ui.stderr, ['1', '2', '3', '4']);
  if (!pick) return { configured: false };

  if (pick === '1') {
    if (!settingsInfo.vool_cloud_configured) {
      ui.stderr.write('  [e] 6-digit Email OTP   [p] Headless Browser Pair Link   [g] Redeem VOOL-GIFT-... Card\n');
      const sub = await ui.reader.readSingleChoiceKey('Sign-in method [e/p/g]: ', ui.stderr, ['e', 'p', 'g']);
      if (sub === 'e') await runEmailOtpLogin({ bridge, ui });
      else if (sub === 'p') await runHeadlessPairPoll({ bridge, ui, wait: true });
      else if (sub === 'g') await runGiftRedeemCommand({ bridge, ui });
    } else {
      await bridge.request('PATCH', '/api/settings', { default_provider: 'vool_cloud', default_model: 'vool/mind', default_routing_mode: 'pinned', onboarding_completed: true });
    }
    return { configured: true, mode: 'mind', model: 'vool/mind' };
  }
  if (pick === '2') {
    const localModel = scan.ready_model || champTag, localProv = scan.ready_provider || 'ollama';
    if (!scan.ready && scan.engines?.ollama?.reachable) {
      if ((await ui.reader.readSingleChoiceKey(`Pull 3-Gear Local Champion (${sanitizeTerminalText(champTag, { singleLine: true })}) now? [y/n]: `, ui.stderr, ['y', 'n'])) === 'y') {
        await pullLocalChampionWithProgress(bridge, champTag, ui);
      }
    }
    if (!settingsInfo.vool_cloud_configured) {
      ui.stderr.write('  Connect VOOL Spark for Hybrid cloud escalations: [e] Email OTP  [p] Browser Pair  [g] Gift Card  [s] Skip\n');
      const sub = await ui.reader.readSingleChoiceKey('VOOL Spark setup [e/p/g/s]: ', ui.stderr, ['e', 'p', 'g', 's']);
      if (sub === 'e') await runEmailOtpLogin({ bridge, ui });
      else if (sub === 'p') await runHeadlessPairPoll({ bridge, ui, wait: true });
      else if (sub === 'g') await runGiftRedeemCommand({ bridge, ui });
    }
    await bridge.request('PATCH', '/api/settings', { default_provider: localProv, default_model: localModel, default_routing_mode: 'vool_hybrid', onboarding_completed: true });
    return { configured: true, mode: 'hybrid', model: localModel };
  }
  if (pick === '3') {
    if (scan.ready && scan.ready_model) {
      await bridge.request('PATCH', '/api/settings', { default_provider: scan.ready_provider || 'ollama', default_model: scan.ready_model, default_routing_mode: 'pinned', onboarding_completed: true });
      ui.stderr.write(`${s.green('✓')} Connected to local model ${s.bold(sanitizeTerminalText(scan.ready_model, { singleLine: true }))} ($0 · 0 WAN packets).\n`);
      return { configured: true, mode: 'local', model: scan.ready_model };
    }
    if (!scan.engines?.ollama?.reachable) await bridge.request('POST', '/api/setup/start-local-engine', { engine: 'ollama' }).catch(() => null);
    return { configured: (await pullLocalChampionWithProgress(bridge, champTag, ui)).ok, mode: 'local', model: champTag };
  }

  const keyVal = await ui.reader.readHiddenSecret('Paste OpenRouter API Key (hidden, saved straight to OS Keychain): ', ui.stderr);
  if (!keyVal) return { configured: false };
  const saveRes = await bridge.request('POST', '/api/secrets', { key: 'openrouter_api_key', value: keyVal });
  if (!saveRes.ok) {
    ui.stderr.write(`${s.red('✗')} Failed to save key: ${sanitizeTerminalText(saveRes.json?.error || `HTTP ${saveRes.status}`, { singleLine: true })}\n`);
    return { configured: false };
  }
  const firstOrModel = (await bridge.request('GET', '/api/models?provider=openrouter')).json?.models?.[0]?.name || 'openai/gpt-4o-mini';
  await bridge.request('PATCH', '/api/settings', { default_provider: 'openrouter', default_model: firstOrModel, default_routing_mode: 'pinned', onboarding_completed: true });
  ui.stderr.write(`${s.green('✓')} Saved OpenRouter key in ${saveRes.json?.secrets_status?.storage || 'OS Keychain'}.\n`);
  return { configured: true, mode: 'byok', model: firstOrModel };
}

export async function runVoolDoctorCommand({ bridge, args, ui }) {
  const [healthRes, setRes, advRes, scanRes] = await Promise.all([
    bridge.request('GET', '/healthz'),
    bridge.request('GET', '/api/settings'),
    bridge.request('GET', '/api/setup/hardware-advice'),
    bridge.request('POST', '/api/setup/scan-local', { auto_connect: false }),
  ]);
  const h = healthRes.json || {}, st = setRes.json || {}, gear = advRes.json?.gear || advRes.json?.local_gear || {}, scan = scanRes.json || {};
  const directReady = ['gemini', 'groq', 'anthropic', 'openai', 'deepseek', 'xai'].filter((id) => Boolean(st.secrets_status?.[`${id}_api_key`]));
  const report = {
    ok: Boolean(h.ok), version: APP_VERSION, bridge_mode: bridge.mode, node_version: process.version,
    pq_tls_supported: Boolean(h.post_quantum?.pq_tls_supported ?? st.post_quantum?.pq_tls_supported),
    secret_storage: st.secrets_status?.storage || 'unknown',
    vool_spark_configured: Boolean(st.vool_cloud_configured), openrouter_configured: Boolean(st.openrouter_configured),
    direct_providers_configured: directReady,
    local_gear: gear.gear_badge || gear.gear_label || 'Low Gear', recommended_local_model: gear.champion?.tag || null,
    local_ready: Boolean(scan.ready), local_ready_model: scan.ready_model || null, ollama_reachable: Boolean(scan.engines?.ollama?.reachable),
  };
  if (args.json) {
    const rType = args.subcommand === 'doctor' ? 'doctor_report' : 'status_report';
    ui.emitJsonl({ type: rType, ...report });
    return report.ok ? 0 : 1;
  }
  const s = ui.style, clean = (v) => sanitizeTerminalText(v ?? '', { singleLine: true });
  const directSummary = directReady.length > 0 ? ` · Direct=${clean(directReady.join(','))}` : '';
  ui.stdout.write(
    `${s.bold(`VOOL Status v${APP_VERSION}`)} (${clean(bridge.mode)} loopback engine)\n` +
    `  Node & SQLite: ${s.green(`✓ ${clean(report.node_version)} (built-in node:sqlite + WAL)`)}\n` +
    `  Secret Store:  ${s.cyan(clean(report.secret_storage))}\n` +
    `  PQ-TLS Ready:  ${report.pq_tls_supported ? s.green('✓ X25519MLKEM768 supported') : s.yellow('Classical TLS 1.3')}\n` +
    `  3-Gear Tier:   ${s.cyan(clean(report.local_gear))} -> Champion ${s.bold(clean(report.recommended_local_model || 'qwen3.5:4b'))}\n` +
    `  Providers:     VOOL Spark=${report.vool_spark_configured ? '✓' : '–'} · Local=${report.local_ready ? `✓ (${clean(report.local_ready_model)})` : '–'} · OpenRouter=${report.openrouter_configured ? '✓' : '–'}${directSummary}\n`,
  );
  return report.ok ? 0 : 1;
}
