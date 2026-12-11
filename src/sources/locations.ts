// Location maps of page results (contract §5, @foliwake/plugin-api LocationMap): where a line of a generated
// document comes from. Moved out of coordinator.ts.
import type { LocationMap, Origin } from './plugin-api.js';

/** The origin of generated line/column through a page's location map (§3 LocationMap semantics). */
export function mapLocation(locations: LocationMap, line: number, column: number): Origin | null {
  if (locations.kind === 'identity') return { kind: 'file', file: locations.file, line, column };
  const range = locations.ranges.find((r) => r.fromLine <= line && line <= r.toLine);
  if (!range) return null;
  return range.origin.kind === 'file' ? { ...range.origin, line: range.origin.line + (line - range.fromLine), column } : range.origin;
}
