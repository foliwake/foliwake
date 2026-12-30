// A store wrapped for reading (its reads stopped, counted or held back) that still names the place it reads: the media
// catalog keeps one state, one queue and one latch per place and process (docs/contracts/media-catalog.md §5), and a
// wrapper without these fields would be a place of its own.

/** What names the place of a store (storePlace). */
export function placeFields(store: object): object {
  const { kind, endpoint, bucket, root } = store as Partial<Record<'kind' | 'endpoint' | 'bucket' | 'root', unknown>>;
  return { kind, endpoint, bucket, root };
}
