// `google-drive-markdown` implementation: Foliwake Markdown files and their
// images from a Google Drive folder (and its subfolders), as authors keep them
// with Drive for desktop and a Markdown editor.

/*
 * SHARED CODE. Google authentication (service account / OAuth refresh token,
 * read-only scope check, runtime-secret registration), the approved-fetch
 * wrapper with Google's error and throttling mapping, and Drive v3 access
 * (folder check, files.list pages, bounded alt=media downloads) come from the
 * google-docs connector's exported modules (@foliwake/google-docs/auth, /http,
 * /secrets, /drive). This package adds only the Markdown side, which follows
 * git-markdown: native ID = front-matter `id` (or, with `identity: "file-id"`,
 * the Drive file ID: no `id` needed, a written one is replaced by the page ID
 * with a CONTENT_ID_IGNORED warning), document = the folder-relative
 * path (layout preserved, so `images/…` references resolve), identity
 * location map, image references read with the engine's own helpers.
 *
 * READ MODE observed-current: Drive has no folder-wide revision. One scan
 * lists the whole folder tree once, one query per level (tree.ts; md5Checksum,
 * sha256Checksum and size of every file) and reads every Markdown file once,
 * from the engine's item cache when the listing shows exactly the cached
 * content (cache.ts), else downloaded; readPage serves exactly those bytes,
 * and readMedia downloads an image once per scan. Every download is checked
 * against the md5Checksum (and sha256Checksum) it was listed with; a file
 * still being saved is read again after a pause (settle.ts). One that does
 * not settle is that page's retryable SOURCE_CHANGED error ("still being
 * saved"), never the whole scan's, and never newer bytes under an older
 * revision; the engine keeps such a page's previous version (deferred).
 * A Markdown file or image without an md5Checksum cannot be verified and is
 * refused (fail closed), never returned under an unverified revision.
 * The revision of an item is `md5:<md5Checksum>`, so an unchanged file keeps
 * its revision across syncs; the engine's own byte digests decide what
 * changed (`foliwake drafts --changed`). Each scan reads every Markdown file
 * (the front-matter id is the native ID, by default); every listed item and media
 * reference carries a content fingerprint (fingerprints.ts), so the engine's
 * incremental sync reads only changed pages and downloads only changed images.
 *
 * FLOW of a session (each step its own module; the shared state is the
 * Session object built by createSession, session.ts, and passed to every step):
 *   checkConnection  drive-api.ts rootFolder → one files.list page
 *   beginScan        discovery.ts: an items scope of documents by file ID (readers/doc-scope.ts), else
 *                    drive-api.ts rootFolder → tree.ts listTree →
 *                    read-markdown.ts readMarkdown per file (cache.ts, settle.ts,
 *                    incremental.ts) → pages by native ID + fingerprints.ts
 *   listItems        discovery.ts listedItems
 *   readPage         read-page.ts: the bytes discovery read, leaks.ts check, images
 *   readMedia        read-media.ts: settle.ts download, checked against the listing
 *   readItem         readers/doc-item.ts: ONE Google Docs document by file ID for an author's view (no
 *                    scan, no listing: its parent chain up to the root folder), images deferred
 *   openMedia        readers/doc-item.ts: an image of such a view, by its short-lived handle
 *   statItem         readers/doc-item.ts: one files.get, for an author's status of a page (authors.locate)
 * Every name, path and text shown goes through safe-text.ts; the failure and
 * warning texts are in errors.ts; shared policy constants in policy.ts; the descriptor in descriptor.ts.
 */
import type { SourcePlugin } from 'foliwake/plugin-api';

import { descriptor } from './descriptor.js';
import * as errors from './errors.js';
import { createSession } from './session.js';
import { SETTLE, type SettleTiming } from './settle.js';
import { readSettings, settingsProblems } from './settings.js';

export { SCOPES, descriptor } from './descriptor.js';
export { GOOGLE_DRIVE_MARKDOWN_ID, GOOGLE_DRIVE_MARKDOWN_NORMALIZATION } from './policy.js';
export type { Session } from './session.js';

/**
 * Builds the plugin (index.ts). `settle`: how a file still being saved is read again
 * (default SETTLE; tests shorten the pause).
 */
export function buildPlugin({ settle = SETTLE }: { settle?: SettleTiming } = {}): SourcePlugin {
  return {
    descriptor,
    validateConfig(settings) {
      const problems = settingsProblems(settings);
      return problems.length === 0 ? { ok: true } : { ok: false, diagnostics: problems };
    },
    async create(settings, ctx) {
      const problems = settingsProblems(settings);
      if (problems.length > 0) throw errors.settingsInvalid(problems.map((p) => p.field).join(', '));
      return createSession(readSettings(settings), ctx, settle);
    },
  };
}
