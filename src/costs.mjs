// Soniox bills tokens. Its published hourly equivalent is only a fallback
// when the per-request usage log is delayed or inaccessible.
// https://soniox.com/pricing
const sonioxHourlyUsd = 0.10;

export function stepCost(provider, { cost, durationMs } = {}) {
  // Soniox returns decimal strings. Never coerce null or empty strings to $0.
  if (typeof cost === 'string' && /^\d+(?:\.\d+)?$/.test(cost)) cost = Number(cost);
  if (Number.isFinite(cost) && cost >= 0) return { costUsd: cost, costSource: 'reported' };
  if (provider === 'soniox' && Number.isFinite(durationMs) && durationMs > 0) {
    const estimate = durationMs / 3_600_000 * sonioxHourlyUsd;
    return { costUsd: Number(estimate.toFixed(10)), costSource: 'estimated' };
  }
  return { costUsd: null, costSource: 'unknown' };
}

// Accumulate in units of 10^-10 USD, matching the Soniox usage log precision.
export function totals(steps) {
  let reported = 0, estimated = 0, unknownCostSteps = 0;
  for (const { costUsd, costSource } of steps) {
    if (costUsd === null) unknownCostSteps++;
    else if (costSource === 'estimated') estimated += Math.round(costUsd * 1e10);
    else reported += Math.round(costUsd * 1e10);
  }
  return {
    totalCostUsd: unknownCostSteps ? null : (reported + estimated) / 1e10,
    reportedCostUsd: reported / 1e10,
    estimatedCostUsd: estimated / 1e10,
    unknownCostSteps,
  };
}

function usd(value) {
  if (value === null) return 'unknown';
  if (value > 0 && value < 0.000001) return '<$0.000001';
  return '$' + value.toFixed(6);
}

export function formatStep({ costUsd, costSource }) {
  return usd(costUsd) + (costSource === 'estimated' ? ' (estimated)' : '');
}

export function formatTotal({ totalCostUsd, reportedCostUsd, estimatedCostUsd, unknownCostSteps }) {
  const parts = [];
  if (unknownCostSteps) parts.push(usd(reportedCostUsd) + ' reported');
  if (estimatedCostUsd) parts.push(usd(estimatedCostUsd) + ' estimated');
  if (unknownCostSteps) parts.push(unknownCostSteps + ' unpriced step' + (unknownCostSteps === 1 ? '' : 's'));
  return usd(totalCostUsd) + (parts.length ? ' (' + parts.join(', ') + ')' : '');
}
