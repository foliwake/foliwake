// The tabs of a Google Docs document as documents.get returns them (includeTabsContent): every tab in reading
// order, the tab a page mapping selects, and every image contentUri of the document (for the output check).
import { isRecord } from './json.js';
import type { PageMapping } from './settings.js';
import { SourceFailure } from './source-failure.js';

/** Every tab of a document in reading order (child tabs after their parent). */
export function flattenTabs(tabs: unknown): any[] {
  const out: any[] = [];
  const visit = (list: unknown) => {
    for (const tab of Array.isArray(list) ? list : []) {
      out.push(tab);
      visit(tab?.childTabs);
    }
  };
  visit(tabs);
  return out;
}

/** Every image contentUri of a document (all tabs, inline and positioned). */
export function accessUris(doc: unknown): string[] {
  const uris: string[] = [];
  const fromObjects = (map: unknown, key: 'inlineObjectProperties' | 'positionedObjectProperties') => {
    if (!isRecord(map)) return;
    for (const object of Object.values(map)) {
      const uri = isRecord(object) ? object[key]?.embeddedObject?.imageProperties?.contentUri : undefined;
      if (typeof uri === 'string' && uri.length >= 8) uris.push(uri);
    }
  };
  const tabs = isRecord(doc) ? [...flattenTabs(doc.tabs).map((t) => t?.documentTab), doc] : [];
  for (const tab of tabs) {
    if (!isRecord(tab)) continue;
    fromObjects(tab.inlineObjects, 'inlineObjectProperties');
    fromObjects(tab.positionedObjects, 'positionedObjectProperties');
  }
  return uris;
}

/** The path of a URL (a capability lives in it, too), or the URL. */
export function uriPath(uri: string): string {
  try {
    const path = new URL(uri).pathname;
    return path.length >= 12 ? path : uri;
  } catch {
    return uri;
  }
}

/** The tab a mapping selects: `{ tab }`, or `{ missing }` when the mapped tab does not exist. */
export type TabChoice = { tab: any } | { missing: string; fix: string };

/** The failure for a document with several tabs and a mapping without tabId. */
function severalTabs(documentId: string, tabs: any[], mapping: PageMapping): SourceFailure {
  const label = (t: any) => `${t?.tabProperties?.tabId} ${JSON.stringify(String(t?.tabProperties?.title ?? ''))}`;
  const names = tabs.slice(0, 10).map(label).join(', ');
  const more = tabs.length > 10 ? ', …' : '';
  const message = `document ${documentId} has ${tabs.length} tabs (${names}${more}); the page mapping must select one`;
  return new SourceFailure('SOURCE_UNSUPPORTED', message, {
    fix: `Set settings.pages[${mapping.index}].tabId, or add one mapping per tab.`,
  });
}

/**
 * The tab of `doc` a page mapping selects (explicit when the document has several tabs). A document read
 * without tabs is one tab without ID.
 */
export function selectTab(doc: Record<string, any>, mapping: PageMapping, documentId: string): TabChoice {
  let tabs = flattenTabs(doc.tabs);
  if (tabs.length === 0 && isRecord(doc.body)) tabs = [{ tabProperties: { tabId: null }, documentTab: doc }];
  if (mapping.tabId !== null) {
    const tab = tabs.find((t) => t?.tabProperties?.tabId === mapping.tabId);
    if (!tab)
      return {
        missing: `document ${documentId} has no tab ${mapping.tabId}`,
        fix: 'Correct the tabId of this page mapping.',
      };
    return { tab };
  }
  if (tabs.length === 1) return { tab: tabs[0] };
  throw severalTabs(documentId, tabs, mapping);
}
