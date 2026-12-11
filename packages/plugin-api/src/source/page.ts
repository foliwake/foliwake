// Reading pages and media during a scan (contract §5–§6): the requests the engine sends and the
// results a plugin returns. A ready page is Foliwake Markdown with its front-matter `id`, a map of
// where its lines come from, and the media it references by handle.
import type { SourceDiagnostic } from './diagnostics.js';
import type { LocationMap, Origin } from './locations.js';
import type { ReadPageSite } from './site.js';

export interface ReadPageRequest extends ReadPageSite {
  scanId: string;
  nativeId: string;
  /** Engine-assigned. */
  pageId: string;
  /** The revision the item was listed with (null: none). */
  expectedRevision: string | null;
}

export type PageResult = ReadyPage | MissingPage | FailedPage;

/** A page read successfully. */
export interface ReadyPage {
  kind: 'ready';
  nativeId: string;
  pageId: string;
  /** null = the provider has no revision for it. */
  revision: string | null;
  normalizationVersion: string;
  fetchedAt: string;
  /** Source-relative posix path chosen by the plugin, e.g. "help/intro.md". */
  document: string;
  /** Foliwake Markdown; front-matter `id` === pageId. */
  markdown: Uint8Array;
  locations: LocationMap;
  media: MediaReference[];
  /** Warnings only; an error is a `kind: 'error'` result. */
  diagnostics: SourceDiagnostic[];
  /**
   * Optional: facts about the upstream values this page was generated
   * from, as the plugin read them (e.g. hashes of raw field values). The
   * engine stores them with the snapshot item, unread, so an integration
   * can bind an external freshness proof to what the sync actually
   * consumed. Not part of the page input digest (it is part of the
   * snapshot identity). At most 32 keys (`[a-z][a-z0-9_]*`, ≤ 64 chars);
   * values are strings (≤ 8192 chars, no control characters) or null. Never
   * a secret.
   */
  observed?: ObservedValues;
}

/** The item no longer exists upstream. */
export interface MissingPage {
  kind: 'missing';
  nativeId: string;
  diagnostic: SourceDiagnostic;
}

/** The item could not be read. */
export interface FailedPage {
  kind: 'error';
  nativeId: string;
  diagnostic: SourceDiagnostic;
  retryable: boolean;
  retryAfterMs: number | null;
}

/** See PageResult `observed`. */
export type ObservedValues = Record<string, string | null>;

/** `name`: document-relative path as written in the Markdown. */
export interface MediaReference {
  name: string;
  handle: string;
  origin: Origin | null;
  /**
   * Optional content fingerprint of the bytes readMedia returns for this reference (contract §6):
   * equal value, equal bytes.
   */
  fingerprint?: string | null;
}

export interface ReadMediaRequest {
  scanId: string;
  nativeId: string;
  handle: string;
}

export type MediaResult =
  | { kind: 'ready'; bytes: Uint8Array; mediaType: string; revision: string | null }
  | { kind: 'error'; diagnostic: SourceDiagnostic; retryable: boolean; retryAfterMs: number | null };
