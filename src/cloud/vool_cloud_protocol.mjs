/**
 * VOOL Spark & VOOL Mind — Client <-> Gateway Telemetry, Client Signals & Structured Subcode Protocol
 *
 * Handles:
 *   1. Parsing `X-VOOL-Routed-Lane`, `X-VOOL-Cache-Shield`, `X-VOOL-Fuel-Mode`, and `X-VOOL-Route-Reason`.
 *   2. Emitting `X-VOOL-Client-Signals: {"resumed":true}` on `output_token_limit` continuations.
 *   3. Skipping `429` exponential retry ONLY on `error.code === "max_concurrent_streams"` (preserving all
 *      standard `rate_limited` `429` backoff behavior) and preserving structured `402`/`429`/`400` subcodes
 *      in `turns.error_code` while keeping `'insufficient_credits'` on generic `402` and `'provider_error'` on `500`/offline.
 */

const ALLOWED_LANES = new Set(['fast', 'frontier', 'mid']);
const ALLOWED_SHIELDS = new Set(['1h', 'warm', 'standard']);
const ALLOWED_FUEL_MODES = new Set(['normal', 'cruise']);

const PRESERVED_TURN_ERROR_CODES = new Set([
  'rate_limited',
  'max_concurrent_streams',
  'insufficient_credits',
  'pass_unfunded',
  'pass_expired',
  'pass_merged',
  'frontier_bank_depleted',
  'daily_fast_depleted',
  'context_length_exceeded',
  'unsupported_modality',
  'image_generation_disabled',
  'provider_not_configured',
  'invalid_pass_token',
  'session_revoked',
  'pass_revoked',
  'payload_too_large',
  'request_too_large',
]);

const KNOWN_402_SUBCODES = new Set([
  'insufficient_credits',
  'pass_unfunded',
  'pass_expired',
  'pass_merged',
  'frontier_bank_depleted',
  'daily_fast_depleted',
]);

export function parseVoolCloudTelemetryHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') {
    return { routedLane: null, cacheShield: null, fuelMode: null, routeReason: null };
  }
  const rawLane = String(headers.get('x-vool-routed-lane') || '').trim().toLowerCase();
  const rawShield = String(headers.get('x-vool-cache-shield') || '').trim().toLowerCase();
  const rawFuel = String(headers.get('x-vool-fuel-mode') || '').trim().toLowerCase();
  const rawReason = String(headers.get('x-vool-route-reason') || '').trim().slice(0, 64);

  return {
    routedLane: ALLOWED_LANES.has(rawLane) ? rawLane : null,
    cacheShield: ALLOWED_SHIELDS.has(rawShield) ? rawShield : null,
    fuelMode: ALLOWED_FUEL_MODES.has(rawFuel) ? rawFuel : null,
    routeReason: rawReason || null,
  };
}

export function buildVoolCloudClientSignalsHeader({
  isVoolCloud = false,
  clientResumed = false,
  hybridRescue = false,
} = {}) {
  if (!isVoolCloud || (!clientResumed && !hybridRescue)) return {};
  const sig = {};
  if (clientResumed) sig.resumed = true;
  if (hybridRescue) sig.hybrid_rescue = true;
  return { 'X-VOOL-Client-Signals': JSON.stringify(sig) };
}

export function parseUpstreamErrorSubcode(rawBody) {
  const txt = String(rawBody || '').trim();
  if (!txt || !txt.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(txt);
    const code = parsed?.error?.code ?? parsed?.code ?? (typeof parsed?.error === 'string' ? parsed.error : null);
    return typeof code === 'string' && code.trim() ? code.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Classifies an upstream non-2xx HTTP status + body into `{ errorCode, skip429Retry }`.
 *   - `429` + `max_concurrent_streams` -> `{ errorCode: 'max_concurrent_streams', skip429Retry: true }`
 *   - `429` (all other cases) -> `{ errorCode: 'rate_limited', skip429Retry: false }`
 *   - `402` -> specific VOOL Spark subcode if recognized, else `'insufficient_credits'`
 *   - `400` -> `'context_length_exceeded'` or `'unsupported_modality'` if matched, else `'provider_error'`
 */
export function classifyUpstreamHttpError(status, rawBody = '') {
  const sub = parseUpstreamErrorSubcode(rawBody);
  if (status === 429) {
    if (sub === 'max_concurrent_streams') {
      return { errorCode: 'max_concurrent_streams', skip429Retry: true };
    }
    return { errorCode: 'rate_limited', skip429Retry: false };
  }
  if (status === 402) {
    return {
      errorCode: sub && KNOWN_402_SUBCODES.has(sub) ? sub : 'insufficient_credits',
      skip429Retry: false,
    };
  }
  if (status === 400 && (sub === 'context_length_exceeded' || sub === 'unsupported_modality')) {
    return { errorCode: sub, skip429Retry: false };
  }
  if (status === 401 && (sub === 'invalid_pass_token' || sub === 'session_revoked')) {
    return { errorCode: sub, skip429Retry: true };
  }
  if (status === 403 && (sub === 'image_generation_disabled' || sub === 'pass_revoked')) {
    return { errorCode: sub, skip429Retry: true };
  }
  if (status === 413) {
    return { errorCode: sub === 'request_too_large' ? 'request_too_large' : 'payload_too_large', skip429Retry: true };
  }
  return { errorCode: 'provider_error', skip429Retry: false };
}

/**
 * Resolves the persisted `turns.error_code` for a caught provider exception, preserving structured
 * `402`/`429`/`400` subcodes while defaulting generic `500`/offline errors to `'provider_error'`.
 */
export function resolvePersistedTurnErrorCode(err) {
  const candidate = typeof err?.errorCode === 'string' ? err.errorCode.trim() : '';
  return PRESERVED_TURN_ERROR_CODES.has(candidate) ? candidate : 'provider_error';
}
