// The types of the publication media provider (index.ts createPublishMediaProvider), apart from its code.
import type { ImageExtension } from '@foliwake/release-formats/constants';

import type { MediaDescription, MediaLimits, MediaProvider } from './index.js';
import type { ImageResize } from './resize.js';

/** A generated variant for create-only upload, at its shared key `media/<sha256>.<ext>` (contract §2). */
export interface MediaArtifact {
  key: string;
  bytes: Buffer;
  contentType: string;
}

/**
 * The original of a media catalog version (docs/contracts/media-catalog.md §7), which has no path below the content
 * root: its bytes are read by `read` and refused unless they hash to `sha256`; its format is the version's.
 */
export interface BoundOriginal {
  sha256: string;
  /** With the dot. */
  ext: ImageExtension;
  /** How messages name it. */
  label: string;
  read: () => Promise<Buffer>;
}

export interface PublishMediaProvider extends MediaProvider {
  readonly kind: 'publish';
  readonly limits: Readonly<MediaLimits>;
  /** The variants of an original, made once per version file. */
  describeOriginal(original: BoundOriginal): Promise<MediaDescription>;
  keyForUrl(url: string): string;
  artifacts(): MediaArtifact[];
}

/** The options of createPublishMediaProvider. */
export interface PublishMediaOptions {
  contentRoot?: string;
  limits?: Partial<MediaLimits>;
  onRead?: (relativePath: string) => void;
  cacheDir?: string;
  resize?: ImageResize;
}
