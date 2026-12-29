// Why a source is not taken out of a site, each with a way out. Nothing was changed when one of these is answered.
import { needsLedger } from '../../sources/bound-sources.js';
import { LOCAL_MARKDOWN_ID } from '../../sources/local-markdown/index.js';
import type { PageRef, RemovalFacts } from './facts.js';

const SHOWN_PAGES = 20;

export interface RemovalRefusal {
  code: string;
  category: 'refused' | 'not_found' | 'busy' | 'unavailable';
  message: string;
  /** The first pages it is about; `more`: how many others. */
  pages: PageRef[];
  more: number;
}

type Reason = Omit<RemovalRefusal, 'pages' | 'more'> & { of?: readonly PageRef[] };

const refusalOf = ({ of = [], ...reason }: Reason): RemovalRefusal => ({
  ...reason,
  pages: of.slice(0, SHOWN_PAGES),
  more: Math.max(0, of.length - SHOWN_PAGES),
});

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ');

/** What the site would be without the source: at least one source, and a page ledger. */
function layoutReasons({ source, remaining }: RemovalFacts): Reason[] {
  if (remaining.length === 0) {
    const message = `Source "${source}" is the only source of this site. Add the source that takes its place first.`;
    return [{ code: 'SOURCE_REMOVE_LAST', category: 'refused', message }];
  }
  if (needsLedger(remaining)) return [];
  const message =
    `Only the local folder "${remaining[0].id}" would be left. A site with one folder keeps no page ledger, so its ` +
    'pages would lose the ids they have now. Add another source first.';
  return [{ code: 'SOURCE_ONLY_FOLDER_LEFT', category: 'refused', message }];
}

function entryReasons({ site, source, plugin, entry, settings }: RemovalFacts): Reason[] {
  if (plugin === LOCAL_MARKDOWN_ID) {
    const message = `Source "${source}" is a local folder; only a source with a remote upstream is removed this way.`;
    return [{ code: 'SOURCE_WORKING_FOLDER', category: 'refused', message }];
  }
  if (!entry?.enabled) return [];
  const index = settings.sources.indexOf(entry);
  const message =
    `Source "${source}" is enabled. Pause it first, on the Sources screen of the dashboard or with ` +
    `foliwake site set --site ${site} sources.${index}.enabled false`;
  return [{ code: 'SOURCE_REMOVE_ENABLED', category: 'refused', message }];
}

function liveReasons({ source, live }: RemovalFacts): Reason[] {
  if (live.length === 0) return [];
  const shown = live.slice(0, SHOWN_PAGES).map((page) => page.id);
  const more = live.length > shown.length ? ` and ${live.length - shown.length} more` : '';
  const message =
    `${live.length} page(s) of source "${source}" are live: ${shown.join(', ')}${more}. Take them off live first: ` +
    `foliwake page unpublish ${shown.join(' ')}`;
  return [{ code: 'SOURCE_REMOVE_PAGES_LIVE', category: 'refused', message, of: live }];
}

function historyReasons({ verified }: RemovalFacts): Reason[] {
  if (verified) return [];
  const message = 'The published releases of this site cannot be read completely from its storage. Try again.';
  return [{ code: 'SOURCE_IDENTITY_UNVERIFIED', category: 'unavailable', message }];
}

function workReasons({ unfinished, codeWaits }: RemovalFacts): Reason[] {
  const reasons: Reason[] = [];
  if (unfinished.length > 0) {
    const message =
      `Work of this site has not finished (${unfinished.join(', ')}). Wait for it; if it stopped halfway, settle it ` +
      'with foliwake operation recover.';
    reasons.push({ code: 'SOURCE_REMOVE_UNFINISHED', category: 'busy', message });
  }
  if (codeWaits) {
    const message =
      'New code waits in the preview. Release it first, or replace the preview with one on the live code: the ' +
      'removal needs a new preview.';
    reasons.push({ code: 'SOURCE_REMOVE_CODE_WAITS', category: 'refused', message });
  }
  return reasons;
}

function commandReasons({ commands }: RemovalFacts): Reason[] {
  if (commands.length === 0) return [];
  const message =
    `The editor integration of this site has commands that have not ended (${commands.join(', ')}). Start it with ` +
    'the connections they came from (foliwake integration serve, or foliwake server), let it end them, then stop it.';
  return [{ code: 'SOURCE_REMOVE_COMMANDS', category: 'busy', message }];
}

function tableReasons({ source, collections, readsRedirects }: RemovalFacts): Reason[] {
  if (readsRedirects) {
    const message = `The live redirect table uses source "${source}". Release code that reads another source first.`;
    return [{ code: 'SOURCE_REMOVE_TABLES_USED', category: 'refused', message }];
  }
  if (collections.length === 0) return [];
  const message =
    `The live code reads tables of source "${source}" (collections ${quoted(collections)}). Release code whose ` +
    'collections read another source first.';
  return [{ code: 'SOURCE_REMOVE_TABLES_USED', category: 'refused', message }];
}

/** Whether the site knows the source at all: by its settings, its ledger, or a retirement. */
const isKnown = ({ entry, retired, plugin, lost, source }: RemovalFacts): boolean =>
  entry !== null || retired !== null || plugin !== '' || lost?.sources.includes(source) === true;

function reasonsOf(facts: RemovalFacts): Reason[] {
  // Marks that were lost are written back whatever is live, waits or is unfinished: live may be a rollback, and the
  // site can do little about any of it before the marks are there again.
  if (facts.lost) return [historyReasons, layoutReasons].flatMap((ask) => ask(facts));
  // Once the source is retired, only the settings it leaves behind count.
  if (facts.retired) return facts.entry ? layoutReasons(facts) : [];
  const asked = [entryReasons, layoutReasons, liveReasons, historyReasons, workReasons, tableReasons, commandReasons];
  return asked.flatMap((ask) => ask(facts));
}

/** Every reason against the removal, or against its next step. */
export function removalRefusals(facts: RemovalFacts): RemovalRefusal[] {
  if (isKnown(facts)) return reasonsOf(facts).map(refusalOf);
  const message = 'This site has no such content source, and never had one with pages.';
  return [refusalOf({ code: 'SOURCE_UNKNOWN', category: 'not_found', message })];
}
