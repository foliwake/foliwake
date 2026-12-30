#!/usr/bin/env node
// The release of the engine, as RELEASING.md describes it. Only the workflows call the commands that write.
//
//   node tools/release.mjs check                  what this commit's CHANGELOG.md asks for, and whether it may be done
//   node tools/release.mjs publish-image <digest>    the tag and the exact image name
//   node tools/release.mjs publish-release <digest>  the release page, then the moving names
//   node tools/release.mjs published              the published releases as JSON, for tools/engine-identity.mjs
//   node tools/release.mjs move-main <digest>     :main, if this commit is still the newest one of main
//
// Every command reads what is published anew and decides from that: it may run any number of times.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { headAndHistory } from './engine-identity.mjs';
import { parseChangelog } from './release/changelog.mjs';
import { decide, refuseUnless } from './release/decision.mjs';
import { feedText } from './release/feed.mjs';
import { GitHub } from './release/github.mjs';
import { moveMain, publishImage, publishRelease } from './release/publish.mjs';
import { Registry } from './release/registry.mjs';
import { readState } from './release/state.mjs';

const CHANGELOG = 'CHANGELOG.md';
export const ENVIRONMENT = 'engine-release';

/** What this commit asks for, and what is there. */
async function look({ github, registry, checkout }) {
  const { commit, history, changelog } = checkout();
  const state = await readState({ github, registry, history });
  const mainSections = parseChangelog((await github.fileOn('main', CHANGELOG)) ?? '');
  const sections = parseChangelog(changelog);
  return { state, decision: await decide({ sections, mainSections, commit, history, state, registry }) };
}

/** Nobody could stop a release whose environment asks nobody, so there is none. */
async function checkSetup(github) {
  const isReady = await github.asksAPerson(ENVIRONMENT);
  const how = 'Set it up first: RELEASING.md, "Before the first release".';
  refuseUnless(isReady, `The environment "${ENVIRONMENT}" has no required reviewer. ${how}`);
}

/** What the later jobs need, and the notes for the person who will approve. */
export async function check(world) {
  const { decision } = await look(world);
  if (decision.kind === 'nothing') {
    world.log(`Nothing to release: ${decision.why}`);
    return;
  }
  const { section, commit, position, digest, releases } = decision;
  await checkSetup(world.github);
  feedText(releases); // too large for the servers: better now than after the tag
  const { number, date, notes } = section;
  world.output({ number, commit, digest: digest ?? '' });
  const image = digest === null ? 'A new image will be built.' : `It goes on with ${digest}.`;
  world.summary(`# Engine ${number} (${date})\n\nCommit ${commit}, position ${position}. ${image}\n\n${notes}\n`);
  world.log(`Engine ${number} from ${commit}. ${image}`);
}

/** The release that this run was approved for; null when it was finished meanwhile. */
async function approved(world) {
  const seen = await look(world);
  if (seen.decision.kind === 'release') {
    await checkSetup(world.github);
    return seen;
  }
  world.log(`Nothing to do: ${seen.decision.why}`);
  return null;
}

export async function imageStep(world, digest) {
  const seen = await approved(world);
  if (seen) await publishImage(world, seen.decision, digest);
  // With nothing left to do there is nothing to attest either.
  world.output({ attested: `${seen === null || (await world.github.isAttested(digest))}` });
}

export async function releaseStep(world, digest) {
  const seen = await approved(world);
  if (!seen) return;
  const { decision, state } = seen;
  const { digest: tagged, section } = decision;
  refuseUnless(tagged === digest, `The tag v${section.number} names ${tagged}, not ${digest}.`);
  refuseUnless(await world.github.isAttested(digest), `${digest} has no attestation yet.`);
  await publishRelease(world, decision, state);
}

/** `{ number, commit }` of every release that has its page. */
export async function published(world) {
  const { history } = world.checkout();
  const state = await readState({ ...world, history });
  return state.known.filter(({ page }) => page !== null).map(({ number, commit }) => ({ number, commit }));
}

export const mainStep = (world, digest) => moveMain(world, world.checkout().commit, digest);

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

function worldOf(env) {
  const { GITHUB_TOKEN: token, GITHUB_ACTOR: user, GITHUB_REPOSITORY: repository } = env;
  const appendTo = (file, text) => file && appendFileSync(file, text);
  return {
    github: new GitHub({ repository, token }),
    registry: new Registry({ credentials: env.MAY_PUSH === 'true' ? { user, password: token } : null }),
    checkout: readCheckout,
    log: (line) => console.error(line),
    output: (values) => {
      const lines = Object.entries(values).map(([name, value]) => `${name}=${value}\n`);
      appendTo(env.GITHUB_OUTPUT, lines.join(''));
    },
    summary: (text) => appendTo(env.GITHUB_STEP_SUMMARY, text),
  };
}

const WRITES = { 'publish-image': imageStep, 'publish-release': releaseStep, 'move-main': mainStep };

async function main([command, digest], env) {
  const world = worldOf(env);
  if (command === 'check') return check(world);
  if (command === 'published') return console.log(JSON.stringify(await published(world)));
  const step = WRITES[command];
  refuseUnless(step, `Unknown command "${command}".`);
  checkMayWrite(env);
  refuseUnless(/^sha256:[0-9a-f]{64}$/.test(digest ?? ''), `"${digest}" is not the digest of an image.`);
  return step(world, digest);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await main(process.argv.slice(2), process.env).catch((error) => {
    // GitHub shows a line that begins so on the page of the run.
    console.error(`::error::${error.message.replaceAll('\n', ' ')}`);
    process.exitCode = 1;
  });
}
