// Input and output of `authors.view` and `authors.viewMedia`: an author's view of ONE source document,
// compiled now with the site's live code and never stored (docs/plan or the guide: «Author view»).
import { z } from 'zod';
import { posix } from 'node:path';
import { isCodeExtension } from '@foliwake/release-formats/code-files';

export const editorFileInput = z.strictObject({
  site: z.string().min(1),
  /** A file relative to editor/, never a URL or an absolute path. */
  path: z.string().min(1).max(1024)
    .regex(/^[A-Za-z0-9_-][A-Za-z0-9._/-]*$/)
    .refine((value) => !value.includes('..') && value.split('/').every((part) => part && !part.startsWith('.')),
      'must name a file inside editor/')
    .refine((value) => isCodeExtension(posix.extname(value)), 'must have a code file extension'),
});

export const editorFileSchema = z.object({
  release: z.string(),
  path: z.string(),
  mediaType: z.string(),
  /** The original file bytes, base64. */
  bytes: z.string(),
});

/** A source's native ID of a document (a Google Docs document: its Drive file ID). */
const documentId = z.string().regex(/^[A-Za-z0-9_-]{10,200}$/, 'is not a document ID');

export const viewInput = z.strictObject({
  site: z.string().min(1),
  document: documentId,
  /** The tab of a document with several tabs (the provider's tab ID). */
  tab: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/).optional(),
  /** Read the document again even when a rendering of its current revision is kept. */
  fresh: z.boolean().optional(),
});

/** Where a problem of the page is, for people: the source line of the generated Markdown and the document element. */
const viewDiagnostic = z.object({
  code: z.string(),
  severity: z.enum(['error', 'warning']),
  message: z.string(),
  fix: z.string().nullable(),
  /** The line of the generated Markdown (null: the whole document). */
  line: z.number().nullable(),
  /** The element of the document as the source names it (`heading h.x`, `inline object …`); null: unknown. */
  where: z.string().nullable(),
});

export const viewSchema = z.object({
  site: z.string(),
  document: z.string(),
  source: z.string(),
  /** The whole HTML document, ready to serve on the preview host (written by the engine). */
  html: z.string(),
  /** The document's revision as the source names it (Drive: `version:N`). */
  revision: z.string(),
  /** The code release the page was compiled with: the site's live code. */
  code: z.string(),
  page: z.object({
    id: z.string(),
    /** null: the page has no usable path (its errors say why). */
    path: z.string().nullable(),
    /** The page is not synced yet: its ID is the one the first sync would give it. */
    provisional: z.boolean(),
    title: z.string().nullable(),
  }),
  /** Whether the page could be compiled (false: the HTML shows the problems and the Markdown). */
  rendered: z.boolean(),
  diagnostics: z.array(viewDiagnostic),
  /** The images of the page, served by `authors.viewMedia` while the view is fresh. */
  media: z.array(z.object({ handle: z.string(), name: z.string() })),
  /** True when the document was unchanged and the kept rendering answered. */
  cached: z.boolean(),
  timings: z.object({ totalMs: z.number(), readMs: z.number(), compileMs: z.number() }),
});

export type ViewAnswer = z.output<typeof viewSchema>;
export type ViewDiagnostic = z.output<typeof viewDiagnostic>;

export const viewMediaInput = z.strictObject({
  site: z.string().min(1),
  document: documentId,
  handle: z.string().min(1).max(200),
});

export const viewMediaSchema = z.object({
  mediaType: z.string(),
  /** The image bytes, base64. */
  bytes: z.string(),
});
