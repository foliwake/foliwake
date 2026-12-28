// What a publication of a preview does about code, as the facts of its site release and live's code decide it. The
// command line makes the same choice from `sites.status` (`foliwake publish`); the engine enforces it in
// expected-version.ts and pending-code.ts.
import { isPendingCode } from './pending-code.js';
import type { CodeReleaseId, SiteReleaseRecord } from './records.js';

/**
 * - `pages-only`: the preview brings no code; live keeps its own.
 * - `pages-and-code`: the preview was prepared for code that is not live. Pages go live only together with that code,
 *   as one release for which every live page is built again on it.
 * - `code-waits`: the preview was built on code that waits for its release. Its pages may go live before it, built
 *   again on live's code.
 */
export type PublicationCode = 'pages-only' | 'pages-and-code' | 'code-waits';

export interface PublicationCodeFacts {
  code: PublicationCode;
  /** The code that is not live yet; null with `pages-only`. */
  newCode: CodeReleaseId | null;
}

type PreviewCode = Pick<SiteReleaseRecord, 'preview_update' | 'code_release' | 'prepared_for_code'>;

const PAGES_ONLY: PublicationCodeFacts = { code: 'pages-only', newCode: null };

export function publicationCode(preview: PreviewCode, liveCode: CodeReleaseId): PublicationCodeFacts {
  if (isPendingCode(preview, liveCode)) return { code: 'code-waits', newCode: preview.code_release };
  const named = preview.prepared_for_code;
  if (preview.preview_update === 'migration' || named === undefined || named === liveCode) return PAGES_ONLY;
  return { code: 'pages-and-code', newCode: named };
}
