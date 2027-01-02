// What the content generator asks of a media provider (index.ts), and what a described image is.
import type { FolderNames } from '../shared/folder-names.js';

/** Source size limits (§5.2). */
export interface MediaLimits {
  maxBytes: number;
  maxPixels: number;
}

/** One `srcset` entry: a variant width and its URL. */
export interface ImageVariant {
  width: number;
  url: string;
}

/** A described image: oriented size, the largest variant as `src`, every variant ascending. */
export interface DescribedImage {
  ok: true;
  width: number;
  height: number;
  src: string;
  srcset: ImageVariant[];
  /** The generated files behind `srcset` when they are not its URLs (a CDN resizes); absent: the srcset's own. */
  stored?: ImageVariant[];
  /** A vector picture (vector.ts): one file for every size, so `srcset` is empty. */
  isVector?: true;
}

/** A source image that cannot be used: CONTENT_IMAGE_* code and message. */
export interface MediaFailure {
  ok: false;
  code: string;
  message: string;
}

export type MediaDescription = DescribedImage | MediaFailure;

/** What the content generator needs from a media provider. */
export interface MediaProvider {
  /** `names`: the folders the build that asks has listed already; absent: they are listed for this image. */
  describe(relativePath: string, names?: FolderNames): Promise<MediaDescription>;
}
