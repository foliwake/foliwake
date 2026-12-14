// Code against content: every component the entries use is declared by the code release's descriptor, and a
// component that needs its script (`embed`) with `"js": true` (release-formats declaresComponent). One rule for
// code promotion (code.ts assertCompatible), content previews and publishes, and migrations.
import {
  type ComponentDescriptor,
  undeclaredComponents,
  undeclaredComponentsOf,
  undeclaredComponentsText,
} from '@foliwake/release-formats/descriptor';

import { PublishError } from './errors.js';
import type { CodeReleaseId, ContentEntry, ContentReleaseRecord } from './records.js';

/** Code promotion: the code release declares every component live content uses; otherwise nothing changes. */
export function assertLiveComponentsDeclared(
  contentRelease: ContentReleaseRecord,
  descriptor: ComponentDescriptor,
  cdId: CodeReleaseId,
): void {
  const declared = descriptor.components ?? {};
  const missing = undeclaredComponents(Object.values(contentRelease.entries), declared);
  if (missing.length === 0) return;
  throw new PublishError(
    'INCOMPATIBLE_HTML_CONTRACT',
    `Code release ${cdId} does not declare component(s) used by live content: ` +
      `${undeclaredComponentsText(missing, declared)}; live is unchanged.`,
  );
}

/**
 * Every component used by the given entries is declared by `descriptor`;
 * otherwise INCOMPATIBLE_HTML_CONTRACT naming the pages.
 */
export function assertComponentsDeclared(
  entries: ReadonlyArray<Pick<ContentEntry, 'page_id' | 'metadata'>>,
  descriptor: ComponentDescriptor,
  cdId: CodeReleaseId,
): void {
  const declared = descriptor.components ?? {};
  const names = undeclaredComponents(entries, declared);
  if (names.length === 0) return;
  const uses = entries.flatMap((entry) =>
    undeclaredComponentsOf(entry, declared).map((name) => `page "${entry.page_id}" uses component "${name}"`),
  );
  throw new PublishError(
    'INCOMPATIBLE_HTML_CONTRACT',
    `Code release ${cdId} does not declare component(s) used by the selected content: ` +
      `${undeclaredComponentsText(names, declared)} — ${uses.join('; ')} ` +
      `(declared: ${Object.keys(declared).sort().join(', ') || 'none'}). Promote code that declares them first ` +
      '(`code release`); it can be tried in a branch preview before that. Live is unchanged.',
  );
}
