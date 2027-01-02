// Publisher error codes (operation outcomes, not programmer errors).
//
//   PUBLISH_NOT_INITIALIZED       no refs/live.json; run init first
//   PUBLISH_ALREADY_INITIALIZED   init refused: a live reference exists
//   PUBLISH_BAD_REQUEST           malformed request (no pages, unknown rollback id format)
//   PUBLISH_PAGE_NOT_FOUND        a selected page_id has no source in the pinned snapshot
//   PUBLISH_CONTENT_INVALID       a selected page has error diagnostics
//   PUBLISH_CONTENT_MISSING       the content folder, or a part of it, is gone or cannot be read when pinned
//   PUBLISH_PATH_TAKEN            a selected page's path is owned by a different live page_id
//   PUBLISH_NOT_LIVE              unpublish of a page that is not live
//   PUBLISH_CONFLICT              a selected page changed since the request (contract §6.4), or
//                                 live code changed to a third code release (§6.3 code/code)
//   PUBLISH_SUPERSEDED            a rollback lies between base and live, a rollback's base is stale (§6.8), or live is not the release the request expected (`expectLive`)
//   PUBLISH_ROLLBACK_TARGET_UNKNOWN  rollback target (site release, or code ID for rollbackCode)
//                                 is not on the committed chain
//   PUBLISH_REBASE_LIMIT          more than 3 rebase attempts (§6.3)
//   PUBLISH_CHAIN_BROKEN          the committed chain does not reach the intent's base
//   INCOMPATIBLE_HTML_CONTRACT    content and code html_contract differ, or (code promotion /
//                                 rollback) live content uses a component the code does not declare
//   CODE_RELEASE_INVALID          code release validation failed (contract §3.2), or a stored
//                                 prepared artifact does not match its record (promotion)
//   CODE_SETTINGS_UNSUPPORTED     a required listener could not confirm the settings reader level for live or preview
//   CODE_RELEASE_NOT_PREPARED     promote/rollback target has no code-releases/<cd>.json in the store
//   CODE_SOURCE_NOT_GIT           the site root is not a Git work tree, or `git` is missing
//   CODE_REVISION_NOT_FOUND       the requested revision names no commit (or the repo has no commits)
//   CODE_INPUTS_DIRTY             staged/unstaged/untracked changes under components/ scripts/ styles/
//   CODE_PROVENANCE_AMBIGUOUS     several SHAs prepared the same code ID and none was given
//   CODE_PROVENANCE_UNKNOWN       no SQLite or store provenance for (code ID, SHA)
//   PUBLISH_STORE_FAILED          store failure before the CAS (nothing public changed)
//   PUBLISH_INTERRUPTED           recovery found an intent that stopped before its CAS
//   RECOVERY_NOT_CONFIRMED        recover: a write of live is open that the caller did not name; nothing changed
//   PUBLISH_COMMIT_UNKNOWN        CAS outcome could not be resolved yet; run recover()
//   PUBLISH_PREVIEW_CHANGED       expected version: the reviewed preview, a source snapshot it
//                                 was built from, or a selected page changed since the review
//   PUBLISH_NOT_PREVIEWED         expected version: a selected page is not in the reviewed preview
//   PUBLISH_PREVIEW_UNVERIFIED    expected version: the source snapshots of the reviewed preview
//                                 are not recorded in this state database (prepare the preview again)
//   PUBLISH_CODE_CHANGED          content + code pair: live code is not the code the
//                                 reviewed preview was rendered with (review the preview again), or it
//                                 changed to code with other settings for pages while they were prepared
//   PUBLISH_PRECOMMIT_REJECTED    the caller's precommit check (run after preparation, right before
//                                 the CAS) threw or did not answer in time; nothing was published
//   PUBLISH_PREVIEW_RECONCILE     preview-preserve: a selected-page preview update cannot keep the
//                                 current preview's other entries safely (live changed under an
//                                 unpublished preview edit, a kept entry's path is taken, or the
//                                 current preview cannot be read as a base); the preview is unchanged
//   PUBLISH_NOT_IN_PREVIEW        unpreview of a path the current preview has no page at (or no preview)
//   PUBLISH_PREVIEW_IS_LIVE       unpreview of a page whose preview entry is its live version (unpublish it)
//   PUBLISH_PREVIEW_OBJECT_MISSING  preview-preserve: a body or media object of a kept preview entry
//                                 is missing from the store or holds other bytes; the preview is unchanged
//   PUBLISH_INDEX_LIMIT           query index (query-index.md §2): a built index exceeds a limit (rows,
//                                 value length, object or release size); nothing is truncated
//   PUBLISH_SITEMAP_LIMIT         the sitemap of site.yaml has too many parts, an address or a file that is too large;
//                                 nothing is truncated
//   PUBLISH_DATA_LIMIT            a data file exceeds its kind's limit on the site, or the data files of the
//                                 composed release exceed the site's `files.maxReleaseBytes`;
//                                 nothing further is written and nothing is committed
//   PUBLISH_INDEX_INVALID         query index: an index object a full rollback reuses is missing or does
//                                 not match its digest, or a code release's query.yaml, or the access.yaml its sitemap
//                                 depends on, cannot be read
//   PUBLISH_SOURCE_RETIRED        the release would bring back a page of a source that was removed from the site for
//                                 good after this work read its content (retired-pages.ts); no reference moves
//   OPERATION_DETAILS_REMOVED     the lists of an old operation are gone (intent-facts.ts): it cannot be recovered or
//                                 changed any more; nothing was written
//   AUTHORING_DEFAULT_CHANGED     code promotion / rollback: the code's default dialect (site.yaml)
//                                 differs from live code's on a site with live pages, which needs a
//                                 whole-site rebuild; live is unchanged
//   PAGE_IMAGE_SETTING_CHANGED    the same for `pageImage` in site.yaml
//   ACCESS_NOT_CONFIGURED         pages with closed blocks, and code without `readers` in its site.yaml
//   ACCESS_RIGHT_UNKNOWN          pages whose closed blocks name another right than the code
//   ACCESS_UNSUPPORTED            a page with closed blocks is the header or footer of other pages
//   RELEASE_RECORD_TOO_LARGE      the size gate (size-gate.ts): a record of the target is over the budget that a
//                                 Worker reads whole; refused before commit_pending, no reference moves
//   PUBLISH_BINDING_UNAVAILABLE   a page to go live shows entities whose bound version or uses record the store no
//                                 longer has (structured-content.md §6.7), or a picture of the media catalog whose
//                                 version cannot be read (media-catalog.md §7.4); preview it again.
//                                 A full rollback: the record of what a page shows is gone
//   PUBLISH_LOOKUP_REFUSED        the lookup of a collection that the request names, or that a migration needs, cannot
//                                 be built: the message says why (releases-delivery.md §3.10)
//   PUBLISH_LOOKUP_DAMAGED        a stored object that the lookups of the release need is missing or damaged
//   LOOKUP_TARGET_TAKEN           the address of a lookup holds the versions of another collection's lookup
//   LOOKUP_TARGET_CHANGED         a lookup that was live has another address in the new code
//   LOOKUP_VERSION_WITHDRAWN      the version to publish was withdrawn
//   PUBLISH_COLLECTION_RULES_CHANGED  a publication rebased onto live code with other rules than its pages are
//                                 bound under; a migration commit whose reviewed entries are bound to versions that
//                                 cannot answer under its code's rules (structured-content.md §6.7, §6.8)
//   TEMPLATE_*                    the resulting page set breaks the page template rules of the code it
//                                 would go live with (the first of the page problems in `diagnostics`)
import type { TemplateCode } from '@foliwake/release-formats/templates';
import type { Diagnostic } from '../content/diagnostics.js';

