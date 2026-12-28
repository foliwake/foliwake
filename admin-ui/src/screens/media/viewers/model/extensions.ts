// What a model may ask of its reader beyond the plain format.
import { type Fields, extensionOf, fieldsOf, rowsOf, textsOf } from './fields';
import { ModelProblem } from './problem';

export const MESHOPT = 'EXT_meshopt_compression';
export const WEBP = 'EXT_texture_webp';

export const MATERIAL_EXTENSIONS = [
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

const READ = [MESHOPT, WEBP, 'KHR_mesh_quantization', 'KHR_texture_transform', ...MATERIAL_EXTENSIONS];

/** Not used, and the shape is right without them: the light is the viewer's own. */
const HARMLESS = ['KHR_lights_punctual', 'KHR_materials_variants', 'KHR_xmp_json_ld'];

/** Refused wherever they are used: without them a part of the model would be missing. */
const REFUSED: ReadonlyMap<string, string> = new Map([
  ['KHR_draco_mesh_compression', 'Its shapes are packed with Draco, which this page does not read.'],
  ['KHR_texture_basisu', 'Its pictures are packed as KTX2, which this page does not read.'],
  ['EXT_mesh_gpu_instancing', 'It repeats a shape by “EXT_mesh_gpu_instancing”, which this page does not read.'],
]);

/** The names a part of the file asks for itself. The library reads some of them there, whatever the file declares. */
const askedBy = (row: Fields): string[] => Object.keys(fieldsOf(row.extensions ?? {}));

function askedByParts(description: Fields): string[] {
  const primitives = rowsOf(description.meshes).flatMap((mesh) => rowsOf(mesh.primitives));
  return [...rowsOf(description.nodes), ...primitives, ...rowsOf(description.textures)].flatMap(askedBy);
}

/** The extensions of the file that are read here; a file that cannot be shown right without another one is refused. */
export function extensionsOf(description: Fields): string[] {
  const used = textsOf(description.extensionsUsed);
  const required = textsOf(description.extensionsRequired);
  const reason = [...used, ...required, ...askedByParts(description)]
    .map((name) => REFUSED.get(name))
    .find((each) => each !== undefined);
  if (reason !== undefined) throw new ModelProblem(reason);
  const unknown = required.find((name) => !READ.includes(name) && !HARMLESS.includes(name));
  if (unknown !== undefined) {
    throw new ModelProblem(`It needs “${unknown.slice(0, 60)}”, which this page does not read.`);
  }
  return READ.filter((name) => used.includes(name) || required.includes(name));
}

/** The extensions of these names that a row has, as the `extensions` field of a new row. */
export function kept(row: Fields, names: readonly string[]): Fields {
  const extensions = names.flatMap((name) => {
    const extension = extensionOf(row, name);
    return extension === null ? [] : [[name, extension] as const];
  });
  return extensions.length === 0 ? {} : { extensions: Object.fromEntries(extensions) };
}

/** No part of a model may be read from anywhere but the file itself. */
export function refuseOtherFiles(description: Fields): void {
  const parts = [...rowsOf(description.buffers), ...rowsOf(description.images)];
  if (parts.some(({ uri }) => uri !== undefined)) {
    throw new ModelProblem('Parts of it are in other files. Only a GLB that has everything in itself is shown here.');
  }
}
