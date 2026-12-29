// The commits a site's code checkout remembers as fetched: refs/foliwake/fetched/<time>-<sha>. A fetch tells the
// repository what these refs reach, so only what is new is sent; without them every fetch brought everything
// since the checkout was made once more. They also keep Git's own cleaning (./git-clean.ts) off these commits.
//
// They say "fetched", never "allowed": what may be released is decided by the repository's branches at the
// moment of the request (src/core/code/fetch-revision.ts), and no one reads these refs for that.
import { PublishError } from './errors.js';
import { quietEnv, runGit } from './git-fetch.js';

const NAMESPACE = 'refs/foliwake/fetched/';
/** How many commits stay known, the newest first. */
export const KEPT_COMMITS = 20;

interface KeptRef {
  name: string;
  sha: string;
}

async function keptRefs(cwd: string): Promise<KeptRef[]> {
  const args = ['for-each-ref', '--sort=-refname', '--format=%(refname) %(objectname)', NAMESPACE];
  const listed = await runGit(cwd, args, quietEnv());
  const lines = listed.stdout.split('\n').filter(Boolean);
  return lines.map((line) => {
    const [name, sha] = line.split(' ');
    return { name, sha };
  });
}

/** Names sort by time: the milliseconds have 13 digits until the year 2286. */
const refsFor = (shas: Iterable<string>, now: number): KeptRef[] =>
  [...new Set(shas)].map((sha) => ({ name: `${NAMESPACE}${now}-${sha}`, sha }));

/**
 * Remembers `shas`, commits the checkout has, as the newest ones, and forgets all but KEPT_COMMITS, in one
 * transaction.
 */
export async function keepCommits(cwd: string, shas: Iterable<string>, now = Date.now()): Promise<void> {
  const added = refsFor(shas, now);
  if (added.length === 0) return;
  const addedNames = new Set(added.map((ref) => ref.name));
  const addedShas = new Set(added.map((ref) => ref.sha));
  const earlier = (await keptRefs(cwd)).filter((ref) => !addedNames.has(ref.name));
  const others = earlier.filter((ref) => !addedShas.has(ref.sha));
  const staying = new Set(others.slice(0, Math.max(0, KEPT_COMMITS - added.length)));
  const commands = [
    ...added.map((ref) => `update ${ref.name} ${ref.sha}`),
    ...earlier.filter((ref) => !staying.has(ref)).map((ref) => `delete ${ref.name}`),
  ];
  const written = await runGit(cwd, ['update-ref', '--stdin'], quietEnv(), `${commands.join('\n')}\n`);
  if (written.code !== 0) {
    throw new PublishError('CODE_FETCH_FAILED', `The fetched commits could not be kept: ${written.stderr.trim()}`);
  }
}
