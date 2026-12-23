// Facts: what the bytes of a stored file fix, found by its format's check and kept in its validation receipt
// (`file-facts/v1/<sha256>.json`, upload/receipts.ts), next to the format they were found as. Like the receipt they
// are a cache of a pure function of the bytes: never fields of a catalog item, never on a public route. An image
// has its dimensions as it is shown (its EXIF orientation applied) and its frames; nothing of its metadata is kept.

/** What an image's bytes fix. */
export interface ImageFacts {
  /** Pixels across, as the image is shown. */
  width: number;
  /** Pixels down, as the image is shown: one frame's of an animation. */
  height: number;
  /** 1 for a still image. */
  frames: number;
}

/** The facts of one format of a file. */
export interface FileFacts {
  image: ImageFacts;
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

/** Whether a value read from a receipt is facts this engine writes; anything else is ignored, never trusted. */
export function isFileFacts(value: unknown): value is FileFacts {
  const image = (value as { image?: Partial<ImageFacts> } | null)?.image;
  return typeof image === 'object' && image !== null && [image.width, image.height, image.frames].every(isCount);
}
