// An image as the build job leaves it (OCI image layout), small: two platforms with one layer in common, and the record
// that BuildKit puts beside them.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
export const INDEX = 'application/vnd.oci.image.index.v1+json';
const IMAGE = 'application/vnd.oci.image.manifest.v1+json';

/** `{ digest, type, manifests, blobs }`, different at each call. `labels`: what it says of the engine. */
export function makeImage(labels, architectures = ['amd64', 'arm64']) {
  const image = { type: INDEX, manifests: new Map(), blobs: new Map() };
  const add = (map, value, type) => {
    const bytes = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
    map.set(sha256(bytes), { type, bytes });
    return { mediaType: type, digest: sha256(bytes), size: bytes.length };
  };
  const layers = [add(image.blobs, 'a layer in common', 'application/vnd.oci.image.layer.v1.tar+gzip')];
  const addManifest = (config) => {
    const manifest = { schemaVersion: 2, config: add(image.blobs, { id: randomUUID(), ...config }), layers };
    return add(image.manifests, manifest, IMAGE);
  };
  const engine = Object.entries(labels).map(([name, value]) => [`dev.foliwake.engine.${name}`, `${value}`]);
  const platforms = architectures.map((architecture) => ({
    ...addManifest({ architecture, config: { Labels: Object.fromEntries(engine) } }),
    platform: { os: 'linux', architecture },
  }));
  const record = { ...addManifest({}), platform: { os: 'unknown', architecture: 'unknown' } };
  const manifests = [...platforms, record];
  image.digest = add(image.manifests, { schemaVersion: 2, manifests }, INDEX).digest;
  return image;
}

/** Writes the image as a folder below `parent`; the folder. */
export function writeImage(parent, { digest, type, manifests, blobs }) {
  const folder = mkdtempSync(path.join(parent, 'image-'));
  mkdirSync(path.join(folder, 'blobs/sha256'), { recursive: true });
  const fileOf = (each) => path.join(folder, 'blobs', ...each.split(':'));
  for (const [each, { bytes }] of [...manifests, ...blobs]) writeFileSync(fileOf(each), bytes);
  writeFileSync(path.join(folder, 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}');
  writeFileSync(path.join(folder, 'index.json'), JSON.stringify({ manifests: [{ mediaType: type, digest }] }));
  return folder;
}
