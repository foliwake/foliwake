#!/usr/bin/env node
// What the official image workflow says of the build it makes (.github/workflows/docker-image.yml): prints the build
// arguments of deploy/docker/Dockerfile, one NAME=value per line.
//
//   node tools/engine-identity.mjs main
//   node tools/engine-identity.mjs release v1.2.3
//
// The commit is HEAD. Its position is the number of commits on main up to it, first parents only, so it needs the
// full history: a shallow checkout is refused, and so is a commit that is not on main. Tags are never read: a tag
// alone does not say that its release was published.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KINDS = ['main', 'release'];

const gitIn =
  (cwd) =>
  (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();

/** main's own commits, the oldest first: the position of a commit is its place in this list, from 1. */
function historyOf(git, main) {
  if (git('rev-parse', '--is-shallow-repository') === 'true') {
    throw new Error('This checkout is shallow: fetch the full history (fetch-depth: 0).');
  }
  return git('rev-list', '--first-parent', '--reverse', main).split('\n');
}

function positionIn(history, commit) {
  const index = history.indexOf(commit);
  if (index === -1) throw new Error(`${commit} is not a commit of main (first parents).`);
  return index + 1;
}

/** The newest of the published releases that this build contains, or null. */
function newestReleaseIn(history, publishedReleases, buildPosition) {
  const contained = publishedReleases
    .map(({ number, commit }) => ({ number, position: history.indexOf(commit) + 1 }))
    .filter(({ position }) => position > 0 && position <= buildPosition);
  return contained.sort((a, b) => b.position - a.position)[0] ?? null;
}

/**
 * The identity of HEAD of the checkout `cwd`, as version.json has it. `tag`: of a release, `v` and its number.
 * `publishedReleases`: `{ number, commit }` of each release that people can get.
 */
export function officialIdentity({ cwd, kind, tag = '', main = 'origin/main', publishedReleases = [] }) {
  if (!KINDS.includes(kind)) throw new Error(`Unknown kind of build "${kind}": ${KINDS.join(' or ')}.`);
  if (kind === 'release' && !/^v\d/.test(tag)) throw new Error(`"${tag}" is not the tag of a release.`);
  const git = gitIn(cwd);
  const history = historyOf(git, main);
  const commit = git('rev-parse', 'HEAD^{commit}');
  const position = positionIn(history, commit);
  const release =
    kind === 'release' ? { number: tag.slice(1), position } : newestReleaseIn(history, publishedReleases, position);
  return { kind, commit, position, release };
}

/** The build arguments that write-version.mjs turns into the same identity again. */
export function buildArguments({ kind, commit, position, release }) {
  return [
    `ENGINE_KIND=${kind}`,
    `ENGINE_COMMIT=${commit}`,
    `ENGINE_POSITION=${position}`,
    `ENGINE_RELEASE=${release?.number ?? ''}`,
    `ENGINE_RELEASE_POSITION=${release?.position ?? ''}`,
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [kind, tag] = process.argv.slice(2);
  try {
    console.log(buildArguments(officialIdentity({ cwd: process.cwd(), kind, tag })).join('\n'));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
