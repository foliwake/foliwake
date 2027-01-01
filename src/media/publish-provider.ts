// The publication media provider: every variant of an image generated up front, with the digests of their bytes as
// their addresses, from the pinned content root or from the original of a media catalog version.
import path from 'node:path';

import { cdnImageUrl } from '@foliwake/release-formats/media-urls';

import { count, phase } from '../observability/timings.js';
import { sha256Hex } from '../shared/canonical.js';
import type { FolderNames } from '../shared/folder-names.js';
import { type SourceImage, variantOf } from './encode.js';
import { checkLimits, checkRelativePath, inspect, inspectBytes, sharpFailure } from './inspect.js';
import type { BoundOriginal, MediaArtifact, PublishMediaOptions, PublishMediaProvider } from './publish-types.js';
import type { ImageResize } from './resize.js';
import type { ImageVariant, MediaDescription, MediaFailure, MediaLimits } from './types.js';
import { type VariantCache, createVariantCache } from './variant-cache.js';

/** What variants are made with, and where the generated ones are listed. */
interface VariantWork {
  cache: VariantCache | null;
  limits: Readonly<MediaLimits>;
  resize: ImageResize;
  /** Key → the variant to upload. */
  artifacts: Map<string, MediaArtifact>;
}

interface Candidate {
  width: number;
  pixels: number;
  artifact: MediaArtifact;
}

/** Drop a width only when the next offer saves or ties on bytes and costs at most four times the pixels. */
function offeredWidths(candidates: Candidate[]): Candidate[] {
  const kept: Candidate[] = [];
  for (const candidate of candidates.toReversed()) {
    const next = kept.at(-1);
    if (next && next.artifact.bytes.length <= candidate.artifact.bytes.length && next.pixels <= 4 * candidate.pixels) {
      continue;
    }
    kept.push(candidate);
  }
  return kept.reverse();
}

/** Register only the files the browser can choose, after every encode has succeeded. */
async function variantsOf(
  work: VariantWork,
  source: SourceImage | MediaFailure,
  label: string,
): Promise<MediaDescription> {
  const { cache, limits, resize, artifacts } = work;
  if (!source.ok) return { ok: false, code: source.code, message: source.message };
  const candidates: Candidate[] = [];
  // A CDN resizes: one encode at the source width, the last of `widths`.
  const encoded = resize.by === 'cdn' ? source.widths.slice(-1) : source.widths;
  // Every width at once (bounded by the pixel budget); the first failing width, in order, is reported.
  const variants = await Promise.all(
    encoded.map((width) =>
      variantOf(cache, source, width, limits.maxPixels, resize.by).catch((error: unknown) =>
        sharpFailure(error, label),
      ),
    ),
  );
  for (const [index, width] of encoded.entries()) {
    const variant = variants[index];
    if ('ok' in variant) return { ok: false, code: variant.code, message: variant.message };
    count(variant.cached ? 'media.variants.cached' : 'media.variants.encoded');
    count('media.variants.bytes', variant.bytes.byteLength);
    const key = `media/${variant.sha256}${source.ext}`;
    const height = Math.max(1, Math.round((source.height * width) / source.width));
    const artifact = { key, bytes: variant.bytes, contentType: source.contentType };
    candidates.push({ width, pixels: width * height, artifact });
  }
  const srcset: ImageVariant[] = [];
  for (const { width, artifact } of offeredWidths(candidates)) {
    if (!artifacts.has(artifact.key)) artifacts.set(artifact.key, artifact);
    srcset.push({ width, url: `/${artifact.key}` });
  }
  const src = srcset[srcset.length - 1].url;
  if (resize.by === 'engine') return { ok: true, width: source.width, height: source.height, src, srcset };
  // A CDN resizes: srcset of its transform URLs of the one stored file, at the engine's widths.
  const cdnSrcset = source.widths.map((width) => ({ width, url: cdnImageUrl(resize.cdnBase, width, src) }));
  return { ok: true, width: source.width, height: source.height, src, srcset: cdnSrcset, stored: srcset };
}

/**
 * Publication / preview provider over a pinned snapshot root. Its keys are `media/<sha256>.<ext>` on both
 * channels: preview and live share one object per variant (contract §2).
 *
 * `contentRoot` is a required absolute path (checked at run time).
 */
export function createPublishMediaProvider({
  contentRoot,
  limits,
  onRead,
  cacheDir,
  resize = { by: 'engine' },
}: PublishMediaOptions = {}): PublishMediaProvider {
  if (typeof contentRoot !== 'string' || !path.isAbsolute(contentRoot))
    throw new TypeError('createPublishMediaProvider: `contentRoot` must be absolute');
  const checkedRoot: string = contentRoot; // the checked value, for the functions below
  const activeLimits = checkLimits(limits);
  const cache = cacheDir === undefined ? null : createVariantCache({ dir: cacheDir });
  const described = new Map<string, Promise<MediaDescription>>(); // relativePath -> Promise<description>
  const originals = new Map<string, Promise<MediaDescription>>(); // <sha256><ext> of a catalog version, likewise
  const artifacts = new Map<string, MediaArtifact>(); // key -> {key, bytes, contentType}
  const work: VariantWork = { cache, limits: activeLimits, resize, artifacts };

  // Opt-in timings: one `media.variants` phase per source image (counts and sizes only).
  function generate(relativePath: string, names?: FolderNames): Promise<MediaDescription> {
    return phase('media.variants', () => generateVariants(relativePath, names));
  }

  async function generateVariants(relativePath: string, names?: FolderNames): Promise<MediaDescription> {
    const source = await inspect({ contentRoot: checkedRoot, relativePath, limits: activeLimits, names });
    if (typeof onRead === 'function') onRead(relativePath);
    return variantsOf(work, source, JSON.stringify(relativePath));
  }

  async function originalVariants({ sha256, ext, label, read }: BoundOriginal): Promise<MediaDescription> {
    const bytes = await read();
    const isBound = sha256Hex(bytes) === sha256;
    if (!isBound) throw new Error(`media: the original of ${label} is not the bytes its version names`);
    return variantsOf(work, await inspectBytes({ bytes, ext, label, limits: activeLimits }), label);
  }

  return {
    kind: 'publish',
    limits: activeLimits,
    describe(relativePath: string, names?: FolderNames): Promise<MediaDescription> {
      checkRelativePath(relativePath);
      let pending = described.get(relativePath);
      if (!pending) {
        pending = generate(relativePath, names);
        described.set(relativePath, pending);
      }
      return pending.then((value) => structuredClone(value));
    },
    describeOriginal(original: BoundOriginal): Promise<MediaDescription> {
      const key = `${original.sha256}${original.ext}`;
      const pending = originals.get(key) ?? phase('media.variants', () => originalVariants(original));
      originals.set(key, pending);
      return pending.then((value) => structuredClone(value));
    },
    /** Store key for a URL this provider returned (`/media/<hex>.<ext>`). */
    keyForUrl(url: string): string {
      const key = String(url).replace(/^\//, '');
      if (!artifacts.has(key)) throw new Error(`media: ${url} was not generated by this provider`);
      return key;
    },
    artifacts(): MediaArtifact[] {
      return [...artifacts.values()].map(({ key, bytes, contentType }) => ({ key, bytes, contentType }));
    },
  };
}
