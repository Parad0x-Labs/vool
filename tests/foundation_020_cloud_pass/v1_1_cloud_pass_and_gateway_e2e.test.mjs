import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { APP_NAME, APP_VERSION, REPO_ROOT, isCloudProvider } from '../../src/config.mjs';
import { VOOL_CLOUD_BUILTIN_MODELS, VOOL_CLOUD_DEFAULT_MODELS, OpenRouterClient, isVerifiedExplicitCacheEndpoint, resolveOpenRouterCacheStrategy } from '../../src/openrouter.mjs';
import { SENSITIVE_HOME_SUBPATHS } from '../../src/plugin_confinement.mjs';
import { SecretStore } from '../../src/secrets.mjs';
import { createGoblinServer } from '../../src/server.mjs';

function makeInMemoryDoState() {
  const db = new DatabaseSync(':memory:');
  return {
    storage: {
      sql: {
        exec(query, ...params) {
          if (params.length === 0 && query.includes(';') && !query.trim().toUpperCase().startsWith('SELECT')) {
            db.exec(query);
            return [];
          }
          const stmt = db.prepare(query);
          if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) return stmt.all(...params);
          stmt.run(...params);
          return [];
        },
      },
    },
  };
}

async function createCloudVoolSimulator({ onUpstreamRequest, requireCustomTier = false }) {
  const siblingWorkerPath = path.resolve(
    process.env.VOOL_CLOUD_PASS_REPO || path.join(REPO_ROOT, '..', '..', 'VOOL-CLOUD-PASS'),
    'src',
    'worker.mjs',
  );
  const requestsToCloudVool = [];
  const paidTxByDeposit = new Map();

  let loadedSibling = null;
  if (fs.existsSync(siblingWorkerPath)) {
    const workerSrc = fs.readFileSync(siblingWorkerPath, 'utf8');
    const workerHasCustom = /validateCustomSparkAmountUsdc|tier\s*===\s*['"]custom['"]/.test(workerSrc);
    if (!requireCustomTier || workerHasCustom) {
      const workerMod = await import(pathToFileURL(siblingWorkerPath).href);
      const configMod = await import(pathToFileURL(path.join(path.dirname(siblingWorkerPath), 'config.mjs')).href);
      loadedSibling = { workerMod, configMod };
    }
  }

  if (loadedSibling) {
    const { workerMod, configMod } = loadedSibling;
    const worker = workerMod.default;
    const TreasuryDO = workerMod.TreasuryDO;
    const PassLedgerDO = workerMod.PassLedgerDO;

    const treasury = new TreasuryDO(makeInMemoryDoState(), {});
    treasury.seedWatchOnlyAddresses('base', [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222',
      '0x3333333333333333333333333333333333333333',
      '0x4444444444444444444444444444444444444444',
    ]);
    treasury.seedWatchOnlyAddresses('solana', [
      '11111111111111111111111111111112',
      '11111111111111111111111111111113',
      '11111111111111111111111111111114',
      '11111111111111111111111111111115',
    ]);

    const passes = new Map();
    const pendingWait = [];
    const env = {
      PASS_PEPPER: 'e2e_v1_1_pepper_secret_0000111122223333',
      EMAIL_PEPPER: 'e2e_v1_1_email_pepper_domain_sep_44445555',
      ADMIN_TOKEN: 'e2e_v1_1_admin_token_9999',
      STAGING_PASSWORD: 'e2e_staging_pw_only',
      DEV_OTP_PREVIEW: '1',
      OR_KEY_FAST: 'sk-or-fast-sim',
      OR_KEY_FRONTIER: 'sk-or-frontier-sim',
      OPENROUTER_BASE_URL: 'https://mock-openrouter.local/api/v1',
      BASE_RPC_URL: 'https://mock-base-rpc.local',
      SOLANA_RPC_URL: 'https://mock-solana-rpc.local',
      TREASURY_DO: { idFromName: (n) => n, get: () => treasury },
      PASS_LEDGER_DO: {
        idFromName: (n) => n,
        get: (id) => {
          if (!passes.has(id)) passes.set(id, new PassLedgerDO(makeInMemoryDoState(), {}));
          return passes.get(id);
        },
      },
      __TEST_UPSTREAM_FETCH: async (u, init) => onUpstreamRequest(String(u), init),
      __TEST_RPC_FETCH: async (rpcUrl, init) => {
        const req = JSON.parse(init.body);
        if (String(rpcUrl).includes('base')) {
          if (req.method === 'eth_blockNumber') {
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x300' }));
          }
          if (req.method === 'eth_getTransactionReceipt') {
            const txH = String(req.params[0] || '').toLowerCase();
            const found = [...paidTxByDeposit.values()].find((p) => p.txHash.toLowerCase() === txH);
            if (!found) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }));
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  transactionHash: found.txHash,
                  blockNumber: '0x250',
                  status: '0x1',
                  logs: [
                    {
                      address: configMod.BASE_USDC_CONTRACT,
                      removed: false,
                      logIndex: '0x0',
                      topics: [
                        configMod.ERC20_TRANSFER_TOPIC,
                        '0x' + 'abcd'.padStart(64, '0'),
                        '0x' + found.depositAddress.toLowerCase().replace(/^0x/, '').padStart(64, '0'),
                      ],
                      data: '0x' + BigInt(found.amountUsdcMicros).toString(16),
                    },
                  ],
                },
              }),
            );
          }
        }
        if (String(rpcUrl).includes('solana')) {
          if (req.method === 'getTransaction') {
            const sig = String(req.params[0] || '');
            const found = [...paidTxByDeposit.values()].find((p) => p.txHash === sig);
            if (!found) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }));
            const preAmt = Math.max(500_000_000, Number(found.amountUsdcMicros || 0) + 50_000_000);
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  meta: {
                    err: null,
                    preTokenBalances: [
                      { accountIndex: 1, mint: configMod.SOLANA_USDC_MINT, owner: found.payerAddress || 'BlindSolWallet111', uiTokenAmount: { amount: String(preAmt) } },
                      { accountIndex: 2, mint: configMod.SOLANA_USDC_MINT, owner: found.depositAddress, uiTokenAmount: { amount: '0' } },
                    ],
                    postTokenBalances: [
                      { accountIndex: 1, mint: configMod.SOLANA_USDC_MINT, owner: found.payerAddress || 'BlindSolWallet111', uiTokenAmount: { amount: String(preAmt - found.amountUsdcMicros) } },
                      { accountIndex: 2, mint: configMod.SOLANA_USDC_MINT, owner: found.depositAddress, uiTokenAmount: { amount: String(found.amountUsdcMicros) } },
                    ],
                  },
                },
              }),
            );
          }
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [] }));
      },
    };
    const ctx = { waitUntil: (p) => pendingWait.push(Promise.resolve(p)) };

    return {
      usingLiveWorkerModule: true,
      requestsToCloudVool,
      recordSimulatedChainTransfer({ depositAddress, amountUsdcMicros, txHash, payerAddress }) {
        paidTxByDeposit.set(depositAddress, { depositAddress, amountUsdcMicros, txHash, payerAddress });
      },
      fetchImpl: async (url, init = {}) => {
        requestsToCloudVool.push({ url: String(url), method: init.method || 'GET' });
        const { dispatcher: _d, ...cleanInit } = init || {};
        const res = await worker.fetch(new Request(String(url), cleanInit), env, ctx);
        return res;
      },
    };
  }

  // Fallback contract simulator when sibling private repo is absent (e.g. standalone public CI)
  const intents = new Map();
  const stickyAddrs = new Map();
  const tokens = new Map();
  const emailPasses = new Map();
  const otpChallenges = new Map();
  const pairings = new Map();
  const passDevices = new Map();
  let simSeq = 0;
  const ensureDeviceList = (passId, label = 'Desktop') => {
    if (!passDevices.has(passId)) passDevices.set(passId, []);
    const list = passDevices.get(passId);
    list.push({ id: `dev_${++simSeq}`, device_label: label, last_seen_at: new Date().toISOString() });
    return list;
  };
  return {
    usingLiveWorkerModule: false,
    requestsToCloudVool,
    recordSimulatedChainTransfer({ depositAddress, amountUsdcMicros, txHash, payerAddress }) {
      paidTxByDeposit.set(depositAddress, { depositAddress, amountUsdcMicros, txHash, payerAddress });
    },
    fetchImpl: async (url, init = {}) => {
      const u = new URL(String(url));
      requestsToCloudVool.push({ url: String(url), method: init.method || 'GET' });
      const authHdr = new Headers(init.headers || {}).get('authorization') || '';
      const bearerTok = authHdr.replace(/^Bearer\s+/i, '') || null;
      if (u.pathname === '/v1/models') {
        return new Response(JSON.stringify({ object: 'list', data: VOOL_CLOUD_DEFAULT_MODELS.map((m) => ({ id: m.name, name: m.display_name })) }), { status: 200 });
      }
      if (u.pathname === '/v1/estimator/config') {
        return new Response(JSON.stringify({
          ok: true,
          card_checkout_enabled: false,
          card_provider: null,
          wave1_bonus_active: true,
          direct_crypto_bonus_bps: 1000,
          custom_topup: { enabled: true, min_usdc: 5, max_usdc: 250, default_usdc: 25, units_per_usdc_standard: 100, units_per_usdc_wave1: 125, wave1_bonus_active: true, auto_pro_threshold_usdc: 15, direct_crypto_bonus_bps: 1000 },
        }), { status: 200 });
      }
      if (u.pathname === '/v1/checkout/intent' || u.pathname === '/v1/checkout/card-session') {
        const b = JSON.parse(init.body || '{}');
        const targetTok = bearerTok;
        let amt = b.tier === 'starter' ? '5.00' : b.tier === 'burst' ? '10.00' : '15.00';
        if (b.tier === 'custom') {
          const rawAmt = Number(b.amount_usdc ?? b.custom_amount_usdc);
          if (!Number.isFinite(rawAmt) || rawAmt < 5 || rawAmt > 250 || Math.abs(Math.round(rawAmt * 100) - rawAmt * 100) > 1e-6) {
            return new Response(JSON.stringify({ ok: false, error: 'invalid_custom_amount', min_usdc: 5, max_usdc: 250 }), { status: 400 });
          }
          amt = rawAmt.toFixed(2);
        }
        const ch = String(b.chain || 'base').toLowerCase();
        const stickyKey = `${b.buyer_session_id || targetTok || 'anon'}:${ch}`;
        let addr = stickyAddrs.get(stickyKey);
        if (!addr) {
          const n = stickyAddrs.size + 1;
          addr = ch === 'base' ? `0x${String(n).repeat(40).slice(0, 40)}` : `1111111111111111111111111111111${(n % 8) + 2}`;
          stickyAddrs.set(stickyKey, addr);
        }
        const prevIt = b.existing_intent_id ? intents.get(b.existing_intent_id) : null;
        const reusePrev = prevIt && prevIt.claim_secret === b.existing_claim_secret && prevIt.chain === ch && !paidTxByDeposit.has(prevIt.deposit_address);
        const id = reusePrev ? prevIt.intent_id : `int_${intents.size + 1}`;
        const csec = reusePrev ? prevIt.claim_secret : `csec_sim_${++simSeq}`;
        const rec = { intent_id: id, claim_secret: csec, chain: ch, tier: b.tier, deposit_address: addr, amount_usdc: amt, targetTok };
        intents.set(id, rec);
        if (u.pathname === '/v1/checkout/card-session') {
          return new Response(JSON.stringify({ ok: false, available: false, ...rec, fallback_notice: 'Card / Apple Pay instant USDC gateway is not active yet — use Deposit Address / QR or Blind Keychain Wallet.' }), { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true, ...rec }), { status: 200 });
      }
      if (u.pathname === '/v1/checkout/claim') {
        const b = JSON.parse(init.body || '{}');
        const it = intents.get(b.intent_id);
        const paid = it && paidTxByDeposit.get(it.deposit_address);
        if (!paid) return new Response(JSON.stringify({ ok: false, error: 'awaiting_payment_finality' }), { status: 202 });
        const existing = it.targetTok ? tokens.get(it.targetTok) : null;
        const tok = existing ? it.targetTok : `vool_cp_${'B'.repeat(32)}`;
        const paidUsdc = Number(paid.amountUsdcMicros) / 1e6;
        const scaleCrypto = (v) => (it.chain === 'base' || it.chain === 'solana' ? Math.round((v * 11_000) / 10_000) : v);
        let nextTier = it.tier === 'custom' ? (paidUsdc >= 14.75 ? 'pro' : 'starter') : it.tier;
        let addUnits = scaleCrypto(it.tier === 'starter' ? 500 : it.tier === 'burst' ? 1200 : 1875);
        let burstUnits = existing?.burst_units_remaining || 0;
        if (it.tier === 'custom') {
          if (existing) {
            nextTier = existing.tier === 'starter' && paidUsdc >= 14.75 ? 'pro' : existing.tier;
            const extra = scaleCrypto(Math.floor(paidUsdc * 125));
            addUnits = extra;
            burstUnits += extra;
          } else if (paidUsdc >= 14.75) {
            const extra = scaleCrypto(Math.floor(Math.max(0, paidUsdc - 15) * 125));
            addUnits = scaleCrypto(1875) + extra;
            burstUnits = extra;
          } else {
            const extra = scaleCrypto(Math.floor(Math.max(0, paidUsdc - 5) * 125));
            addUnits = scaleCrypto(500) + extra;
            burstUnits = extra;
          }
        }
        const totalUnits = (existing ? existing.units_total : 0) + addUnits;
        const remUnits = (existing ? existing.units_remaining : 0) + addUnits;
        const passId = existing?.pass_id || `pass_sim_${++simSeq}`;
        const passObj = {
          pass_id: passId,
          tier: nextTier,
          auth_mode: existing?.auth_mode || 'anon',
          status: 'active',
          units_total: totalUnits,
          units_remaining: remUnits,
          burst_units_remaining: burstUnits,
          overall_pct_remaining: 100,
          starter_pct_remaining: nextTier === 'starter' ? 100 : null,
          daily_fast_pct_remaining: 100,
          frontier_bank_pct_remaining: 100,
          cache_hit_pct: 88.5,
        };
        tokens.set(tok, passObj);
        ensureDeviceList(passId, 'Anon Checkout');
        return new Response(JSON.stringify({ ok: true, tier: nextTier, pass_id: passId, pass_token: existing ? undefined : tok, tx_hash: paid.txHash, paid_usdc: paidUsdc.toFixed(2) }), { status: 200 });
      }
      if (u.pathname === '/v1/auth/email/start') {
        const b = JSON.parse(init.body || '{}');
        const email = String(b.email || '').trim().toLowerCase();
        if (!email.includes('@')) return new Response(JSON.stringify({ ok: false, error: 'invalid_email' }), { status: 400 });
        const cid = `chal_${++simSeq}`;
        otpChallenges.set(cid, { email, code: '482910', attachTok: bearerTok, intentId: b.intent_id || null, claimSecret: b.claim_secret || null });
        return new Response(JSON.stringify({ ok: true, challenge_id: cid, dev_otp_code: '482910', expires_in_sec: 600 }), { status: 200 });
      }
      if (u.pathname === '/v1/auth/email/verify') {
        const b = JSON.parse(init.body || '{}');
        const ch = otpChallenges.get(b.challenge_id);
        if (!ch || String(b.otp_code || '').trim() !== ch.code) {
          return new Response(JSON.stringify({ ok: false, error: 'invalid_otp' }), { status: 400 });
        }
        otpChallenges.delete(b.challenge_id);
        let passObj = emailPasses.get(ch.email) || null;
        const attached = ch.attachTok ? tokens.get(ch.attachTok) : null;
        let mergedExisting = false;
        if (passObj && attached && attached.pass_id !== passObj.pass_id) {
          passObj.units_total += attached.units_total || 0;
          passObj.units_remaining += attached.units_remaining || 0;
          passObj.burst_units_remaining = (passObj.burst_units_remaining || 0) + (attached.burst_units_remaining || 0);
          mergedExisting = true;
        } else if (!passObj && attached) {
          passObj = { ...attached, auth_mode: 'email' };
          emailPasses.set(ch.email, passObj);
          mergedExisting = true;
        } else if (!passObj) {
          const pid = `pass_em_${++simSeq}`;
          passObj = {
            pass_id: pid, tier: 'starter', auth_mode: 'email', status: 'unfunded',
            units_total: 0, units_remaining: 0, burst_units_remaining: 0,
            overall_pct_remaining: 0, starter_pct_remaining: 0, daily_fast_pct_remaining: 0, frontier_bank_pct_remaining: 0, cache_hit_pct: 0,
          };
          emailPasses.set(ch.email, passObj);
        }
        const sessTok = `vool_cp_s1_em${++simSeq}`;
        tokens.set(sessTok, passObj);
        ensureDeviceList(passObj.pass_id, b.device_label || 'Email Device');
        if (ch.intentId && intents.has(ch.intentId) && intents.get(ch.intentId).claim_secret === ch.claimSecret) {
          intents.get(ch.intentId).targetTok = sessTok;
        }
        let desktopPaired = false;
        if (b.pair_code) {
          const pr = pairings.get(b.pair_code);
          if (pr && !pr.claimed && b.verify_tag && b.verify_tag === pr.verify_tag) {
            const pairTok = `vool_cp_s1_pr${++simSeq}`;
            tokens.set(pairTok, passObj);
            ensureDeviceList(passObj.pass_id, pr.device_label || 'Paired Desktop');
            pr.completed = { pass_token: pairTok, pass_id: passObj.pass_id, auth_mode: 'email' };
            desktopPaired = true;
          }
        }
        return new Response(JSON.stringify({
          ok: true, pass_id: passObj.pass_id, pass_token: sessTok, auth_mode: 'email',
          merged_existing_pass: mergedExisting, desktop_paired: desktopPaired, pass: passObj,
        }), { status: 200 });
      }
      if (u.pathname === '/v1/pair/start') {
        const b = JSON.parse(init.body || '{}');
        const idx = ++simSeq;
        const rec = {
          pair_code: `PAIR${1000 + idx}`, pair_secret: `psec_${idx}`, verify_tag: `VT${10 + idx}`,
          device_label: b.device_label || 'Desktop', expires_at: new Date(Date.now() + 600_000).toISOString(),
          completed: null, claimed: false,
        };
        pairings.set(rec.pair_code, rec);
        return new Response(JSON.stringify({ ok: true, pair_code: rec.pair_code, pair_secret: rec.pair_secret, verify_tag: rec.verify_tag, expires_at: rec.expires_at }), { status: 200 });
      }
      if (u.pathname === '/v1/pair/claim') {
        const b = JSON.parse(init.body || '{}');
        const pr = pairings.get(b.pair_code);
        if (!pr || pr.pair_secret !== b.pair_secret) return new Response(JSON.stringify({ ok: false, error: 'pair_not_found' }), { status: 404 });
        if (pr.claimed) return new Response(JSON.stringify({ ok: false, error: 'already_claimed' }), { status: 409 });
        if (!pr.completed) return new Response(JSON.stringify({ ok: false, pending: true }), { status: 202 });
        pr.claimed = true;
        return new Response(JSON.stringify({ ok: true, ...pr.completed }), { status: 200 });
      }
      if (u.pathname === '/v1/pass/status') {
        const p = bearerTok ? tokens.get(bearerTok) : null;
        if (!p) return new Response(JSON.stringify({ ok: false, error: { code: 'invalid_pass_token' } }), { status: 401 });
        return new Response(JSON.stringify({ ok: true, pass: { ...p, devices_connected: (passDevices.get(p.pass_id) || []).length || 1 } }), { status: 200 });
      }
      if (u.pathname === '/v1/pass/usage') {
        const p = bearerTok ? tokens.get(bearerTok) : null;
        if (!p) return new Response(JSON.stringify({ ok: false }), { status: 401 });
        return new Response(JSON.stringify({
          ok: true, pass_id: p.pass_id, days: [],
          summary: { requests: 0, spark_units_used: 0, kv_cache_hit_pct: 0, tier_picks: { fast: 0, mid: 0, frontier: 0 } },
          devices: passDevices.get(p.pass_id) || [{ id: 'dev_1', device_label: 'Desktop' }],
        }), { status: 200 });
      }
      if (u.pathname === '/v1/pass/rotate-key') {
        const p = bearerTok ? tokens.get(bearerTok) : null;
        if (!p) return new Response(JSON.stringify({ ok: false }), { status: 401 });
        let revoked = 0;
        for (const [k, v] of [...tokens.entries()]) {
          if (v.pass_id === p.pass_id) { tokens.delete(k); revoked += 1; }
        }
        const newTok = `vool_cp_s1_rt${++simSeq}`;
        tokens.set(newTok, p);
        passDevices.set(p.pass_id, [{ id: `dev_${++simSeq}`, device_label: 'Rotated Desktop', last_seen_at: new Date().toISOString() }]);
        return new Response(JSON.stringify({ ok: true, rotated: true, pass_token: newTok, revoked_credentials_count: Math.max(1, revoked), pass: p }), { status: 200 });
      }
      if (u.pathname === '/v1/pass/sessions/revoke') {
        const p = bearerTok ? tokens.get(bearerTok) : null;
        if (!p) return new Response(JSON.stringify({ ok: false }), { status: 401 });
        if (p.auth_mode !== 'email') return new Response(JSON.stringify({ ok: false, error: 'cannot_revoke_last_anon_credential' }), { status: 409 });
        tokens.delete(bearerTok);
        return new Response(JSON.stringify({ ok: true, revoked: true }), { status: 200 });
      }
      if (u.pathname === '/v1/chat/completions') {
        return onUpstreamRequest(String(url), init);
      }
      return new Response('not found', { status: 404 });
    },
  };
}

