// Facts: what the bytes of a stored file fix, found by its format's check and kept in its validation receipt
// (`file-facts/v1/<sha256>.json`, upload/receipts.ts), next to the format they were found as. Like the receipt they
// are a cache of a pure function of the bytes: never fields of a catalog item, never on a public route. An image
// has its dimensions as it is shown (its EXIF orientation applied) and its one frame; nothing of its metadata is kept.

/** What an image's bytes fix. */
export interface ImageFacts {
  /** Pixels across, as the image is shown. */
  width: number;
  /** Pixels down, as the image is shown. */
  height: number;
  /** Always 1: an original is a still image (animations are refused). */
  frames: number;
}

/** The facts of one format of a file. */
export interface FileFacts {
  image: ImageFacts;
}
