// What an image says of the engine in it: the labels `dev.foliwake.engine.*` of every platform. The same check looks at
// an image in the folder of the build and at one in the registry.
import { refuseUnless } from './decision.mjs';

const LABEL = 'dev.foliwake.engine.';
const PLATFORMS = 'linux/amd64, linux/arm64';

/**
 * Platform → labels, for an image of several platforms. `read`: `manifest(digest)` and `config(digest)` give the
 * parsed files, from wherever the image is.
 */
export async function platformsOf(digest, read) {
  const { manifests = [] } = await read.manifest(digest);
  // Build records lie beside the platforms, as `unknown/unknown`.
  const images = manifests.filter(({ platform }) => platform?.os !== 'unknown');
  const entries = images.map(async ({ platform, digest: image }) => {
    const { config } = await read.manifest(image);
    const labels = Object.entries((await read.config(config.digest)).config?.Labels ?? {});
    const engine = labels.filter(([name]) => name.startsWith(LABEL));
    const named = engine.map(([name, value]) => [name.slice(LABEL.length), value]);
    return [`${platform.os}/${platform.architecture}`, Object.fromEntries(named)];
  });
  return Object.fromEntries(await Promise.all(entries));
}

/** What the image of a release says on each platform. */
export const releaseIdentity = ({ number, commit, position }) => ({
  kind: 'release',
  commit,
  position: `${position}`,
  release: number,
  'release-position': `${position}`,
});

/** What an image of main says. Its release is not compared: a newer one may be out since the build. */
export const mainIdentity = ({ commit, position }) => ({ kind: 'main', commit, position: `${position}` });

/** The image is for both platforms, and each says that it is this build. */
export function checkIdentity(platforms, digest, expected) {
  const found = Object.keys(platforms).sort().join(', ');
  refuseUnless(found === PLATFORMS, `The image ${digest} is for "${found}", not for ${PLATFORMS}.`);
  for (const [platform, labels] of Object.entries(platforms)) {
    for (const [name, value] of Object.entries(expected)) {
      const isRight = labels[name] === value;
      refuseUnless(isRight, `The image ${digest} (${platform}) has ${name} "${labels[name]}", not "${value}".`);
    }
  }
}
