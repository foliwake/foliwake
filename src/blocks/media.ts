// Images of block examples: files in the block folders (components/<name>/…),
// which are site code, so they are served as code files (dev: /components/…,
// a code release: /code/<cd>/components/…) rather than as content media.
// One variant, the file itself: the catalog shows the look of a block, not
// the responsive variants of the content pipeline.
import path from 'node:path';

import sharp from 'sharp';

import type { MediaDescription, MediaProvider } from '../media/index.js';

/** A media provider over `<codeRoot>/components`; `urlOf` maps a components-relative path to its URL. */
export function exampleMediaProvider(codeRoot: string, urlOf: (componentsPath: string) => string): MediaProvider {
  return {
    async describe(relativePath: string): Promise<MediaDescription> {
      try {
        const meta = await sharp(path.join(codeRoot, 'components', ...relativePath.split('/'))).metadata();
        if (!meta.width || !meta.height) return { ok: false, code: 'CONTENT_IMAGE_DECODE', message: `Image ${relativePath} has no size.` };
        const turned = (meta.orientation ?? 1) >= 5;
        const width = turned ? meta.height : meta.width;
        const height = turned ? meta.width : meta.height;
        const url = urlOf(`components/${relativePath}`);
        return { ok: true, width, height, src: url, srcset: [{ width, url }] };
      } catch (error) {
        return { ok: false, code: 'CONTENT_IMAGE_DECODE', message: `Image ${relativePath} cannot be read: ${(error as Error).message}.` };
      }
    },
  };
}
