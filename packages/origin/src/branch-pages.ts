// Preview pages with branch code (contract §3.4.1): one preview-content snapshot, one branch
// snapshot, every code URL pinned to the branch's code release.
import type { SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';
import { type BranchLabel, type BranchRefRecord, branchReviewTarget } from '@foliwake/release-formats/branches';
import { isFragmentPage } from '@foliwake/release-formats/site-chrome';
import { entryTemplateProblems } from '@foliwake/release-formats/templates';
import {
  type ExplicitBranchHost,
  type RequestBranch,
  branchIdentityHeaders,
  readActiveBranchRef,
  unknownBranch,
} from './branch-hosts.js';
import { walkBranch } from './eligibility.js';
import type { HandlerState } from './handler-state.js';
import { answerRedirect } from './redirect-route.js';
import { previewPageLanguages } from './language-links.js';
import { entryAt, respondPage } from './pages.js';
import {
  readChannelRef,
  readCodeRelease,
  readContentRelease,
  readDescriptor,
  readSelection,
  readShell,
  readSiteRelease,
  readTemplates,
} from './release-reads.js';
import {
  DIAGNOSTIC_HEADERS,
  type Exchange,
  HTML_404_HEADERS,
  NOT_FOUND_PAGE,
  answerNotPublished,
  diagnosticsPage,
  send,
} from './responses.js';

type BranchPageRecords = Awaited<ReturnType<typeof readBranchPageRecords>>;

interface HtmlContract {
  what: string;
  id: string;
  version: unknown;
}

/** What the refusals of one branch page name. */
interface BranchRefusal {
  branch: string;
  codeReleaseId: string;
  headers: Record<string, string>;
}

function refuseContractMismatch(
  state: HandlerState,
  exchange: Exchange,
  { branch, codeReleaseId, headers }: BranchRefusal,
  contracts: HtmlContract[],
): void {
  const versions = contracts.map(({ what, version }) => `${what}=${version}`).join(', ');
  state.log(`[origin] preview branch ${branch}: html_contract mismatch ${versions}`);
  const page = diagnosticsPage('Incompatible branch preview', [
    `Branch "${branch}" selects code release ${codeReleaseId}, which cannot render the current preview content.`,
    ...contracts.map(({ what, id, version }) => `${what} ${id}: html_contract ${version}`),
    'Nothing was substituted: select compatible code for this branch or migrate the content.',
  ]);
  send(state, exchange, 409, { ...DIAGNOSTIC_HEADERS, ...headers }, page);
}

function refuseUndeclaredComponents(
  state: HandlerState,
  exchange: Exchange,
  { branch, codeReleaseId, headers }: BranchRefusal,
  missing: string[],
): void {
  state.log(`[origin] preview branch ${branch}: code ${codeReleaseId} lacks component(s) ${missing.join(', ')}`);
  const page = diagnosticsPage('Incompatible branch preview', [
    `Branch "${branch}" selects code release ${codeReleaseId}, which does not declare component(s) ` +
      `used by the preview content: ${missing.join(', ')}.`,
    'Nothing was substituted: select code that declares these components for this branch.',
  ]);
  send(state, exchange, 409, { ...DIAGNOSTIC_HEADERS, ...headers }, page);
}

function refuseTemplateProblems(
  state: HandlerState,
  exchange: Exchange,
  { branch, codeReleaseId, headers }: BranchRefusal,
  problems: string[],
): void {
  state.log(`[origin] preview branch ${branch}: code ${codeReleaseId}: ${problems.join('; ')}`);
  const page = diagnosticsPage('Incompatible branch preview', [
    `Branch "${branch}" selects code release ${codeReleaseId}, whose templates do not fit the preview content.`,
    ...problems,
    'Nothing was substituted: select code whose templates fit, or change the pages.',
  ]);
  send(state, exchange, 409, { ...DIAGNOSTIC_HEADERS, ...headers }, page);
}

/** One preview-content snapshot and the branch's code, read in this order. */
async function readBranchPageRecords(state: HandlerState, previewRef: SiteRefRecord, codeReleaseId: string) {
  const siteRelease = await readSiteRelease(state, previewRef.site_release);
  const [contentRelease, codeRelease] = await Promise.all([
    readContentRelease(state, siteRelease.content_release),
    readCodeRelease(state, codeReleaseId),
  ]);
  const shell = await readShell(state, codeReleaseId, codeRelease.shell);
  const descriptorFile = codeRelease.component_assets;
  const descriptor = descriptorFile ? await readDescriptor(state, codeReleaseId, descriptorFile) : null;
  const templates = await readTemplates(state, codeReleaseId, codeRelease);
  return { siteRelease, contentRelease, codeRelease, shell, descriptor, templates };
}

function htmlContractsOf(
  { siteRelease, contentRelease, codeRelease, shell, descriptor }: BranchPageRecords,
  codeReleaseId: string,
): HtmlContract[] {
  const contracts: HtmlContract[] = [
    { what: 'preview content', id: siteRelease.content_release, version: contentRelease.html_contract },
    { what: 'branch code', id: codeReleaseId, version: codeRelease.html_contract },
    { what: 'page shell', id: `${codeReleaseId}/${codeRelease.shell}`, version: shell.html_contract },
  ];
  if (descriptor) {
    const id = `${codeReleaseId}/${codeRelease.component_assets}`;
    contracts.push({ what: 'component descriptor', id, version: descriptor.htmlContract });
  }
  return contracts;
}

// Same rule as live promotion (src/publish/code.js assertCompatible): every
// component used by the preview content must be declared by the branch code.
function undeclaredComponents({ contentRelease, descriptor }: BranchPageRecords): string[] {
  const declared = descriptor?.components ?? {};
  const entries = Object.values(contentRelease.entries);
  const used = entries.flatMap((entry) => entry.metadata?.components ?? []);
  return [...new Set(used)].filter((name) => !Object.hasOwn(declared, name)).sort();
}

// Same rules as live promotion (src/publish/code.ts assertTemplateRules), over the same page set.
function templateProblems({ contentRelease, templates }: BranchPageRecords): string[] {
  const entries = Object.entries(contentRelease.entries);
  return entries.flatMap(([pagePath, entry]) =>
    entryTemplateProblems(pagePath, entry, templates).map(({ code, message }) => `${code} ${pagePath}: ${message}`),
  );
}

async function serveBranchPage(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  label: BranchLabel,
  found: unknown,
  hostName: string | null,
  pinned?: SiteRefRecord,
): Promise<void> {
  await walkBranch(state, label, found); // validates the ref and makes its history eligible
  const branchRef = found as BranchRefRecord; // validated by walkBranch() above (it throws otherwise)
  const previewRef = pinned ?? (await readChannelRef(state));
  if (!previewRef) return answerNotPublished(state, exchange);
  const selection = await readSelection(state, label, branchRef.selection);
  const codeReleaseId = selection.code_release;
  const records = await readBranchPageRecords(state, previewRef, codeReleaseId);
  const headers = {
    ...branchIdentityHeaders(branchRef, label, hostName),
    'X-Code-Release': codeReleaseId,
    'X-Site-Generation': String(previewRef.generation),
  };
  const refusal: BranchRefusal = { branch: branchRef.branch, codeReleaseId, headers };
  const contracts = htmlContractsOf(records, codeReleaseId);
  if (new Set(contracts.map(({ version }) => version)).size !== 1) {
    return refuseContractMismatch(state, exchange, refusal, contracts);
  }
  const missing = undeclaredComponents(records);
  if (missing.length > 0) return refuseUndeclaredComponents(state, exchange, refusal, missing);
  const problems = templateProblems(records);
  if (problems.length > 0) return refuseTemplateProblems(state, exchange, refusal, problems);
  const { entries } = records.contentRelease;
  const entry = entryAt(entries, pathname);
  const isFragment = isFragmentPage(records.shell.chrome, entries, pathname);
  if (!entry && !isFragment && (await answerRedirect(state, exchange, pathname, previewRef, records, headers))) return;
  if (!entry || isFragment) return send(state, exchange, 404, { ...HTML_404_HEADERS, ...headers }, NOT_FOUND_PAGE);
  const linked = { path: pathname, entries, chrome: records.shell.chrome };
  return respondPage(state, exchange, {
    path: pathname,
    entry,
    entries,
    code: { id: codeReleaseId, release: records.codeRelease },
    shell: records.shell,
    htmlContract: records.contentRelease.html_contract,
    // Not X-Preview-Release: a bare release means the plain host's pair, and this page has other code.
    extraHeaders: { ...headers, 'X-Publish-Expect': branchReviewTarget(previewRef.site_release, codeReleaseId) },
    siteRef: previewRef,
    descriptor: records.descriptor,
    templates: records.templates,
    languages: previewPageLanguages(records.shell.languages, linked),
  });
}

/** An explicit branch host: one read of the branch ref per page response. */
export async function serveBranchHostPage(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  branch: RequestBranch & { host: ExplicitBranchHost },
  pinned?: SiteRefRecord,
): Promise<void> {
  const branchRef = await readActiveBranchRef(state, branch.label);
  if (!branchRef) return unknownBranch(state, exchange, branch.host);
  return serveBranchPage(state, exchange, pathname, branch.label, branchRef, branch.hostName, pinned);
}
