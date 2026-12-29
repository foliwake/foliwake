import { isMap, isPair, isScalar, isSeq } from './yaml.js';

export interface RedirectSource {
  source: string;
  path: string;
  tab: string | null;
}

type Report = (node: unknown, message: string) => void;

function text(node: unknown, max: number): string | null {
  if (!isScalar(node) || typeof node.value !== 'string') return null;
  const value = node.value;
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
  if (!source || !/^[a-z][a-z0-9-]*$/.test(source)) return null;
  if (!path || /[\\?#]|\.jsonl?$/i.test(path) || path.split('/').some((s) => !s || s === '.' || s === '..'))
    return null;
  if (fields.has('tab') && (!tab || /\.csv$/i.test(path))) return null;
  return { source, path, tab };
}

export function readRedirects(node: unknown, report: Report): RedirectSource[] {
  const pair = isMap(node) && node.items.length === 1 ? node.items[0] : null;
  const list = isPair(pair) && text(pair.key, 4) === 'from' ? pair.value : null;
  if (!isSeq(list) || !list.items.length || list.items.length > 32) {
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
