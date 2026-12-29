function rate(numerator, denominator) {
  const value = denominator ? numerator / denominator : null;
  return { numerator, denominator, value };
}

export function summarizeCycles(rows) {
  const count = (predicate) => rows.filter(predicate).length;
  const isSuccess = (row) => {
    return row.outcome === "merge_ready" || row.merged === true;
  };
  const firstKnown = count((row) => typeof row.first === "boolean");
  const evaluated = count((row) => typeof row.outcome === "string");
  const success = count(isSuccess);
  const adaptive = count((row) => row.profile === "adaptive");
  const escalated = count((row) => Boolean(row.escalation));
  const recovered = count((row) => row.escalation && isSuccess(row));
  const totalMs = rows.reduce((total, row) => total + row.ms, 0);
  return {
    cases: rows.length,
    firstSuccess: rate(
      count((row) => row.first === true),
      firstKnown,
    ),
    firstUnevaluated: rows.length - firstKnown,
    finalSuccess: rate(success, evaluated),
    finalFailureOrHold: evaluated - success,
    finalUnevaluated: rows.length - evaluated,
    mockTimeMs: rows.length ? totalMs : null,
    paidCostPerSuccess: null,
    independentReview: rate(
      count((row) => row.reviewed === true),
      rows.length,
    ),
    reviewDetection: null,
    reviewFalsePositive: null,
    escalated: rate(escalated, adaptive),
    recovered: rate(recovered, escalated),
    userIntervention: null,
  };
}
