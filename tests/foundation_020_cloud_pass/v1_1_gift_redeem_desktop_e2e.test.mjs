import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { REPO_ROOT } from '../../src/config.mjs';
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
          const info = stmt.run(...params);
          return Object.assign([], { rowsWritten: Number(info?.changes ?? 0) });
        },
      },
    },
  };
}

async function createGiftCloudSimulator() {
  const siblingWorkerPath = path.resolve(
    process.env.VOOL_CLOUD_PASS_REPO || path.join(REPO_ROOT, '..', '..', 'VOOL-CLOUD-PASS'),
    'src',
    'worker.mjs',
  );

  if (fs.existsSync(siblingWorkerPath)) {
    const workerMod = await import(pathToFileURL(siblingWorkerPath).href);
    const configMod = await import(pathToFileURL(path.join(path.dirname(siblingWorkerPath), 'config.mjs')).href);
    const worker = workerMod.default;
    const TreasuryDO = workerMod.TreasuryDO;
    const PassLedgerDO = workerMod.PassLedgerDO;

    const env = {
      PASS_PEPPER: 'desktop_gift_e2e_pepper_0000111122223333',
      ADMIN_TOKEN: 'desktop_gift_e2e_admin_token_9999',
      DIRECT_CRYPTO_BONUS_BPS: '1000',
      REQUIRE_CLICKWRAP_CONSENT: '1',
      OR_KEY_FAST: 'sk-or-fast-sim',
      OR_KEY_FRONTIER: 'sk-or-frontier-sim',
      BASE_RPC_URL: 'https://mock-base-rpc.local',
    };
    const treasury = new TreasuryDO(makeInMemoryDoState(), env);
    treasury.seedWatchOnlyAddresses('base', [
      '0x1111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222',
      '0x3333333333333333333333333333333333333333',
    ]);
    const passes = new Map();
    const paidTxs = new Map();
    env.TREASURY_DO = { idFromName: (n) => n, get: () => treasury };
    env.PASS_LEDGER_DO = {
      idFromName: (n) => n,
      get: (id) => {
        if (!passes.has(id)) passes.set(id, new PassLedgerDO(makeInMemoryDoState(), env));
        return passes.get(id);
      },
    };
    env.__TEST_RPC_FETCH = async (_rpcUrl, init) => {
      const req = JSON.parse(init.body);
      if (req.method === 'eth_blockNumber') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x300' }));
      }
      if (req.method === 'eth_getTransactionReceipt') {
        const found = paidTxs.get(String(req.params[0] || '').toLowerCase());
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
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [] }));
    };
    const ctx = { waitUntil() {} };

    return {
      mintPaidGift: async (packUsdc, txByteHex) => {
        const itRes = await worker.fetch(
          new Request('https://cloud.vool.dev/v1/checkout/intent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ intent_kind: 'gift', gift_pack_usdc: packUsdc, chain: 'base', consent_accepted: true }),
          }),
          env,
          ctx,
        );
        const it = await itRes.json();
        const txHash = ('0x' + txByteHex.repeat(32)).toLowerCase();
        paidTxs.set(txHash, { depositAddress: it.deposit_address, amountUsdcMicros: packUsdc * 1_000_000, txHash });
        const clRes = await worker.fetch(
          new Request('https://cloud.vool.dev/v1/checkout/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ intent_id: it.intent_id, claim_secret: it.claim_secret, tx_hash: txHash }),
          }),
          env,
          ctx,
        );
        return clRes.json();
      },
      fetchImpl: async (url, init = {}) => {
        const { dispatcher: _d, ...cleanInit } = init || {};
        return worker.fetch(new Request(String(url), cleanInit), env, ctx);
      },
    };
  }

  // Standalone public-CI fallback contract simulator
  const gifts = new Map();
  const passes = new Map();
  let seq = 1;
  return {
    mintPaidGift: async (packUsdc) => {
      const unitsMap = { 5: 550, 10: 1320, 15: 2063, 25: 3438, 50: 6875, 100: 13750 };
      const code = `VOOL-GIFT-TEST-000${seq}-ABCD-EFGH-JKMN-PQRS`;
      const id = `gft_sim_${seq}`;
      seq += 1;
      gifts.set(code, { gift_id: id, pack_usdc: packUsdc, spark_units: unitsMap[packUsdc], redeemed: false });
      return { ok: true, gift_id: id, gift_code: code, gift_url: `https://vool.dev/spark#gift=${code}`, spark_units: unitsMap[packUsdc] };
    },
    fetchImpl: async (url, init = {}) => {
      const u = new URL(String(url));
      const body = init.body ? JSON.parse(String(init.body)) : {};
      const auth = new Headers(init.headers || {}).get('authorization') || '';
      const tok = auth.replace(/^Bearer\s+/i, '').trim();
      if (u.pathname === '/v1/gifts/preview') {
        const g = gifts.get(String(body.gift_code || '').trim().toUpperCase());
        if (!g || g.redeemed) return new Response(JSON.stringify({ ok: false, error: 'invalid_or_used_gift_code' }), { status: 404 });
        return new Response(JSON.stringify({ ok: true, redeemable: true, gift_id: g.gift_id, pack_usdc: g.pack_usdc, pack_name: `VOOL Spark Gift Card ($${g.pack_usdc})`, spark_units: g.spark_units, never_expires: true }), { status: 200 });
      }
      if (u.pathname === '/v1/gifts/redeem') {
        if (body.consent_accepted !== true) return new Response(JSON.stringify({ ok: false, error: 'consent_required' }), { status: 400 });
        const raw = String(body.gift_code || '').trim();
        const code = (raw.includes('gift=') ? decodeURIComponent(raw.split('gift=')[1]) : raw).toUpperCase();
        const g = gifts.get(code);
        if (!g || g.redeemed) return new Response(JSON.stringify({ ok: false, error: 'invalid_or_used_gift_code' }), { status: 404 });
        g.redeemed = true;
        const useTok = tok || `vool_cp_test_simgift_${seq}`;
        const prev = passes.get(useTok) || { pass_id: 'pass_gift_sim_1', tier: 'burst', status: 'active', units_total: 0, units_remaining: 0, burst_units_remaining: 0, overall_pct_remaining: 100 };
        const next = { ...prev, units_total: prev.units_total + g.spark_units, units_remaining: prev.units_remaining + g.spark_units, burst_units_remaining: prev.burst_units_remaining + g.spark_units };
        passes.set(useTok, next);
        return new Response(JSON.stringify({ ok: true, redeemed: true, gift_id: g.gift_id, pack_usdc: g.pack_usdc, spark_units_added: g.spark_units, created_new_pass: !tok, ...(tok ? {} : { pass_token: useTok }), pass_id: next.pass_id, pass: next }), { status: 200 });
      }
      if (u.pathname === '/v1/pass/status') {
        const p = passes.get(tok);
        if (!p) return new Response(JSON.stringify({ ok: false }), { status: 401 });
        return new Response(JSON.stringify({ ok: true, pass: p }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    },
  };
}

test('F020-GIFT: VOOL Goblin v1.1 Desktop Gift Card Preview, Fresh Keychain Unlock, Multi-Gift Stacking & Single-Use Lock', async () => {
  const sim = await createGiftCloudSimulator();
  const gift15 = await sim.mintPaidGift(15, 'aa');
  const gift10 = await sim.mintPaidGift(10, 'bb');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-v1.1-gift-e2e-'));
  const secretStore = new SecretStore({ mode: 'memory' });
  const sessionToken = 'f020_gift_desktop_e2e_session_token_0123456789abcdef';
  const authHeaders = { 'Content-Type': 'application/json', 'X-Goblin-Session': sessionToken };
  const app = createGoblinServer({
    port: 0,
    profileDir: path.join(tmp, 'profile'),
    workspaceBase: path.join(tmp, 'workspace'),
    voolCloudFetchImpl: sim.fetchImpl,
    secretStore,
    sessionToken,
  });

  const { url } = await app.start();
  try {
    // 1. Preview $15 Gift Card (2,063 VOOL Spark) while signed out
    const prevRes = await fetch(`${url}/api/vool-cloud/gift/preview`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ gift_code: gift15.gift_code }),
    });
    assert.equal(prevRes.status, 200);
    const prevJson = await prevRes.json();
    assert.equal(prevJson.spark_units, 2063);

    // 2. Missing consent_accepted rejected cleanly (400)
    const noConsent = await fetch(`${url}/api/vool-cloud/gift/redeem`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ gift_code: gift15.gift_code, consent_accepted: false }),
    });
    assert.equal(noConsent.status, 400);

    // 3. Redeem $15 Gift Card while signed out -> mints fresh pass straight into SecretStore!
    const red1Res = await fetch(`${url}/api/vool-cloud/gift/redeem`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ gift_code: gift15.gift_url, consent_accepted: true }),
    });
    assert.equal(red1Res.status, 200);
    const red1 = await red1Res.json();
    assert.equal(red1.ok, true);
    assert.equal(red1.created_new_pass, true);
    assert.equal(red1.spark_units_added, 2063);
    assert.equal(red1.pass.units_total, 2063);
    const savedTok1 = secretStore.getSecret('vool_cloud_token');
    assert.ok(savedTok1 && savedTok1.startsWith('vool_cp_'));

    // 4. Stack a second $10 Gift Card (1,320 VOOL Spark) onto the SAME active pass without overwriting the token!
    const red2Res = await fetch(`${url}/api/vool-cloud/gift/redeem`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ gift_code: gift10.gift_code, consent_accepted: true }),
    });
    assert.equal(red2Res.status, 200);
    const red2 = await red2Res.json();
    assert.equal(red2.created_new_pass, false);
    assert.equal(red2.spark_units_added, 1320);
    assert.equal(red2.pass.units_total, 2063 + 1320);
    assert.equal(secretStore.getSecret('vool_cloud_token'), savedTok1);

    // 5. Re-using an already-redeemed gift code returns 404
    const replayRes = await fetch(`${url}/api/vool-cloud/gift/redeem`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ gift_code: gift15.gift_code, consent_accepted: true }),
    });
    assert.equal(replayRes.status, 404);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
