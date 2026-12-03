// Child process of variant-cache-race.test.js: renders the fixture images through a shared cache
// a few times (and, with `trim`, trims it to a tiny budget in between); prints every description.
import { createPublishMediaProvider } from '../../dist/media/index.js';
import { createVariantCache } from '../../dist/media/variant-cache.js';

const [contentRoot, cacheDir, names, mode] = process.argv.slice(2);
const runs = [];
for (let i = 0; i < 3; i++) {
  const media = createPublishMediaProvider({ contentRoot, cacheDir });
  runs.push(await Promise.all(names.split(',').map((name) => media.describe(name))));
  if (mode === 'trim') await createVariantCache({ dir: cacheDir, maxBytes: 20_000 }).prune();
}
process.stdout.write(JSON.stringify(runs));
