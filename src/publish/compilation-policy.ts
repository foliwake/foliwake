// The settings of site.yaml that decide how every page of a site is compiled: the default dialect and the choice of a
// page image. Pages compiled under different ones never go live together, so changing one on a site with live pages is
// a whole-site rebuild.
//
// An entry records its dialect (dialects.ts). It does not record the image setting: that would change every entry, and
// a missing image proves nothing. What a release was compiled with is therefore read from the code that compiled it.
// Code releases never change, and one from before the setting has it off.
import type { ReadersSetting } from '@foliwake/release-formats/readers-setting';
import type { PageImageSetting } from '@foliwake/release-formats/site-config';

import { PublishError, type PublishErrorCode } from './errors.js';
import type { CodeReleaseId, SiteReleaseRecord } from './records.js';

export interface CompilationPolicy {
  /** The default dialect; null: none. */
  authoring: string | null;
  /** Whether a page that names no image gets one of its body; null: it does not. */
  pageImage: PageImageSetting | null;
  /**
   * The right of closed blocks; absent: the code has none, so policies of sites without it stay as they were. Code may
   * add it over live pages: an entry names its own right, which is compared with the code (reader-rules.ts).
   */
  readers?: ReadersSetting | undefined;
}

/** Only the policy of what has more settings, such as a code artifact. */
export const policyOnly = ({ authoring, pageImage, readers }: CompilationPolicy): CompilationPolicy => ({
  authoring,
  pageImage,
  ...(readers ? { readers } : {}),
});

const describeDialect = (value: string | null): string =>
  value === null ? 'no default dialect' : `the default dialect ${value}`;

/** How a message names a value of `pageImage`. */
export const describePageImage = (value: PageImageSetting | null): string =>
  value === null ? 'no `pageImage`' : `\`pageImage: ${value}\``;

interface PolicyChange {
  code: PublishErrorCode;
  /** The setting on both sides, in words. */
  from: string;
  to: string;
}

/** The first setting in which two policies differ; null when they agree. */
function policyChange(from: CompilationPolicy, to: CompilationPolicy): PolicyChange | null {
  if (from.authoring !== to.authoring) {
    const [was, is] = [describeDialect(from.authoring), describeDialect(to.authoring)];
    return { code: 'AUTHORING_DEFAULT_CHANGED', from: was, to: is };
  }
  if (from.pageImage !== to.pageImage) {
    const [was, is] = [describePageImage(from.pageImage), describePageImage(to.pageImage)];
    return { code: 'PAGE_IMAGE_SETTING_CHANGED', from: was, to: is };
  }
  return null;
}

/** Refuses code that would go live with pages compiled under the policy of live code, when that is another one. */
export function refusePolicyChange(live: CompilationPolicy, code: CompilationPolicy & { id: CodeReleaseId }): void {
  const change = policyChange(live, code);
  if (change === null) return;
  throw new PublishError(
    change.code,
    `The site.yaml of code release ${code.id} has ${change.to}, but live code has ${change.from}. On a site with ` +
      `live pages that needs a whole-site rebuild: run \`migration prepare ${code.id}\`, review its preview, then ` +
      'run the `migration commit` command it prints. Live is unchanged.',
  );
}

/**
 * Why pages cannot go live with code that became live while they were prepared: its policy is not the one they were
 * compiled under (`prepared`). Null: they can.
 */
export function preparedPolicyRefusal(
  prepared: CompilationPolicy,
  live: CompilationPolicy & { id: CodeReleaseId },
): PublishError | null {
  const change = policyChange(prepared, live);
  if (change === null) return null;
  return new PublishError(
    'PUBLISH_CODE_CHANGED',
    `Live code changed to ${live.id} while this publication was prepared, and the pages do not fit its site.yaml: it ` +
      `has ${change.to}, and these pages were built with ${change.from}. Publish them again. Live is unchanged.`,
  );
}

/** The code that compiled the pages of a preview release: the one of `preview --code`, else its own. */
export const compiledBy = (sr: Pick<SiteReleaseRecord, 'prepared_for_code' | 'code_release'>): CodeReleaseId =>
  sr.prepared_for_code ?? sr.code_release;
