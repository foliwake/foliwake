// Small statistics helpers: medians and percentiles of raw samples (nearest rank), and a summary.

/** The `p`-th percentile (0–100) of `values`, nearest rank; null when empty. */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

export const median = (values) => percentile(values, 50);

const round = (value) => (value === null ? null : Math.round(value * 10) / 10);

/**
 * A summary of samples: count, min, p50, max, mean, and p95 / p99 only when there are enough samples for them
 * (`p95From`, `p99From`; the design asks for 200 and 1,000).
 */
export function summary(values, { p95From = 200, p99From = 1000 } = {}) {
  const clean = values.filter((value) => Number.isFinite(value));
  if (clean.length === 0) return { n: 0 };
  const mean = clean.reduce((total, value) => total + value, 0) / clean.length;
  return {
    n: clean.length,
    min: round(Math.min(...clean)),
    p50: round(median(clean)),
    p95: clean.length >= p95From ? round(percentile(clean, 95)) : null,
    p99: clean.length >= p99From ? round(percentile(clean, 99)) : null,
    max: round(Math.max(...clean)),
    mean: round(mean),
  };
}
