// Before a commit is prepared on a server (`code.deploy`, `branches.update` from a commit): when the
// site's checkout does not have it, it is fetched from the site's configured repository
// (src/publish/git-fetch.ts). CI names the commit; nobody pushes it to the server first. The commit
// check stays where it was: the capture reads exactly that commit, and `code.deploy` compares what was
// captured with what it asked for.
//
// A repository host serves more commits than its branches hold: on GitHub, any commit of a fork in the same
// network is fetchable by SHA through the parent's URL, and so is a force-pushed-away one. A CI key that leaks
// must not be able to release such code, so the commit is never fetched by its own SHA: the tip of the branch
// it may come from is (`code.deployBranch` for a deploy, the named branch for a branch preview, plus
// `<code.buildPrefix><branch>` for a built site), and the commit must be that tip or one of its ancestors.
// The check runs also when the checkout has the commit already, since a commit's presence proves nothing.
// Every revision form ends in that check: a short SHA is resolved among the checkout's objects first, and a
// branch name must be an allowed branch itself, which then means its tip in the repository (never a local
// ref of the checkout). Any other form (another branch, a tag, `HEAD`, `<sha>~1`) is refused.
//
// The read token is the credential `<SITE>__CODE_TOKEN` (site ID upper case, `-` as `_`), looked up
// through the credential resolver when the fetch runs (`foliwake credential set MYSITE__CODE_TOKEN`).
// Without one the repository is fetched as public.
import { CredentialStoreError } from '../../credentials/provider.js';
import { PublishError } from '../../publish/errors.js';
import { branchTips, commitOfPrefix, fetchCommit, hasCommit, isAncestor, remoteOf } from '../../publish/git-fetch.js';
import { keepCommits } from '../../publish/git-kept.js';
import { alignCheckoutOrigin, verifyRepositoryBinding } from '../../sites/repository.js';
import { credentialsOfRuntime } from '../credentials/uses.js';
import { refusal } from '../errors.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { makeMissingCheckout } from './checkout.js';
import { scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import type { Site } from '../../sites/config.js';
import { credentialedSite } from '../sites/settings.js';

const SHA = /^[0-9a-f]{40}$/;

/** The credential that holds the read token of a site's code repository. */
export function codeTokenName(siteId: string): string {
  return `${siteId.toUpperCase().replaceAll('-', '_')}__CODE_TOKEN`;
}

async function tokenOf(runtime: CoreRuntime, siteId: string): Promise<string | null> {
  try {
    return await credentialsOfRuntime(runtime).resolve({ site: siteId, name: codeTokenName(siteId) });
  } catch (error) {
    if (error instanceof CredentialStoreError) throw refusal(error.code, 'unavailable', error.message);
    throw error;
  }
}

function fetchRefusal(error: unknown, site: CoreSite): never {
  if (!(error instanceof PublishError)) throw error;
  const scrub = scrubberFor(site.privateValues);
  const category = error.code === 'CODE_FETCH_UNAVAILABLE' ? 'refused' : 'unavailable';
  throw refusal(error.code, category, messageScrub(scrub)(error.message));
}

/** What the commit is for: a deploy of the site's code, or a branch preview of that branch. */
export type RevisionUse = { deploy: true } | { branch: string };

/** The branches of the site's repository the commit may come from. */
function allowedBranches(settings: Site, use: RevisionUse): string[] {
  // Settings a runtime builds by hand may lack the resolved keys: the loader's defaults then.
  if ('deploy' in use) return [settings.deployBranch ?? settings.defaultBranch ?? 'main'];
  return settings.buildPrefix ? [use.branch, `${settings.buildPrefix}${use.branch}`] : [use.branch];
}

interface TipsInput {
  cwd: string;
  repository: string;
  branches: readonly string[];
  token: string | null;
}

/** The tip of each allowed branch the repository has (branch name → SHA), fetched into the checkout. */
async function fetchTips({ cwd, repository, branches, token }: TipsInput): Promise<Map<string, string>> {
  const tips = await branchTips({ cwd, repository, branches, token });
  for (const tip of tips.values()) {
    if (!(await hasCommit(cwd, tip))) await fetchCommit({ cwd, repository, sha: tip, token });
  }
  return tips;
}

/** Remembers the tips, so the next fetch is small. A release does not fail for it: that costs only disk space. */
async function rememberTips(runtime: CoreRuntime, cwd: string, tips: Map<string, string>): Promise<void> {
  try {
    await keepCommits(cwd, tips.values());
  } catch (error) {
    runtime.logDetail(`the fetched commits were not kept: ${String(error instanceof Error ? error.stack : error)}`);
  }
}

/** The full SHA `rev` names: a full SHA as it is, a short one among the checkout's commits; else null. */
async function commitOf(cwd: string, rev: string): Promise<string | null> {
  return SHA.test(rev) ? rev : commitOfPrefix(cwd, rev);
}

/** The full SHA of `rev` when it is an allowed branch, or a commit one of their tips reaches; else null. */
async function revisionOnBranch(cwd: string, rev: string, tips: Map<string, string>): Promise<string | null> {
  const tip = tips.get(rev);
  if (tip !== undefined) return tip;
  const sha = await commitOf(cwd, rev);
  if (sha === null) return null;
  for (const allowed of tips.values()) if (await isAncestor(cwd, sha, allowed)) return sha;
  return null;
}

function notOnBranch(rev: string, branches: readonly string[], use: RevisionUse): never {
  const names = branches.map((branch) => `"${branch}"`).join(' or ');
  const fix = 'deploy' in use ? ' (or name the branch: `site set code.deployBranch <branch>`)' : '';
  const message =
    `Revision ${rev} is not ${names} of the site's repository or a commit on it; only those are released. ` +
    `Name the commit by its SHA (or the branch itself) and push it there first${fix}. Nothing was changed.`;
  throw refusal('CODE_REVISION_NOT_ON_BRANCH', 'refused', message);
}

/**
 * The site's own checkout, ready for a fetch: made when it is missing, with the site's repository as its `origin`.
 * Refused before anything is written when the address cannot be fetched from, and before anything is fetched when
 * the folder is another repository's checkout or only a folder inside one.
 */
async function readyCheckout(codeRoot: string, repository: string): Promise<void> {
  remoteOf(repository, null);
  await makeMissingCheckout(codeRoot);
  // A checkout without `origin` gets one: a new one, or one made from a bundle before the site named its repository.
  await alignCheckoutOrigin({ codeRoot, repository });
  await verifyRepositoryBinding({ codeRoot, repository });
}

/**
 * Makes sure the site's checkout has the commit `rev` names and that it is on a branch `use` allows, fetched
 * from `code.repository` with that branch; answers its full SHA, the revision to prepare. A local-only site:
 * `rev` as it is (the capture reads its own checkout). `kept`: the settings whose checkout is locked.
 * Called alone with the checkout (./checkout.ts), which is made again from the repository when it is missing.
 */
export async function ensureRevision(
  runtime: CoreRuntime,
  site: CoreSite,
  rev: string,
  use: RevisionUse,
  kept?: Site,
): Promise<string> {
  const settings = kept ?? (await credentialedSite(runtime, site.id));
  if (settings.repository === null) return rev;
  await readyCheckout(settings.codeRoot, settings.repository).catch((error: unknown) => fetchRefusal(error, site));
  const branches = allowedBranches(settings, use);
  const token = await tokenOf(runtime, site.id);
  const cwd = settings.codeRoot;
  let sha: string | null = null;
  try {
    const tips = await fetchTips({ cwd, repository: settings.repository, branches, token });
    await rememberTips(runtime, cwd, tips);
    sha = await revisionOnBranch(cwd, rev, tips);
  } catch (error) {
    fetchRefusal(error, site);
  }
  if (sha === null) notOnBranch(rev, branches, use);
  return sha;
}
