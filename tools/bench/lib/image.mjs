// `image`: builds the package's image from this checkout, tagged foliwake-bench:<short commit> and labelled
// with the commit, so the manifest can name both the image ID and the engine revision it was built from.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { docker } from './docker.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BUILD_TIMEOUT_MS = 40 * 60_000;

function git(args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: REPO, timeout: 30_000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout.trim()),
    );
  });
}

/** Builds the image; refuses a checkout with uncommitted engine changes (the label would not describe it). */
export async function buildImage() {
  const dirty = await git(['status', '--porcelain', '--', 'src', 'packages', 'plugins', 'admin-ui', 'deploy']);
  if (dirty) throw new Error('uncommitted changes in the engine: commit them first, the image is labelled by commit');
  const commit = await git(['rev-parse', 'HEAD']);
  const tag = `foliwake-bench:${commit.slice(0, 8)}`;
  const label = `org.opencontainers.image.revision=${commit}`;
  const args = ['build', '-f', path.join(REPO, 'deploy/docker/Dockerfile'), '--label', label, '-t', tag, REPO];
  await docker(args, { timeoutMs: BUILD_TIMEOUT_MS });
  return tag;
}
