/**
 * VOOL Spark — Desktop Gift Voucher Preview, Atomic Redemption & Sent-Gifts Routes
 *
 * Extracted under the `< 100,000` LOC Anti-Monolith Architecture (`<= 400` LOC).
 * Strictly user-triggered (`0` cold-boot WAN packets); saves newly minted gift passes
 * directly into OS Keychain (`vool_cloud_token`) without exposing raw keys in UI logs.
 *
 * TRADEMARK RULE: Always use compound sub-brands `VOOL Mind` and `VOOL Spark` (never bare "Spark").
 */
import { sanitizePassStatus } from './vool_cloud_auth_routes.mjs';

export async function handleVoolCloudGiftRoutes(ctx) {
  const {
    method,
    pathname,
    req,
    res,
    secretStore,
    voolCloud,
    vcOrigin,
    vcFetch,
    readJsonBody,
    sendJson,
    getSecretsStatus,
    saveClaimedSparkToken,
    fetchLiveSanitizedPass,
  } = ctx;

  if (method === 'GET' && pathname === '/api/vool-cloud/gifts/sent') {
    const tok = secretStore.getSecret('vool_cloud_token');
    if (!tok) return sendJson(res, 401, { ok: false, error: 'not_configured' });
    try {
      const r = await vcFetch(`${vcOrigin}/v1/pass/gifts`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${tok}` },
        signal: AbortSignal.timeout(6000),
      });
      const j = await r.json().catch(() => ({ ok: false }));
      return sendJson(res, r.status, j);
    } catch (err) {
      return sendJson(res, 502, {
        ok: false,
        error: 'cloud_unreachable',
        message: secretStore.redactText(err?.message || 'Unable to reach cloud.vool.dev'),
      });
    }
  }

  if (method === 'POST' && (pathname === '/api/vool-cloud/gift/preview' || pathname === '/api/vool-cloud/gifts/preview')) {
    const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
    const rawCode = String(body.gift_code ?? body.code ?? '').trim();
    if (!rawCode) {
      return sendJson(res, 400, { ok: false, error: 'missing_gift_code', message: 'Enter a VOOL Spark gift code.' });
    }
    const existingTok = secretStore.getSecret('vool_cloud_token');
    try {
      const r = await vcFetch(`${vcOrigin}/v1/gifts/preview`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(existingTok ? { Authorization: `Bearer ${existingTok}` } : {}),
        },
        body: JSON.stringify({ gift_code: rawCode }),
        signal: AbortSignal.timeout(8000),
      });
      const j = await r.json().catch(() => ({ ok: false }));
      return sendJson(res, r.status, j);
    } catch (err) {
      return sendJson(res, 502, {
        ok: false,
        error: 'cloud_unreachable',
        message: secretStore.redactText(err?.message || 'Unable to reach cloud.vool.dev'),
      });
    }
  }

  if (method === 'POST' && (pathname === '/api/vool-cloud/gift/redeem' || pathname === '/api/vool-cloud/gifts/redeem')) {
    const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
    const rawCode = String(body.gift_code ?? body.code ?? '').trim();
    if (!rawCode) {
      return sendJson(res, 400, { ok: false, error: 'missing_gift_code', message: 'Enter a VOOL Spark gift code.' });
    }
    if (body.consent_accepted !== true) {
      return sendJson(res, 400, {
        ok: false,
        error: 'consent_required',
        message: 'Tick the Terms confirmation checkbox before redeeming your VOOL Spark gift code.',
      });
    }
    const existingTok = secretStore.getSecret('vool_cloud_token');
    try {
      const r = await vcFetch(`${vcOrigin}/v1/gifts/redeem`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(existingTok ? { Authorization: `Bearer ${existingTok}` } : {}),
        },
        body: JSON.stringify({
          gift_code: rawCode,
          consent_accepted: true,
          terms_version: typeof body.terms_version === 'string' && body.terms_version.trim() ? body.terms_version.trim() : '2026-12-29',
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const j = await r.json().catch(() => ({ ok: false }));
      if (r.ok && j?.ok) {
        if (j.pass_token) {
          saveClaimedSparkToken(j.pass_token);
        }
        const activeTok = secretStore.getSecret('vool_cloud_token');
        const pass =
          sanitizePassStatus(j.pass) ||
          (activeTok ? await fetchLiveSanitizedPass(activeTok).catch(() => null) : null);
        return sendJson(res, 200, {
          ok: true,
          redeemed: true,
          gift_id: j.gift_id,
          pack_usdc: j.pack_usdc,
          spark_units_added: Number(j.spark_units_added || 0),
          never_expires: true,
          created_new_pass: Boolean(j.created_new_pass),
          pass_id: j.pass_id,
          pass,
          vool_cloud_configured: voolCloud.isConfigured(),
          secrets_status: getSecretsStatus(),
        });
      }
      return sendJson(res, r.status || 400, j);
    } catch (err) {
      return sendJson(res, 502, {
        ok: false,
        error: 'cloud_unreachable',
        message: secretStore.redactText(err?.message || 'Unable to reach cloud.vool.dev'),
      });
    }
  }

  return false;
}
