// Comparing documents.get JSON the way the reader sees it, for strip-ids diagnostics (strip-diagnostics.ts):
// indexes left out (they shift with every edit), a text style field that is `false` left out (Google drops an
// explicit false or a value equal to the named style's, text-marks.js), and adjacent text runs of the same style
// joined (Google joins a paragraph's separate "\n" run into the text before it). What still differs is a change
// the reader can see. Also lists the inline images of a body with where each sits. Pure: no I/O.
type Json = Record<string, any>;

const INDEX_KEYS = new Set(['startIndex', 'endIndex']);

/** A value normalised for comparison (see above). */
export function normalised(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) {
    const items = value.map((item) => normalised(item));
    return key === 'elements' ? joinedRuns(items as Json[]) : items;
  }
  if (value === null || typeof value !== 'object') return value;
  const entries = Object.entries(value).filter(([k, v]) => !INDEX_KEYS.has(k) && !(key === 'textStyle' && v === false));
  return Object.fromEntries(entries.map(([k, inner]) => [k, normalised(inner, k)]));
}

/** Adjacent text runs with the same style joined into one. */
function joinedRuns(elements: Json[]): Json[] {
  const out: Json[] = [];
  for (const element of elements) {
    const previous = out[out.length - 1];
    const same =
      previous?.textRun && element.textRun && sameJson(previous.textRun.textStyle, element.textRun.textStyle);
    if (same) previous.textRun = { ...previous.textRun, content: previous.textRun.content + element.textRun.content };
    else out.push(element);
  }
  return out;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

/** An inline image of a body, where it sits, and what Google says of it (the contentUri's host only). */
export interface ImageInfo {
  objectId: string;
  /** where it sits: `body.content[23].table.tableRows[6].tableCells[0].content[1]…` */
  at: string;
  size: unknown;
  cropProperties: unknown;
  contentUriHost: string | null;
}

/** The inline images of a document's first tab, in body order. */
export function imagesOf(document: Json): ImageInfo[] {
  const tab = document.tabs?.[0]?.documentTab ?? document;
  const out: ImageInfo[] = [];
  const walk = (value: unknown, at: string): void => {
    if (Array.isArray(value)) return value.forEach((item, i) => walk(item, `${at}[${i}]`));
    if (value === null || typeof value !== 'object') return;
    const id = (value as Json).inlineObjectElement?.inlineObjectId;
    if (typeof id === 'string') out.push(imageInfo(tab, id, at));
    for (const [key, inner] of Object.entries(value)) walk(inner, `${at}.${key}`);
  };
  walk(tab.body?.content ?? [], 'body.content');
  return out;
}

function imageInfo(tab: Json, objectId: string, at: string): ImageInfo {
  const embedded = tab.inlineObjects?.[objectId]?.inlineObjectProperties?.embeddedObject ?? {};
  const uri = embedded.imageProperties?.contentUri;
  const host = typeof uri === 'string' && URL.canParse(uri) ? new URL(uri).host : null;
  return {
    objectId,
    at,
    size: embedded.size ?? null,
    cropProperties: embedded.imageProperties?.cropProperties ?? null,
    contentUriHost: host,
  };
}
