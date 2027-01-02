// The publication media provider: every variant of an image generated up front, with the digests of their bytes as
// their addresses, from the pinned content root or from the original of a media catalog version.
import path from 'node:path';

import { cdnImageUrl } from '@foliwake/release-formats/media-urls';

import { count, phase } from '../observability/timings.js';
import { sha256Hex } from '../shared/canonical.js';
import type { FolderNames } from '../shared/folder-names.js';
import { type SourceImage, variantOf } from './encode.js';
import { type InspectedImage, checkLimits, checkRelativePath, inspect, inspectBytes, sharpFailure } from './inspect.js';
import type { BoundOriginal, MediaArtifact, PublishMediaOptions, PublishMediaProvider } from './publish-types.js';
import type { ImageResize } from './resize.js';
import type { ImageVariant, MediaDescription, MediaFailure, MediaLimits } from './types.js';
import { type VariantCache, createVariantCache } from './variant-cache.js';
import { type VectorImage, describedImage } from './vector.js';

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
  artifact: MediaArtifact;
}

/** Drop a width only when the next offer takes no more bytes and is at most twice as wide, so no costly decode. */
function offeredWidths(candidates: Candidate[]): Candidate[] {
  const kept: Candidate[] = [];
  for (const candidate of candidates.toReversed()) {
    const next = kept.at(-1);
    const isLighter = next && next.artifact.bytes.length <= candidate.artifact.bytes.length;
    if (isLighter && next.width <= 2 * candidate.width) continue;
    kept.push(candidate);
  }
  return kept.reverse();
}

/** A vector picture is published as it is, also where a CDN resizes: it has no widths to ask for. */
function vectorFile({ artifacts }: VariantWork, source: VectorImage): MediaDescription {
  const { digest, ext, bytes, contentType, width } = source;
  const key = `media/${digest}${ext}`;
  artifacts.set(key, { key, bytes, contentType });
  return describedImage(source, [{ width, url: `/${key}` }]);
}

/** The files of a source as a page shows them, to be uploaded with it. */
async function variantsOf(
  work: VariantWork,
  source: InspectedImage | MediaFailure,
  label: string,
): Promise<MediaDescription> {
  if (!source.ok) return { ok: false, code: source.code, message: source.message };
  return source.format === 'svg' ? vectorFile(work, source) : encodedVariants(work, source, label);
}

/** Register only the files the browser can choose, after every encode has succeeded. */
async function encodedVariants(work: VariantWork, source: SourceImage, label: string): Promise<MediaDescription> {
  const { cache, limits, resize, artifacts } = work;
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
    const artifact = { key, bytes: variant.bytes, contentType: source.contentType };
    candidates.push({ width, artifact });
  }
  const srcset: ImageVariant[] = [];
  for (const { width, artifact } of offeredWidths(candidates)) {
    if (!artifacts.has(artifact.key)) artifacts.set(artifact.key, artifact);
    srcset.push({ width, url: `/${artifact.key}` });
  }
  const src = srcset[srcset.length - 1].url;
  if (resize.by === 'engine') return describedImage(source, srcset);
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
