// One image setting for every page of a preview. A preview is made of pages prepared now, pages kept from the preview
// before it and copies of live, and each group was compiled by the code of its own release. A page does not show under
// which `pageImage` it was compiled (compilation-policy.ts), so the groups are compared by those codes; the dialect is
// compared page by page (preview-compose.ts refuseKeptDialects).
//
// The release the preview becomes says its code too, so the next preview can ask the same of it. A migration preview
// needs no check: one code compiles all of its pages, also those prepared again while that code waits.
import { named } from './binding-checks.js';
import { compiledBy, describePageImage } from './compilation-policy.js';
import type { PublishIntent } from './db.js';
import type { LiveState } from './live-state.js';
import { type PreviewComposition, reconcile } from './preview-compose.js';
import type { SiteReleaseRecord } from './records.js';
import type { PublisherSteps } from './step-types.js';

type Setting = Awaited<ReturnType<PublisherSteps['policyOf']>>['pageImage'];

/** Pages of a preview that were compiled together, and under which setting; undefined: nothing shows it. */
interface Group {
  pages: readonly string[];
  setting: Setting | undefined;
}

function refuseGroup({ pages, setting }: Group, wanted: Setting): void {
  if (pages.length === 0 || setting === wanted) return;
  const built = setting === undefined ? 'code that nothing shows' : `code with ${describePageImage(setting)}`;
  throw reconcile(
    `Page(s) ${named([...pages].sort())} were built by ${built} in site.yaml, and this preview is for code with ` +
      `${describePageImage(wanted)}, so it cannot hold them. Run a full preview; a page with errors must be fixed ` +
      'first. To turn the setting on or off for a live site, run `migration prepare` with that code.',
  );
}

export type PreviewPolicySteps = Pick<PublisherSteps, 'policyOf'>;

/** `base`: the preview that `composition.kept` was kept from; null without one. */
export function previewPolicies({ policyOf }: PreviewPolicySteps) {
  return async function refuseMixedPolicies(
    intent: PublishIntent,
    live: LiveState,
    composition: PreviewComposition,
    base: SiteReleaseRecord | null,
  ): Promise<void> {
    const liveCode = live.sr.code_release;
    const settingOf = async (code: typeof liveCode) => (await policyOf(code)).pageImage;
    const wanted = await settingOf(intent.preview_code ?? liveCode);
    const prepared = (intent.snapshot ?? []).map((item) => item.page_id);
    refuseGroup({ pages: prepared, setting: intent.compilation_policy?.pageImage }, wanted);
    const copied = composition.fromLive.map((entry) => entry.page_id);
    refuseGroup({ pages: copied, setting: await settingOf(liveCode) }, wanted);
    const kept = composition.kept.map(({ entry }) => entry.page_id);
    if (base !== null) refuseGroup({ pages: kept, setting: await settingOf(compiledBy(base)) }, wanted);
  };
}
