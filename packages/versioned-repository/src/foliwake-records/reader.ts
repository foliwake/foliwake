// Raw reader for the existing Foliwake storage layout (R3 plan §4 P5).
//
// It only fetches. It resolves today's keys, performs exactly one store GET per call and never
// caches: a caller keeps its own cache (an instance map or OperationRecords), and refs are never
// cached. It does not validate shapes, sites or digests and does not translate errors: that
// policy stays in each caller. StoreError propagates unchanged.
//
//   readObjectRaw   any object (HTML, media, Markdown, code files): the store's GetResult as is,
//                   never parsed.
//   read*Record     a JSON record: missing, ok (parsed value plus the raw bytes and token), or
//                   invalid-json carrying the original SyntaxError from JSON.parse, so a caller
//                   that propagates JSON.parse today can rethrow exactly the same error.
import type { GetResult, Store, StoreToken } from '../store/types.js';
import { type Channel, type CodeReleaseId, type ContentReleaseId, type SiteReleaseId, channelPrefix, codeReleaseKey, contentReleaseKey, refKey, siteReleaseKey } from './records.js';

/** Outcome of reading one JSON record. */
export type RawRecordResult =
  | { status: 'missing'; key: string }
  | { status: 'ok'; key: string; value: unknown; body: Buffer; token: StoreToken; contentType: string | null }
  | { status: 'invalid-json'; key: string; error: SyntaxError; body: Buffer; token: StoreToken; contentType: string | null };

export interface RawReader {
  /** Any object, returned exactly as the store answered (one GET, never parsed). */
  readObjectRaw(key: string): Promise<GetResult>;
  /** A JSON record at `key` (one GET). */
  readRecord(key: string): Promise<RawRecordResult>;
  /** refs/live.json or refs/preview.json. */
  readRefRecord(channel: Channel): Promise<RawRecordResult>;
  /** [preview/]site-releases/<id>.json. */
  readSiteReleaseRecord(channel: Channel, id: SiteReleaseId): Promise<RawRecordResult>;
  /** [preview/]content-releases/<id>.json. */
  readContentReleaseRecord(channel: Channel, id: ContentReleaseId): Promise<RawRecordResult>;
  /** code-releases/<id>.json (shared by both channels). */
  readCodeReleaseRecord(id: CodeReleaseId): Promise<RawRecordResult>;
}

/** Between a caller who asks for the record at `key` and `read`, which reads and parses it. */
export type AroundRecordRead = (key: string, read: () => Promise<RawRecordResult>) => Promise<RawRecordResult>;

/** A reader over `store`. It holds no state: create one wherever a store is at hand. */
export function createRawReader(
  store: Pick<Store, 'get'>,
  around: AroundRecordRead = (key, read) => read(),
): RawReader {
  const readRecord = (key: string) => around(key, () => readAndParse(key));

  async function readAndParse(key: string): Promise<RawRecordResult> {
    const got = await store.get(key);
    if (got.status !== 'ok') return { status: 'missing', key };
    const { body, token, contentType } = got;
    let value: unknown;
    try {
      value = JSON.parse(body.toString('utf8'));
    } catch (error) {
      // JSON.parse throws only SyntaxError for a string argument.
      return { status: 'invalid-json', key, error: error as SyntaxError, body, token, contentType };
    }
    return { status: 'ok', key, value, body, token, contentType };
  }

  return {
    readObjectRaw: (key) => store.get(key),
    readRecord,
    readRefRecord: (channel) => readRecord(refKey(channel)),
    readSiteReleaseRecord: (channel, id) => readRecord(siteReleaseKey(id, channelPrefix(channel))),
    readContentReleaseRecord: (channel, id) => readRecord(contentReleaseKey(id, channelPrefix(channel))),
    readCodeReleaseRecord: (id) => readRecord(codeReleaseKey(id)),
  };
}
