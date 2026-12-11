// The article page of one member: the node is read again (it must match the listed revision; the engine
// rejects a mismatch with SOURCE_CHANGED), its body is converted with its embedded media fetched now, and
// a second node read checks that nothing changed meanwhile. Every page problem names its Drupal origin.
import type { MediaReference, OperationContext, Origin, PageResult } from 'foliwake/plugin-api';

// The only door to the temporary HTML → Markdown conversion (see convert-temporary.ts).
import {
  destination,
  escapeInline,
  parseFragment,
  summaryOf,
  toMarkdown,
  type Converted,
  type HtmlNode,
  type Problem,
} from './convert-temporary.js';
import { fetchEmbeds, type ArticleEmbed } from './article-embeds.js';
import { composer, frontMatter } from './composer.js';
import { diag, pageError, pageMissing } from './diagnostics.js';
import { maybeDocument } from './documents.js';
import { SourceFailure } from './http.js';
import { pathOf } from './identity.js';
import { resolveLink } from './links.js';
import { includedOf, isImage, memberOf, type Member } from './members.js';
import { articleObserved, type UsedMedia } from './observed.js';
import type { ScanState } from './scan-state.js';
import type { Language } from './settings.js';
import { INCLUDE } from './listing.js';
import { NORMALIZATION_VERSION, apiBase, type Site } from './site.js';

export type PageRequest = { nativeId: string; pageId: string };
type At = (field: string | null, element: string) => Origin;
type EmbeddedFile = { fileUuid: string; name: string };

const FORMAT_FIX = 'Switch the body to the Basic HTML text format in Drupal.';
const HTML_FIX = 'Open the article in Drupal and save the body again with the editor, or correct the HTML source.';
const CONVERT_FIX =
  'Change the article in Drupal so that it uses only the supported formatting (see the source plugin help), ' +
  'then sync again.';

/** The problem that keeps a member with a valid path from being a page before its body is read, or null. */
function memberProblem(site: Site, request: PageRequest, member: Member, at: At): PageResult | null {
  const fail = (failure: SourceFailure, origin: Origin): PageResult =>
    pageError(site.sourceId, request.nativeId, failure, origin);
  if (member.title === '') {
    return fail(new SourceFailure('DRUPAL_TITLE_MISSING', 'the article has no title'), at('title', 'title'));
  }
  if (member.image !== null && 'error' in member.image) {
    return fail(new SourceFailure('DRUPAL_MEDIA_UNSUPPORTED', member.image.error), at('field_media_image', 'image'));
  }
  const body = member.body ?? { value: '', format: 'basic_html' };
  if (body.value.trim() !== '' && body.format !== 'basic_html') {
    const message = `the body uses the text format ${JSON.stringify(body.format)}; only "basic_html" is supported`;
    return fail(new SourceFailure('DRUPAL_FORMAT_UNSUPPORTED', message, { fix: FORMAT_FIX }), at('field_body', 'body'));
  }
  return null;
}

/** The page error of a body the converter refused: its first problem, and the elements of up to 6 more. */
function conversionError(site: Site, request: PageRequest, problems: Problem[], at: At): PageResult {
  const [first, ...more] = problems;
  const p = first as Problem;
  const elements = [...new Set(more.map((m) => m.element))].slice(0, 6).join(', ');
  const others = more.length ? `; ${more.length} more: ${elements}` : '';
  const where = `body line ${p.line}, column ${p.column}`;
  const failure = new SourceFailure(p.code, `${p.message} (${where})${others}`, { fix: CONVERT_FIX });
  return pageError(site.sourceId, request.nativeId, failure, at('field_body', `${p.element} at ${where}`));
}

/**
 * The body converted with the fetched embeds and the scan's link targets. `embedded` receives which file
 * each embedded image of the body is, in the order the converter writes them (observed.files).
 */
function convertBody(
  site: Site,
  body: HtmlNode[],
  embeds: Map<string, ArticleEmbed>,
  embedded: EmbeddedFile[],
  lang: Language,
  scan: ScanState,
): Converted {
  return toMarkdown(body, {
    embed: (key) => {
      const target = embeds.get(`${key.kind}:${key.uuid}`);
      if (target?.ok && target.fileUuid) embedded.push({ fileUuid: target.fileUuid, name: target.name });
      const unreadable = `the embedded ${key.kind} ${key.uuid} could not be read`;
      return target ?? { ok: false, code: 'DRUPAL_MEDIA_UNSUPPORTED', message: unreadable };
    },
    link: (link) => resolveLink(site, link, lang, scan),
  });
}

/** The media references of the page: the lead image, then every resolved embed not already listed. */
function mediaReferences(member: Member, embeds: Map<string, ArticleEmbed>, at: At): MediaReference[] {
  const media: MediaReference[] = [];
  if (isImage(member.image)) {
    media.push({ name: member.image.name, handle: member.image.handle, origin: at('field_media_image', 'image') });
  }
  for (const [key, target] of embeds) {
    if (!target.ok || !target.handle || media.some((m) => m.name === target.name)) continue;
    const origin = at('field_body', `embedded ${key.split(':')[0]} ${key.split(':')[1]}`);
    media.push({ name: target.name, handle: target.handle, origin });
  }
  return media;
}

