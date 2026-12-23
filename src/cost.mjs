/**
 * Transparent, dated Cloud Cost Estimator for OpenRouter-compatible models.
 * Clearly separates:
 *  - No-cache scenario (all cumulative prompt tokens billed at uncached input rate)
 *  - Hypothetical prompt-cache scenario (estimated cached prefix tokens billed at cache-read rate)
 *
 * NEVER invents billed charges or claims live cloud execution when running locally.
 * Rates are explicitly dated and intended solely for comparative economics modeling.
 */

export const PRICING_AS_OF_DATE = '2026-12-17';

// USD per 1,000,000 tokens (indicative public API reference tiers as of PRICING_AS_OF_DATE)
export const REFERENCE_CLOUD_RATES = [
  {
    id: 'qwen/qwen3-30b-a3b',
    label: 'Qwen3 30B-A3B (Cloud Economy Tier)',
    input_per_1m_usd: 0.15,
    cache_read_per_1m_usd: 0.0375,
    cache_write_per_1m_usd: 0.1875,
    output_per_1m_usd: 0.60,
  },
  {
    id: 'google/gemini-2.5-flash',
    label: 'Gemini 2.5 Flash (Fast Cloud Tier)',
    input_per_1m_usd: 0.30,
    cache_read_per_1m_usd: 0.075,
    cache_write_per_1m_usd: 0.375,
    output_per_1m_usd: 2.50,
  },
  {
    id: 'anthropic/claude-sonnet-4',
    label: 'Claude Sonnet 4 (Frontier Coding Tier)',
    input_per_1m_usd: 3.00,
    cache_read_per_1m_usd: 0.30,
    cache_write_per_1m_usd: 3.75,
    output_per_1m_usd: 15.00,
  },
];

function roundUsd(val) {
  return Math.round(val * 1_000_000) / 1_000_000;
}

/**
 * Estimates cloud economics from measured prompt/output tokens and optional warm-prefix ratio.
 *
 * @param {object} params
 * @param {number} params.promptTokens Cumulative input tokens across all calls
 * @param {number} params.outputTokens Cumulative output tokens across all calls
 * @param {number} [params.assumedCacheHitRatio=0] Hypothetical fraction (0..1) of prompt tokens served from cache read
 * @param {number} [params.assumedCacheWriteRatio=0.15] Hypothetical fraction (0..1) of uncached input written to cache
 * @param {number} [params.toolFeeUsd=0] Separate paid search/API fees (0 for local public_default)
 */
export function estimateCloudScenarios({
  promptTokens = 0,
  outputTokens = 0,
  assumedCacheHitRatio = 0.65,
  assumedCacheWriteRatio = 0.15,
  toolFeeUsd = 0,
} = {}) {
  const pTok = Math.max(0, Number(promptTokens) || 0);
  const oTok = Math.max(0, Number(outputTokens) || 0);
  const hitRatio = Math.max(0, Math.min(0.95, Number(assumedCacheHitRatio) || 0));
  const writeRatio = Math.max(0, Math.min(1 - hitRatio, Number(assumedCacheWriteRatio) || 0));
  const extraFees = Math.max(0, Number(toolFeeUsd) || 0);

  const models = REFERENCE_CLOUD_RATES.map((rate) => {
    const noCacheInputUsd = (pTok / 1e6) * rate.input_per_1m_usd;
    const outputUsd = (oTok / 1e6) * rate.output_per_1m_usd;
    const noCacheTotalUsd = noCacheInputUsd + outputUsd + extraFees;

    const cacheReadTokens = Math.round(pTok * hitRatio);
    const cacheWriteTokens = Math.round(pTok * writeRatio);
    const uncachedInputTokens = Math.max(0, pTok - cacheReadTokens - cacheWriteTokens);
    const hypCachedTotalUsd =
      (uncachedInputTokens / 1e6) * rate.input_per_1m_usd +
      (cacheReadTokens / 1e6) * rate.cache_read_per_1m_usd +
      (cacheWriteTokens / 1e6) * rate.cache_write_per_1m_usd +
      outputUsd +
      extraFees;

    return {
      model_id: rate.id,
      label: rate.label,
      rates_usd_per_1m: {
        input: rate.input_per_1m_usd,
        cache_read: rate.cache_read_per_1m_usd,
        cache_write: rate.cache_write_per_1m_usd,
        output: rate.output_per_1m_usd,
      },
      no_cache_usd: roundUsd(noCacheTotalUsd),
      hypothetical_cached_usd: roundUsd(hypotheticalTotal(hypCachedTotalUsd)),
      hypothetical_savings_pct: noCacheTotalUsd > 0
        ? Number(((1 - hypCachedTotalUsd / noCacheTotalUsd) * 100).toFixed(1))
        : 0,
    };
  });

  return {
    pricing_as_of: PRICING_AS_OF_DATE,
    simulated_estimate_only: true,
    note: 'Hypothetical cloud cost modeling from measured local token totals. Not an actual invoice; local Ollama inference spend is $0.00.',
    inputs: {
      cumulative_prompt_tokens: pTok,
      cumulative_output_tokens: oTok,
      hypothetical_cache_read_ratio: hitRatio,
      hypothetical_cache_write_ratio: writeRatio,
      separate_tool_fees_usd: extraFees,
    },
    models,
  };
}

function hypotheticalTotal(v) {
  return Number.isFinite(v) && v >= 0 ? v : 0;
}
