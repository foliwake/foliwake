import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ACCESS_FILE, isOpenPath, parseAccessConfig } from '@foliwake/release-formats/access';
import { matchingRule, parts, redirectLocation, requestRedirectPath } from '@foliwake/release-formats/redirects';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { type CollectionReading, folderReading } from '../collections/reading.js';
import { normalizePathSuggestion } from '../content/index.js';
import { compileRedirects } from '../redirects/compile.js';
import { buildRedirectObject } from '../redirects/object.js';
import { readRedirects } from '../redirects/read.js';
import type { BuiltSite } from './dev-site.js';
import { NotFound } from './local-code.js';

async function permitted(cwd: string, paths: string[]) {
  try {
    const { config } = parseAccessConfig(await readFile(path.join(cwd, ACCESS_FILE)));
    return config && paths.every((address) => isOpenPath(config, address));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Re-read the working tables on misses, even when the page build was kept by the watcher. */
export function devMiss(cwd: string, root: string, reading: CollectionReading = folderReading(root)) {
  return async (url: string, raw: string, { code, site }: BuiltSite) => {
    const source = requestRedirectPath(raw);
    if (code.redirects && source) {
      const input = await readRedirects(code.redirects, reading, null);
      const entries = Object.fromEntries(site.pages.map((p) => [p.path ?? '', { metadata: { fields: p.fields } }]));
      const pages = new Set(Object.keys(entries));
      const fragments = fragmentPaths(code.chrome, entries);
      const review = compileRedirects(input, { pages, fragments });
      if (buildRedirectObject(review)) {
        const rules = new Map(review.rules.map((rule) => [rule.source, rule]));
        const match = matchingRule(Object.assign(rules, { suppressed: review.suppressed }), source);
        const target = match?.destination && parts(match.destination).path;
        if (match && (!target || (pages.has(target) && !fragments.has(target)))) {
          const { status, destination } = match;
          const paths = [raw, source, source.replace(/\/$/, '') || '/', match.source];
          if (destination) paths.push(parts(destination).path);
          // A denied row must look like a miss, including any ordinary dev suggestion.
          if (await permitted(cwd, paths)) {
            const headers = destination ? { Location: redirectLocation(destination, url) } : {};
            return { status, headers };
          }
        }
      }
    }
    // Preserve dev's path suggestions, except on a file miss or an unsafe request.
    if (/\.(?!(?:html|md)$)[a-z][a-z0-9]*$/i.test(raw) || raw.includes('//')) throw new NotFound();
    const suggestion = normalizePathSuggestion(raw);
    if (suggestion === raw || !site.pages.some((p) => p.path === suggestion)) throw new NotFound();
    if (code.redirects && !(await permitted(cwd, [raw, suggestion]))) throw new NotFound();
    return { status: 308, headers: { Location: suggestion } };
  };
}
