// The generated article list page of a language (L1): every published article with a valid page, newest
// first, as a linked title with its image and summary. It is read from a fresh, complete listing; its
// revision covers every member and the list settings.
import type { MediaReference, OperationContext, Origin, PageResult } from 'foliwake/plugin-api';

// The only door to the temporary HTML → Markdown conversion (see convert-temporary.ts).
import { destination, escapeInline, escapeLineStart, parseFragment, summaryOf } from './convert-temporary.js';
import { composer, frontMatter, type Composer } from './composer.js';
import { pageMissing } from './diagnostics.js';
import { pathOf } from './identity.js';
import { listAll, listRevision, newestFirst } from './listing.js';
import { isImage, type Member } from './members.js';
import { listObserved } from './observed.js';
import type { PageRequest } from './read-article.js';
import type { Language } from './settings.js';
import { NORMALIZATION_VERSION, listPathOf, type Site } from './site.js';

type At = (element: string, field?: string | null) => Origin;

/** The summary under an article's title: its body's first paragraph (Basic HTML bodies only). */
function summaryOfMember(m: Member): string | null {
  const parsed = m.body && m.body.format === 'basic_html' ? parseFragment(m.body.value) : null;
  return parsed && parsed.ok ? summaryOf(parsed.children) : null;
}

/** One article's entry: linked title, image (listed once in `media`) and summary. */
function addEntry(c: Composer, media: MediaReference[], m: Member, path: string, lang: Language, at: At): void {
  const element = `node/${m.nid} (${lang.langcode})`;
  c.blank();
  c.add(`## [${escapeInline(m.title)}](${destination(path)})`, at(element, 'title'));
  if (isImage(m.image)) {
    c.blank();
    c.add(`![${escapeInline(m.image.alt)}](${destination(m.image.name)})`, at(element, 'field_media_image'));
    const image = m.image;
    if (!media.some((x) => x.name === image.name)) {
      media.push({ name: image.name, handle: image.handle, origin: at(element, 'field_media_image') });
    }
  }
  const summary = summaryOfMember(m);
  if (summary) {
    c.blank();
    c.add(escapeLineStart(escapeInline(summary)), at(element, 'field_body'));
  }
}

/** The generated article list page of a language (L1). */
export async function readList(
  site: Site,
  op: OperationContext,
  request: PageRequest,
  lang: Language,
): Promise<PageResult> {
  const members = newestFirst(await listAll(site, op, lang));
  const docName = `article list (${lang.langcode})`;
  const at: At = (element, field = null) => ({ kind: 'element', document: docName, tab: null, element, field });
  if (members.length === 0) {
    const message = `there are no published ${lang.langcode} articles, so there is no list page`;
    return pageMissing(site.sourceId, request.nativeId, message);
  }
  const media: MediaReference[] = [];
  const c = composer();
  c.add(frontMatter(request.pageId, listPathOf(site, lang), lang.listTitle, null, lang), at('list settings'));
  c.blank();
  c.add(`# ${escapeInline(lang.listTitle)}`, at('list title'));
  for (const m of members) {
    const path = pathOf(site, m);
    if (!path.ok || m.title === '') continue; // that article's own page reports why
    addEntry(c, media, m, path.path, lang, at);
  }
  const { markdown, locations } = c.done();
  return {
    kind: 'ready',
    nativeId: request.nativeId,
    pageId: request.pageId,
    revision: listRevision(site, lang, members),
    observed: listObserved(members),
    normalizationVersion: NORMALIZATION_VERSION,
    fetchedAt: new Date().toISOString(),
    document: `${lang.langcode}/list.md`,
    markdown,
    locations,
    media,
    diagnostics: [],
  };
}
