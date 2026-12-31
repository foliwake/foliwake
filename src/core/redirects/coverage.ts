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
import { fieldScrubberFor, type Scrub } from '../scrub.js';
import type { SitePrivateValues } from '../runtime.js';
import { folderIndex, type FolderIndex } from './coverage-folders.js';
import { listCache } from './list-cache.js';
import { fingerprint } from './page.js';

export const coverage = z.object({
  pages: z.number(),
  pagesAtLeast: z.literal(true).optional(),
  candidatesChecked: z.number().optional(),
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

const MAX_CHECKS = 32_000;

interface Context {
  rules: Rules;
  folders: FolderIndex;
  entries: ContentReleaseRecord['entries'];
  access: Visibility;
  scrub: Scrub;
}

// Verify every example through the terminal matcher. Fixed and gone rows have no inverse.
async function examples(rule: StoredRule, item: Coverage, ctx: Context, budget: number) {
  const { rules, folders, entries, access, scrub } = ctx;
  const range = folders.range(rule);
  const candidates = range ? folders.pages : ['archive/example', 'example'];
  const start = range?.start ?? 0;
  const count = range?.count ?? candidates.length;
  const limit = range?.plain ? Math.min(count, 5) : Math.min(count, budget);
  for (let i = start; i < start + limit; i++) {
    await access.pause();
    const page = candidates[i];
    const raw = rule.source.replace('*', page.slice(range?.folder.length ?? 0));
    const source = requestRedirectPath(raw);
    if (!source || Object.hasOwn(entries, source)) continue;
    const match = matchingRule(rules, source);
    if (match?.pattern !== rule.source || !(await access.check(source))) continue;
    if (range && (!match.destination || parts(match.destination).path !== page)) continue;
    if (match.destination) item.pages++;
    if (item.examples.length < 5) {
      const destination = match.destination && scrub(match.destination);
      item.examples.push({ source: scrub(source), destination });
    }
    if (!range) return;
  }
  if (range?.plain) item.pages = count;
  else if (limit < count) {
    item.pagesAtLeast = true;
    item.candidatesChecked = limit;
  }
}

async function summarize(ctx: Context, facts: CodeFacts) {
  const { rules, entries, folders, access, scrub } = ctx;
  const results = new Map<string, Coverage>();
  for (const rule of rules.values()) {
    if (isPattern(rule.source) && (await access.visible(rule))) results.set(rule.source, empty());
  }
  if (!results.size) return results;
  const fragments = fragmentPaths(facts.chrome, entries);
  for (const page of Object.keys(entries).sort()) {
    await access.pause();
    folders.occupy(page);
    if (fragments.has(page) || !(await access.open(page))) continue;
    if (requestRedirectPath(page)) folders.add(page);
    const item = results.get(prefixWinner(rules, page)?.key ?? '');
    if (!item) continue;
    item.pagesStaying++;
    if (item.staying.length < 5) item.staying.push(scrub(page));
  }
  await exceptions(rules, results, access, scrub);
  const budget = Math.floor(MAX_CHECKS / results.size);
  for (const [source, item] of results) await examples(rules.get(source)!, item, ctx, budget);
  return results;
}

const cached = listCache<[string, Coverage]>();

export async function inspectRules(
  rules: Rules | undefined,
  entries: ContentReleaseRecord['entries'],
  facts: CodeFacts,
  access: Visibility,
  scrub: Scrub,
  identity?: { content: string; privateValues: SitePrivateValues },
): Promise<ReadonlyMap<string, Inspected>> {
  if (!rules) return new Map();
  if (![...rules.keys()].some(isPattern)) return rules;
  const build = async () => {
    const folders = folderIndex(rules, !access.policies.length);
    const results = await summarize({ rules, entries, folders, access, scrub }, facts);
    const rows = [...results];
    const bytes = rows.reduce((size, row) => size + Buffer.byteLength(JSON.stringify(row)) + 256, 0);
    return { rows, bytes };
  };
  // Recheck inputs and permissions on every request. Keep only summaries, never page records or table positions.
  const key =
    identity && fingerprint([identity, facts.chrome, access.policies, [...rules], [...(rules.suppressed ?? [])]]);
  const results = key ? await cached(key, build) : (await build()).rows;
  const inspected = new Map<string, Inspected>(rules);
  for (const [source, coverage] of results) inspected.set(source, { ...rules.get(source)!, coverage });
  return inspected;
}

export function coverageFor(access: Visibility, privateValues: SitePrivateValues) {
  const scrub = fieldScrubberFor(privateValues);
  return (rules: Rules | undefined, entries: Context['entries'], facts: CodeFacts, content: string) =>
    inspectRules(rules, entries, facts, access, scrub, { content, privateValues });
}
