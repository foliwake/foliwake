// Which field of a site's `sources` a source problem is about (`sources.<id>.<key>`), so a form or
// a command can show it where it belongs. Moved out of src/admin/sources.ts so core can use it.
import { type SourceProblem } from './config.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const KEY_OF_TEXT = /^"(credentials\.[^"]+|operator\.[^"]+|[A-Za-z]+)"/;

function keyOf(text: string): string | null {
  const quoted = KEY_OF_TEXT.exec(text)?.[1];
  if (quoted) return quoted.split('.')[0] === 'operator' ? 'operator' : quoted;
  if (/^settings: /.test(text)) return 'settings';
  return /^unknown key "([^"]+)"/.exec(text)?.[1] ?? null;
}

/** Field of a loader problem about a source, e.g. `sources.help.owns` (null: not one field). */
export function fieldOfSourceProblem(message: string, rawSources: unknown): string | null {
  const entry = /^SOURCE_[A-Z_]+: sources\[(\d+)\](?: \(([^)]*)\))?: (.*)$/s.exec(message);
  if (entry) {
    const list = Array.isArray(rawSources) ? rawSources : [];
    const indexed = list[Number(entry[1])];
    const id = entry[2] ?? (isObject(indexed) && typeof indexed.id === 'string' ? indexed.id : entry[1]);
    const key = keyOf(entry[3] ?? '');
    return key ? `sources.${id}.${key}` : `sources.${id}`;
  }
  const overlap = /^SOURCE_OWNERSHIP_OVERLAP: sources "([^"]+)" \([^)]*\) and "([^"]+)"/.exec(message);
  if (overlap) return `sources.${overlap[2]}.owns`;
  if (/^SOURCE_CONFIG_INVALID: "sources" must be/.test(message)) return 'sources';
  if (/^SOURCE_CONFIG_INVALID: source id "/.test(message)) return 'sources';
  return null;
}

/** Field of a checkSourcesWithRegistry() problem (`source "id": …`). */
export function fieldOfRegistryProblem(problem: SourceProblem): string {
  const m = /^source "([^"]+)": (.*)$/s.exec(problem.message);
  if (!m) return 'sources';
  const id = m[1] ?? '';
  const text = m[2] ?? '';
  if (problem.code === 'SOURCE_PLUGIN_UNAVAILABLE') return `sources.${id}.plugin`;
  const setting = /^settings\.([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*):/.exec(text);
  if (setting) return `sources.${id}.settings.${setting[1]}`;
  const credential = /^"credentials\.([^"]+)"/.exec(text);
  if (credential) return `sources.${id}.credentials.${credential[1]}`;
  return `sources.${id}.settings`;
}
