// Between a file that anybody may have made and the library that draws it. The library gets a new file, which holds
// only what was looked at here and what is shown: no addresses, no cameras, lights or animations, no data of other
// programs.
import { partsOf, glbOf } from './container';
import { MATERIAL_EXTENSIONS, WEBP, extensionsOf, kept, refuseOtherFiles } from './extensions';
import { type Fields, fieldsOf, only, rowsOf } from './fields';
import { geometryData } from './geometry-data';
import { damaged } from './problem';
import { checkedScene } from './shown-scene';
import { checkedImages } from './textures';

export interface CheckedModel {
  /** The new file. */
  glb: ArrayBuffer;
  /** How many the file has; they are not played. */
  animations: number;
}

const SAMPLER = ['magFilter', 'minFilter', 'wrapS', 'wrapT'];

/** The library follows every extension it finds, so a row keeps those that were checked. */
const textureOf = (texture: Fields): Fields => ({ ...only(texture, ['sampler', 'source']), ...kept(texture, [WEBP]) });

const materialOf = ({ extras: _extras, extensions: _extensions, ...material }: Fields): Fields => material;

/** Throws a `ModelProblem` for a file that is not shown. */
export function checkedModel(file: Uint8Array): CheckedModel {
  const { description: read, binary } = partsOf(file);
  const description = fieldsOf(read);
  const { version } = fieldsOf(description.asset);
  if (typeof version !== 'string' || !version.startsWith('2.')) throw damaged();
  refuseOtherFiles(description);
  const extensionsUsed = extensionsOf(description);
  const data = geometryData(description, binary);
  const images = checkedImages(description, data.bufferViews, binary);
  const shown = {
    asset: { version: '2.0' },
    ...(extensionsUsed.length > 0 ? { extensionsUsed } : {}),
    buffers: [{ byteLength: binary.length }],
    ...data,
    images,
    samplers: rowsOf(description.samplers).map((sampler) => only(sampler, SAMPLER)),
    textures: rowsOf(description.textures).map(textureOf),
    materials: rowsOf(description.materials).map((row) => ({ ...materialOf(row), ...kept(row, MATERIAL_EXTENSIONS) })),
    ...checkedScene(description, data.accessors),
  };
  return { glb: glbOf(shown, binary), animations: rowsOf(description.animations).length };
}
