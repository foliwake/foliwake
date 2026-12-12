// Invisible IDs of a Google Docs lesson: named ranges of the document tab whose name carries the ID,
// `fw1:slide:<id>` on a slide heading and `fw1:opt:<id>` on an answer. What the author gets wrong here is a
// warning, never an error: an ID the author cannot see is never the reason a page does not publish (see
// namedIds). Pure: no I/O.

export type IdKind = 'slide' | 'opt';

/** `named`: the named range the piece belongs to (edits may split one range into several pieces). */
export interface RangeEntry {
  kind: IdKind;
  id: string;
  start: number;
  end: number;
  named: { used: boolean };
}

export interface NamedIds {
  /** The IDs of `kind` on the paragraph ending at `end`. */
  at: (kind: IdKind, end: number | null) => string[];
  /** Ranges that point at no slide heading or answer. */
  unused: () => RangeEntry[];
}

const NAME = /^fw1:(slide|opt):([A-Za-z][A-Za-z0-9_-]{0,63})$/;

/**
 * The `fw1:` named ranges of a tab (`DocumentTab.namedRanges`, or the legacy `Document.namedRanges` when the
 * document is read without tabs). Ranges in headers, footers or footnotes (a `segmentId`) are not body text.
 *
 * The range is the paragraph's last character (its line end), so retyping the text keeps it and deleting the
 * paragraph drops it. A range points at the paragraph whose last character it covers; names need not be unique
 * (two questions may both have `fw1:opt:a1`).
 */
export function namedIds(tab: any, tabId: string | null): NamedIds {
  const entries: RangeEntry[] = [];
  const groups = tab?.namedRanges && typeof tab.namedRanges === 'object' ? Object.values(tab.namedRanges) : [];
  for (const group of groups as any[]) {
    for (const named of Array.isArray(group?.namedRanges) ? group.namedRanges : []) {
      const match = NAME.exec(typeof named?.name === 'string' ? named.name : '');
      if (!match) continue;
      const state = { used: false };
      for (const range of Array.isArray(named.ranges) ? named.ranges : []) {
        if (!inBody(range, tabId)) continue;
        entries.push({
          kind: match[1] as IdKind,
          id: match[2] as string,
          start: range.startIndex,
          end: range.endIndex,
          named: state,
        });
      }
    }
  }
  entries.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  return {
    at: (kind, end) => idsAt(entries, kind, end),
    unused: () => entries.filter((e) => !e.named.used),
  };
}

function inBody(range: any, tabId: string | null): boolean {
  const indexed = Number.isInteger(range?.startIndex) && Number.isInteger(range?.endIndex);
  if (!indexed || range.endIndex <= range.startIndex) return false;
  if (typeof range.segmentId === 'string' && range.segmentId !== '') return false;
  return tabId === null || typeof range.tabId !== 'string' || range.tabId === tabId;
}

/** The distinct IDs of `kind` whose range covers the last character of the paragraph ending at `end`. */
function idsAt(entries: RangeEntry[], kind: IdKind, end: number | null): string[] {
  if (end === null) return [];
  const ids: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== kind || entry.start > end - 1 || entry.end <= end - 1) continue;
    entry.named.used = true;
    if (!ids.includes(entry.id)) ids.push(entry.id);
  }
  return ids;
}
