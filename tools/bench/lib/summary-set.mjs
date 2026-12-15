// Which measurement a published file describes. A measurement's ID is the SHA-256 of its raw samples
// (measure.json); run.json, results.json and report.md each name it. `export` takes only a set in which all of
// them agree, so an earlier report never travels with a later measurement.
import { createHash } from 'node:crypto';

const LINE = /^Measurement: `([0-9a-f]{64}|none)`\.$/m;

/** The ID of the measurement whose samples file holds `bytes`. */
export const measurementId = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The report's line naming its measurement. */
export const measurementLine = (id) => `Measurement: \`${id ?? 'none'}\`.`;

/** The measurement each file of `set` (name → bytes, or undefined) names; null when it names none. */
function namedIn(set) {
  const json = (name) => (set[name] ? JSON.parse(set[name]) : null);
  const line = LINE.exec(set['report.md']?.toString('utf8') ?? '')?.[1] ?? null;
  return {
    'run.json': json('run.json')?.scenarios?.measurement ?? null,
    'results.json': json('results.json')?.measurement ?? null,
    'report.md': line === 'none' ? null : line,
  };
}

/** The files of `set` that do not describe the measurement in measure.json (none measured: all name none). */
export function mismatched(set) {
  const measured = set['measure.json'] ? measurementId(set['measure.json']) : null;
  return Object.entries(namedIn(set))
    .filter(([, id]) => id !== measured)
    .map(([name]) => name);
}
