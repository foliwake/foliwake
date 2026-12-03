// Helpers for the tests that pin linear-time text scans: author text of 100 000 characters is read in well
// under a second, and a rewritten pattern gives the same results as the one it replaced on ordinary text.
import assert from 'node:assert/strict';

/** Hostile author text is at least this long. */
export const LONG = 100_000;

/** Upper bound for one scan of LONG characters; the quadratic forms took seconds to minutes. */
const LIMIT_MS = 500;

/** Runs over the limit are repeated up to this many times in all; the fastest run counts. */
const ATTEMPTS = 3;

/** Milliseconds `fn` takes, and its result. */
function timed(fn) {
  const start = performance.now();
  const result = fn();
  return { ms: performance.now() - start, result };
}

/**
 * Runs `fn`, fails when its fastest of up to ATTEMPTS runs takes LIMIT_MS or longer, and returns its result.
 * A run over the limit is repeated: a busy machine (the full suite) can stall one run, a quadratic scan is
 * slow every time. `fn` must not have side effects.
 */
export function fast(label, fn) {
  let best = timed(fn);
  for (let attempt = 1; attempt < ATTEMPTS && best.ms >= LIMIT_MS; attempt += 1) {
    const next = timed(fn);
    if (next.ms < best.ms) best = next;
  }
  assert.ok(best.ms < LIMIT_MS, `${label}: ${Math.round(best.ms)} ms, fastest of ${ATTEMPTS} (limit ${LIMIT_MS} ms)`);
  return best.result;
}

/** Runs per input size in `linearGrowth`; the median counts. */
const GROWTH_RUNS = 5;

/** Largest accepted t(2n) / t(n): about 2 for a linear scan, about 4 (and growing) for a quadratic one. */
const GROWTH_LIMIT = 3;

/** Upper bound for one run of the doubled input: catches a scan so slow the ratio is beside the point. */
const GROWTH_CEILING_MS = 5_000;

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/**
 * Fails when `run(input(2n))` takes GROWTH_LIMIT times as long as `run(input(n))` or more (medians of
 * GROWTH_RUNS interleaved runs), or one doubled run takes GROWTH_CEILING_MS. For scans whose absolute time
 * on a loaded machine is too close to LIMIT_MS: the ratio does not depend on how busy the machine is.
 * Returns the result of the last doubled run.
 */
export function linearGrowth(label, input, n, run) {
  const small = input(n);
  const large = input(2 * n);
  run(small);
  const times = { small: [], large: [] };
  let result;
  for (let k = 0; k < GROWTH_RUNS; k += 1) {
    times.small.push(timed(() => run(small)).ms);
    const doubled = timed(() => run(large));
    assert.ok(
      doubled.ms < GROWTH_CEILING_MS,
      `${label}: ${Math.round(doubled.ms)} ms for ${2 * n} (ceiling ${GROWTH_CEILING_MS} ms)`,
    );
    times.large.push(doubled.ms);
    result = doubled.result;
  }
  const ratio = median(times.large) / median(times.small);
  const detail = `${label}: ${median(times.small).toFixed(1)} ms for ${n}, ${median(times.large).toFixed(1)} ms for ${2 * n}`;
  assert.ok(ratio < GROWTH_LIMIT, `${detail}: ratio ${ratio.toFixed(2)} (limit ${GROWTH_LIMIT})`);
  return result;
}

/** A deterministic pseudo-random generator (mulberry32), so every run checks the same texts. */
function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `count` texts of up to `pieces` pieces drawn from `alphabet` (single characters or longer fragments). */
export function randomTexts(alphabet, { count = 3000, pieces = 12, seed = 1 } = {}) {
  const random = generator(seed);
  const texts = [];
  for (let i = 0; i < count; i += 1) {
    const length = Math.floor(random() * (pieces + 1));
    let text = '';
    for (let j = 0; j < length; j += 1) text += alphabet[Math.floor(random() * alphabet.length)];
    texts.push(text);
  }
  return texts;
}

/** The match of `pattern` in `text` as comparable data (index, groups), or null. */
export function matchOf(pattern, text) {
  const match = new RegExp(pattern.source, pattern.flags).exec(text);
  return match ? { index: match.index, groups: [...match] } : null;
}
