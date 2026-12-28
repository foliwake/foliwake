// The pictures on the surfaces of a model: all of them are in the file, of a type and size this page can show.
import { WEBP } from './extensions';
import { type Fields, extensionOf, rowAt, rowsOf, wholeOf } from './fields';
import { type ImageFacts, imageFacts } from './image-size';
import { MODEL_LIMITS } from './limits';
import { ModelProblem, damaged } from './problem';

function factsOf(image: Fields, views: readonly Fields[], binary: Uint8Array): ImageFacts {
  const view = rowAt(views, image.bufferView);
  if (view.extensions !== undefined) throw damaged();
  const from = wholeOf(view.byteOffset, 0);
  const facts = imageFacts(binary.subarray(from, from + wholeOf(view.byteLength)));
  if (facts === null) {
    throw new ModelProblem('It has a picture that is damaged or of a type this page does not read (PNG, JPEG, WebP).');
  }
  const side = Math.max(facts.width, facts.height);
  if (side > MODEL_LIMITS.textureSide) {
    throw new ModelProblem(`It has a picture of ${facts.width} × ${facts.height} pixels, which is too large here.`);
  }
  return facts;
}

/** A picture is held once for every way it is laid on a surface. */
function refuseTooMany(textures: readonly Fields[], images: readonly ImageFacts[]): void {
  const held = new Map<string, number>();
  for (const texture of textures) {
    const source = extensionOf(texture, WEBP)?.source ?? texture.source;
    const { width, height } = rowAt(images, source);
    held.set(`${String(source)} ${String(texture.sampler)}`, width * height);
  }
  const pixels = [...held.values()].reduce((sum, each) => sum + each, 0);
  if (pixels > MODEL_LIMITS.texturePixels) {
    throw new ModelProblem('Its pictures are too large together to be shown here.');
  }
}

/** The images for the new description, of the types their bytes have. */
export function checkedImages(description: Fields, views: readonly Fields[], binary: Uint8Array): Fields[] {
  const images = rowsOf(description.images);
  const facts = images.map((image) => factsOf(image, views, binary));
  refuseTooMany(rowsOf(description.textures), facts);
  return images.map(({ bufferView }, i) => ({ bufferView, mimeType: facts[i]?.type }));
}
