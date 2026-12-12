// The output checks of a converted page: the first conversion error fails the page, the Markdown must fit the
// page size limit, and no credential value or temporary Google access URL may appear in the Markdown, its
// ranges, warnings or media names. Also the page's warning diagnostics (at most MAX_WARNINGS and a summary).
import type { OperationContext, Origin, SourceDiagnostic } from 'foliwake/plugin-api';

import type { ConvertOutput, Issue } from './convert.js';
import { accessUris, uriPath } from './doc-tabs.js';
import type { AcquiredImage } from './page-images.js';
import type { SessionState } from './session-state.js';
import { SourceFailure } from './source-failure.js';
import { containsTemporaryAccessUrl, redactTemporaryUrls } from './urls.js';

/** What the output checks look at: the document, its conversion, the page title and acquired images. */
export interface PageOutput {
  documentId: string;
  doc: Record<string, any>;
  converted: ConvertOutput;
  title: string;
  acquired: AcquiredImage[];
}

/** Markdown with backslash escapes removed: a secret must not hide behind escaping. */
const unescaped = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/g, '$1');

/** Throws the first conversion error, with the number of further problems. */
function throwFirstError(errors: Issue[]): void {
  const [firstError] = errors;
  if (!firstError) return;
  const more = errors.length - 1;
  const message = `${firstError.message}${more > 0 ? ` (and ${more} more problem(s) in this document)` : ''}`;
  throw new SourceFailure(firstError.code, message, { fix: firstError.fix, origin: firstError.origin });
}

/** Throws when a temporary access URL (or the path of an image contentUri) is in the exposed text. */
function checkTemporaryUrls(output: PageOutput, warnings0: Issue[]): void {
  const { converted, acquired, doc, documentId } = output;
  const media = acquired.map((a) => [a.name, a.handle]);
  const listed = JSON.stringify({ ranges: converted.ranges, warnings: warnings0, media });
  const exposed = [converted.markdown, unescaped(converted.markdown), listed].join('\n');
  const showsContentUri = () => accessUris(doc).some((uri) => exposed.includes(uri) || exposed.includes(uriPath(uri)));
  if (containsTemporaryAccessUrl(exposed) || showsContentUri()) {
    const message =
      `document ${documentId} contains a temporary Google access URL ` +
      '(for example an image download link) in its text';
    throw new SourceFailure('SOURCE_INVALID_OUTPUT', message, {
      fix: 'Remove the URL from the document text; insert images as images.',
    });
  }
}

/** The checked page bytes and its warnings with redacted messages; throws SourceFailure for a rejected page. */
export function checkPageOutput(state: SessionState, op: OperationContext, output: PageOutput) {
  const { converted, documentId, title } = output;
  throwFirstError(converted.errors);
  const markdown = new TextEncoder().encode(converted.markdown);
  if (markdown.byteLength > op.limits.maxPageBytes) {
    const message = `the converted page has ${markdown.byteLength} bytes (limit ${op.limits.maxPageBytes})`;
    throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', message, { fix: 'Split the document into several pages (tabs).' });
  }
  if (state.leaks(converted.markdown) || state.leaks(unescaped(converted.markdown)) || state.leaks(title)) {
    throw new SourceFailure(
      'SOURCE_INVALID_OUTPUT',
      `document ${documentId} contains a credential value of this source`,
      {
        fix: 'Remove the secret from the document and rotate the credential.',
      },
    );
  }
  const warnings0 = converted.warnings.map((w) => ({ ...w, message: redactTemporaryUrls(w.message) }));
  checkTemporaryUrls(output, warnings0);
  return { markdown, warnings0 };
}

/** The page's warning diagnostics: the first `max` warnings, and a count of the omitted ones. */
export function pageWarnings(
  state: SessionState,
  nativeId: string,
  docOrigin: Origin,
  warnings0: Issue[],
  total: number,
  max: number,
): SourceDiagnostic[] {
  const warnings = warnings0.slice(0, max).map((w) =>
    state.diagnostic({
      code: w.code,
      severity: 'warning',
      operation: 'readPage',
      nativeId,
      origin: w.origin,
      message: w.message,
      fix: w.fix,
    }),
  );
  if (total > max) {
    warnings.push(
      state.diagnostic({
        code: 'SOURCE_UNSUPPORTED',
        severity: 'warning',
        operation: 'readPage',
        nativeId,
        origin: docOrigin,
        message: `${total - max} more warning(s) omitted`,
      }),
    );
  }
  return warnings;
}
