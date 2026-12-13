// The types of the publication media provider (index.ts createPublishMediaProvider), apart from its code.
import type { MediaLimits, MediaProvider } from './index.js';
import type { ImageResize } from './resize.js';

/** A generated variant for create-only upload, at its shared key `media/<sha256>.<ext>` (contract §2). */
export interface MediaArtifact {
  key: string;
  bytes: Buffer;
  contentType: string;
}

export interface PublishMediaProvider extends MediaProvider {
  readonly kind: 'publish';
  readonly limits: Readonly<MediaLimits>;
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