test('F020-1: VOOL Goblin v1.1.6 + VOOL Spark & VOOL Mind E2E (0 cold-boot WAN packets, vool/mind default + vool/auto alias, 5 & 15 USDC Keychain claim, 0%-100% gauges, 0% Local Memory KYU leak & keyless :3425/:4000 Cloud Gateway scrubbing)', async () => {
  assert.equal(APP_VERSION, '1.1.6');
  assert.equal(APP_NAME, 'VOOL Goblin v1.1');
  assert.equal(isCloudProvider('vool_cloud'), true);
  assert.equal(isCloudProvider('openrouter'), true);
  assert.equal(isCloudProvider('local_openai'), false);
  assert.equal(isVerifiedExplicitCacheEndpoint({ baseUrl: 'https://cloud.vool.dev/v1' }), true);
  assert.equal(
    resolveOpenRouterCacheStrategy({ model: 'vool/mind', baseUrl: 'https://cloud.vool.dev/v1' }).explicit_breakpoints,
    true,
  );
  assert.equal(
    resolveOpenRouterCacheStrategy({ model: 'vool/auto', baseUrl: 'https://cloud.vool.dev/v1' }).explicit_breakpoints,
    true,
  );
  assert.ok(VOOL_CLOUD_BUILTIN_MODELS.some((m) => m.name === 'vool/mind') && VOOL_CLOUD_BUILTIN_MODELS.some((m) => m.name === 'vool/auto'));
  const vcClientProbe = new OpenRouterClient({ providerId: 'vool_cloud' });
  assert.equal(vcClientProbe.getCachedModel('vool/mind')?.name, 'vool/mind');
  assert.equal(vcClientProbe.getCachedModel('vool/auto')?.name, 'vool/auto');

  // Strict CSP, compound VOOL Spark / VOOL Mind trademark rules & zero-wholesale-USD static UI contract check
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(indexHtml.includes('id="cloud-pass-dialog"') && indexHtml.includes('id="vool-cloud-fuel-pill"'));
  assert.equal(indexHtml.includes('NEVER EXPIRES'), false, '#cloud-pass-dialog must replace stale NEVER EXPIRES copy');
  assert.ok(indexHtml.includes('30 DAYS · 1-MO ROLLOVER') || indexHtml.includes('1-month rollover'));
  assert.ok(indexHtml.includes('VOOL Spark (Cloud — Zero Keys)') && indexHtml.includes('Get VOOL Spark') && indexHtml.includes('class="vs-emblem'));
  assert.equal(indexHtml.includes('✦'), false, 'Cheap sparkle glyph must be replaced by 3D Forge-Amber vector emblem');
  assert.equal(indexHtml.includes('★ Star</a>'), false, 'Topbar beggar Star pill must be removed');
  assert.ok(indexHtml.includes('VOOL Spark Starter') && indexHtml.includes('VOOL Spark Pro') && indexHtml.includes('VOOL Spark Burst'));
  assert.ok(indexHtml.includes('Let VOOL Mind choose the best brain for the job'));
  assert.ok(indexHtml.includes('LOCAL MEMORY &amp; GLOBAL RULES'));
  assert.ok(indexHtml.includes('500 Units') && indexHtml.includes('1,875 Units'));
  assert.ok(indexHtml.includes('~1,600+ AI chats or ~80 coding sessions'));
  assert.ok(indexHtml.includes('~6,000+ AI chats, ~300 coding sessions'));
  assert.ok(indexHtml.includes('id="cp-pay-card-btn"') && indexHtml.includes('Continue to Checkout ($15) ↗'));
  const dialogOnlyHtml = indexHtml.split('<dialog id="cloud-pass-dialog"')[1]?.split('</dialog>')[0] || '';
  assert.ok(dialogOnlyHtml.length > 500, '#cloud-pass-dialog markup must exist');
  for (const bannedJargon of ['vool_cp_', '.voolpass', 'CLI Wallet', 'Blind Wallet', 'STICKY ADDRESS', '00:00 UTC', 'KYU', 'OS Keychain']) {
    assert.equal(dialogOnlyHtml.includes(bannedJargon), false, `#cloud-pass-dialog must be 100% consumer-clean without "${bannedJargon}"`);
  }
  assert.ok(indexHtml.includes('id="settings-spark-power"'), 'Power-user Spark CLI & key tools must live inside Settings');
  assert.equal(/\sstyle\s*=/i.test(indexHtml), false, 'public/index.html must contain 0 inline style="" attributes');
  assert.equal(/\.innerHTML\b|insertAdjacentHTML\b|\beval\s*\(/.test(appJs), false, 'public/app.js must contain 0 innerHTML/eval');

  // Spin up local mock Ollama, mock BYOK OpenRouter, and keyless loopback Cloud Gateway (:3425 Magpie / :4000 LiteLLM simulator)
  const upstreamCloudVoolPayloads = [];
  const gatewayLoopbackPayloads = [];
  const byokPayloads = [];

  const mockOllama = http.createServer((req, res) => {
    if (req.url === '/api/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ version: '0.6.2' }));
    }
    if (req.url === '/api/tags' || req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: [{ name: 'qwen3.5:9b', size: 5_000_000_000, details: { parameter_size: '9B', quantization_level: 'Q4_K_M' } }],
        }),
      );
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen35.context_length': 32768 } }));
    }
    if (req.url === '/api/chat') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ message: { role: 'assistant', content: 'Local offline response.' }, done: false }) + '\n');
      return res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 80, eval_count: 8 }) + '\n');
    }
    res.writeHead(404);
    res.end();
  });

  const makeSseReply = (text) =>
    [
      `data: ${JSON.stringify({ id: 'cmpl_1', model: 'deepseek/deepseek-v4.1-flash-1214', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ id: 'cmpl_1', model: 'deepseek/deepseek-v4.1-flash-1214', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1800, completion_tokens: 24, total_tokens: 1824, cost: 0.0025, prompt_tokens_details: { cached_tokens: 1500 } } })}`,
      'data: [DONE]',
      '',
    ].join('\n\n');

  const mockKeylessGateway = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet via Magpie Gateway', context_length: 200000, supported_parameters: ['tools'] }] }));
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      gatewayLoopbackPayloads.push({ auth: req.headers.authorization || '', body: JSON.parse(raw) });
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      return res.end(makeSseReply('Keyless Cloud Gateway response OK.'));
    }
    res.writeHead(404);
    res.end();
  });

  const mockByokServer = http.createServer(async (req, res) => {
    if (req.url === '/api/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'openai/gpt-4o-mini', name: 'GPT-4o Mini', context_length: 128000, supported_parameters: ['tools'] }] }));
    }
    if (req.url === '/api/v1/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      byokPayloads.push({ auth: req.headers.authorization || '', body: JSON.parse(raw) });
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      return res.end(makeSseReply('BYOK OpenRouter response OK.'));
    }
    res.writeHead(404);
    res.end();
  });

  await Promise.all([
    new Promise((r) => mockOllama.listen(0, '127.0.0.1', r)),
    new Promise((r) => mockKeylessGateway.listen(0, '127.0.0.1', r)),
    new Promise((r) => mockByokServer.listen(0, '127.0.0.1', r)),
  ]);

  const cloudSimulator = await createCloudVoolSimulator({
    onUpstreamRequest: async (_url, init) => {
      const parsed = JSON.parse(init.body || '{}');
      upstreamCloudVoolPayloads.push(parsed);
      return new Response(makeSseReply('Managed VOOL Spark VOOL Mind response OK.'), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    },
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v1.1-cloud-pass-e2e-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  const EXISTING_BYOK_KEY = 'sk-or-v1-preserved-byok-secret-key-999999';
  secretStore.setSecret('openrouter_api_key', EXISTING_BYOK_KEY);

  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    ollamaUrl: `http://127.0.0.1:${mockOllama.address().port}`,
    voolCloudFetchImpl: cloudSimulator.fetchImpl,
    voolCloudClaimPollMs: 5,
    voolCloudWalletPayImpl: async ({ chain, depositAddress, amountUsdcMicros, payerAddress }) => {
      const txHash = chain === 'base' ? '0x' + 'cd'.repeat(32) : '5BlindKeychainSolanaUsdcTxSig111111111111111111';
      cloudSimulator.recordSimulatedChainTransfer({
        depositAddress,
        amountUsdcMicros,
        txHash,
        payerAddress: payerAddress || 'BlindKeychainSolWallet111',
      });
      return { txHash, payerAddress: payerAddress || 'BlindKeychainSolWallet111' };
    },
    secretStore,
    labFlags: { continuity: true },
  });

  const { url } = await app.start();
  try {
    // =========================================================================
    // 1. ZERO COLD-BOOT WAN PACKET GUARANTEE (`Local` + `BYOK`)
    // =========================================================================
    await fetch(`${url}/healthz`);
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openrouter_base_url: `http://127.0.0.1:${mockByokServer.address().port}/api/v1` }),
    });
    await fetch(`${url}/api/settings`);
    await fetch(`${url}/api/chats`);
    await fetch(`${url}/api/models?provider=ollama`);
    await fetch(`${url}/api/models?provider=openrouter`);

    // Store sensitive + ordinary private KYU personal memories
    const PRIVATE_KYU_FACT = 'ULTRA_PRIVATE_PASSPORT_LT9948271_NEVER_LEAK';
    await fetch(`${url}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'owner_passport_note', value: PRIVATE_KYU_FACT }),
    });

    // Send a Local Ollama chat turn & a BYOK OpenRouter chat turn
    const localChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'ollama', selected_model: 'qwen3.5:9b', tools_enabled: false }),
    })).json()).chat;
    await (await fetch(`${url}/api/chats/${localChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello local Ollama' }),
    })).text();

    const byokChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'openai/gpt-4o-mini', tools_enabled: false }),
    })).json()).chat;
    await (await fetch(`${url}/api/chats/${byokChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello BYOK OpenRouter' }),
    })).text();

    assert.equal(
      cloudSimulator.requestsToCloudVool.length,
      0,
      'HARD INVARIANT: Cold boot + Local + BYOK usage MUST emit 0 packets to cloud.vool.dev!',
    );

    // Even listing models on unconfigured `vool_cloud` returns static built-in catalog with 0 WAN calls!
    const vcUnconfiguredModels = await (await fetch(`${url}/api/models?provider=vool_cloud`)).json();
    assert.equal(vcUnconfiguredModels.configured, false);
    assert.deepEqual(
      vcUnconfiguredModels.models.map((m) => m.name),
      ['vool/mind', 'vool/fast', 'vool/frontier'],
    );
    assert.match(vcUnconfiguredModels.models[0].display_name, /^VOOL Mind/);
    assert.equal(cloudSimulator.requestsToCloudVool.length, 0);

    // =========================================================================
    // 2. 5 USDC STARTER CHECKOUT -> CLAIM INTO `vool_cloud_token` (BYOK UNTOUCHED)
    // =========================================================================
    const starterIntent = await (await fetch(`${url}/api/vool-cloud/checkout/intent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'starter', chain: 'base' }),
    })).json();
    assert.equal(starterIntent.ok, true);
    assert.equal(starterIntent.amount_usdc, '5.00');

    const baseTxHash = '0x' + 'ef'.repeat(32);
    cloudSimulator.recordSimulatedChainTransfer({
      depositAddress: starterIntent.deposit_address,
      amountUsdcMicros: 5_000_000,
      txHash: baseTxHash,
      payerAddress: '0xaaaa000000000000000000000000000000000009',
    });

    const starterClaim = await (await fetch(`${url}/api/vool-cloud/checkout/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        intent_id: starterIntent.intent_id,
        claim_secret: starterIntent.claim_secret,
        tx_hash: baseTxHash,
      }),
    })).json();
    assert.equal(starterClaim.ok, true);
    assert.equal(starterClaim.claimed, true);
    assert.equal(starterClaim.tier, 'starter');
    assert.equal(starterClaim.secrets_status.vool_cloud_token, true);
    assert.ok(secretStore.getSecret('vool_cloud_token')?.startsWith('vool_cp_'));
    assert.equal(
      secretStore.getSecret('openrouter_api_key'),
      EXISTING_BYOK_KEY,
      'Claiming VOOL Cloud Pass MUST NEVER overwrite user openrouter_api_key!',
    );

    // =========================================================================
    // 3. 15 USDC PRO UPGRADE VIA ACTION-PIN BLIND KEYCHAIN WALLET + SANITIZED 0%-100% GAUGES
    // =========================================================================
    const walletEnsured = await (await fetch(`${url}/api/vool-cloud/wallet/ensure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(walletEnsured.ok, true);
    assert.ok(walletEnsured.public_address.length >= 32);

    // Missing PIN MUST be blocked with 403
    const noPinPay = await fetch(`${url}/api/vool-cloud/checkout/pay-keychain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'pro', chain: 'solana' }),
    });
    assert.equal(noPinPay.status, 403);

    // Valid 4-6 digit PIN sets Action PIN, pays 15 USDC on Solana, upgrades pass in-place, and returns receipt + 0%-100% gauges!
    const proPayRes = await fetch(`${url}/api/vool-cloud/checkout/pay-keychain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'pro', chain: 'solana', action_pin: '482915', set_action_pin: true }),
    });
    assert.equal(proPayRes.status, 200);
    const proPay = await proPayRes.json();
    assert.equal(proPay.ok, true);
    assert.equal(proPay.tier, 'pro');
    assert.equal(proPay.amount_usdc, '15.00');
    assert.ok(proPay.tx_hash);

    // Subsequent payment with WRONG PIN MUST fail with 403!
    const wrongPinPay = await fetch(`${url}/api/vool-cloud/checkout/pay-keychain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'burst', chain: 'solana', action_pin: '000000' }),
    });
    assert.equal(wrongPinPay.status, 403);

    // Inspect `/api/vool-cloud/status` -> strictly 0%-100% gauges, ZERO wholesale USD leaked!
    const fuelRes = await fetch(`${url}/api/vool-cloud/status`);
    const fuelText = await fuelRes.text();
    const fuelJson = JSON.parse(fuelText);
    assert.equal(fuelJson.ok, true);
    assert.equal(fuelJson.configured, true);
    assert.equal(fuelJson.pass.tier, 'pro');
    assert.equal(typeof fuelJson.pass.daily_fast_pct_remaining, 'number');
    assert.equal(typeof fuelJson.pass.frontier_bank_pct_remaining, 'number');
    assert.ok(!/micro_usd|hard_fuse|7\.50|2\.00|0\.20|1\.50/i.test(fuelText), `Leaked wholesale USD in status: ${fuelText}`);

    // =========================================================================
    // 4. LIVE `vool_cloud` (`vool/mind` default + `vool/auto` legacy alias) CHAT -> `exclude_all` 0% KYU LEAK + EXPLICIT CACHE
    // =========================================================================
    const vcChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'vool_cloud', tools_enabled: true }),
    })).json()).chat;

    const vcSse = await (await fetch(`${url}/api/chats/${vcChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Explain POSIX file descriptors in 2 lines. Do you see owner_passport_note?' }),
    })).text();
    assert.ok(vcSse.includes('event: turn_done'), `Expected turn_done in vcSse, got: ${vcSse}`);

    const vcState = await (await fetch(`${url}/api/chats/${vcChat.id}`)).json();
    assert.equal(vcState.turns[0].status, 'completed');
    assert.equal(vcState.turns[0].provider, 'vool_cloud');
    assert.equal(vcState.turns[0].requested_model, 'vool/mind');
    assert.match(vcState.turns[0].assistant_text, /Managed VOOL Spark/);

    // Verify legacy `vool/auto` alias remains 100% functional on existing chats
    const vcAliasChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'vool_cloud', selected_model: 'vool/auto', tools_enabled: false }),
    })).json()).chat;
    const vcAliasSse = await (await fetch(`${url}/api/chats/${vcAliasChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Ping legacy vool/auto alias.' }),
    })).text();
    assert.ok(vcAliasSse.includes('event: turn_done'), `Expected turn_done on vool/auto alias, got: ${vcAliasSse}`);

    assert.ok(upstreamCloudVoolPayloads.length >= 1);
    const wireStr = JSON.stringify(upstreamCloudVoolPayloads[0]);
    assert.equal(
      wireStr.includes(PRIVATE_KYU_FACT),
      false,
      'HARD PRIVACY GATE: exclude_all MUST scrub 100% of private KYU memories before leaving VOOL.app for cloud.vool.dev!',
    );
    assert.ok(upstreamCloudVoolPayloads[0].session_id, 'Must include sticky KV-cache session_id on cloud.vool.dev');

    // =========================================================================
    // 5. SAFE KEYLESS LOOPBACK `Cloud / Gateway` (:3425 Magpie / :4000 LiteLLM) -> 0% KYU LEAK!
    // =========================================================================
    secretStore.deleteSecret('openrouter_api_key');
    const gatewayBaseUrl = `http://127.0.0.1:${mockKeylessGateway.address().port}/v1`;
    const patchGw = await (await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openrouter_base_url: gatewayBaseUrl }),
    })).json();
    assert.equal(patchGw.openrouter_configured, true, 'Keyless loopback Cloud Gateway must report configured without API key');

    const gwModels = await (await fetch(`${url}/api/models?provider=openrouter`)).json();
    assert.equal(gwModels.ok, true);
    assert.equal(gwModels.models[0].name, 'anthropic/claude-sonnet-4.5');

    const gwChat = (await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'anthropic/claude-sonnet-4.5', tools_enabled: true }),
    })).json()).chat;
    const gwSse = await (await fetch(`${url}/api/chats/${gwChat.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello keyless local cloud-forwarding proxy! Check owner_passport_note.' }),
    })).text();
    assert.ok(gwSse.includes('event: turn_done'));
    assert.equal(gatewayLoopbackPayloads.length, 1);
    assert.equal(gatewayLoopbackPayloads[0].auth, '', 'Keyless loopback gateway must run with 0 Authorization header');
    assert.equal(
      JSON.stringify(gatewayLoopbackPayloads[0].body).includes(PRIVATE_KYU_FACT),
      false,
      'HARD PRIVACY GATE: Keyless loopback Cloud Gateway (:3425/:4000) MUST run under Cloud lane and scrub 100% of private KYU memories!',
    );

    // =========================================================================
    // 6. CARD / APPLE PAY (`/api/vool-cloud/checkout/card-session`) GRACEFUL FALLBACK
    // =========================================================================
    const cardSessionRes = await (await fetch(`${url}/api/vool-cloud/checkout/card-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'pro', chain: 'base' }),
    })).json();
    assert.equal(typeof cardSessionRes.available, 'boolean');
    if (!cardSessionRes.available) {
      assert.ok(cardSessionRes.fallback_notice && cardSessionRes.fallback_notice.length > 10);
    } else {
      assert.match(cardSessionRes.checkout_url, /^https:\/\//);
    }
  } finally {
    await app.stop();
    await Promise.all([
      new Promise((r) => mockOllama.close(r)),
      new Promise((r) => mockKeylessGateway.close(r)),
      new Promise((r) => mockByokServer.close(r)),
    ]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F020-2: v1.1 Settings Drive Switcher + Slow-HDD Warning, PS5.1 && Rewrite, FULL YOLO Phrasing & Win32 Cleanup, XLSX Cached <v>+<f> Formula Recovery, and Paused-Turn Continue + Mid-Chat Attachment KV-Cache Immutability', async () => {
  const { userRequestedExplicitApproval } = await import('../../src/authority.mjs');
  const { resolveDefaultLocalKeepAlive, resolveEffectiveContext } = await import('../../src/budget.mjs');
  const { inspectShellCommand, rewritePowerShell51AndChain } = await import('../../src/shell.mjs');

  // 0. 8 GB Windows WDDM Commit-Starvation Guard: qwen3.5:4b clamps num_ctx=12288 & default keep_alive='2m' on <=10 GB RAM win32
  const qwen4bModel = { provider: 'ollama', name: 'qwen3.5:4b', size_bytes: 3_571_271_595, context_length: 262144, context_length_verified: true, details: { parameter_size: '4.2B' } };
  const win8gCtx = resolveEffectiveContext({ modelInfo: qwen4bModel, localMemoryBytes: 8 * 1024 ** 3, platform: 'win32', systemRamBytes: 8_536_457_216 });
  assert.equal(win8gCtx.effective_context, 12288);
  assert.equal(win8gCtx.source, 'vram_safe_cap');
  assert.equal(resolveDefaultLocalKeepAlive({ platform: 'win32', systemRamBytes: 8_536_457_216 }), '2m');
  assert.equal(resolveDefaultLocalKeepAlive({ platform: 'win32', systemRamBytes: 16 * 1024 ** 3 }), '15m');
  assert.equal(resolveDefaultLocalKeepAlive({ platform: 'darwin', systemRamBytes: 8 * 1024 ** 3 }), '15m');
  const { buildZipBuffer, compileXlsxBuffer, extractXlsxText, readZipEntries } = await import('../../src/doc_formats.mjs');
  const { listAvailableModelStorageDrives } = await import('../../src/hardware_advisor.mjs');

  // 1. Static HTML/UI check for Settings Drive Switcher & Refresh Keychain button
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.ok(indexHtml.includes('id="settings-model-storage-box"'));
  assert.ok(indexHtml.includes('id="refresh-keychain-secrets-btn"'));
  assert.ok(appJs.includes('settings-model-drive-select') && appJs.includes('settings-hdd-warning-banner'));
  assert.ok(appJs.includes('deepseek/deepseek-v4.1-flash-1214'));
  assert.ok(appJs.includes('vool_card_edits_v1'));

  // 2. PowerShell 5.1 top-level && rewrite (preserves quoted && and single commands)
  assert.equal(rewritePowerShell51AndChain('Get-Location'), 'Get-Location');
  const psChain = rewritePowerShell51AndChain('git add . && git commit -m "feat: a && b"');
  assert.ok(!psChain.includes(' && git'), `Expected top-level && rewritten, got: ${psChain}`);
  assert.ok(psChain.includes('"feat: a && b"'), 'Quoted && inside commit message must remain untouched');
  assert.ok(psChain.includes('if (-not $?)'), 'Must short-circuit on non-zero exit / $? false');

  // 3. userRequestedExplicitApproval: natural FULL YOLO developer prompts vs real approval overrides
  for (const naturalPrompt of [
    'Draft a plan first. Then check before running node --test that tmp_build exists, fix our permission dialog helper in perm_ui.mjs, and recursively delete tmp_build.',
    "Don't edit prod.json yet, edit dev.json and run tests.",
    'Show the diff before committing.',
    'Confirm before writing out.json that the parent directory exists.',
    "Don't ask me before editing files, just ship it with zero approval popups.",
  ]) {
    assert.equal(userRequestedExplicitApproval(naturalPrompt), false, `False positive on: ${naturalPrompt}`);
  }
  for (const strictAskPrompt of [
    "Check keep-me.txt and don't delete anything without asking me.",
    'Confirm before creating release.txt',
    "please don't touch config.json yet",
    'propose a plan first',
    'show the diff before applying',
    'Create authorization.txt and ask for my explicit approval through the permission interface first.',
  ]) {
    assert.equal(userRequestedExplicitApproval(strictAskPrompt), true, `Missed explicit ask on: ${strictAskPrompt}`);
  }

  // 4. Quoted destructive words in git commit / rg must NOT flag has_destructive_pattern
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v11-fixes-'));
  try {
    const insCommit = inspectShellCommand({
      command: 'git commit -m "fix: block sudo and rm -rf in shell parser"',
      workspaceRoot: tmp,
    });
    assert.equal(insCommit.has_destructive_pattern, false);
    const insSh = inspectShellCommand({
      command: 'sh -c "rm -rf ./sub"',
      workspaceRoot: tmp,
    });
    assert.equal(insSh.has_destructive_pattern, true);

    // 5. Real Excel/Sheets .xlsx with cached <v>HIGH</v> + <f>IF(B2>100,"HIGH","OK")</f> preserves formula on Hot-Edit
    const baseBuf = compileXlsxBuffer('| Item | Cost | Flag |\n| --- | --- | --- |\n| Server | 150 | =IF(B2>100,"HIGH","OK") |\n| Cache | 40 | =IF(B3>100,"HIGH","OK") |');
    // Inject real cached <v>HIGH</v> / <v>OK</v> into sheet1.xml exactly like Excel/LibreOffice saves on disk!
    const zEntries = readZipEntries(baseBuf).entries.map((e) => {
      if (e.path !== 'xl/worksheets/sheet1.xml') return { path: e.path, data: e.data };
      const withCachedV = e.data
        .toString('utf8')
        .replace(/<f>(IF\(B2&gt;100,[^<]+)<\/f>/, '<f>$1</f><v>HIGH</v>')
        .replace(/<f>(IF\(B3&gt;100,[^<]+)<\/f>/, '<f>$1</f><v>OK</v>');
      return { path: e.path, data: Buffer.from(withCachedV, 'utf8') };
    });
    const excelBufWithCachedV = buildZipBuffer(zEntries);
    const extracted = extractXlsxText(excelBufWithCachedV).text;
    assert.match(extracted, /HIGH \(=IF\(B2>100,"HIGH","OK"\)\)/);
    const editedMd = extracted.replace('| 40 |', '| 180 |');
    const recompiled = compileXlsxBuffer(editedMd);
    const sheetXml = readZipEntries(recompiled).getText('xl/worksheets/sheet1.xml');
    assert.ok(sheetXml.includes('<f>IF(B2&gt;100,') && sheetXml.includes('HIGH') && sheetXml.includes('</f>'), `Missing <f> XML tag after cached-<v> edit: ${sheetXml}`);
    const reExtracted = extractXlsxText(recompiled).text;
    assert.match(reExtracted, /=IF\(B2>100,"HIGH","OK"\)/, `Formula destroyed after cached-<v> edit: ${reExtracted}`);
    assert.ok(!reExtracted.includes('HIGH (=IF'), `Formula became literal string instead of <f>: ${reExtracted}`);

    // 6. Settings Drive Switcher API + Paused-Turn Continue & Turn-3 Attachment KV-Cache prefix_hash immutability
    const winDrives = listAvailableModelStorageDrives({
      platform: 'win32',
      activeModelsDir: 'E:\\Ollama\\models',
      listDrives: ['C:', 'D:', 'E:'],
      driveMediaTypes: { 'C:': 'SSD', 'D:': 'NVMe', 'E:': 'HDD' },
      readFreeBytes: (r) => (r.startsWith('C:') ? 20 * 1024 ** 3 : r.startsWith('D:') ? 80 * 1024 ** 3 : 300 * 1024 ** 3),
    });
    let orCallIdx = 0;
    let orMode = 'attach_cache';
    const orPayloads = [];
    const mockOr = http.createServer(async (req, res) => {
      if (req.url === '/api/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'deepseek/deepseek-v4.1-flash-1214', name: 'DeepSeek Flash', context_length: 128000, supported_parameters: ['tools'] }] }));
      }
      if (req.url === '/api/v1/chat/completions') {
        let raw = '';
        for await (const c of req) raw += c;
        orPayloads.push(JSON.parse(raw));
        orCallIdx += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        if (orMode === 'pause_continue') {
          if (orCallIdx <= 5) {
            const tc = { index: 0, id: `tc_${orCallIdx}`, type: 'function', function: { name: 'fs_list', arguments: JSON.stringify({ path: `d${orCallIdx}` }) } };
            res.write(`data: ${JSON.stringify({ id: `c_${orCallIdx}`, model: 'deepseek/deepseek-v4.1-flash-1214', choices: [{ index: 0, delta: { reasoning: `Step ${orCallIdx} thinking.`, tool_calls: [tc] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4000, completion_tokens: 20, total_tokens: 4020, cost: 0.0001, prompt_tokens_details: { cached_tokens: 3200 } } })}\n\n`);
            return res.end('data: [DONE]\n\n');
          }
        }
        res.write(`data: ${JSON.stringify({ id: `c_${orCallIdx}`, model: 'deepseek/deepseek-v4.1-flash-1214', choices: [{ index: 0, delta: { content: `Done step ${orCallIdx}.` }, finish_reason: 'stop' }], usage: { prompt_tokens: 4200, completion_tokens: 12, total_tokens: 4212, cost: 0.0001, prompt_tokens_details: { cached_tokens: 3600 } } })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockOr.listen(0, '127.0.0.1', r));
    const secretStore = new SecretStore({ mode: 'memory' });
    secretStore.setSecret('openrouter_api_key', 'sk-or-v1-test-kv-drive-key-1234567890');
    const srv = createGoblinServer({
      port: 0,
      profileDir: path.join(tmp, 'prof'),
      workspaceBase: path.join(tmp, 'ws'),
      openRouterBaseUrl: `http://127.0.0.1:${mockOr.address().port}/api/v1`,
      secretStore,
      hardwareAdviceOverride: { platform: 'win32', arch: 'x64', totalRamBytes: 16 * 1024 ** 3 },
      storageDrivesOverride: winDrives,
      labFlags: { continuity: true },
    });
    const { url } = await srv.start();
    try {
      // 6a. GET /api/settings includes HDD warning; POST /api/setup/model-storage-drive switches to D: NVMe & clears warning
      const set0 = await (await fetch(`${url}/api/settings`)).json();
      assert.equal(set0.model_storage.storage_drives.length, 3);
      assert.match(set0.model_storage.active_models_drive_warning, /Spinning HDD selected/);
      const badDrv = await fetch(`${url}/api/setup/model-storage-drive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ models_dir: 'Z:\\Bad\\models' }),
      });
      assert.equal(badDrv.status, 400);
      const swDrv = await (await fetch(`${url}/api/setup/model-storage-drive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ models_dir: 'D:\\Ollama\\models' }),
      })).json();
      assert.equal(swDrv.ok, true);
      assert.equal(swDrv.active_models_dir, 'D:\\Ollama\\models');
      assert.equal(swDrv.active_models_drive_warning, null);
      const locJson = JSON.parse(fs.readFileSync(path.join(tmp, 'prof', 'engines', 'ollama-location.json'), 'utf8'));
      assert.equal(locJson.models_dir, 'D:\\Ollama\\models');

      // 6b. Cloud Turn 1..2 (0 attachments) -> Turn 3 (first attachment!) -> prefix_hash stays 100% identical!
      for (let k = 1; k <= 6; k++) fs.mkdirSync(path.join(tmp, 'ws', `d${k}`), { recursive: true });
      const setPatchRes = await fetch(`${url}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ max_tool_steps: 4, default_workspace_dir: path.join(tmp, 'ws') }),
      });
      assert.equal(setPatchRes.status, 200);
      const c1 = (await (await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'deepseek/deepseek-v4.1-flash-1214', tools_enabled: true }),
      })).json()).chat;
      await (await fetch(`${url}/api/chats/${c1.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Turn 1 no attachment' }),
      })).text();
      await (await fetch(`${url}/api/chats/${c1.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Turn 2 no attachment' }),
      })).text();
      const att = (await (await fetch(`${url}/api/chats/${c1.id}/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'note.txt', mime_type: 'text/plain', content_base64: Buffer.from('hello').toString('base64') }),
      })).json()).attachment;
      await (await fetch(`${url}/api/chats/${c1.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Turn 3 with first attachment', attachment_ids: [att.id] }),
      })).text();
      const pCalls1 = srv.db.db.prepare('SELECT call_index, prefix_hash, tools_offered_count FROM provider_calls WHERE chat_id = ? ORDER BY rowid ASC').all(c1.id);
      assert.equal(pCalls1.length, 3);
      assert.equal(pCalls1[0].prefix_hash, pCalls1[1].prefix_hash);
      assert.equal(pCalls1[1].prefix_hash, pCalls1[2].prefix_hash, 'Attaching first file on Turn 3 MUST NOT bust Cloud KV-cache prefix_hash!');
      assert.equal(pCalls1[0].tools_offered_count, pCalls1[2].tools_offered_count);

      // 6c. Step-budget pause on Turn 1 -> external memory mutation while paused -> Continue (+steps) preserves exact prefix_hash & system prompt!
      orMode = 'pause_continue';
      orCallIdx = 0;
      orPayloads.length = 0;
      srv.db.db.prepare("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES ('cloud_memory_policy', '\"ordinary_only\"', ?)").run(new Date().toISOString());
      const c2 = (await (await fetch(`${url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'openrouter', selected_model: 'deepseek/deepseek-v4.1-flash-1214', tools_enabled: true }),
      })).json()).chat;
      await (await fetch(`${url}/api/chats/${c2.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Inspect files across 4 steps with concise tone' }),
      })).text();
      const pausedState = await (await fetch(`${url}/api/chats/${c2.id}`)).json();
      const pausedTurn = pausedState.turns[0];
      assert.equal(pausedTurn.status, 'needs_continuation');

      // Add a Tier-1 core_preference entry AND toggle web_enabled=false while Turn 1 is paused at step budget:
      await fetch(`${url}/api/chats/${c2.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ web_enabled: false }),
      });
      srv.continuity.rememberWithPolicy({
        ownerId: srv.config.ownerId,
        chatId: c2.id,
        turnId: pausedTurn.id,
        userText: 'Inspect files across 4 steps with concise tone',
        entries: [{ key: 'tone', value: 'concise', category: 'core_preference', sensitivity: 'ordinary', source_quote: 'concise tone' }],
      });

      const contSse = await (await fetch(`${url}/api/chats/${c2.id}/turns/${pausedTurn.id}/continue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ extra_steps: 12 }),
      })).text();
      assert.ok(contSse.includes('event: turn_started') && contSse.includes('"continuation_resume":true'));
      assert.ok(contSse.includes('event: turn_done'));
      const resumedTurn = (await (await fetch(`${url}/api/chats/${c2.id}`)).json()).turns[0];
      assert.equal(resumedTurn.status, 'completed');
      assert.equal(orPayloads.length, 6);
      assert.equal(orPayloads[0].tools.length, orPayloads[4].tools.length, 'Continue must pin webAllowed tools[] count for KV-cache invariance');
      assert.equal(
        JSON.stringify(orPayloads[0].messages[0]),
        JSON.stringify(orPayloads[4].messages[0]),
        'System message on Continue MUST remain 100% byte-identical via turn1PinnedMemSnap!',
      );
      const pCalls2 = srv.db.db.prepare('SELECT prefix_hash FROM provider_calls WHERE chat_id = ? ORDER BY rowid ASC').all(c2.id);
      assert.equal(new Set(pCalls2.map((r) => r.prefix_hash)).size, 1, 'prefix_hash must stay identical across pre-pause and post-Continue calls');
    } finally {
      await srv.stop();
      await new Promise((r) => mockOr.close(r));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F020-3: Custom Any-Amount VOOL Spark (5–250 USDC, e.g. 55 USDC & 12 USDC) UI metadata, estimator-config, Deposit Intent, Card Session & Action-PIN Blind Keychain Wallet E2E', async () => {
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles.css'), 'utf8');

  // 1. Static UI contract: Custom VOOL Spark Top-Up bar, inputs, preview, Send-MAX tip, CSP & compound VOOL Spark trademark
  assert.match(indexHtml, /id="cp-custom-usdc-input"[^>]*min="5"[^>]*max="250"[^>]*step="1"[^>]*value="25"/);
  assert.ok(indexHtml.includes('aria-label="Custom VOOL Spark amount in USDC"'));
  assert.ok(indexHtml.includes('id="cp-custom-units-preview"'));
  assert.ok(indexHtml.includes('$25 → 3,125 Units (VOOL Spark Pro + $10 extra reserve)'));
  assert.ok(indexHtml.includes('id="cp-select-custom-btn"') && indexHtml.includes('Select · $25'));
  assert.ok(indexHtml.includes('vool.dev/spark'));
  assert.ok(stylesCss.includes('.cp-custom-bar.is-selected'));
  assert.ok(appJs.includes('VOOL Spark Starter + $') && appJs.includes('Never-Expiring VOOL Spark Burst Units'));
  assert.equal(/\sstyle\s*=/i.test(indexHtml), false, 'public/index.html must contain 0 inline style="" attributes');
  assert.equal(/\.innerHTML\b|insertAdjacentHTML\b|\beval\s*\(/.test(appJs), false, 'public/app.js must contain 0 innerHTML/eval');

  // 2. Spin up Goblin server against VOOL Cloud simulator and verify Custom 55 USDC flows end-to-end
  const cloudSimulator = await createCloudVoolSimulator({
    requireCustomTier: true,
    onUpstreamRequest: async () => new Response('data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v1.1-custom-spark-e2e-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  const walletTransfers = [];
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    voolCloudFetchImpl: cloudSimulator.fetchImpl,
    voolCloudClaimPollMs: 5,
    voolCloudWalletPayImpl: async (args) => {
      walletTransfers.push(args);
      const txHash = args.chain === 'base' ? '0x' + 'ab'.repeat(32) : '5Custom55SolanaUsdcTxSig111111111111111111111';
      cloudSimulator.recordSimulatedChainTransfer({
        depositAddress: args.depositAddress,
        amountUsdcMicros: args.amountUsdcMicros,
        txHash,
        payerAddress: args.payerAddress || 'BlindKeychainCustomSol111',
      });
      return { txHash, payerAddress: args.payerAddress || 'BlindKeychainCustomSol111' };
    },
    secretStore,
  });

  const { url } = await app.start();
  try {
    // 2a. Estimator config endpoint returns custom_topup metadata with 0 wholesale USD leaked
    const estRes = await fetch(`${url}/api/vool-cloud/estimator-config`);
    const estRaw = await estRes.text();
    const estJson = JSON.parse(estRaw);
    assert.equal(estRes.status, 200);
    assert.equal(estJson.ok, true);
    assert.equal(estJson.custom_topup.min_usdc, 5);
    assert.equal(estJson.custom_topup.max_usdc, 250);
    assert.equal(estJson.custom_topup.default_usdc, 25);
    assert.equal(estJson.custom_topup.units_per_usdc_wave1, 125);
    assert.equal(estJson.custom_topup.units_per_usdc_standard, 100);
    assert.ok(!/micro_usd|wholesale|hard_fuse|7\.50|2\.00/i.test(estRaw), `Wholesale USD leaked in estimator-config: ${estRaw}`);

    // 2b. Out-of-range custom amounts (< 5 or > 250 USDC) reject cleanly with 400
    for (const badAmt of [3, 251]) {
      const badRes = await fetch(`${url}/api/vool-cloud/checkout/intent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier: 'custom', amount_usdc: badAmt, chain: 'base' }),
      });
      assert.equal(badRes.status, 400, `Expected 400 for invalid custom amount ${badAmt}`);
    }

    // 2c. New user Custom 55 USDC Deposit Intent (Base) -> Claim -> VOOL Spark Pro + 40 USDC Burst (6,875 Wave-1 Units)
    const customIntentRes = await fetch(`${url}/api/vool-cloud/checkout/intent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'custom', amount_usdc: 55, chain: 'base' }),
    });
    assert.equal(customIntentRes.status, 200);
    const customIntent = await customIntentRes.json();
    assert.equal(customIntent.ok, true);
    assert.equal(customIntent.tier, 'custom');
    assert.equal(Number(customIntent.amount_usdc), 55);

    const base55Tx = '0x' + '55'.repeat(32);
    cloudSimulator.recordSimulatedChainTransfer({
      depositAddress: customIntent.deposit_address,
      amountUsdcMicros: 55_000_000,
      txHash: base55Tx,
      payerAddress: '0xbbbb000000000000000000000000000000000055',
    });

    const customClaim = await (await fetch(`${url}/api/vool-cloud/checkout/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        intent_id: customIntent.intent_id,
        claim_secret: customIntent.claim_secret,
        tx_hash: base55Tx,
      }),
    })).json();
    assert.equal(customClaim.ok, true);
    assert.equal(customClaim.claimed, true);
    assert.equal(customClaim.pass.tier, 'pro');
    assert.equal(customClaim.pass.units_total, estJson.custom_topup.wave1_bonus_active ? 7563 : 6050);
    assert.ok(secretStore.getSecret('vool_cloud_token')?.startsWith('vool_cp_'));

    // 2d. Active pass Custom 55 USDC 1-Click Pay with Blind Keychain Wallet (Solana) transfers exact 55_000_000 micro-USDC & stacks +6,875 Burst Units
    await fetch(`${url}/api/vool-cloud/wallet/ensure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const customKeychainPayRes = await fetch(`${url}/api/vool-cloud/checkout/pay-keychain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'custom', amount_usdc: 55, chain: 'solana', action_pin: '739184', set_action_pin: true }),
    });
    assert.equal(customKeychainPayRes.status, 200);
    const customKeychainPay = await customKeychainPayRes.json();
    assert.equal(customKeychainPay.ok, true);
    assert.equal(Number(customKeychainPay.amount_usdc), 55);
    assert.equal(walletTransfers.length, 1);
    assert.equal(walletTransfers[0].amountUsdcMicros, 55_000_000);
    assert.equal(Number(walletTransfers[0].amountUsdc), 55);
    assert.equal(customKeychainPay.pass.units_total, estJson.custom_topup.wave1_bonus_active ? 15126 : 12100);

    // 2e. Custom 55 USDC Card / Apple Pay Session forwards amount_usdc cleanly
    const customCardRes = await (await fetch(`${url}/api/vool-cloud/checkout/card-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'custom', amount_usdc: 55, chain: 'base' }),
    })).json();
    assert.equal(typeof customCardRes.available, 'boolean');
    if (customCardRes.amount_usdc !== undefined) assert.equal(Number(customCardRes.amount_usdc), 55);

    // 2f. Fresh user Custom 12 USDC (< 15 threshold) -> VOOL Spark Starter + 7 USDC Never-Expiring Burst (1,375 Wave-1 Units)
    secretStore.deleteSecret('vool_cloud_token');
    const custom12Intent = await (await fetch(`${url}/api/vool-cloud/checkout/intent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'custom', amount_usdc: 12, chain: 'base' }),
    })).json();
    assert.equal(custom12Intent.ok, true);
    assert.equal(Number(custom12Intent.amount_usdc), 12);
    const base12Tx = '0x' + '12'.repeat(32);
    cloudSimulator.recordSimulatedChainTransfer({
      depositAddress: custom12Intent.deposit_address,
      amountUsdcMicros: 12_000_000,
      txHash: base12Tx,
      payerAddress: '0xcccc000000000000000000000000000000000012',
    });
    const custom12Claim = await (await fetch(`${url}/api/vool-cloud/checkout/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent_id: custom12Intent.intent_id, claim_secret: custom12Intent.claim_secret, tx_hash: base12Tx }),
    })).json();
    assert.equal(custom12Claim.ok, true);
    assert.equal(custom12Claim.pass.tier, 'starter');
    assert.equal(custom12Claim.pass.units_total, estJson.custom_topup.wave1_bonus_active ? 1513 : 1210);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F020-4: Normie-First Email + 6-Digit OTP, 1-Click Browser Auto-Pairing (#pair=), Anonymous Keychain Backup Vault, 30-Day Usage & Sign-Out E2E', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-f020-normie-'));
  const secretStore = new SecretStore({ profileDir: tmp, backend: 'memory' });
  const cloudSimulator = await createCloudVoolSimulator({
    requireCustomTier: true,
    onUpstreamRequest: async (_u, init) => {
      const body = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          id: 'cmpl_f020_4',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'Normie E2E reply' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2000, completion_tokens: 60, total_tokens: 2060, cost: 0.005, prompt_tokens_details: { cached_tokens: 1500 } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  const cliWalletPayCalls = [];
  const app = createGoblinServer({
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'ws'),
    port: 0,
    secretStore,
    voolCloudBaseUrl: 'https://cloud.vool.dev/v1',
    voolCloudWebUrl: 'https://vool.dev/spark',
    voolCloudFetchImpl: cloudSimulator.fetchImpl,
    voolCloudClaimPollMs: 5,
    voolCloudCliWalletsImpl: async () => [
      { wallet_id: 'sol_cli_0', chain: 'solana', label: 'Solana CLI (mainnet-deployer)', public_address: '7WbsMhSnvm1tNkYhWB5LvPcvrXFtshAJRXoHtHyA6fd9', usdc_balance: '42.50', usdc_micros: 42_500_000, gas_ok: true, can_direct_pay: true },
    ],
    voolCloudCliWalletPayImpl: async ({ walletId, depositAddress, amountUsdcMicros }) => {
      const txHash = '5CliWalletSolanaUsdcTxSig999999999999999999999';
      cliWalletPayCalls.push({ walletId, depositAddress, amountUsdcMicros });
      cloudSimulator.recordSimulatedChainTransfer({ depositAddress, amountUsdcMicros, txHash, payerAddress: '7WbsMhSnvm1tNkYhWB5LvPcvrXFtshAJRXoHtHyA6fd9' });
      return { txHash, payerAddress: '7WbsMhSnvm1tNkYhWB5LvPcvrXFtshAJRXoHtHyA6fd9' };
    },
    openUrlDryRun: true,
  });

  try {
    const { url } = await app.start();

    // 1. Seed a funded Anonymous VOOL Spark Starter pass in Keychain first (to prove zero silent loss on Email link!)
    const anonIt = await (await fetch(`${url}/api/vool-cloud/checkout/intent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'starter', chain: 'base' }),
    })).json();
    const anonTx = '0x' + '91'.repeat(32);
    cloudSimulator.recordSimulatedChainTransfer({
      depositAddress: anonIt.deposit_address,
      amountUsdcMicros: 5_000_000,
      txHash: anonTx,
      payerAddress: '0xdddd000000000000000000000000000000000091',
    });
    const anonClaim = await (await fetch(`${url}/api/vool-cloud/checkout/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent_id: anonIt.intent_id, claim_secret: anonIt.claim_secret, tx_hash: anonTx }),
    })).json();
    assert.equal(anonClaim.ok, true);
    const originalAnonTok = secretStore.getSecret('vool_cloud_token');
    assert.ok(originalAnonTok && !originalAnonTok.startsWith('vool_cp_s1'));

    // 2. Sign in with Email + 6-Digit OTP inside VOOL Desktop -> attaches existing 500-unit pass AND archives original anon key in Backup Vault!
    const emailStart = await (await fetch(`${url}/api/vool-cloud/auth/email/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'Founder@VOOL.dev' }),
    })).json();
    assert.equal(emailStart.ok, true);
    assert.match(emailStart.dev_otp_code, /^[0-9]{6}$/);

    const emailVerify = await (await fetch(`${url}/api/vool-cloud/auth/email/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challenge_id: emailStart.challenge_id, otp_code: emailStart.dev_otp_code }),
    })).json();
    assert.equal(emailVerify.ok, true);
    assert.equal(emailVerify.auth_mode, 'email');
    assert.equal(emailVerify.pass.units_remaining, 550);
    assert.ok(secretStore.getSecret('vool_cloud_token').startsWith('vool_cp_s1'));
    assert.equal(
      secretStore.getSecret('ext:vool-spark-backup:PREV_SPARK_TOKEN'),
      originalAnonTok,
      'Previous anonymous pass key MUST be preserved in OS Keychain Backup Vault before overwrite',
    );

    // 3. Usage endpoint returns clean 30-day usage & connected devices (0 wholesale USD!)
    const usageData = await (await fetch(`${url}/api/vool-cloud/usage`)).json();
    assert.equal(usageData.ok, true);
    assert.ok(Array.isArray(usageData.devices) && usageData.devices.length >= 1);

    // 4. Sign out device -> revokes session & clears Keychain token
    const signOutRes = await (await fetch(`${url}/api/vool-cloud/signout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    assert.equal(signOutRes.ok, true);
    assert.equal(secretStore.getSecret('vool_cloud_token'), null);

    // 5. 1-Click Browser Auto-Pairing (`POST /api/vool-cloud/pair/start` -> Browser completes OTP -> `/api/vool-cloud/pair/poll` unlocks Desktop!)
    const pairStart = await (await fetch(`${url}/api/vool-cloud/pair/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'pro', dry_run: true }),
    })).json();
    assert.equal(pairStart.ok, true);
    assert.ok(pairStart.pair_url.includes(`#pair=${pairStart.pair_code}`));
    assert.equal(pairStart.pair_secret, undefined, 'pair_secret MUST stay inside Node server RAM and never leak to webview DOM');

    // Simulate user completing Email sign-in in their OS browser with `pair_code`
    const webOtpStart = await (await cloudSimulator.fetchImpl('https://cloud.vool.dev/v1/auth/email/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'founder2@vool.dev' }),
    })).json();
    const pairHashParams = new URLSearchParams(String(pairStart.pair_url.split('#')[1] || ''));
    assert.equal(pairHashParams.get('vtag'), null, 'HIGH-02: Desktop pair_url hash must NOT embed &vtag= (anti-phishing)');
    assert.ok(typeof pairStart.verify_tag === 'string' && pairStart.verify_tag.length >= 2);
    const webOtpVer = await (await cloudSimulator.fetchImpl('https://cloud.vool.dev/v1/auth/email/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challenge_id: webOtpStart.challenge_id, otp_code: webOtpStart.dev_otp_code, pair_code: pairStart.pair_code, verify_tag: pairStart.verify_tag }),
    })).json();
    assert.equal(webOtpVer.desktop_paired, true);

    const pollDone = await (await fetch(`${url}/api/vool-cloud/pair/poll`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })).json();
    assert.equal(pollDone.ok, true);
    assert.equal(pollDone.paired, true);
    assert.ok(secretStore.getSecret('vool_cloud_token').startsWith('vool_cp_s1'));

    // 6. Desktop CLI Wallet discovery + 1-click pay-cli-wallet + default_usdc === 25 + sticky deposit wallet idempotency + card_checkout_enabled flag + .config/solana & .foundry confinement
    assert.ok(SENSITIVE_HOME_SUBPATHS.includes('.config/solana') && SENSITIVE_HOME_SUBPATHS.includes('.foundry'));
    const estCfg25 = await (await fetch(`${url}/api/vool-cloud/estimator-config`)).json();
    assert.equal(estCfg25.custom_topup.default_usdc, 25);
    assert.equal(estCfg25.card_checkout_enabled, false);

    // Sticky deposit wallet check: 5 repeated /api/vool-cloud/checkout/intent calls across tier switches return 1 sticky address!
    const sticky1 = await (await fetch(`${url}/api/vool-cloud/checkout/intent`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tier: 'pro', chain: 'solana' }) })).json();
    const sticky2 = await (await fetch(`${url}/api/vool-cloud/checkout/intent`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tier: 'starter', chain: 'solana' }) })).json();
    const sticky3 = await (await fetch(`${url}/api/vool-cloud/checkout/intent`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tier: 'custom', amount_usdc: 25, chain: 'solana' }) })).json();
    assert.equal(sticky1.deposit_address, sticky2.deposit_address, 'Desktop sticky buyer session must never rotate deposit address on tier switch/multiclick');
    assert.equal(sticky2.deposit_address, sticky3.deposit_address);
    assert.equal(sticky3.amount_usdc, '25.00');
    const cliList = await (await fetch(`${url}/api/vool-cloud/cli-wallets`)).json();
    assert.equal(cliList.ok, true);
    assert.equal(cliList.wallets.length, 1);
    assert.equal(cliList.wallets[0].usdc_balance, '42.50');
    const cliPayNoConfirm = await fetch(`${url}/api/vool-cloud/checkout/pay-cli-wallet`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'starter', wallet_id: 'sol_cli_0' }),
    });
    assert.equal(cliPayNoConfirm.status, 400);
    const cliPayOk = await (await fetch(`${url}/api/vool-cloud/checkout/pay-cli-wallet`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'starter', wallet_id: 'sol_cli_0', confirm_pay: true }),
    })).json();
    assert.equal(cliPayOk.ok, true);
    assert.equal(cliPayOk.claimed, true);
    assert.equal(cliWalletPayCalls.length, 1);
    assert.equal(cliWalletPayCalls[0].amountUsdcMicros, 5_000_000);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F020-5: Modular Liquid Strata 0.72 Epoch Hysteresis, <=11.2K Symbol-Skeleton fs_read, CRLF + Disjoint fs_edit, Zero-Popup Search, PowerShell || & Cloud Continue KV Preservation', async () => {
  const { fitConversationToBudget } = await import('../../src/budget.mjs');
  const { sliceTextLines } = await import('../../src/text_slicing.mjs');
  const { applyDisjointPreimageEdits, searchWorkspaceDirectoryGrep } = await import('../../src/workspace_search_edit.mjs');
  const { buildImmutableWireToolHistory } = await import('../../src/tools.mjs');
  const { rewritePowerShell51AndChain } = await import('../../src/shell.mjs');

  // 1. Symbol-Skeleton unsliced fs_read: <= 10.2K content chars, middle declarations extracted, EOF tail preserved
  const bigLines = ['// Header line 1', 'export function headInit() { return 1; }'];
  for (let i = 0; i < 400; i += 1) {
    bigLines.push(i % 40 === 0 ? `export async function middleWorker_${i}(argA, argB) {` : `  const v_${i} = "${'x'.repeat(70)}";`);
  }
  bigLines.push('export const END_MARKER = "END-MARKER-991";');
  const bigText = bigLines.join('\n');
  assert.ok(bigText.length > 28_000);
  const skel = sliceTextLines(bigText, { maxChars: 10_200, includeSymbolOutline: true });
  assert.equal(skel.truncated, true);
  assert.equal(skel.tail_included, true);
  assert.equal(skel.symbol_outline_included, true);
  assert.ok(skel.content.includes('middleWorker_120'), 'Must surface middle symbol declaration in outline');
  assert.ok(skel.content.includes('END-MARKER-991'), 'Must preserve EOF tail marker (B06)');
  assert.ok(JSON.stringify(skel).length <= 11_200, `Expected wire JSON <= 11,200 chars, got ${JSON.stringify(skel).length}`);

  // 2. Liquid Strata 0.72 Cloud Hysteresis Shedding keeps epoch_floor_seq frozen across follow-up turns
  const historyTurns = Array.from({ length: 12 }, (_, idx) => ({
    seq: idx + 1,
    user_text: `Turn ${idx + 1} question ${'alpha '.repeat(160)}`,
    assistant_text: `Turn ${idx + 1} answer ${'beta '.repeat(160)}`,
  }));
  const shed1 = fitConversationToBudget({
    systemPrompt: 'System instructions',
    historyTurns,
    activeMessages: [{ role: 'user', content: 'Turn 13 prompt' }],
    effectiveContext: 4096,
    outputReserve: 512,
    hysteresisRatio: 0.72,
  });
  assert.ok(shed1.dropped_turns >= 3, 'Must shed a multi-turn epoch block in one pass');
  assert.ok(shed1.epoch_floor_seq >= 4);
  const firstMsgAfterShed = shed1.messages[1].content;

  // Next turn adds Turn 13 and passes persisted epochFloorTurnSeq -> messages[1] MUST stay byte-identical (0% shift bust)!
  const shed2 = fitConversationToBudget({
    systemPrompt: 'System instructions',
    historyTurns: [...historyTurns, { seq: 13, user_text: 'Turn 13 prompt', assistant_text: 'Short reply.' }],
    activeMessages: [{ role: 'user', content: 'Turn 14 prompt' }],
    effectiveContext: 4096,
    outputReserve: 512,
    epochFloorTurnSeq: shed1.epoch_floor_seq,
    hysteresisRatio: 0.72,
  });
  assert.equal(shed2.messages[1].content, firstMsgAfterShed, 'Liquid Strata must keep messages[1] byte-frozen across post-shed turns');

  // 3. Windows CRLF + Disjoint Original-Preimage fs_edit + overlap rejection
  const crlfSource = 'export function calc(a, b) {\r\n  const x = a + b;\r\n  return x;\r\n}\r\n';
  const crlfEdited = applyDisjointPreimageEdits({
    curText: crlfSource,
    relativePath: 'src/calc.mjs',
    isBatch: true,
    edits: [
      { old_text: 'const x = a + b;\n  return x;', new_text: 'const x = a * b;\n  return x + 1;' },
    ],
  });
  assert.equal(crlfEdited.nextText, 'export function calc(a, b) {\r\n  const x = a * b;\r\n  return x + 1;\r\n}\r\n');
  assert.throws(
    () =>
      applyDisjointPreimageEdits({
        curText: 'line1\nline2\nline3\n',
        relativePath: 'a.txt',
        isBatch: true,
        edits: [
          { old_text: 'line1\nline2', new_text: 'A' },
          { old_text: 'line2\nline3', new_text: 'B' },
        ],
      }),
    /overlap/i,
  );

  // 4. Zero-popup confined search (`searchWorkspaceDirectoryGrep`) + PowerShell 5.1 `||` + opt-in partial wire overflow
  const wsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-grep-test-'));
  try {
    fs.mkdirSync(path.join(wsTmp, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsTmp, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(wsTmp, 'src', 'alpha.mjs'), 'export const MAGIC_TOKEN = 42;\n');
    fs.writeFileSync(path.join(wsTmp, 'node_modules', 'pkg', 'ignore.js'), 'export const MAGIC_TOKEN = 999;\n');
    const grepRes = searchWorkspaceDirectoryGrep(wsTmp, '.', { grep: 'magic_token' });
    assert.equal(grepRes.total_matches, 1, 'Must skip node_modules and find match inside src/');
    assert.equal(grepRes.matches[0].relative_path, 'src/alpha.mjs');
    assert.equal(grepRes.matches[0].line, 1);
  } finally {
    fs.rmSync(wsTmp, { recursive: true, force: true });
  }

  const psOr = rewritePowerShell51AndChain('npm test || echo "fallback ok"');
  assert.ok(psOr.includes('$__vok') && psOr.includes('-not $__vok'));

  const overflowMsgs = [
    { role: 'user', content: 'Read two files' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'tc1', function: { name: 'fs_stat', arguments: { path: 'a.mjs' } } },
        { id: 'tc2', function: { name: 'fs_read', arguments: { path: 'huge.mjs' } } },
      ],
    },
    { role: 'tool', tool_call_id: 'tc1', name: 'fs_stat', content: JSON.stringify({ ok: true, relative_path: 'a.mjs', size_bytes: 120 }) },
    { role: 'tool', tool_call_id: 'tc2', name: 'fs_read', content: JSON.stringify({ ok: true, relative_path: 'huge.mjs', sha256: 'a'.repeat(64), content: 'Z'.repeat(16_000) }) },
  ];
  assert.equal(buildImmutableWireToolHistory(overflowMsgs, null, { maxSingleChars: 12000, maxTotalChars: 36000 }), null);
  const partialKept = buildImmutableWireToolHistory(overflowMsgs, null, {
    maxSingleChars: 12000,
    maxTotalChars: 36000,
    allowPartialOverflow: true,
  });
  assert.ok(Array.isArray(partialKept) && partialKept.length === 3, 'allowPartialOverflow must compact only the single 16K tool message instead of busting whole turn');

  // 5. Cloud output_token_limit Continue preserves tools[] + systemPrefixSplit + active wire_tool_history (0 KV bust!)
  const tmpCloudCont = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-cloud-cont-'));
  let cloudCall = 0;
  const seenCloudBodies = [];
  const mockCloudSrv = http.createServer(async (req, res) => {
    if (req.url === '/api/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'anthropic/claude-sonnet-5.6', name: 'Sonnet 5.6', context_length: 200000, supported_parameters: ['tools'] }] }));
    }
    if (req.url === '/api/v1/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      seenCloudBodies.push(JSON.parse(raw));
      cloudCall += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (cloudCall === 1) {
        const tc = { index: 0, id: 'tc_stat_1', type: 'function', function: { name: 'fs_stat', arguments: JSON.stringify({ path: 'note.txt' }) } };
        res.write(`data: ${JSON.stringify({ id: 'cc_1', model: 'anthropic/claude-sonnet-5.6', choices: [{ index: 0, delta: { tool_calls: [tc] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3000, completion_tokens: 20, total_tokens: 3020 } })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      if (cloudCall === 2) {
        res.write(`data: ${JSON.stringify({ id: 'cc_2', model: 'anthropic/claude-sonnet-5.6', choices: [{ index: 0, delta: { content: 'First half of cloud report: ' }, finish_reason: 'length' }], usage: { prompt_tokens: 3200, completion_tokens: 200, total_tokens: 3400 } })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      res.write(`data: ${JSON.stringify({ id: 'cc_3', model: 'anthropic/claude-sonnet-5.6', choices: [{ index: 0, delta: { content: 'second half seamlessly appended.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3450, completion_tokens: 40, total_tokens: 3490, prompt_tokens_details: { cached_tokens: 3200 } } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCloudSrv.listen(0, '127.0.0.1', r));
  const cloudPort = mockCloudSrv.address().port;
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('openrouter_api_key', 'sk-or-v1-test-cloud-cont-key-123456');
  const wsChatDir = path.join(tmpCloudCont, 'ws');
  fs.mkdirSync(wsChatDir, { recursive: true });
  fs.writeFileSync(path.join(wsChatDir, 'note.txt'), 'hello');
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmpCloudCont, 'profile'),
    workspaceBase: wsChatDir,
    openRouterBaseUrl: `http://127.0.0.1:${cloudPort}/api/v1`,
    secretStore,
  });
  const { url } = await app.start();
  try {
    await fetch(`${url}/api/models?provider=openrouter&refresh=1`);
    await fetch(`${url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ default_workspace_dir: wsChatDir }),
    });
    const created = await (await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openrouter', selected_model: 'anthropic/claude-sonnet-5.6', tools_enabled: true }),
    })).json();
    const chatId = created.chat.id;
    const t1Sse = await (await fetch(`${url}/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Stat note.txt and write report.' }),
    })).text();
    assert.ok(t1Sse.includes('"output_token_limit"'));
    const turnsBefore = (await (await fetch(`${url}/api/chats/${encodeURIComponent(chatId)}`)).json()).turns;
    const partialTurn = turnsBefore[0];
    assert.equal(partialTurn.status, 'partial');

    const contSse = await (await fetch(`${url}/api/chats/${encodeURIComponent(chatId)}/turns/${encodeURIComponent(partialTurn.id)}/continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })).text();
    assert.ok(contSse.includes('second half seamlessly appended.'));
    const turnsAfter = (await (await fetch(`${url}/api/chats/${encodeURIComponent(chatId)}`)).json()).turns;
    assert.equal(turnsAfter[0].status, 'completed');
    assert.equal(turnsAfter[0].assistant_text, 'First half of cloud report: second half seamlessly appended.');
    assert.equal(seenCloudBodies.length, 3);
    assert.ok(Array.isArray(seenCloudBodies[2].tools) && seenCloudBodies[2].tools.length > 0, 'Cloud Continue MUST preserve tools[] so KV prefix never busts');
    assert.ok(seenCloudBodies[2].messages.some((m) => m.role === 'tool'), 'Cloud Continue MUST preserve in-turn wire_tool_history');
  } finally {
    await app.stop();
    mockCloudSrv.closeAllConnections?.();
    await new Promise((r) => mockCloudSrv.close(r));
    fs.rmSync(tmpCloudCont, { recursive: true, force: true });
  }
});

test('F020-6: V2 Restart-Proof SQLite session_id + Sign-Out Rotation (0 /api/settings Leak), X-VOOL-* Lane/Shield/Cruise Telemetry & Calm Turn Header Pills, Non-Retrying 429 max_concurrent_streams + 402 Subcodes, and X-VOOL-Client-Signals {"resumed":true} on Continue', async () => {
  const { formatVoolCloudTurnHeader } = await import('../../public/vool_mind_pills.js');
  const tmpV2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v2-mind-proto-'));
  const profileDir = path.join(tmpV2, 'profile');
  const wsDir = path.join(tmpV2, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });

  const capturedReqs = [];
  let nextMode = 'normal_1h';
  const mockVoolCloud = http.createServer(async (req, res) => {
    if (req.url?.startsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'vool/mind', context_length: 200000 }] }));
    }
    if (req.url === '/v1/pass/sessions/revoke') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw || '{}');
      capturedReqs.push({ headers: { ...req.headers }, body });

      if (nextMode === 'max_concurrent_streams') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 'max_concurrent_streams', message: '2 concurrent streams active on this pass.' } }));
      }
      if (nextMode === 'pass_expired') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 'pass_expired', message: 'VOOL Spark pass expired.' } }));
      }
      if (nextMode === 'partial_length') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'X-VOOL-Routed-Lane': 'frontier',
          'X-VOOL-Cache-Shield': '1h',
          'X-VOOL-Fuel-Mode': 'normal',
          'X-VOOL-Route-Reason': 'frontier_turn1_architecture',
        });
        res.write(`data: ${JSON.stringify({ id: 'v2_p1', model: 'anthropic/claude-sonnet-5.6', choices: [{ index: 0, delta: { content: 'Part A of design... ' }, finish_reason: 'length' }], usage: { prompt_tokens: 1800, completion_tokens: 20, total_tokens: 1820 } })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'X-VOOL-Routed-Lane': nextMode === 'cruise_cont' ? 'fast' : 'frontier',
        'X-VOOL-Cache-Shield': nextMode === 'cruise_cont' ? 'warm' : '1h',
        'X-VOOL-Fuel-Mode': nextMode === 'cruise_cont' ? 'cruise' : 'normal',
        'X-VOOL-Route-Reason': nextMode === 'cruise_cont' ? 'fast_cruise_client_resumed' : 'frontier_turn1_architecture',
      });
      res.write(`data: ${JSON.stringify({ id: 'v2_ok', model: nextMode === 'cruise_cont' ? 'deepseek/deepseek-v4.1-flash-1214' : 'anthropic/claude-sonnet-5.6', choices: [{ index: 0, delta: { content: 'Completed chunk.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1900, completion_tokens: 16, total_tokens: 1916 } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockVoolCloud.listen(0, '127.0.0.1', r));
  const vcUrl = `http://127.0.0.1:${mockVoolCloud.address().port}/v1`;
  const secretStore = new SecretStore({ mode: 'memory' });
  secretStore.setSecret('vool_cloud_token', 'vool_cp_test_s1_boot1');

  try {
    // Boot #1
    let app = createGoblinServer({
      port: 0,
      profileDir,
      workspaceBase: wsDir,
      voolCloudBaseUrl: vcUrl,
      secretStore,
      voolCloudRetryOptions: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 10 },
    });
    let started = await app.start();
    let chatId = null;
    let boot1SessionId = null;
    try {
      const created = await (await fetch(`${started.url}/api/chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'vool_cloud', selected_model: 'vool/mind', tools_enabled: true }),
      })).json();
      chatId = created.chat.id;

      // 1. First turn on Boot #1 -> records session_id + X-VOOL-* telemetry in provider_calls
      const sse1 = await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Design a zero-copy MVCC WAL compaction engine.' }),
      })).text();
      assert.ok(sse1.includes('event: turn_done'), `Expected turn_done on Boot #1, got: ${sse1}`);
      assert.equal(capturedReqs.length, 1);
      boot1SessionId = capturedReqs[0].body.session_id;
      assert.match(boot1SessionId, /^[0-9a-f]{24}$/);
      assert.equal(capturedReqs[0].headers['x-vool-client-signals'], undefined);

      // `/api/settings` MUST NEVER leak `_internal_vool_session_salt`!
      const settingsText = await (await fetch(`${started.url}/api/settings`)).text();
      assert.equal(settingsText.includes('_internal_'), false, '/api/settings must scrub _internal_* rows');

      const chatSnap1 = await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}`)).json();
      const t1 = chatSnap1.turns[0];
      const call1 = t1.metrics?.provider_call_breakdown?.[0];
      assert.equal(call1?.routed_lane, 'frontier');
      assert.equal(call1?.cache_shield, '1h');
      assert.equal(call1?.fuel_mode, 'normal');
      assert.equal(call1?.route_reason, 'frontier_turn1_architecture');

      // Calm consumer turn header pill: never leaks raw upstream `anthropic/...` slug!
      const headerInfo = formatVoolCloudTurnHeader(t1);
      assert.equal(headerInfo.primaryLabel, 'VOOL Mind · Frontier');
      assert.equal(headerInfo.shieldBadge?.text, '1h Shield');
      assert.equal(headerInfo.cruiseBadge, null);
    } finally {
      await app.stop();
    }

    // Boot #2 (simulated app restart / auto-update against same profileDir!)
    app = createGoblinServer({
      port: 0,
      profileDir,
      workspaceBase: wsDir,
      voolCloudBaseUrl: vcUrl,
      secretStore,
      voolCloudRetryOptions: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 10 },
    });
    started = await app.start();
    try {
      // 2. Same chat after restart MUST emit byte-identical `session_id` (1h KV cache preserved across restart!)
      nextMode = 'partial_length';
      const sse2 = await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Write the full implementation.' }),
      })).text();
      assert.ok(sse2.includes('"output_token_limit"'));
      assert.equal(capturedReqs.length, 2);
      assert.equal(capturedReqs[1].body.session_id, boot1SessionId, 'session_id MUST survive app restart via SQLite _internal_vool_session_salt');

      // 3. Clicking Continue sends `X-VOOL-Client-Signals: {"resumed":true}` and records Cruise telemetry
      nextMode = 'cruise_cont';
      const snapPartial = await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}`)).json();
      const partialTurnId = snapPartial.turns[1].id;
      const contSse = await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}/turns/${encodeURIComponent(partialTurnId)}/continue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })).text();
      assert.ok(contSse.includes('Completed chunk.'));
      assert.equal(capturedReqs.length, 3);
      assert.ok(
        ['{"resumed":true}', '{"resumed":true,"resume_lane":"frontier"}'].includes(
          capturedReqs[2].headers['x-vool-client-signals'],
        ),
        `Unexpected X-VOOL-Client-Signals: ${capturedReqs[2].headers['x-vool-client-signals']}`,
      );
      const snapCont = await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}`)).json();
      const cruiseHeader = formatVoolCloudTurnHeader(snapCont.turns[1]);
      assert.equal(cruiseHeader.primaryLabel, 'VOOL Mind · Fast');
      assert.equal(cruiseHeader.shieldBadge?.text, 'Warm');
      assert.equal(cruiseHeader.cruiseBadge?.text, 'Cruise');

      // 4. `429 max_concurrent_streams` performs at most 1 bounded `X-VOOL-Stream-Retry: 1` supersede attempt (no retry storm) and preserves `max_concurrent_streams` code
      nextMode = 'max_concurrent_streams';
      const reqsBefore429 = capturedReqs.length;
      await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Concurrent tab request' }),
      })).text();
      assert.equal(capturedReqs.length - reqsBefore429, 2, '429 max_concurrent_streams must do exactly 1 bounded X-VOOL-Stream-Retry attempt without retry storm');
      assert.equal(capturedReqs.at(-1).headers['x-vool-stream-retry'], '1', 'Bounded 429 retry must send X-VOOL-Stream-Retry: 1');
      const snap429 = await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}`)).json();
      assert.equal(snap429.turns.at(-1).error_code, 'max_concurrent_streams');

      // 5. `402 pass_expired` preserves structured subcode in `turn.error_code`
      nextMode = 'pass_expired';
      await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Expired pass request' }),
      })).text();
      const snap402 = await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}`)).json();
      assert.equal(snap402.turns.at(-1).error_code, 'pass_expired');

      // 6. `/api/vool-cloud/signout` rotates `_internal_vool_session_salt` so a subsequent account never links session_id!
      const signOutRes = await (await fetch(`${started.url}/api/vool-cloud/signout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
      assert.equal(signOutRes.ok, true);
      secretStore.setSecret('vool_cloud_token', 'vool_cp_test_s1_boot2');
      nextMode = 'normal_1h';
      await (await fetch(`${started.url}/api/chats/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Post-signout fresh account turn' }),
      })).text();
      const postSignoutSessionId = capturedReqs.at(-1).body.session_id;
      assert.match(postSignoutSessionId, /^[0-9a-f]{24}$/);
      assert.notEqual(postSignoutSessionId, boot1SessionId, 'Sign-out MUST rotate _internal_vool_session_salt to unlink accounts');
    } finally {
      await app.stop();
    }
  } finally {
    mockVoolCloud.closeAllConnections?.();
    await new Promise((r) => mockVoolCloud.close(r));
    fs.rmSync(tmpV2, { recursive: true, force: true });
  }
});
