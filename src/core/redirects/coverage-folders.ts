import { isPattern, parts, plainFolderMove, type RuleIndex } from '@foliwake/release-formats/redirects';
import type { StoredRule } from '@foliwake/release-formats/redirect-object';

// A destination folder occupies one contiguous range of the sorted public page paths.
// Index only folders that rows use. Many rules can share one range without expanding it.
export function folderIndex(rules: RuleIndex<StoredRule>, unrestricted: boolean) {
  const targets = new Map<string, { start: number; count: number }>();
  const plain = new Set<string>();
  const pages: string[] = [];
  for (const rule of rules.values()) {
    const target = rule.destination && parts(rule.destination).path;
    if (!target || !isPattern(target)) continue;
    targets.set(target.slice(0, -1), { start: 0, count: 0 });
    if (unrestricted && plainFolderMove(rule)) plain.add(rule.source);
  }

  // A page, a more specific pattern or an explicit exception can defeat the simple folder count.
  // Include suppressed rows and fragments, even when they cannot appear in examples.
  function occupy(path: string) {
    for (let i = 0; plain.size && i >= 0; i = path.indexOf('/', i + 1)) {
      const key = path.slice(0, i + 1) + '*';
      if (key !== path) plain.delete(key);
    }
  }

  for (const source of rules.keys()) occupy(source);
  for (const source of rules.suppressed ?? []) occupy(source);

  function add(page: string) {
    if (!targets.size) return;
    for (let i = 0; i >= 0; i = page.indexOf('/', i + 1)) {
      const range = targets.get(page.slice(0, i + 1));
      if (!range || i + 1 === page.length) continue;
      if (!range.count) range.start = pages.length;
      range.count++;
    }
    pages.push(page);
  }

  function range(rule: StoredRule) {
    const target = rule.destination && parts(rule.destination).path;
    if (!target || !isPattern(target)) return;
    const folder = target.slice(0, -1);
    return { ...targets.get(folder)!, folder, plain: plain.has(rule.source) };
  }
  return { occupy, add, range, pages };
}

export type FolderIndex = ReturnType<typeof folderIndex>;
