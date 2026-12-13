// Code against content: every component the entries use is declared by the code release's descriptor, and a
// component that needs its script (`embed`) with `"js": true` (release-formats declaresComponent). One rule for
// code promotion (code.ts assertCompatible), content previews and publishes, and migrations.
import { type ComponentDescriptor, declaresComponent, usesEmbedPlayer } from '@foliwake/release-formats/descriptor';

import { PublishError } from './errors.js';
import type { CodeReleaseId, ContentEntry, ContentReleaseRecord } from './records.js';

// Said only when a listed component is declared, so without the script it needs.
function scriptNote(names: readonly string[], declared: Record<string, unknown>): string {
  const withoutScript = names.filter((name) => Object.hasOwn(declared, name));
  return withoutScript.length === 0 ? '' : ` (${withoutScript.join(', ')}: declared without "js": true)`;
}

type UsingEntry = Pick<ContentEntry, 'metadata'>;

/** The components one entry uses that `declared` does not declare well enough (the player needs `"js": true`). */
function undeclaredOf(entry: UsingEntry, declared: Record<string, unknown>): string[] {
  const player = usesEmbedPlayer(entry.metadata?.embed_origins);
  return (entry.metadata?.components ?? []).filter((name) => !declaresComponent(declared, name, player));
}

/** The components `entries` use that `declared` does not declare well enough, sorted, each once. */
function undeclaredNames(entries: readonly UsingEntry[], declared: Record<string, unknown>): string[] {
  return [...new Set(entries.flatMap((entry) => undeclaredOf(entry, declared)))].sort();
}

/** Code promotion: the code release declares every component live content uses; otherwise nothing changes. */
export function assertLiveComponentsDeclared(
  contentRelease: ContentReleaseRecord,
  descriptor: ComponentDescriptor,
  cdId: CodeReleaseId,
): void {
  const missing = undeclaredNames(Object.values(contentRelease.entries), descriptor.components ?? {});
  if (missing.length === 0) return;
  throw new PublishError(
    'INCOMPATIBLE_HTML_CONTRACT',
    `Code release ${cdId} does not declare component(s) used by live content: ` +
      `${missing.join(', ')}${scriptNote(missing, descriptor.components ?? {})}; live is unchanged.`,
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
  const names = undeclaredNames(entries, declared);
  if (names.length === 0) return;
  const uses = entries.flatMap((entry) =>
    undeclaredOf(entry, declared).map((name) => `page "${entry.page_id}" uses component "${name}"`),
  );
  throw new PublishError(
    'INCOMPATIBLE_HTML_CONTRACT',
    `Code release ${cdId} does not declare component(s) used by the selected content: ` +
      `${names.join(', ')}${scriptNote(names, declared)} — ${uses.join('; ')} ` +
      `(declared: ${Object.keys(declared).sort().join(', ') || 'none'}). Promote code that declares them first ` +
      '(`code release`); it can be tried in a branch preview before that. Live is unchanged.',
  );
}
