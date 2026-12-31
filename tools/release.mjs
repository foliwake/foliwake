#!/usr/bin/env node
// The release of the engine, as RELEASING.md describes it. Only the workflows call the commands that write.
//
// One run of release.yml releases one number. Its first job finds what to release and hands it on; the later jobs get
// it, and the digest that the build job made, from the run (RELEASE, DIGEST) and never from a tag.
//
//   node tools/release.mjs review                 a pull request: may CHANGELOG.md be merged as it is
//   node tools/release.mjs check                  what this commit's CHANGELOG.md asks for, and whether it may be done
//   node tools/release.mjs old-engine <folder>    tests this checkout with the older engine that is built in the folder
//   node tools/release.mjs read-image <folder>    checks an image that was built and prints its digest
//   node tools/release.mjs send-image <folder>    puts it into the registry, without a name
//   node tools/release.mjs publish-image          the tag and the exact image name
//   node tools/release.mjs publish-release        the release page, then the moving names
//   node tools/release.mjs published              the released numbers as JSON, for tools/engine-identity.mjs
//   node tools/release.mjs publish-main <folder>  an image of main: :sha-…, and :main if its commit is the newest one
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { headAndHistory } from './engine-identity.mjs';
import { lineOf, parseChangelog } from './release/changelog.mjs';
import { checkNotOvertaken, checkSections, checkWanted, decide, refuseUnless } from './release/decision.mjs';
import { feedText } from './release/feed.mjs';
import { GitHub } from './release/github.mjs';
import { mainIdentity, releaseIdentity } from './release/identity.mjs';
import { readImageFolder, sendImageFolder } from './release/image-folder.mjs';
import { olderCommit, testOldEngine } from './release/old-engine.mjs';
import { moveMain, publishImage, publishRelease, readMovingName } from './release/publish.mjs';
import { Registry } from './release/registry.mjs';
import { positionOf, readUsed } from './release/state.mjs';

const CHANGELOG = 'CHANGELOG.md';
export const ENVIRONMENT = 'engine-release';
/** Linux takes no longer value of an environment variable than 128 KiB. */
const MAX_HANDED_ON = 120_000;

/** Nobody could stop a release whose environment asks nobody, so there is none. */
async function checkSetup(github) {
  const isReady = await github.asksAPerson(ENVIRONMENT);
  const how = 'Set it up first: RELEASING.md, "Before the first release".';
  refuseUnless(isReady, `The environment "${ENVIRONMENT}" has no required reviewer. ${how}`);
}

const sectionsOnMain = async (github) => parseChangelog((await github.fileOn('main', CHANGELOG)) ?? '');

/** For a pull request, on the commit that a merge would make. */
export async function review({ github, checkout, log }) {
  const sections = parseChangelog(checkout().changelog);
  checkSections(sections, await readUsed({ github, history: [] }));
  log(`${CHANGELOG} may be merged.`);
}

async function checkNamesAreFree(registry, number) {
  const isFree = (await registry.digestOf(number)) === null;
  refuseUnless(isFree, `The image :${number} exists without a tag v${number}. Find out who made it.`);
  for (const name of [lineOf(number), 'latest']) await readMovingName(registry, name);
}

/** What the later jobs need, as one line, and the notes for the person who will approve. */
export async function check({ github, registry, checkout, log, output, summary }) {
  const { commit, history, changelog } = checkout();
  const used = await readUsed({ github, history });
  const { why, section, position, releases } = decide({ sections: parseChangelog(changelog), commit, history, used });
  if (why) return log(`Nothing to release: ${why}`);

  const { number, date, notes } = section;
  checkWanted(section, await sectionsOnMain(github), false);
  await checkNamesAreFree(registry, number);
  await checkSetup(github);
  const release = JSON.stringify({ number, date, commit, position, notes, feed: feedText(releases) });
  refuseUnless(Buffer.byteLength(release) <= MAX_HANDED_ON, `The notes of ${number} are too long.`);
  output({ number, commit, older: olderCommit(used, { commit, history }), release });
  summary(`# Engine ${number} (${date})\n\nCommit ${commit}, position ${position}.\n\n${notes}\n`);
  log(`Engine ${number} from ${commit}`);
}

/** `{ own, used }`: what this number and all others have now, once nothing speaks against going on. */
async function readNow({ github, checkout }, release) {
  const { number } = release;
  const { commit, history } = checkout();
  refuseUnless(commit === release.commit, `This job has ${commit}, but ${release.commit} was approved.`);
  const used = await readUsed({ github, history });
  const own = used.find((each) => each.number === number);
  if (own?.page) return { own, used };
  checkNotOvertaken(number, used);
  checkWanted(release, await sectionsOnMain(github), own !== undefined);
  return { own, used };
}

