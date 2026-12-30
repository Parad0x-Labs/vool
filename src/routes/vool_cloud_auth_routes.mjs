/**
 * VOOL Spark — Desktop Account, Email OTP, 1-Click Browser Pairing, Key Rotation & Sign-Out Routes
 *
 * Extracted from `src/server.mjs` under the `< 100,000` LOC Anti-Monolith Architecture (`<= 400` LOC).
 * Strictly user-triggered (`0` cold-boot WAN packets); rotates `_internal_vool_session_salt` on sign-out.
 */
import { spawn } from 'node:child_process';
import { rotateVoolSessionSalt } from '../cloud/session_identity.mjs';
import { APP_VERSION } from '../config.mjs';

export function sanitizePassStatus(p) {
  if (!p || typeof p !== 'object') return null;
  return {
    pass_id: p.pass_id || null,
    tier: p.tier || 'starter',
    auth_mode: p.auth_mode || 'anon',
    status: p.status || 'active',
    expires_at: p.expires_at || null,
    rollover_until: p.rollover_until || null,
    rollover_active: Boolean(p.rollover_active),
    units_total: Number(p.units_total || 0),
    units_remaining: Number(p.units_remaining || 0),
    burst_units_remaining: Number(p.burst_units_remaining || 0),
    overall_pct_remaining: Number(p.overall_pct_remaining ?? 100),
    starter_pct_remaining: p.starter_pct_remaining ?? null,
    daily_fast_pct_remaining: Number(p.daily_fast_pct_remaining ?? p.overall_pct_remaining ?? 100),
    frontier_bank_pct_remaining: Number(p.frontier_bank_pct_remaining ?? p.overall_pct_remaining ?? 100),
    fuel_mode: p.fuel_mode === 'cruise' ? 'cruise' : 'normal',
    no_time_throttles: p.no_time_throttles !== undefined ? Boolean(p.no_time_throttles) : true,
    daily_reset_at_utc: p.daily_reset_at_utc || p.resets_at_utc || null,
    resets_at_utc: p.resets_at_utc || p.daily_reset_at_utc || null,
    cache_hit_pct: Number(p.cache_hit_pct ?? p.session_cache_hit_pct ?? 0),
    active_streams: Number(p.active_streams || 0),
    total_requests: Number(p.total_requests || 0),
    devices_connected: Number(p.devices_connected || 0),
  };
}

