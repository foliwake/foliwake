import { z } from 'zod';
import {
  isPattern,
  matchingRule,
  parts,
  prefixWinner,
  requestRedirectPath,
  type RuleIndex,
} from '@foliwake/release-formats/redirects';
import type { StoredRule } from '@foliwake/release-formats/redirect-object';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import type { CodeFacts } from '../../operations/release-diff/code-facts.js';
import type { ContentReleaseRecord } from '../../publish/records.js';
import type { Visibility } from './access.js';
import type { Scrub } from '../scrub.js';

export const coverage = z.object({
  pages: z.number(),
  examples: z.array(z.object({ source: z.string(), destination: z.string().nullable() })),
  staying: z.array(z.string()),
  exceptions: z.array(z.string()),
  suppressed: z.array(z.string()),
  pagesStaying: z.number(),
  exactWins: z.number(),
  omitted: z.number(),
});

type Coverage = z.output<typeof coverage>;
export type Inspected = StoredRule & { coverage?: Coverage };
type Rules = RuleIndex<StoredRule>;

function empty(): Coverage {
  return {
    pages: 0,
    examples: [],
    pagesStaying: 0,
    exactWins: 0,
    omitted: 0,
    staying: [],
    exceptions: [],
    suppressed: [],
  };
}

// Count each explicit exception once, against the pattern that would have won without exact rows.
async function exceptions(rules: Rules, results: Map<string, Coverage>, access: Visibility, scrub: Scrub) {
  for (const rule of rules.values()) {
    await access.pause();
    if (isPattern(rule.source) || !(await access.visible(rule))) continue;
    const item = results.get(prefixWinner(rules, rule.source)?.key ?? '');
    if (!item) continue;
    item.exactWins++;
    if (item.exceptions.length < 5) item.exceptions.push(scrub(rule.source));
  }
  for (const path of [...(rules.suppressed ?? [])].sort()) {
    await access.pause();
    if (isPattern(path) || !(await access.open(path)) || !(await access.open(path.replace(/\/$/, '') || '/'))) continue;
    const item = results.get(prefixWinner(rules, path)?.key ?? '');
    if (!item) continue;
    item.omitted++;
    if (item.suppressed.length < 5) item.suppressed.push(scrub(path));
  }
}

function firstPage(folder: string, pages: string[]) {
  let start = 0;
  let end = pages.length;
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (pages[mid] < folder) start = mid + 1;
    else end = mid;
  }
  return start;
}

interface Context {
  rules: Rules;
  pages: string[];
  entries: ContentReleaseRecord['entries'];
  access: Visibility;
  scrub: Scrub;
}

// Invert one page spelling, then run it forward through the same terminal lookup as delivery.
// Fixed and gone rows have no inverse. Try a representative old address and verify it too.
async function examples(rule: StoredRule, item: Coverage, ctx: Context) {
  const { rules, pages, entries, access, scrub } = ctx;
  const target = rule.destination && parts(rule.destination).path;
  const dynamic = !!target && isPattern(target);
  const folder = dynamic ? target.slice(0, -1) : '';
  const candidates = dynamic ? pages : ['archive/example', 'example'];
  for (let i = firstPage(folder, candidates); i < candidates.length; i++) {
    await access.pause();
    const page = candidates[i];
    if (!page.startsWith(folder)) break;
    const raw = rule.source.replace('*', page.slice(folder.length));
    const source = requestRedirectPath(raw);
    if (!source || Object.hasOwn(entries, source)) continue;
    const match = matchingRule(rules, source);
    if (match?.pattern !== rule.source || !(await access.check(source))) continue;
    if (dynamic && (!match.destination || parts(match.destination).path !== page)) continue;
    if (match.destination) item.pages++;
    if (item.examples.length < 5) {
      const destination = match.destination && scrub(match.destination);
      item.examples.push({ source: scrub(source), destination });
    }
    if (!dynamic) return;
  }
}

export async function inspectRules(
  rules: Rules | undefined,
  entries: ContentReleaseRecord['entries'],
  facts: CodeFacts,
  access: Visibility,
  scrub: Scrub,
): Promise<ReadonlyMap<string, Inspected>> {
  if (!rules) return new Map();
  const results = new Map<string, Coverage>();
  for (const rule of rules.values()) {
    if (isPattern(rule.source) && (await access.visible(rule))) results.set(rule.source, empty());
  }
  if (!results.size) return rules;
  const fragments = fragmentPaths(facts.chrome, entries);
  const pages = [];
  for (const page of Object.keys(entries).sort()) {
    await access.pause();
    if (fragments.has(page) || !(await access.open(page))) continue;
    pages.push(page);
    const item = results.get(prefixWinner(rules, page)?.key ?? '');
    if (!item) continue;
    item.pagesStaying++;
    if (item.staying.length < 5) item.staying.push(scrub(page));
  }
  await exceptions(rules, results, access, scrub);
  const inspected = new Map<string, Inspected>(rules);
  for (const [source, item] of results) {
    const rule = rules.get(source)!;
    await examples(rule, item, { rules, pages, entries, access, scrub });
    inspected.set(source, { ...rule, coverage: item });
  }
  return inspected;
}
