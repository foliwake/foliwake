import {
  matchingRule,
  otherSlash,
  parts,
  redirectDestination,
  withInheritedParts,
} from '@foliwake/release-formats/redirects';
import type { LocatedRule, Problem, RedirectInput } from './rows.js';

export interface RedirectReview {
  accepted: boolean;
  rules: LocatedRule[];
  errors: Problem[];
  omitted: Problem[];
  notes: Problem[];
}

export interface PagePaths {
  pages: ReadonlySet<string>;
  fragments?: ReadonlySet<string>;
}

function uniqueRows(input: RedirectInput, review: RedirectReview, paths: PagePaths) {
  const rules = new Map<string, LocatedRule>();
  for (const rule of input.rows) {
    const { at, source } = rule;
    const previous = rules.get(source);
    if (previous) {
      const fix = 'Keep only one row for this address.';
      review.errors.push({ code: 'REDIRECT_DUPLICATE', at, column: 'Source', related: previous.at, fix });
    } else {
      rules.set(source, rule);
    }
  }
  for (const [source, { at }] of rules) {
    if (!paths.pages.has(source) && !paths.fragments?.has(source)) continue;
    rules.delete(source);
    const fix = paths.fragments?.has(source)
      ? 'Remove the row or move the shared part.'
      : 'Take this page off live with the table for the row to take effect. Its destination must still work.';
    review.omitted.push({ code: 'REDIRECT_SOURCE_OCCUPIED', at, column: 'Source', fix });
  }
  return rules;
}

// Prefer a real page over a slash alias in a chain. Keep the suffix exactly as imported.
export function pageDestination(rule: LocatedRule, paths: PagePaths): LocatedRule {
  if (!rule.destination) return rule;
  const { path, query, fragment } = parts(rule.destination);
  if (!path.endsWith('/') || path === '/') return rule;
  const page = path.slice(0, -1);
  if (!paths.pages.has(page) && !paths.fragments?.has(page)) return rule;
  return { ...rule, destination: page + query + fragment };
}

function nextRule(rule: LocatedRule, rules: Map<string, LocatedRule>, paths: PagePaths, exact: boolean) {
  if (rule.destination === null) return;
  const { path } = parts(rule.destination);
  if (paths.pages.has(path) || paths.fragments?.has(path)) return;
  return exact ? rules.get(path) : matchingRule(rules, path);
}

function flatten(rule: LocatedRule, end: LocatedRule, review: RedirectReview): LocatedRule {
  const { at } = rule;
  const fix = 'Point directly to the final destination.';
  review.notes.push({ code: 'REDIRECT_CHAIN', at, column: 'Destination', related: end.at, fix });
  if (!end.destination) return { ...rule, status: 410, destination: null };
  const destination = withInheritedParts(end.destination, rule.destination!);
  if (!redirectDestination(destination)) {
    review.errors.push({ code: 'REDIRECT_CHAIN_TOO_LONG', at, column: 'Destination', fix });
  }
  return { ...rule, destination };
}

// Each path is walked once. A long import may form one chain longer than the JS call stack.
function resolve(
  start: LocatedRule,
  rules: Map<string, LocatedRule>,
  paths: PagePaths,
  resolved: Map<string, LocatedRule>,
  blocked: Set<string>,
  review: RedirectReview,
  exact: boolean,
) {
  const trail: LocatedRule[] = [];
  const seen = new Set<string>();
  let next: LocatedRule | undefined = start;
  while (next && !resolved.has(next.source)) {
    if (blocked.has(next.source)) {
      for (const rule of trail) blocked.add(rule.source);
      return;
    }
    if (seen.has(next.source)) {
      for (const rule of trail) blocked.add(rule.source);
      const fix = 'Break the circle by pointing to a final page.';
      const related = trail.at(-1)!.at;
      review.errors.push({ code: 'REDIRECT_CYCLE', at: next.at, column: 'Destination', related, fix });
      return;
    }
    trail.push(next);
    seen.add(next.source);
    next = nextRule(next, rules, paths, exact);
  }
  let end = next && resolved.get(next.source);
  for (const rule of trail.reverse()) {
    end = end ? flatten(rule, end, review) : rule;
    resolved.set(rule.source, end);
  }
}

function checkTarget(rule: LocatedRule, paths: PagePaths, review: RedirectReview) {
  const { at, destination } = rule;
  if (destination) {
    const { path, fragment } = parts(destination);
    if (!paths.pages.has(path) || paths.fragments?.has(path)) {
      const fix = 'Publish the destination page or change the row.';
      review.omitted.push({ code: 'REDIRECT_TARGET_MISSING', at, column: 'Destination', fix });
      return;
    }
    if (fragment) {
      const fix = 'Check that the fragment exists on the page.';
      review.notes.push({ code: 'REDIRECT_FRAGMENT_UNCHECKED', at, column: 'Destination', fix });
    }
  }
  review.rules.push(rule);
}

/** Revalidate final addresses without following any newly exposed slash alias. */
export function recheckRedirects(rules: Iterable<LocatedRule>, paths: PagePaths): RedirectReview {
  const review: RedirectReview = { accepted: true, rules: [], errors: [], omitted: [], notes: [] };
  const active = uniqueRows({ rows: [...rules], errors: [] }, review, paths);
  for (const rule of active.values()) checkTarget(rule, paths, review);
  return review;
}

// Stored targets already name the page or explicit row they met in preview. Never discover a new slash alias.
export function compileRedirects(
  input: RedirectInput,
  paths: PagePaths,
  targets: 'input' | 'stored' = 'input',
): RedirectReview {
  const review: RedirectReview = { accepted: false, rules: [], errors: [...input.errors], omitted: [], notes: [] };
  const rules = uniqueRows(input, review, paths);
  if (review.errors.length) return review;
  if (targets === 'input') {
    for (const [source, rule] of rules) rules.set(source, pageDestination(rule, paths));
  }
  const resolved = new Map<string, LocatedRule>();
  // Remember paths leading into a cycle too. Independent cycles can then be reported in one linear pass.
  const blocked = new Set<string>();
  for (const rule of rules.values()) {
    if (!resolved.has(rule.source)) resolve(rule, rules, paths, resolved, blocked, review, targets === 'stored');
  }
  if (review.errors.length) return review;
  for (const rule of resolved.values()) {
    const sibling = otherSlash(rule.source);
    const exact = sibling !== rule.source && rules.has(sibling);
    checkTarget(exact ? { ...rule, exactOnly: true } : rule, paths, review);
  }
  review.rules.sort((a, b) => (a.source < b.source ? -1 : 1));
  review.accepted = true;
  return review;
}