export async function imageStep(world, { release, digest }) {
  const { own } = await readNow(world, release);
  await checkSetup(world.github);
  await publishImage(world, release, digest, own);
}

export async function releaseStep(world, { release, digest }) {
  await publishRelease(world, release, digest, await readNow(world, release));
}

/** `{ number, commit }` of every release. */
export async function published({ github, checkout }) {
  const used = await readUsed({ github, history: checkout().history });
  return used.filter(({ tag, page }) => tag && page).map(({ number, tag }) => ({ number, commit: tag.commit }));
}

export async function sendStep({ registry, log }, { release, digest }, folder) {
  await sendImageFolder(registry, folder, digest, releaseIdentity(release));
  log(`The registry has ${digest}`);
}

export async function mainStep(world, digest, folder) {
  const { commit, history } = world.checkout();
  const identity = mainIdentity({ commit, position: positionOf(history, commit) });
  await sendImageFolder(world.registry, folder, digest, identity);
  await world.registry.setName(`sha-${commit.slice(0, 7)}`, digest);
  await moveMain(world, commit, digest);
}

/** Only a workflow run on main may write: never a computer, a branch or a tag. */
function checkMayWrite({ GITHUB_ACTIONS, GITHUB_REF, GITHUB_EVENT_NAME }) {
  const isRun = GITHUB_ACTIONS === 'true' && GITHUB_REF === 'refs/heads/main' && GITHUB_EVENT_NAME === 'push';
  refuseUnless(isRun, 'Only the workflow of a push to main publishes.');
}

/** A run that is started again has main as it was then: its newest commits are fetched first. */
function readCheckout() {
  execFileSync('git', ['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
  return { ...headAndHistory(process.cwd()), changelog: readFileSync(CHANGELOG, 'utf8') };
}

function worldOf(env, { credentials = null, checkout = readCheckout } = {}) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository } = env;
  const appendTo = (file, text) => file && appendFileSync(file, text);
  return {
    github: new GitHub({ repository, token }),
    registry: new Registry({ credentials }),
    checkout,
    run: `https://github.com/${repository}/actions/runs/${env.GITHUB_RUN_ID}`,
    log: (line) => console.error(line),
    output: (values) => {
      const lines = Object.entries(values).map(([name, value]) => `${name}=${value}\n`);
      appendTo(env.GITHUB_OUTPUT, lines.join(''));
    },
    summary: (text) => appendTo(env.GITHUB_STEP_SUMMARY, text),
  };
}

/** The digest that the build job of this run handed on. */
function digestFrom({ DIGEST }) {
  refuseUnless(/^sha256:[0-9a-f]{64}$/.test(DIGEST ?? ''), `"${DIGEST}" is not the digest of an image.`);
  return DIGEST;
}

/** What the run found and built. */
const handedOn = (env) => ({ release: JSON.parse(env.RELEASE), digest: digestFrom(env) });

const READS = {
  // The commit that a merge would make has no place on main yet, and none is needed.
  review: (env) => review(worldOf(env, { checkout: () => ({ changelog: readFileSync(CHANGELOG, 'utf8') }) })),
  check: (env) => check(worldOf(env)),
  'old-engine': (env, folder) => {
    const commits = { candidate: env.COMMIT, older: env.OLDER };
    const folders = { candidate: process.cwd(), older: path.resolve(folder) };
    testOldEngine(folders, commits, { log: (line) => console.error(line) });
  },
  published: async (env) => console.log(JSON.stringify(await published(worldOf(env)))),
  'read-image': (env, folder) => {
    const { digest } = readImageFolder(folder);
    worldOf(env).output({ digest });
    console.error(digest);
  },
};

const WRITES = {
  'send-image': (world, env, folder) => sendStep(world, handedOn(env), folder),
  'publish-image': (world, env) => imageStep(world, handedOn(env)),
  'publish-release': (world, env) => releaseStep(world, handedOn(env)),
  'publish-main': (world, env, folder) => mainStep(world, digestFrom(env), folder),
};

async function main([command, folder], env) {
  if (Object.hasOwn(READS, command)) return READS[command](env, folder);
  refuseUnless(Object.hasOwn(WRITES, command), `Unknown command "${command}".`);
  checkMayWrite(env);
  const credentials = { user: env.GITHUB_ACTOR, password: env.GITHUB_TOKEN };
  return WRITES[command](worldOf(env, { credentials }), env, folder);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await main(process.argv.slice(2), process.env).catch((error) => {
    // GitHub shows a line that begins so on the page of the run.
    console.error(`::error::${error.message.replaceAll('\n', ' ')}`);
    process.exitCode = 1;
  });
}
