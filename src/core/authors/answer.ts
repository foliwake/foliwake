// The answer of `authors.view` from what the source returned: a ready page compiled and shown in the live
// code's shell, or a page the source could not give (its problem shown instead). Every free text is scrubbed
// of the site's private values; positions are the generated Markdown's lines and the document's elements.
import type { Diagnostic } from '../../content/diagnostics.js';
import type { LocationMap, Origin, SourceDiagnostic } from '../../sources/plugin-api.js';
import type { ItemResult } from '../../sources/plugin-api.js';
import type { Scrub } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { type ViewImage, compileViewPage } from './compile.js';
import type { ViewCode } from './live-code.js';
import { provisionalPageId, type ViewTarget } from './locate.js';
import { problemView, renderedView } from './page-html.js';
import { viewImagePath } from './paths.js';
import type { ViewAnswer, ViewDiagnostic } from './schemas.js';

type Ready = Extract<ItemResult, { kind: 'ready' }>;
type Failed = Extract<ItemResult, { kind: 'error' }>;

export interface AnswerContext {
  site: string;
  document: string;
  target: ViewTarget;
  code: ViewCode;
  scrub: Scrub;
}

/** How people find an element of the source (`heading h.x`, `inline object kix.1 (tab t.0)`). */
function whereOf(origin: Origin | null | undefined): string | null {
  if (!origin) return null;
  if (origin.kind === 'file') return `${origin.file}:${origin.line}`;
  return origin.tab ? `${origin.element} (tab ${origin.tab})` : origin.element;
}

/** The origin of a line of the generated Markdown, by the source's location map. */
function originOfLine(locations: LocationMap, line: number): Origin | null {
  if (locations.kind === 'identity') return { kind: 'file', file: locations.file, line, column: 1 };
  return locations.ranges.find((range) => range.fromLine <= line && line <= range.toLine)?.origin ?? null;
}

function fromSource(d: SourceDiagnostic, scrub: Scrub): ViewDiagnostic {
  const fix = d.fix === null ? null : messageScrub(scrub)(d.fix);
  const message = messageScrub(scrub)(d.message);
  return { code: d.code, severity: d.severity, message, fix, line: null, where: whereOf(d.origin) };
}

function fromPage(d: Diagnostic, locations: LocationMap, scrub: Scrub): ViewDiagnostic {
  const fix = d.fix ? messageScrub(scrub)(d.fix) : null;
  const message = messageScrub(scrub)(d.message);
  const where = whereOf(originOfLine(locations, d.line));
  return { code: d.code, severity: d.severity, message, fix, line: d.line, where };
}

/** The images of a ready page with their sizes, for the compilation. */
function imagesOf(result: Ready): ViewImage[] {
  const sizes = new Map((result.mediaSizes ?? []).map((size) => [size.handle, { width: size.width, height: size.height }]));
  return result.media.map((m) => ({ name: m.name, handle: m.handle, size: sizes.get(m.handle) ?? null }));
}

const timingsOf = (started: number, readMs: number, compileMs: number) => ({ totalMs: Date.now() - started, readMs, compileMs });

/** The view of a page the source read. */
export async function readyAnswer(context: AnswerContext, result: Ready, started: number, readMs: number): Promise<ViewAnswer> {
  const { site, document, target, code, scrub } = context;
  const pageId = target.provisional ? provisionalPageId(target.source.id, document, result.document) : target.pageId;
  const markdown = new TextDecoder().decode(result.markdown);
  const images = imagesOf(result);
  const compiling = Date.now();
  const page = await compileViewPage({
    source: target.source,
    document: result.document,
    markdown,
    pageId,
    locations: result.locations,
    images,
    code,
    imageUrl: (handle) => viewImagePath(document, handle),
  });
  const compileMs = Date.now() - compiling;
  const diagnostics = [...result.diagnostics.map((d) => fromSource(d, scrub)), ...page.diagnostics.map((d) => fromPage(d, result.locations, scrub))];
  const facts = { site, document, pageId, title: page.title, revision: result.revision ?? 'unknown', code: code.id, provisional: target.provisional, diagnostics };
  const body = page.body;
  const html = body === null ? problemView(markdown, facts) : renderedView({ ...page, body }, code, facts);
  return {
    site,
    document,
    source: target.source.id,
    html,
    revision: facts.revision,
    code: code.id,
    page: { id: pageId, path: page.path, provisional: target.provisional, title: page.title },
    rendered: body !== null,
    diagnostics,
    media: images.map(({ handle, name }) => ({ handle, name })),
    cached: false,
    timings: timingsOf(started, readMs, compileMs),
  };
}

/** The view of a page the source could not give: its problem, nothing compiled. */
export function failedAnswer(context: AnswerContext, result: Failed, started: number, readMs: number): ViewAnswer {
  const { site, document, target, code, scrub } = context;
  const diagnostics = [fromSource(result.diagnostic, scrub)];
  const facts = { site, document, pageId: target.pageId, title: null, revision: 'unknown', code: code.id, provisional: target.provisional, diagnostics };
  return {
    site,
    document,
    source: target.source.id,
    html: problemView(null, facts),
    revision: 'unknown',
    code: code.id,
    page: { id: target.pageId, path: null, provisional: target.provisional, title: null },
    rendered: false,
    diagnostics,
    media: [],
    cached: false,
    timings: timingsOf(started, readMs, 0),
  };
}