export async function handleVoolCloudAuthRoutes(ctx) {
  const {
    method, pathname, req, res, db, config, overrides, secretStore, voolCloud,
    vcOrigin, vcFetch, actionPinSecretKey, readJsonBody, sendJson, getSecretsStatus,
    readPendingIntentsMap, getLatestPendingIntent, clearPendingIntents,
    saveClaimedSparkToken, fetchLiveSanitizedPass, findBlindKeychainWallets,
    getActiveCloudPairing, setActiveCloudPairing,
  } = ctx;

  const osDesktopLabel =
    process.platform === 'darwin' ? 'macOS Desktop' : process.platform === 'win32' ? 'Windows Desktop' : 'Linux Desktop';

  const launchExternalBrowser = (href, dryRun = false) => {
    if (dryRun || overrides.openUrlDryRun) return;
    const [bin, bArgs] =
      process.platform === 'darwin'
        ? ['/usr/bin/open', [href]]
        : process.platform === 'win32'
          ? ['rundll32', ['url.dll,FileProtocolHandler', href]]
          : ['xdg-open', [href]];
    const child = spawn(bin, bArgs, {
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
  };

  if (method === 'GET' && pathname === '/api/vool-cloud/status') {
    const tok = secretStore.getSecret('vool_cloud_token');
    const wallets = findBlindKeychainWallets();
    const pMap = readPendingIntentsMap();
    const baseMeta = {
      wallets,
      action_pin_configured: Boolean(db.isActionPinEnrolled?.() || secretStore.hasSecret(actionPinSecretKey)),
      pending_intent: getLatestPendingIntent(),
      pending_intents: { solana: pMap.solana || null, base: pMap.base || null },
    };
    if (!tok) return sendJson(res, 200, { ok: true, configured: false, pass: null, ...baseMeta });
    try {
      const r = await vcFetch(`${vcOrigin}/v1/pass/status`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${tok}` },
        signal: AbortSignal.timeout(6000),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 401 || r.status === 403) {
        return sendJson(res, 200, {
          ok: true, configured: true, pass: { status: 'revoked', units_remaining: 0, units_total: 0 }, error: null, ...baseMeta,
        });
      }
      return sendJson(res, 200, {
        ok: r.ok && Boolean(j?.ok),
        configured: true,
        pass: sanitizePassStatus(j?.pass),
        error: r.ok ? null : j?.error || `HTTP ${r.status}`,
        ...baseMeta,
      });
    } catch (err) {
      return sendJson(res, 200, {
        ok: false,
        configured: true,
        pass: null,
        error: secretStore.redactText(err?.message || 'Unable to reach cloud.vool.dev'),
        ...baseMeta,
      });
    }
  }

  if (method === 'GET' && pathname === '/api/vool-cloud/usage') {
    const tok = secretStore.getSecret('vool_cloud_token');
    if (!tok) return sendJson(res, 401, { ok: false, error: 'not_configured' });
    const r = await vcFetch(`${vcOrigin}/v1/pass/usage?days=30`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${tok}` },
      signal: AbortSignal.timeout(6000),
    });
    return sendJson(res, r.status, await r.json().catch(() => ({ ok: false })));
  }

  if (method === 'POST' && pathname === '/api/vool-cloud/auth/email/start') {
    const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
    const existingTok = secretStore.getSecret('vool_cloud_token');
    const latestIt = getLatestPendingIntent();
    const r = await vcFetch(`${vcOrigin}/v1/auth/email/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(existingTok ? { Authorization: `Bearer ${existingTok}` } : {}) },
      body: JSON.stringify({
        email: body.email,
        ...(latestIt ? { intent_id: latestIt.intent_id, claim_secret: latestIt.claim_secret } : {}),
      }),
      signal: AbortSignal.timeout(8000),
    });
    return sendJson(res, r.status, await r.json().catch(() => ({ ok: false })));
  }

  if (method === 'POST' && pathname === '/api/vool-cloud/auth/email/verify') {
    const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
    const r = await vcFetch(`${vcOrigin}/v1/auth/email/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challenge_id: body.challenge_id, otp_code: body.otp_code, device_label: osDesktopLabel }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j?.ok && j.pass_token) {
      saveClaimedSparkToken(j.pass_token);
      const pass = sanitizePassStatus(j.pass) || (await fetchLiveSanitizedPass(j.pass_token).catch(() => null));
      return sendJson(res, 200, {
        ok: true, signed_in: true, auth_mode: 'email', pass_id: j.pass_id,
        merged_existing_pass: Boolean(j.merged_existing_pass), pass,
        vool_cloud_configured: voolCloud.isConfigured(), secrets_status: getSecretsStatus(),
      });
    }
    return sendJson(res, r.status, j);
  }

  if (method === 'POST' && pathname === '/api/vool-cloud/pair/start') {
    const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
    const r = await vcFetch(`${vcOrigin}/v1/pair/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_label: osDesktopLabel }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j?.ok) return sendJson(res, r.status || 400, j);
    setActiveCloudPairing({ pair_code: j.pair_code, pair_secret: j.pair_secret, verify_tag: j.verify_tag, expires_at: j.expires_at });
    const amtParam =
      String(body.tier || '').toLowerCase() === 'custom' && body.amount_usdc
        ? `&amount=${encodeURIComponent(String(body.amount_usdc))}`
        : '';
    const sep = config.voolCloudWebUrl.includes('?') ? '&' : '?';
    const pairUrl = `${config.voolCloudWebUrl}${sep}pair_ts=${Date.now()}#pair=${encodeURIComponent(j.pair_code)}&tier=${encodeURIComponent(String(body.tier || 'pro').toLowerCase())}${amtParam}`;
    launchExternalBrowser(pairUrl, Boolean(body.dry_run));
    return sendJson(res, 200, { ok: true, pair_code: j.pair_code, verify_tag: j.verify_tag, pair_url: pairUrl, expires_at: j.expires_at });
  }

  if (method === 'POST' && pathname === '/api/vool-cloud/pair/poll') {
    const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
    const activePairing = getActiveCloudPairing();
    if (!activePairing) return sendJson(res, 200, { ok: true, paired: false, active: false });
    if (body?.cancel_overwrite === true) {
      setActiveCloudPairing(null);
      return sendJson(res, 200, { ok: true, paired: false, active: false, cancelled: true });
    }
    const finalizeClaimedPair = async (claimed) => {
      setActiveCloudPairing(null);
      saveClaimedSparkToken(claimed.pass_token);
      const pass = await fetchLiveSanitizedPass(claimed.pass_token).catch(() => null);
      return sendJson(res, 200, {
        ok: true, paired: true, auth_mode: claimed.auth_mode || 'email', pass_id: claimed.pass_id, pass,
        vool_cloud_configured: voolCloud.isConfigured(), secrets_status: getSecretsStatus(),
      });
    };
    if (activePairing.pending_claimed) {
      if (body?.confirm_overwrite === true) return finalizeClaimedPair(activePairing.pending_claimed);
      return sendJson(res, 200, { ok: true, paired: false, active: true, confirm_overwrite_required: true, ...activePairing.overwrite_meta });
    }
    const r = await vcFetch(`${vcOrigin}/v1/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pair_code: activePairing.pair_code, pair_secret: activePairing.pair_secret }),
      signal: AbortSignal.timeout(6000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 200 && j?.ok && j.pass_token) {
      const curTok = secretStore.getSecret('vool_cloud_token');
      if (curTok && curTok !== j.pass_token && body?.confirm_overwrite !== true) {
        const curPass = await fetchLiveSanitizedPass(curTok).catch(() => null);
        const curFunded = curPass && (Number(curPass.units_remaining || 0) > 0 || Number(curPass.burst_units_remaining || 0) > 0);
        if (curFunded && curPass.pass_id && j.pass_id && curPass.pass_id !== j.pass_id) {
          const overwrite_meta = {
            existing_pass_id: curPass.pass_id,
            existing_units_remaining: Number(curPass.units_remaining || 0),
            incoming_pass_id: j.pass_id,
            incoming_auth_mode: j.auth_mode || 'email',
          };
          setActiveCloudPairing({ ...activePairing, pending_claimed: j, overwrite_meta });
          return sendJson(res, 200, { ok: true, paired: false, active: true, confirm_overwrite_required: true, ...overwrite_meta });
        }
      }
      return finalizeClaimedPair(j);
    }
    if (r.status === 410 || r.status === 404 || r.status === 409) setActiveCloudPairing(null);
    return sendJson(res, 200, { ok: true, paired: false, active: Boolean(getActiveCloudPairing()), status: r.status });
  }

  if (method === 'POST' && pathname === '/api/vool-cloud/rotate-key') {
    const tok = secretStore.getSecret('vool_cloud_token');
    if (!tok) return sendJson(res, 401, { ok: false, error: 'not_configured', message: 'No active VOOL Spark key on this device.' });
    const r = await vcFetch(`${vcOrigin}/v1/pass/rotate-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}`, 'User-Agent': `VOOL-Desktop/${APP_VERSION} (${osDesktopLabel})` },
      body: JSON.stringify({ device_label: osDesktopLabel }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j?.ok && j.pass_token) {
      saveClaimedSparkToken(j.pass_token);
      const pass = sanitizePassStatus(j.pass) || (await fetchLiveSanitizedPass(j.pass_token).catch(() => null));
      return sendJson(res, 200, {
        ok: true, rotated: true, revoked_credentials_count: j.revoked_credentials_count || 1, pass, secrets_status: getSecretsStatus(),
      });
    }
    return sendJson(res, r.status || 400, j);
  }

  if (method === 'POST' && pathname === '/api/vool-cloud/signout') {
    const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
    const tok = secretStore.getSecret('vool_cloud_token');
    if (tok && tok.startsWith('vool_cp_s1')) {
      const curPass = await fetchLiveSanitizedPass(tok).catch(() => null);
      if (!curPass || curPass.auth_mode === 'email') {
        await vcFetch(`${vcOrigin}/v1/pass/sessions/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: '{}',
          signal: AbortSignal.timeout(5000),
        }).catch(() => {});
      }
    }
    secretStore.deleteSecret('vool_cloud_token');
    secretStore.deleteSecret('vool_cloud_buyer_session');
    if (body?.keep_backup_ring === false) {
      secretStore.deleteSecret('vool_cloud_token_backup_ring');
      secretStore.deleteSecret('ext:vool-spark-backup:PREV_SPARK_TOKEN');
    }
    rotateVoolSessionSalt(db);
    clearPendingIntents();
    voolCloud.modelsCache = null;
    voolCloud.modelsCacheAt = 0;
    setActiveCloudPairing(null);
    return sendJson(res, 200, { ok: true, configured: false, secrets_status: getSecretsStatus() });
  }

  return false;
}
