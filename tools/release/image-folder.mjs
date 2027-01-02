// The image as the build job leaves it: a folder in the OCI image layout (BuildKit's `type=oci,tar=false`). Every file
// is named by the digest of its bytes. A job that may write to the registry sends this folder and never builds.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { refuseUnless } from './decision.mjs';
import { checkIdentity, platformsOf } from './identity.mjs';
import { digestOf } from './registry.mjs';

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The bytes of one file. A file that is not what its name says is an error. */
function readBlob(folder, digest) {
  if (!DIGEST.test(digest)) throw new Error(`"${digest}" is not a digest.`);
  const bytes = readFileSync(path.join(folder, 'blobs', ...digest.split(':')));
  if (digestOf(bytes) !== digest) throw new Error(`The image folder has other bytes under ${digest}.`);
  return bytes;
}

/** The manifests below `entry` and itself, each after the ones it names: a registry refuses the other order. */
function manifestsFrom(folder, { digest, mediaType }) {
  const bytes = readBlob(folder, digest);
  const { manifests = [], config, layers = [] } = JSON.parse(bytes.toString('utf8'));
  const files = config ? [config, ...layers].map((file) => file.digest) : [];
  const below = manifests.flatMap((each) => manifestsFrom(folder, each));
  return [...below, { digest, type: mediaType, bytes, files }];
}

/** `{ digest, manifests, files }` of the one image in the folder, with every file checked. */
export function readImageFolder(folder) {
  const { manifests: entries } = JSON.parse(readFileSync(path.join(folder, 'index.json'), 'utf8'));
  if (entries.length !== 1) throw new Error(`The image folder has ${entries.length} images, not one.`);
  const manifests = manifestsFrom(folder, entries[0]);
  const files = [...new Set(manifests.flatMap((manifest) => manifest.files))];
  for (const digest of files) readBlob(folder, digest);
  return { digest: entries[0].digest, manifests, files };
}

/**
 * Sends the image without a name. Before the first write it must be the one that the build job made (`digest`) and say
 * what is expected of it. What the registry has already is not sent again.
 */
export async function sendImageFolder(registry, folder, digest, identity) {
  const image = readImageFolder(folder);
  refuseUnless(image.digest === digest, `The image folder has ${image.digest}, but the build made ${digest}.`);
  const read = async (each) => JSON.parse(readBlob(folder, each).toString('utf8'));
  checkIdentity(await platformsOf(digest, { manifest: read, config: read }), digest, identity);
  for (const file of image.files) await registry.addBlob(file, () => readBlob(folder, file));
  for (const manifest of image.manifests) await registry.addManifest(manifest.digest, manifest);
}
