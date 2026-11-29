export const POSITIVE_NET_RETURN_GATE_SCHEMA =
  'RADARX_BUILD224_POSITIVE_NET_RETURN_PROBABILITY_GATE_V1';
export const POSITIVE_NET_RETURN_TARGET =
  'REALIZED_RETURN_PCT_GT_30_BPS';
export const MIN_POSITIVE_NET_RETURN_PROBABILITY = 0.5;
// Ranker scores are bounded to [-60, 60] before gating. This sentinel is
// deliberately outside that range so an ineligible row can never be selected.
export const INELIGIBLE_RANK_SCORE = -1_000_000_000;

const finite = value => typeof value === 'number' && Number.isFinite(value);

/**
 * Apply an independently trained probability-of-positive-net-return gate
 * before cross-sectional Top-K ranking. This function does not fit, calibrate,
 * or select the probability threshold.
 */
export function maskRankingScoresByPositiveNetReturnProbability(
  rankingScores,
  probabilities,
  minimumProbability = MIN_POSITIVE_NET_RETURN_PROBABILITY
) {
  if (!Array.isArray(rankingScores) || !rankingScores.length ||
      !Array.isArray(probabilities) ||
      rankingScores.length !== probabilities.length ||
      rankingScores.some(score => !finite(score)) ||
      probabilities.some(probability =>
        !finite(probability) || probability < 0 || probability > 1
      ) ||
      !finite(minimumProbability) ||
      minimumProbability < 0 || minimumProbability > 1) {
    throw new TypeError('POSITIVE_NET_RETURN_GATE_INPUT_INVALID');
  }

  let eligibleCount = 0;
  const scores = rankingScores.map((score, index) => {
    if (probabilities[index] >= minimumProbability) {
      eligibleCount++;
      return Number(score);
    }
    return INELIGIBLE_RANK_SCORE;
  });

  return {
    schema: POSITIVE_NET_RETURN_GATE_SCHEMA,
    target: POSITIVE_NET_RETURN_TARGET,
    minimum_probability: Number(minimumProbability),
    eligible_rows: eligibleCount,
    ineligible_rows: rankingScores.length - eligibleCount,
    applied_before_top_k: true,
    scores
  };
}
