import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { PREFIX_SCHEMA } from '@foliwake/release-formats/redirect-object';
import { redirectIndex } from '../redirects/object.js';
import type { CompilationCode } from './compilation-code.js';
import type { PublisherCore } from './publisher-core.js';
import type { ContentReleaseRecord, KeyPrefix, SiteReleaseRecord } from './records.js';

type Entries = ContentReleaseRecord['entries'];

// Retained rows already point to final pages. A new path can occupy only its own explicit source.
// Losing a page or turning it into a fragment may affect targets in any part.
export async function reusable(
  core: PublisherCore,
  code: CompilationCode,
  prefix: KeyPrefix,
  before: SiteReleaseRecord,
  after: SiteReleaseRecord,
  prior: Entries,
  entries: Entries,
) {
  if (before.code_release !== after.code_release || before.redirects?.format !== PREFIX_SCHEMA) return false;
  const chrome = await code.chromeOf(after.code_release);
  const hidden = fragmentPaths(chrome, entries);
  const old = fragmentPaths(chrome, prior);
  for (const path of Object.keys(prior)) {
    if (!Object.hasOwn(entries, path) || (hidden.has(path) && !old.has(path))) return false;
  }
  const index = redirectIndex(core.store, prefix, before);
  await index.load();
  for (const path of Object.keys(entries)) {
    if (!Object.hasOwn(prior, path) && (await index.exact(path))?.has(path)) return false;
  }
  return true;
}
