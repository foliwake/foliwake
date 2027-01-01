import { isMap, isPair, isScalar, isSeq } from './yaml.js';

export const REDIRECT_SOURCE_LIMIT = 32;

export interface RedirectSource {
  source: string;
  path: string;
  tab: string | null;
}

type Report = (node: unknown, message: string) => void;

function text(node: unknown, max: number): string | null {
  return isScalar(node) ? normalizedText(node.value, max) : null;
}

function normalizedText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  if (!value.trim() || value.length > max || /[\p{Cc}]/u.test(value)) return null;
  return value.normalize('NFC');
}

function sourceOf(item: unknown): RedirectSource | null {
  if (!isMap(item)) return null;
  const fields = new Map<string, unknown>();
  for (const pair of item.items) {
    if (!isPair(pair)) return null;
    const key = text(pair.key, 10);
    if (!key || !['source', 'path', 'tab'].includes(key)) return null;
    fields.set(key, pair.value);
  }
  const source = fields.has('source') ? text(fields.get('source'), 40) : 'content';
  const path = text(fields.get('path'), 512);
  const tab = text(fields.get('tab'), 100);
  if (fields.has('tab') && !tab) return null;
  return redirectSource(source, path, tab);
}

export function redirectSource(source: unknown, path: unknown, tab: unknown): RedirectSource | null {
  if (typeof source !== 'string' || normalizedText(source, 40) !== source || !/^[a-z][a-z0-9-]*$/.test(source))
    return null;
  if (typeof path !== 'string' || normalizedText(path, 512) !== path) return null;
  if (!path || /[\\?#]|\.jsonl?$/i.test(path) || path.split('/').some((s) => !s || s === '.' || s === '..'))
    return null;
  if (tab !== null && (typeof tab !== 'string' || normalizedText(tab, 100) !== tab || /\.csv$/i.test(path)))
    return null;
  return { source, path, tab };
}

export function readRedirects(node: unknown, report: Report): RedirectSource[] {
  const pair = isMap(node) && node.items.length === 1 ? node.items[0] : null;
  const list = isPair(pair) && text(pair.key, 4) === 'from' ? pair.value : null;
  if (!isSeq(list) || !list.items.length || list.items.length > REDIRECT_SOURCE_LIMIT) {
    report(node, 'redirects needs a from list with 1 to 32 tables');
    return [];
  }
  const sources: RedirectSource[] = [];
  const seen = new Set<string>();
  for (const item of list.items) {
    const from = sourceOf(item);
    if (!from) {
      report(item, 'redirects.from needs a relative CSV or Sheet path, optional source and a tab only for a Sheet');
      continue;
    }
    const key = JSON.stringify(from);
    if (seen.has(key)) report(item, 'redirects.from lists the same table twice');
    seen.add(key);
    sources.push(from);
  }
  return sources;
}