/** The codes above; `CODE_*` also covers repository-binding errors passed through from the site context. */
export type PublishErrorCode =
  | 'AUTHORING_DEFAULT_CHANGED'
  | 'PAGE_IMAGE_SETTING_CHANGED'
  | 'ACCESS_NOT_CONFIGURED'
  | 'ACCESS_RIGHT_UNKNOWN'
  | 'ACCESS_UNSUPPORTED'
  | 'PUBLISH_NOT_INITIALIZED'
  | 'PUBLISH_ALREADY_INITIALIZED'
  | 'PUBLISH_BAD_REQUEST'
  | 'PUBLISH_PAGE_NOT_FOUND'
  | 'PUBLISH_CONTENT_INVALID'
  | 'PUBLISH_CONTENT_MISSING'
  | 'PUBLISH_PATH_TAKEN'
  | 'PUBLISH_NOT_LIVE'
  | 'PUBLISH_CONFLICT'
  | 'PUBLISH_SUPERSEDED'
  | 'PUBLISH_LOOKUP_REFUSED'
  | 'PUBLISH_LOOKUP_DAMAGED'
  | 'LOOKUP_TARGET_TAKEN'
  | 'LOOKUP_TARGET_CHANGED'
  | 'LOOKUP_VERSION_WITHDRAWN'
  | 'PUBLISH_ROLLBACK_TARGET_UNKNOWN'
  | 'PUBLISH_REBASE_LIMIT'
  | 'PUBLISH_CHAIN_BROKEN'
  | 'PUBLISH_DATA_LIMIT'
  | 'PUBLISH_BINDING_UNAVAILABLE'
  | 'PUBLISH_COLLECTION_RULES_CHANGED'
  | 'INCOMPATIBLE_HTML_CONTRACT'
  | 'PUBLISH_STORE_FAILED'
  | 'PUBLISH_INTERRUPTED'
  | 'PUBLISH_COMMIT_UNKNOWN'
  | 'PUBLISH_INTERNAL'
  | 'PUBLISH_PREVIEW_CHANGED'
  | 'PUBLISH_NOT_PREVIEWED'
  | 'PUBLISH_PREVIEW_UNVERIFIED'
  | 'PUBLISH_CODE_CHANGED'
  | 'PUBLISH_PRECOMMIT_REJECTED'
  | 'PUBLISH_PREVIEW_RECONCILE'
  | 'PUBLISH_PREVIEW_OBJECT_MISSING'
  | 'PUBLISH_NOT_IN_PREVIEW'
  | 'PUBLISH_PREVIEW_IS_LIVE'
  | 'PUBLISH_INDEX_LIMIT'
  | 'PUBLISH_INDEX_INVALID'
  | 'PUBLISH_SITEMAP_LIMIT'
  | 'PUBLISH_REDIRECTS_INVALID'
  | 'PUBLISH_REDIRECTS_UNSUPPORTED'
  | 'PUBLISH_SOURCE_RETIRED'
  | 'OPERATION_DETAILS_REMOVED'
  | 'RECOVERY_NOT_CONFIRMED'
  | 'RELEASE_RECORD_TOO_LARGE'
  | 'COLLECTION_DOCUMENTS_OFF'
  | 'COLLECTION_DOCUMENTS_MISSING'
  | 'COLLECTION_DOCUMENTS_LEFT'
  | TemplateCode
  | `CODE_${string}`;

export class PublishError extends Error {
  // `declare`: assigned in the constructor, no class-field emit (own-property order unchanged).
  declare readonly code: PublishErrorCode;
  declare readonly diagnostics: Diagnostic[] | null;

  constructor(
    code: PublishErrorCode,
    message: string | undefined,
    { diagnostics, cause }: { diagnostics?: Diagnostic[] | undefined; cause?: unknown } = {},
  ) {
    super(message, { cause });
    this.name = 'PublishError';
    this.code = code;
    this.diagnostics = diagnostics ?? null;
  }
}

// `cause?.message ?? cause` for any thrown value.
function describeCause(cause: unknown): unknown {
  const message =
    (typeof cause === 'object' || typeof cause === 'function') && cause !== null && 'message' in cause
      ? cause.message
      : undefined;
  return message ?? cause;
}

// Wraps errors thrown by test hooks so they propagate as a simulated crash
// without the publisher recording any state transition for them.
export class HookCrash extends Error {
  declare readonly hook: string;

  constructor(hook: string, cause: unknown) {
    super(`hook ${hook} threw: ${describeCause(cause)}`, { cause });
    this.name = 'HookCrash';
    this.hook = hook;
  }
}
