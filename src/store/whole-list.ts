// Whether an answer to ListObjectsV2 is a whole list that was read in full. For a caller that takes "not in the list"
// for "not there": a service can answer 200 with half a list, or with one written in a way the reader of lists does not
// know. Then nothing is known, so anything unfamiliar in what is read makes the answer no list.

const TAG = /<(\/?)([A-Za-z][\w:.-]*)([^<>]*?)(\/?)>/g;
const DECLARATION = /^\s*<\?xml[^<>]*\?>/;
const ROOT = 'ListBucketResult';
/** The elements that the reader of lists looks for; it knows them only without attributes and spaces. */
const READ = new Set(['Contents', 'Key', 'Size', 'IsTruncated', 'NextContinuationToken']);

interface Outline {
  /** How often each element occurs. */
  counts: ReadonlyMap<string, number>;
}

/** The elements of `xml`, or null when they are not nested in one root, or one that is read is written differently. */
function outlineOf(xml: string): Outline | null {
  const body = xml.replace(DECLARATION, '');
  if (body.replace(TAG, '').includes('<')) return null;
  const open: string[] = [];
  const counts = new Map<string, number>();
  let roots = 0;
  for (const [, closing, name = '', rest, empty] of body.matchAll(TAG)) {
    if (READ.has(name) && (rest !== '' || empty)) return null;
    if (closing) {
      if (open.pop() !== name) return null;
      continue;
    }
    if (open.length === 0 && (name !== ROOT || ++roots > 1)) return null;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (!empty) open.push(name);
  }
  return open.length === 0 && roots === 1 ? { counts } : null;
}

const OBJECT = /<Contents>([\s\S]*?)<\/Contents>/g;
const isToldWhole = (object: string): boolean => /<Key>[^<]+<\/Key>/.test(object) && /<Size>\d+<\/Size>/.test(object);

/** True when `xml` is a whole list in which `read` objects were found, each with its name and size. */
export function isWholeList(xml: string, read: number, next: string | null): boolean {
  const outline = outlineOf(xml);
  if (outline === null || (outline.counts.get('Contents') ?? 0) !== read) return false;
  if (![...xml.matchAll(OBJECT)].every((match) => isToldWhole(match[1] ?? ''))) return false;
  const truncated = /<IsTruncated>([^<]*)<\/IsTruncated>/.exec(xml)?.[1];
  return truncated === 'false' || (truncated === 'true' && next !== null);
}