/** The Markdown document of an article (front matter, title, lead image, body blocks). */
function articleDocument(
  request: PageRequest,
  member: Member,
  path: string,
  description: string | null,
  converted: Extract<Converted, { ok: true }>,
  lang: Language,
  at: At,
) {
  const c = composer();
  c.add(frontMatter(request.pageId, path, member.title, description, lang), at(null, 'title, URL alias and language'));
  c.blank();
  c.add(`# ${escapeInline(member.title)}`, at('title', 'title'));
  if (isImage(member.image)) {
    c.blank();
    c.add(`![${escapeInline(member.image.alt)}](${destination(member.image.name)})`, at('field_media_image', 'image'));
  }
  for (const block of converted.blocks) {
    c.blank();
    c.add(block.markdown, at('field_body', `${block.element} at body line ${block.line}, column ${block.column}`));
  }
  return c.done();
}

/** The images the page used, for the media fingerprint of `observed`. */
function usedMedia(member: Member, embeds: Map<string, ArticleEmbed>): UsedMedia[] {
  const used: UsedMedia[] = [];
  if (isImage(member.image)) used.push(member.image);
  for (const target of embeds.values()) {
    if (target.ok && target.fileUuid) used.push({ fileUuid: target.fileUuid, altRaw: target.altRaw ?? null });
  }
  return used;
}

/**
 * observed.files: [role, file uuid, name] per distinct image of the document, in document order
 * (the lead image first, then the body's embeds): binds every stored file to the Drupal file.
 */
function observedFiles(member: Member, embedded: EmbeddedFile[]): string {
  const files: Array<[string, string, string]> = [];
  const names = new Set<string>();
  const addFile = (role: string, fileUuid: string, name: string): void => {
    if (names.has(name)) return;
    names.add(name);
    files.push([role, fileUuid, name]);
  };
  if (isImage(member.image)) addFile('lead', member.image.fileUuid, member.image.name);
  for (const e of embedded) {
    addFile('embedded', e.fileUuid, e.name);
  }
  return JSON.stringify(files);
}

/** The converter's warnings as page diagnostics (at most 100). */
function warningDiagnostics(site: Site, request: PageRequest, warnings: Problem[], at: At) {
  return warnings.slice(0, 100).map((w) => {
    const where = `body line ${w.line}, column ${w.column}`;
    const origin = at('field_body', `${w.element} at ${where}`);
    return diag(site.sourceId, w.code, 'warning', 'readPage', request.nativeId, `${w.message} (${where})`, { origin });
  });
}

/** The article page of one member. */
export async function readArticle(
  site: Site,
  op: OperationContext,
  request: PageRequest,
  lang: Language,
  uuid: string,
  scan: ScanState,
): Promise<PageResult> {
  const { nativeId } = request;
  const url = `${apiBase(site, lang)}/node/article/${uuid}?${new URLSearchParams({ include: INCLUDE })}`;
  const what = `article ${uuid} (${lang.langcode})`;
  const doc = await maybeDocument(site, op, url, what);
  if (doc === null) return pageMissing(site.sourceId, nativeId, `${what} no longer exists in Drupal`);
  const member = memberOf(doc.data, includedOf(doc), lang);
  if (member === null) {
    const message = `${what} is no longer published in ${lang.langcode} (unpublished, or its translation was removed)`;
    return pageMissing(site.sourceId, nativeId, message);
  }
  const docName = `node/${member.nid} (${lang.langcode})`;
  const at: At = (field, element) => ({ kind: 'element', document: docName, tab: null, element, field });
  const path = pathOf(site, member);
  if (!path.ok) {
    const failure = new SourceFailure('DRUPAL_PATH_INVALID', path.message, { fix: path.fix });
    return pageError(site.sourceId, nativeId, failure, at('path', 'URL alias'));
  }
  const problem = memberProblem(site, request, member, at);
  if (problem !== null) return problem;
  const body = member.body ?? { value: '', format: 'basic_html' };
  const parsed = parseFragment(body.value);
  if (!parsed.ok) {
    const where = `body line ${parsed.problem.line}, column ${parsed.problem.column}`;
    const failure = new SourceFailure(parsed.problem.code, `${parsed.problem.message} (${where})`, { fix: HTML_FIX });
    return pageError(site.sourceId, nativeId, failure, at('field_body', where));
  }

  // Embedded media: their current state, fetched now; checked again below and in readMedia.
  const embeds = await fetchEmbeds(site, op, lang, parsed.children);
  const embedded: EmbeddedFile[] = [];
  const converted = convertBody(site, parsed.children, embeds, embedded, lang, scan);
  if (!converted.ok) return conversionError(site, request, converted.problems, at);
  if (embeds.size > 0) {
    // A second read: the node and its lead image must still be the revision the embeds were read with.
    const again = await maybeDocument(site, op, url, what);
    const second = again === null ? null : memberOf(again.data, includedOf(again), lang);
    if (second === null || second.revision !== member.revision) {
      const message = `${what} changed while its embedded media were read`;
      return pageError(
        site.sourceId,
        nativeId,
        new SourceFailure('SOURCE_CHANGED', message, { retryable: true, fix: 'Sync again.' }),
      );
    }
  }

  const { markdown, locations } = articleDocument(
    request,
    member,
    path.path,
    summaryOf(parsed.children),
    converted,
    lang,
    at,
  );
  return {
    kind: 'ready',
    nativeId,
    pageId: request.pageId,
    revision: member.revision,
    observed: { ...articleObserved(member, usedMedia(member, embeds)), files: observedFiles(member, embedded) },
    normalizationVersion: NORMALIZATION_VERSION,
    fetchedAt: new Date().toISOString(),
    document: `${lang.langcode}/node-${member.nid}.md`,
    markdown,
    locations,
    media: mediaReferences(member, embeds, at),
    diagnostics: warningDiagnostics(site, request, converted.warnings, at),
  };
}
