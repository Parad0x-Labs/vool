/**
 * VOOL Spark — Desktop Checkout, Estimator Config, Blind Keychain Wallet & CLI Wallet Payment Routes
 *
 * Extracted from `src/server.mjs` under the `< 100,000` LOC Anti-Monolith Architecture (`<= 400` LOC).
 */
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function handleVoolCloudCheckoutRoutes(ctx) {
  const {
    method, pathname, req, res, db, overrides, secretStore, voolCloud,
    vcOrigin, vcFetch, actionPinSecretKey, readJsonBody, sendJson, getSecretsStatus,
    getOrCreateBuyerSessionId, readPendingIntentsMap, writePendingIntent, clearPendingIntents,
    saveClaimedSparkToken, fetchLiveSanitizedPass, findBlindKeychainWallets,
    requirePinForExistingExtSecret, evaluateActionPinGate, generateBlindBurnerWallet,
    encodeBase58, decodeBase58,
  } = ctx;

  if (method === 'POST' && pathname === '/api/vool-cloud/wallet/ensure') {
    const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
    const sk = 'ext:vool-cloud-wallet:SOLANA_PRIVATE_KEY';
    const pubs = db.getSettings().extension_public_addresses || {};
    const pubExists = Boolean(pubs[`${sk}:pub`]);
    const secretExists = secretStore.hasSecret(sk);
    if (!secretExists && (pubExists || secretStore.hasStoreReadFailure?.())) {
      return sendJson(res, 503, {
        ok: false, error_code: 'credential_store_locked_or_unavailable',
        error: 'OS credential store is locked or unavailable while a VOOL Spark burner wallet is registered. Unlock your OS Keychain / Credential Manager and retry.',
      });
    }
    if (secretExists && !body.overwrite) {
      return sendJson(res, 200, {
        ok: true, already_exists: true, secret_key: sk, chain: 'solana', public_address: pubs[`${sk}:pub`] || null, wallets: findBlindKeychainWallets(),
      });
    }
    const pinErr = requirePinForExistingExtSecret(sk, body);
    if (pinErr) return sendJson(res, pinErr.status, pinErr.payload);
    const { chain, publicAddress, secretValue } = generateBlindBurnerWallet({ chain: 'solana' });
    secretStore.setSecret(sk, secretValue);
    db.updateSettings({ extension_public_addresses: { ...pubs, [`${sk}:pub`]: publicAddress } });
    return sendJson(res, 200, {
      ok: true, secret_key: sk, chain, public_address: publicAddress, storage: secretStore.getStorageDescription(), wallets: findBlindKeychainWallets(),
    });
  }

  const findDesktopCliBinary = (name) => {
    const home = os.homedir(), ext = process.platform === 'win32' ? '.exe' : '';
    const dirs = [
      path.join(home, '.local', 'share', 'solana', 'install', 'active_release', 'bin'),
      path.join(home, '.foundry', 'bin'), path.join(home, '.cargo', 'bin'),
      '/opt/homebrew/bin', '/usr/local/bin', ...String(process.env.PATH || '').split(path.delimiter),
    ];
    for (const d of dirs) {
      if (!d) continue;
      const p = path.join(d, `${name}${ext}`);
      try { if (fs.statSync(p).isFile()) return p; } catch {}
    }
    return null;
  };

  const discoverLocalCliKeypairs = () => {
    const home = os.homedir(), solDir = path.join(home, '.config', 'solana'), seen = new Set(), items = [];
    const candidates = [path.join(solDir, 'id.json')];
    try {
      const cfgYml = fs.readFileSync(path.join(solDir, 'cli', 'config.yml'), 'utf8');
      const rpcM = cfgYml.match(/^\s*json_rpc_url:\s*(.+)$/m);
      if (rpcM?.[1] && /(?:devnet|testnet|localhost|127\.0\.0\.1)/i.test(rpcM[1])) return [];
      const m = cfgYml.match(/^\s*keypair_path:\s*(.+)$/m);
      if (m?.[1]) candidates.unshift(m[1].trim().replace(/^['"]|['"]$/g, ''));
    } catch {}
    const keygenBin = findDesktopCliBinary('solana-keygen');
    for (const kp of candidates) {
      try {
        const stem = path.basename(kp, '.json').replace(/[^\w.-]/g, '').slice(0, 28) || 'keypair';
        if (/(?:devnet|testnet|localnet|staging|test|faucet|deployer|burn|program)/i.test(stem)) continue;
        if (!fs.existsSync(kp) || fs.statSync(kp).size > 2048) continue;
        let pub = null;
        if (keygenBin) {
          try { pub = execFileSync(keygenBin, ['pubkey', kp], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 2500 }).trim(); } catch {}
        }
        if (!pub) {
          const arr = JSON.parse(fs.readFileSync(kp, 'utf8'));
          if (!Array.isArray(arr) || arr.length !== 64 || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) continue;
          const buf = Buffer.from(arr); pub = encodeBase58(buf.subarray(32, 64)); buf.fill(0);
        }
        if (!pub || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pub) || seen.has(pub)) continue;
        seen.add(pub);
        items.push({ wallet_id: `sol_cli_${items.length}`, chain: 'solana', label: `Solana CLI (${stem})`, public_address: pub, _path: kp });
      } catch {}
    }
    return items;
  };

  if (method === 'GET' && pathname === '/api/vool-cloud/cli-wallets') {
    if (typeof overrides.voolCloudCliWalletsImpl === 'function') {
      return sendJson(res, 200, { ok: true, wallets: await overrides.voolCloudCliWalletsImpl() });
    }
    const splBin = findDesktopCliBinary('spl-token');
    const castBin = findDesktopCliBinary('cast');
    const heliusKey = secretStore.getSecret('ext:helius-rpc:HELIUS_API_KEY');
    const solRpc = overrides.solanaRpcUrl || (heliusKey ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(heliusKey)}` : 'https://api.mainnet-beta.solana.com');
    const rawList = discoverLocalCliKeypairs();
    const enriched = (
      await Promise.all(
        rawList.map(async ({ _path, ...w }) => {
          try {
            const [ataR, solR] = await Promise.all([
              fetch(solRpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner', params: [w.public_address, { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }, { encoding: 'jsonParsed' }] }), signal: AbortSignal.timeout(5000) }).then((r) => r.json()),
              fetch(solRpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'getBalance', params: [w.public_address] }), signal: AbortSignal.timeout(5000) }).then((r) => r.json()),
            ]);
            let micros = 0;
            for (const it of ataR?.result?.value || []) micros += Number(it?.account?.data?.parsed?.info?.tokenAmount?.amount || 0);
            const lamports = Number(solR?.result?.value || 0);
            return { ...w, usdc_balance: (micros / 1e6).toFixed(2), usdc_micros: micros, gas_ok: lamports >= 2_500_000, can_direct_pay: Boolean(splBin) };
          } catch {
            return { ...w, usdc_balance: null, usdc_micros: 0, gas_ok: false, can_direct_pay: Boolean(splBin) };
          }
        }),
      )
    ).filter((w) => w.can_direct_pay && w.gas_ok && w.usdc_micros >= 5_000_000);
    enriched.sort((a, b) => (b.usdc_micros || 0) - (a.usdc_micros || 0));
    return sendJson(res, 200, { ok: true, wallets: enriched, has_spl_token: Boolean(splBin), has_foundry_cast: Boolean(castBin) });
  }

  const buildVcCheckoutBody = (b, defaultChain = 'base', extra = {}) => {
    const tier = b?.tier || 'pro', amt = b?.amount_usdc ?? b?.custom_amount_usdc;
    const ch = String(b?.chain || defaultChain).toLowerCase(), prev = readPendingIntentsMap()[ch] || null;
    return JSON.stringify({
      tier, chain: ch, buyer_session_id: getOrCreateBuyerSessionId(),
      terms_version: typeof b?.terms_version === 'string' && b.terms_version.trim() ? b.terms_version.trim() : '2026-12-29',
      ...(typeof b?.consent_accepted === 'boolean' ? { consent_accepted: b.consent_accepted } : {}),
      ...(prev?.intent_id && prev?.claim_secret ? { existing_intent_id: prev.intent_id, existing_claim_secret: prev.claim_secret } : {}),
      ...(tier === 'custom' || amt !== undefined ? { amount_usdc: amt } : {}), ...extra,
    });
  };
  const isValidIntentBounds = (it, expectChain = null) => {
    const amtNum = Number(it?.amount_usdc), ch = String(it?.chain || '').toLowerCase();
    if (!Number.isFinite(amtNum) || amtNum < 5 || amtNum > 250 || (expectChain && ch !== expectChain)) return false;
    if (ch === 'solana') {
      try { return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(it.deposit_address || '')) && decodeBase58(it.deposit_address).length === 32; } catch { return false; }
    }
    return /^0x[0-9a-fA-F]{40}$/.test(String(it?.deposit_address || ''));
  };
  const resolveBoundServerIntent = async (b, chain) => {
    if (b?.intent_id) {
      const stored = readPendingIntentsMap()[chain] || null;
      if (!stored || stored.intent_id !== b.intent_id) return { ok: false, status: 400, payload: { ok: false, error_code: 'untrusted_checkout_intent', error: 'Checkout intent must match a server-issued pending intent.' } };
      if ((b.deposit_address && b.deposit_address !== stored.deposit_address) || (b.amount_usdc !== undefined && Number(b.amount_usdc) !== Number(stored.amount_usdc))) {
        return { ok: false, status: 400, payload: { ok: false, error_code: 'intent_parameter_mismatch', error: 'Supplied deposit address or amount does not match server-issued intent.' } };
      }
      return { ok: true, intent: stored };
    }
    const existingTok = secretStore.getSecret('vool_cloud_token');
    const ir = await vcFetch(`${vcOrigin}/v1/checkout/intent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(existingTok ? { Authorization: `Bearer ${existingTok}` } : {}) },
      body: buildVcCheckoutBody({ ...b, chain }, chain), signal: AbortSignal.timeout(8000),
    });
    const ij = await ir.json().catch(() => ({}));
    if (!ir.ok || !ij?.ok) return { ok: false, status: ir.status || 400, payload: ij };
    writePendingIntent(ij);
    return { ok: true, intent: ij };
  };

  const pollAndFinalizeCloudClaim = async ({ intent, txHash, payerAddress, chain }) => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const cr = await vcFetch(`${vcOrigin}/v1/checkout/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intent_id: intent.intent_id, claim_secret: intent.claim_secret, ...(txHash ? { tx_hash: txHash } : {}) }),
        signal: AbortSignal.timeout(8000),
      });
      const cj = await cr.json().catch(() => ({}));
      if (cr.status === 200 && cj?.ok) {
        saveClaimedSparkToken(cj.pass_token);
        clearPendingIntents(chain || intent.chain);
        const pass = await fetchLiveSanitizedPass(secretStore.getSecret('vool_cloud_token')).catch(() => null);
        return sendJson(res, 200, {
          ok: true, claimed: true, tier: cj.tier || intent.tier, chain: chain || intent.chain,
          amount_usdc: cj.paid_usdc || intent.amount_usdc, tx_hash: cj.tx_hash || txHash,
          deposit_address: intent.deposit_address, payer_address: payerAddress, pass,
          vool_cloud_configured: voolCloud.isConfigured(), secrets_status: getSecretsStatus(),
        });
      }
      if (cr.status !== 202) return sendJson(res, cr.status || 400, cj);
      await new Promise((r) => setTimeout(r, overrides.voolCloudClaimPollMs ?? 1500));
    }
    writePendingIntent({ ...intent, tx_hash: txHash });
    return sendJson(res, 202, {
      ok: false, status: 202, error: 'awaiting_payment_finality', intent_id: intent.intent_id, claim_secret: intent.claim_secret,
      tx_hash: txHash, chain: chain || intent.chain, deposit_address: intent.deposit_address, amount_usdc: intent.amount_usdc, payer_address: payerAddress,
    });
  };

  if (method === 'POST' && pathname === '/api/vool-cloud/checkout/pay-cli-wallet') {
    const body = await readJsonBody(req, 32 * 1024).catch(() => ({}));
    const pinGate = evaluateActionPinGate({ suppliedPin: body.action_pin ?? req.headers['x-action-pin'] ?? '', requirePinWhenUnenrolled: false, invalidCode: 'invalid_action_pin', invalidMessage: 'Enter your 4–6 digit Action PIN to authorize local CLI wallet payment.' });
    if (!pinGate.ok) return sendJson(res, pinGate.status, pinGate.payload);
    if (!pinGate.enrolled && body.confirm_pay !== true) {
      return sendJson(res, 400, { ok: false, error_code: 'confirm_required', error: 'Explicit payment confirmation is required.' });
    }
    let chosen = null;
    const splBin = findDesktopCliBinary('spl-token');
    if (typeof overrides.voolCloudCliWalletPayImpl !== 'function') {
      const list = discoverLocalCliKeypairs();
      chosen = list.find((w) => w.wallet_id === body.wallet_id) || list[0] || null;
      if (!chosen || !splBin) return sendJson(res, 400, { ok: false, error_code: 'cli_wallet_unavailable', error: 'Local Solana CLI keypair or spl-token binary not found.' });
    }
    const resIt = await resolveBoundServerIntent(body, 'solana');
    if (!resIt.ok) return sendJson(res, resIt.status, resIt.payload);
    const intent = resIt.intent, amtNum = Number(intent.amount_usdc);
    if (!isValidIntentBounds(intent, 'solana')) {
      return sendJson(res, 400, { ok: false, error_code: 'invalid_cli_intent', error: 'Invalid checkout intent parameters.' });
    }
    let txHash = null;
    let payerAddress = chosen?.public_address || null;
    if (typeof overrides.voolCloudCliWalletPayImpl === 'function') {
      const sim = await overrides.voolCloudCliWalletPayImpl({
        walletId: body.wallet_id, depositAddress: intent.deposit_address, amountUsdc: intent.amount_usdc, amountUsdcMicros: Math.round(amtNum * 1e6),
      });
      txHash = sim?.txHash || null;
      payerAddress = sim?.payerAddress || payerAddress;
    } else {
      const heliusKey = secretStore.getSecret('ext:helius-rpc:HELIUS_API_KEY');
      const solRpc = overrides.solanaRpcUrl || (heliusKey ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(heliusKey)}` : 'https://api.mainnet-beta.solana.com');
      const stdout = await new Promise((resolve, reject) => {
        execFile(
          splBin,
          ['transfer', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amtNum.toFixed(6), intent.deposit_address, '--owner', chosen._path, '--fee-payer', chosen._path, '--fund-recipient', '--allow-unfunded-recipient', '--url', solRpc, '--output', 'json'],
          { shell: false, windowsHide: true, timeout: 35_000 },
          (err, out, serr) => (err ? reject(new Error(secretStore.redactText((serr || err.message || 'spl-token transfer failed').trim()))) : resolve(out)),
        );
      });
      const parsed = JSON.parse(String(stdout || '{}').trim());
      txHash = parsed?.signature || parsed?.txSignature || null;
    }
    return pollAndFinalizeCloudClaim({ intent, txHash, payerAddress, chain: 'solana' });
  }

  if (method === 'GET' && pathname === '/api/vool-cloud/estimator-config') {
    const fb = { enabled: true, min_usdc: 5, max_usdc: 250, default_usdc: 25, units_per_usdc_standard: 100, units_per_usdc_wave1: 125, wave1_bonus_active: true, auto_pro_threshold_usdc: 15 };
    try {
      const r = await vcFetch(`${vcOrigin}/v1/estimator/config`, { method: 'GET', signal: AbortSignal.timeout(5000) });
      const j = r.ok ? await r.json().catch(() => ({})) : {}, c = j?.custom_topup && typeof j.custom_topup === 'object' ? j.custom_topup : {};
      return sendJson(res, 200, {
        ok: true, card_checkout_enabled: Boolean(j?.card_checkout_enabled), card_provider: j?.card_provider || null,
        custom_topup: {
          enabled: c.enabled ?? fb.enabled, min_usdc: Number(c.min_usdc || fb.min_usdc), max_usdc: Number(c.max_usdc || fb.max_usdc),
          default_usdc: Number(c.default_usdc || fb.default_usdc), units_per_usdc_standard: Number(c.units_per_usdc_standard || fb.units_per_usdc_standard),
          units_per_usdc_wave1: Number(c.units_per_usdc_wave1 || fb.units_per_usdc_wave1),
          wave1_bonus_active: typeof c.wave1_bonus_active === 'boolean' ? c.wave1_bonus_active : typeof j?.wave1_bonus_active === 'boolean' ? j.wave1_bonus_active : fb.wave1_bonus_active,
          auto_pro_threshold_usdc: Number(c.auto_pro_threshold_usdc || fb.auto_pro_threshold_usdc),
        },
      });
    } catch { return sendJson(res, 200, { ok: true, card_checkout_enabled: false, card_provider: null, custom_topup: fb }); }
  }

  if (method === 'POST' && pathname === '/api/vool-cloud/checkout/intent') {
    const body = await readJsonBody(req, 32 * 1024).catch(() => ({}));
    const existingTok = secretStore.getSecret('vool_cloud_token');
    const r = await vcFetch(`${vcOrigin}/v1/checkout/intent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(existingTok ? { Authorization: `Bearer ${existingTok}` } : {}) },
      body: buildVcCheckoutBody(body, 'base'),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j?.intent_id && j?.claim_secret) writePendingIntent(j);
    return sendJson(res, r.status, j);
  }

  if (method === 'POST' && pathname === '/api/vool-cloud/checkout/card-session') {
    const body = await readJsonBody(req, 32 * 1024).catch(() => ({}));
    const existingTok = secretStore.getSecret('vool_cloud_token');
    try {
      const r = await vcFetch(`${vcOrigin}/v1/checkout/card-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(existingTok ? { Authorization: `Bearer ${existingTok}` } : {}) },
        body: buildVcCheckoutBody(body, 'base'),
        signal: AbortSignal.timeout(8000),
      });
      const j = await r.json().catch(() => ({}));
      if (j?.intent_id && j?.claim_secret) writePendingIntent(j);
      const checkoutUrl = j?.checkout_url || j?.url || j?.onramp_url || j?.session_url || null;
      if (r.ok && checkoutUrl) return sendJson(res, 200, { ok: true, available: true, ...j, checkout_url: checkoutUrl });
      return sendJson(res, 200, {
        ok: false, available: false, status: r.status, ...j,
        fallback_notice: j?.fallback_notice || j?.message || 'Card / Apple Pay instant USDC gateway is not active yet — scan the QR below or buy USDC in Phantom / Coinbase Wallet in 60s.',
      });
    } catch {
      return sendJson(res, 200, {
        ok: false, available: false, error_code: 'card_gateway_unavailable',
        fallback_notice: 'Card / Apple Pay instant USDC gateway is not active yet — scan the QR below or buy USDC in Phantom / Coinbase Wallet in 60s.',
      });
    }
  }

  if (method === 'POST' && pathname === '/api/vool-cloud/checkout/claim') {
    const body = await readJsonBody(req, 32 * 1024).catch(() => ({}));
    const r = await vcFetch(`${vcOrigin}/v1/checkout/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent_id: body.intent_id, claim_secret: body.claim_secret, ...(body.tx_hash ? { tx_hash: body.tx_hash } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 200 && j?.ok) {
      saveClaimedSparkToken(j.pass_token);
      clearPendingIntents();
      const pass = await fetchLiveSanitizedPass(secretStore.getSecret('vool_cloud_token')).catch(() => null);
      return sendJson(res, 200, {
        ok: true, claimed: true, intent_id: j.intent_id, tier: j.tier, pass_id: j.pass_id,
        tx_hash: j.tx_hash, paid_usdc: j.paid_usdc, pass,
        vool_cloud_configured: voolCloud.isConfigured(), secrets_status: getSecretsStatus(),
      });
    }
    return sendJson(res, r.status, j);
  }

  if (method === 'POST' && pathname === '/api/vool-cloud/checkout/pay-keychain') {
    const body = await readJsonBody(req, 64 * 1024).catch(() => ({}));
    const pinGate = evaluateActionPinGate({ suppliedPin: body.action_pin ?? req.headers['x-action-pin'] ?? '', allowInlineEnroll: true, setActionPinFlag: body.set_action_pin === true, requirePinWhenUnenrolled: true, unconfiguredCode: 'action_pin_setup_required', unconfiguredMessage: 'Set a 4–6 digit Action PIN first to authorize Blind Keychain USDC payments.', invalidCode: 'invalid_action_pin', invalidMessage: 'Valid 4–6 digit Action PIN is required to authorize Blind Keychain USDC payment.' });
    if (!pinGate.ok) return sendJson(res, pinGate.status, pinGate.payload);
    const wallets = findBlindKeychainWallets();
    const reqChain = String(body.chain || 'solana').toLowerCase();
    const chosenWallet = (body.wallet_secret_key ? wallets.find((w) => w.secret_key === body.wallet_secret_key) : null) || wallets.find((w) => w.chain === reqChain) || wallets[0] || null;
    if (!chosenWallet) return sendJson(res, 400, { ok: false, error_code: 'blind_wallet_not_found', error: 'No Blind Keychain wallet configured yet. Create or fund a Blind Keychain wallet first, or pay via QR / Web3 wallet.' });
    const resIt = await resolveBoundServerIntent(body, chosenWallet.chain);
    if (!resIt.ok) return sendJson(res, resIt.status, resIt.payload);
    const intent = resIt.intent;
    if (!isValidIntentBounds(intent, chosenWallet.chain)) {
      return sendJson(res, 400, { ok: false, error_code: 'invalid_keychain_intent', error: 'Invalid checkout intent parameters (amount must be 5–250 USDC).' });
    }
    const rawSecret = secretStore.getSecret(chosenWallet.secret_key);
    if (!rawSecret) return sendJson(res, 400, { ok: false, error_code: 'blind_wallet_empty', error: 'Selected Blind Keychain wallet secret is unavailable.' });
    let txHash = null;
    let payerAddress = chosenWallet.public_address || null;
    if (typeof overrides.voolCloudWalletPayImpl === 'function') {
      const sim = await overrides.voolCloudWalletPayImpl({
        chain: intent.chain, tier: intent.tier, depositAddress: intent.deposit_address, amountUsdc: intent.amount_usdc,
        amountUsdcMicros: Math.round(Number(intent.amount_usdc) * 1e6), walletSecretKey: chosenWallet.secret_key, payerAddress,
      });
      txHash = sim?.txHash || sim?.tx_hash || null;
      if (sim?.payerAddress) payerAddress = sim.payerAddress;
    } else if (intent.chain === 'solana') {
      const SOL_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
      const SPL_TOKEN_PROG = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
      const heliusKey = secretStore.getSecret('ext:helius-rpc:HELIUS_API_KEY');
      const solRpc = overrides.solanaRpcUrl || (heliusKey ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(heliusKey)}` : 'https://api.mainnet-beta.solana.com');
      const solRpcCall = async (m, params) => {
        const jj = await (await fetch(solRpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params }), signal: AbortSignal.timeout(10_000) })).json();
        if (jj?.error) throw new Error(jj.error.message || 'Solana RPC error');
        return jj?.result;
      };
      const decoded = decodeBase58(rawSecret);
      if (decoded.length !== 64) {
        decoded.fill(0);
        return sendJson(res, 400, { ok: false, error_code: 'invalid_solana_keypair', error: 'Keychain Solana secret must be a 64-byte Base58 Ed25519 keypair.' });
      }
      const seed32 = Buffer.from(decoded.subarray(0, 32));
      const pub32 = Buffer.from(decoded.subarray(32, 64));
      decoded.fill(0);
      try {
        payerAddress = encodeBase58(pub32);
        const [srcAtas, dstAtas, bhRes] = await Promise.all([
          solRpcCall('getTokenAccountsByOwner', [payerAddress, { mint: SOL_USDC_MINT }, { encoding: 'jsonParsed' }]),
          solRpcCall('getTokenAccountsByOwner', [intent.deposit_address, { mint: SOL_USDC_MINT }, { encoding: 'jsonParsed' }]),
          solRpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }]),
        ]);
        const srcAta = srcAtas?.value?.[0]?.pubkey;
        const dstAta = dstAtas?.value?.[0]?.pubkey;
        const srcBal = BigInt(srcAtas?.value?.[0]?.account?.data?.parsed?.info?.tokenAmount?.amount || '0');
        const needMicros = BigInt(Math.round(Number(intent.amount_usdc) * 1e6));
        if (!srcAta || srcBal < needMicros) return sendJson(res, 400, { ok: false, error_code: 'insufficient_wallet_usdc', error: `Blind Keychain wallet (${payerAddress}) has ${(Number(srcBal) / 1e6).toFixed(2)} USDC; needs ${intent.amount_usdc} USDC.` });
        if (!dstAta) return sendJson(res, 400, { ok: false, error_code: 'destination_ata_uninitialized', error: 'Deposit USDC ATA not yet initialized; send from Phantom/Solflare or use Base USDC.' });
        const ixData = Buffer.alloc(10);
        ixData[0] = 12;
        ixData.writeBigUInt64LE(needMicros, 1);
        ixData[9] = 6;
        const msgBuf = Buffer.concat([Buffer.from([1, 0, 2, 5]), pub32, decodeBase58(srcAta), decodeBase58(dstAta), decodeBase58(SOL_USDC_MINT), decodeBase58(SPL_TOKEN_PROG), decodeBase58(bhRes.value.blockhash), Buffer.from([1, 4, 4, 1, 3, 2, 0, ixData.length]), ixData]);
        const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed32]);
        const privObj = crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
        pkcs8.fill(0);
        const sig = crypto.sign(null, msgBuf, privObj);
        txHash = await solRpcCall('sendTransaction', [Buffer.concat([Buffer.from([1]), sig, msgBuf]).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
      } finally {
        seed32.fill(0);
      }
    } else {
      return sendJson(res, 400, { ok: false, error_code: 'unsupported_blind_chain', error: 'Direct Blind Keychain signing supports Solana SPL USDC natively; for Base L2 USDC, pay via QR or browser wallet.' });
    }
    return pollAndFinalizeCloudClaim({ intent, txHash, payerAddress, chain: intent.chain });
  }

  return false;
}
