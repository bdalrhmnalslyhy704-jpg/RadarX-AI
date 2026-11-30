export const POSITIVE_NET_RETURN_GATE_SCHEMA =
  'RADARX_BUILD224_POSITIVE_NET_RETURN_PROBABILITY_GATE_V3';
export const POSITIVE_NET_RETURN_TARGET =
  'REALIZED_RETURN_PCT_GT_30_BPS';
export const MIN_POSITIVE_NET_RETURN_PROBABILITY = 0.5;
// Ranker scores are bounded to [-60, 60] before gating. This sentinel is
// deliberately outside that range so an ineligible row can never be selected.
export const INELIGIBLE_RANK_SCORE = -1_000_000_000;

const finite = value => typeof value === 'number' && Number.isFinite(value);

/**
 * Apply a pre-frozen scalar or per-row probability cutoff before Top-K ranking.
 * Per-row cutoffs are selected only from the corresponding fold's training
 * policy-selection block, then frozen before any OOF validation row is scored.
 */
export function maskRankingScoresByPositiveNetReturnProbability(
  rankingScores,
  probabilities,
  minimumProbability = MIN_POSITIVE_NET_RETURN_PROBABILITY
) {
  const rowThresholds = Array.isArray(minimumProbability)
    ? minimumProbability : null;
  const thresholdValues = rowThresholds ?? [minimumProbability];
  if (!Array.isArray(rankingScores) || !rankingScores.length ||
      !Array.isArray(probabilities) ||
      rankingScores.length !== probabilities.length ||
      rankingScores.some(score => !finite(score)) ||
      probabilities.some(probability =>
        !finite(probability) || probability < 0 || probability > 1
      ) ||
      (rowThresholds !== null && rowThresholds.length !== rankingScores.length) ||
      thresholdValues.some(threshold =>
        !finite(threshold) || threshold < 0 || threshold > 1
      )) {
    throw new TypeError('POSITIVE_NET_RETURN_GATE_INPUT_INVALID');
  }

  const thresholdAt = index => rowThresholds === null
    ? Number(minimumProbability) : Number(rowThresholds[index]);
  let eligibleCount = 0;
  const scores = rankingScores.map((score, index) => {
    if (probabilities[index] >= thresholdAt(index)) {
      eligibleCount++;
      return Number(score);
    }
    return INELIGIBLE_RANK_SCORE;
  });
  const uniqueThresholds = [...new Set(thresholdValues.map(Number))]
    .sort((a, b) => a - b);

  return {
    schema: POSITIVE_NET_RETURN_GATE_SCHEMA,
    target: POSITIVE_NET_RETURN_TARGET,
    minimum_probability: rowThresholds === null
      ? Number(minimumProbability) : null,
    minimum_probability_min: uniqueThresholds[0],
    minimum_probability_max: uniqueThresholds[uniqueThresholds.length - 1],
    unique_minimum_probabilities: uniqueThresholds,
    threshold_mode: rowThresholds === null
      ? 'SCALAR_PREDECLARED_CUTOFF'
      : 'PER_ROW_FROZEN_TRAIN_ONLY_CUTOFF',
    eligible_rows: eligibleCount,
    ineligible_rows: rankingScores.length - eligibleCount,
    applied_before_top_k: true,
    scores
  };
}
