// The conversion of a Google Docs document of a google-drive-markdown folder (`docs: read`) with the checks
// every page passes: the one tab of the document (singleTab), then the converter's errors, the page size,
// credentials of the source and temporary Google URLs (checkedConversion). Shared by readPage (doc-page.ts),
// the author's view (doc-item.ts) and `foliwake drive check` (doc-check.ts).
import { SourceFailure, isRecord } from '@foliwake/google-docs/http';
import { containsTemporaryAccessUrl } from '@foliwake/google-docs/urls';
import type { SourceSession } from 'foliwake/plugin-api';

import type { SafeText } from '../safe-text.js';
import { convertDoc } from './doc-convert.js';
import * as docErrors from './doc-errors.js';

type PageRequest = Parameters<SourceSession['readPage']>[0];
type ConversionRequest = Pick<PageRequest, 'nativeId' | 'blocks' | 'authoringDefault' | 'siteHosts'>;
type ConversionItem = { doc?: { shown?: string } | null; path: string; label: string };

const MAX_WARNINGS = 100;

/** The one tab of the document (several tabs: an error; a document without tabs is its own tab). */
export function singleTab(item: { label: string }, doc: Record<string, any>): { tab: any; tabId: string | null } {
  const tabs: any[] = Array.isArray(doc.tabs) ? doc.tabs : [];
  const count = tabs.length + tabs.reduce((n, t) => n + (Array.isArray(t?.childTabs) ? t.childTabs.length : 0), 0);
  if (count > 1) throw docErrors.docTabs(item.label, count);
  if (count === 0) return { tab: isRecord(doc.body) ? doc : {}, tabId: null };
  const [only] = tabs;
  const tabId = typeof only?.tabProperties?.tabId === 'string' ? only.tabProperties.tabId : null;
  if (!isRecord(only?.documentTab)) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', `${item.label}: Google Docs returned a tab without content`, {
      retryable: true,
    });
  }
  return { tab: only.documentTab, tabId };
}

/**
 * The document's tab converted to Markdown, after the checks every page passes (conversion errors, size,
 * credentials, temporary URLs); throws the first that fails. Shared with the author's view (doc-item.ts).
 * `images`: inline object ID → the media name of its image.
 */
export function checkedConversion(
  session: { safe: SafeText },
  item: ConversionItem,
  request: ConversionRequest,
  read: { id: string; tabId: string | null; tab: any },
  images: ReadonlyMap<string, { name: string }>,
  limits: { maxPageBytes: number },
) {
  const { safe } = session;
  const fallbackTitle = (item.doc?.shown ?? item.path).split('/').pop() ?? '';
  const input = {
    documentId: read.id,
    tabId: read.tabId,
    tab: read.tab,
    fallbackTitle,
    images,
    blocks: request.blocks ?? null,
    authoringDefault: request.authoringDefault ?? null,
    siteHosts: request.siteHosts ?? [],
  };
  const converted = convertDoc(input);
  const [first] = converted.errors;
  if (first) {
    const message = docErrors.docConversion(item.label, first.message, converted.errors.length - 1);
    throw new SourceFailure(first.code, message, { fix: first.fix, origin: first.origin });
  }
  const markdown = new TextEncoder().encode(converted.markdown);
  if (markdown.byteLength > limits.maxPageBytes) {
    throw docErrors.docTooLarge(item.label, markdown.byteLength, limits.maxPageBytes);
  }
  if (safe.markdownLeaks(converted.markdown)) throw docErrors.docCredential(item.label);
  if (containsTemporaryAccessUrl(converted.markdown)) throw docErrors.docTemporaryUrl(item.label);
  const warnings = converted.warnings
    .slice(0, MAX_WARNINGS)
    .map((w) => safe.diagnostic({ ...w, severity: 'warning', operation: 'readPage', nativeId: request.nativeId }));
  return { converted, markdown, warnings };
}
