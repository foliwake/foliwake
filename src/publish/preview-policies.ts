// One image setting for every page of a preview. A preview is made of pages prepared now, pages kept from the preview
// before it and copies of live, and each group was compiled by the code of its own release. A page does not show under
// which `pageImage` it was compiled (compilation-policy.ts), so the groups are compared by those codes; the dialect is
// compared page by page (preview-compose.ts refuseKeptDialects).
//
// The release the preview becomes says its code too, so the next preview can ask the same of it. A migration preview
// needs no check: one code compiles all of its pages, also those prepared again while that code waits.
import { named } from './binding-checks.js';
import { type CompilationPolicy, compiledBy, describePageImage } from './compilation-policy.js';
import type { PublishIntent } from './db.js';
import type { LiveState } from './live-state.js';
import { operationPolicy } from './operation-policy.js';
import { type PreviewComposition, reconcile } from './preview-compose.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, SiteReleaseRecord } from './records.js';
import type { PublisherSteps } from './step-types.js';

type BaseRelease = SiteReleaseRecord | null;
type Setting = CompilationPolicy['pageImage'];

/** Pages of a preview that one code release compiled; `setting`: that of the code. */
interface Group {
  pages: readonly string[];
  code: CodeReleaseId | undefined;
  setting: () => Promise<Setting>;
}

function refuseGroup(pages: readonly string[], setting: Setting, wanted: Setting): void {
  if (setting === wanted) return;
  throw reconcile(
    `Page(s) ${named([...pages].sort())} were built by code with ${describePageImage(setting)} in site.yaml, and ` +
      `this preview is for code with ${describePageImage(wanted)}, so it cannot hold them. Run a full preview; a ` +
      'page with errors must be fixed first. To turn the setting on or off for a live site, run `migration prepare` ' +
      'with that code.',
  );
}

export type PreviewPolicySteps = Pick<PublisherSteps, 'policyOf'>;

/** `base`: the preview that `composition.kept` was kept from; null without one. */
export function previewPolicies(core: Pick<PublisherCore, 'readRecord'>, steps: PreviewPolicySteps) {
  const { policyOf } = steps;
  const policyOfOperation = operationPolicy(core, steps);
  const settingOf = async (code: CodeReleaseId) => (await policyOf(code)).pageImage;
  const compiledWith = (code: CodeReleaseId) => ({ code, setting: () => settingOf(code) });

  function groupsOf(intent: PublishIntent, live: LiveState, composition: PreviewComposition, base: BaseRelease) {
    const prepared: Group = {
      pages: (intent.snapshot ?? []).map((item) => item.page_id),
      code: intent.compilation_code_release,
      setting: async () => (await policyOfOperation(intent)).pageImage,
    };
    const copied = composition.fromLive.map((entry) => entry.page_id);
    const kept = composition.kept.map(({ entry }) => entry.page_id);
    const groups: Group[] = [prepared, { pages: copied, ...compiledWith(live.sr.code_release) }];
    return base === null ? groups : [...groups, { pages: kept, ...compiledWith(compiledBy(base)) }];
  }

  // Nothing is looked up for a group without pages, or of the very code this preview is for.
  return async function refuseMixedPolicies(
    intent: PublishIntent,
    live: LiveState,
    composition: PreviewComposition,
    base: BaseRelease,
  ): Promise<void> {
    const wanted = intent.preview_code ?? live.sr.code_release;
    for (const { pages, code, setting } of groupsOf(intent, live, composition, base)) {
      if (pages.length === 0 || code === wanted) continue;
      refuseGroup(pages, await setting(), await settingOf(wanted));
    }
  };
}
