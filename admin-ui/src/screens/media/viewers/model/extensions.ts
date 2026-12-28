// What a model may ask of its reader beyond the plain format.
import { type Fields, extensionOf, rowsOf, textsOf } from './fields';
import { ModelProblem } from './problem';

export const MESHOPT = 'EXT_meshopt_compression';
export const INSTANCING = 'EXT_mesh_gpu_instancing';
export const WEBP = 'EXT_texture_webp';

const MATERIALS = [
  'KHR_materials_anisotropy',
  'KHR_materials_clearcoat',
  'KHR_materials_dispersion',
  'KHR_materials_emissive_strength',
  'KHR_materials_ior',
  'KHR_materials_iridescence',
  'KHR_materials_sheen',
  'KHR_materials_specular',
  'KHR_materials_transmission',
  'KHR_materials_unlit',
  'KHR_materials_volume',
];

const READ = [MESHOPT, INSTANCING, WEBP, 'KHR_mesh_quantization', 'KHR_texture_transform', ...MATERIALS];

/** Not used, and the shape is right without them: the light is the viewer's own. */
const HARMLESS = ['KHR_lights_punctual', 'KHR_materials_variants', 'KHR_xmp_json_ld'];

const DRACO = 'KHR_draco_mesh_compression';
const KTX2 = 'KHR_texture_basisu';

function refuseIfPacked(names: readonly string[]): void {
  if (names.includes(DRACO)) {
    throw new ModelProblem('Its shapes are packed with Draco, which this page does not read.');
  }
  if (names.includes(KTX2)) {
    throw new ModelProblem('Its pictures are packed as KTX2, which this page does not read.');
  }
}

/** The extensions of the file that are read here; a file that cannot be shown right without another one is refused. */
export function extensionsOf(description: Fields): string[] {
  const used = textsOf(description.extensionsUsed);
  const required = textsOf(description.extensionsRequired);
  refuseIfPacked([...used, ...required]);
  const unknown = required.find((name) => !READ.includes(name) && !HARMLESS.includes(name));
  if (unknown !== undefined) {
    throw new ModelProblem(`It needs “${unknown.slice(0, 60)}”, which this page does not read.`);
  }
  return READ.filter((name) => used.includes(name) || required.includes(name));
}

/** The one extension of a row that is kept, as the `extensions` field of a new row. */
export function kept(row: Fields, name: string): Fields {
  const extension = extensionOf(row, name);
  return extension === null ? {} : { extensions: { [name]: extension } };
}

/** No part of a model may be read from anywhere but the file itself. */
export function refuseOtherFiles(description: Fields): void {
  const parts = [...rowsOf(description.buffers), ...rowsOf(description.images)];
  if (parts.some(({ uri }) => uri !== undefined)) {
    throw new ModelProblem('Parts of it are in other files. Only a GLB that has everything in itself is shown here.');
  }
}
