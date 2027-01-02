// `preview` and `publish` of a configured site, which still call the engine directly (in a
// folder linked to a site they are `project preview|publish`, on core); they move onto core
// next, and this file goes with them. Their oclif commands (src/cli/commands/{preview,publish}.ts)
// call runCommand.
// Human-readable output by default; --json prints one JSON document per command.
import path from 'node:path';

import { parseExpectedVersion } from '@foliwake/release-formats/branches';
import type { Diagnostic } from '../content/diagnostics.js';
import type { PreviewVersion, ProgressStage, Publisher, PublishResult } from '../publish/index.js';
import type { Channel, OperationRecords } from '../publish/records.js';
import { BRAND } from '@foliwake/release-formats/brand';
import { phase } from '../observability/timings.js';
import { timedCommand } from '../observability/cli-timings.js';
import { traceEntry } from '../observability/traces.js';
import type { CredentialedSite } from '../sites/config.js';
import { loadProject } from './config-file.js';
import type { Store } from '../store/types.js';
import { isWorkingFolder, refusePublishedPathClashes, refuseStalePages } from '../sources/snapshots.js';
import { openResynced } from '../operations/publish-resync.js';
import { type SourceInputs, describeInputs, pinWithInputs } from '../operations/source-inputs.js';
import { channelEntries } from '../operations/channel-entries.js';
import { type CacheRefresh, readPreviewPin, refreshTimeoutMs, settleCommitted } from '../operations/content-operation.js';
import { committedFact } from '../operations/delivery.js';
import { type CommittedOperation, refreshPendingMessage } from '../operations/refresh-message.js';
import {
  type ContentRoot,
  type ProgressHandler,
  contentFolderRoot,
  openSiteContentRoot,
  openSitePublisher,
  publisherRoot,
} from '../operations/site-content.js';
import type { ExpectedVersion } from '../publish/db.js';
import type { BlockDefinitionWarning } from '../publish/code.js';
import { UsageError } from './describe-error.js';
import { canDim, contentProblems, headerLine, leftOutProblems, problemLines } from './render/problems.js';

const C = BRAND.command;

/** The options of the three commands, as their oclif commands pass them; only those given are present. */
export interface CommandOptions {
  config?: string;
  site?: string;
  content?: string;
  'use-selected'?: string;
  expect?: string;
  code?: string;
  wait?: boolean;
  'wait-timeout'?: string;
  json?: boolean;
  verbose?: boolean;
  timings?: boolean;
  /** preview: sync the named pages first (preview-sync.ts). */
  sync?: boolean;
  /** The collections whose lookups it renews (preview) or publishes. */
  collection?: string[];
}

/** The command words: `preview` or `publish`. */
export type CommandName = 'preview' | 'publish';

// --content wins; otherwise the site's content root (one local
// Markdown source is its folder, exactly as before; several sources are combined
// into a private directory; a remote source needs a selected snapshot, else
// SOURCE_NOT_SYNCED). `persistIdentity` (preview, publish) records page IDs
// allocated for new identities.
async function openContentRoot(options: CommandOptions, config: CredentialedSite, { persistIdentity = false, store = persistIdentity, records = null }: { persistIdentity?: boolean; store?: boolean; records?: OperationRecords | null } = {}): Promise<ContentRoot> {
  if (options.content) return contentFolderRoot(config, path.resolve(process.cwd(), options.content));
  const root = await openSiteContentRoot(config, { persistIdentity, store, records });
  if (root.provisional && !options.json) console.error('Note: page IDs of new pages are provisional here (the published pages were not consulted); preview/publish decide them.');
  return root;
}

// No silent substitution: refuse requested pages of sources whose latest sync was not accepted.
function refuseStale(content: ContentRoot, requested: string[] | null, options: CommandOptions, channel: 'live' | 'preview'): void {
  const useSelected = (options['use-selected'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const { warnings } = refuseStalePages({ stale: content.stale, requested, state: content.identity, useSelected, channel, notReread: content.notReread });
  for (const warning of warnings) console.error(`Warning: ${warning}`);
}

// ---------- progress and results ----------

const STAGE_TEXT: Readonly<Partial<Record<ProgressStage, string>>> = {
  validating: 'Validating',
  'preparing-images': 'Preparing images',
  uploading: 'Uploading',
  committing: 'Committing',
  purging: 'Refreshing caches',
};

function progressPrinter(json: boolean | undefined): ProgressHandler | undefined {
  if (json) return undefined;
  let last: ProgressStage | null = null;
  return ({ stage, pages }) => {
    if (!STAGE_TEXT[stage] || stage === last) return;
    last = stage;
    const subject = stage === 'validating' && pages?.length ? ` ${pages.join(', ')}` : '';
    console.log(`${STAGE_TEXT[stage]}${subject}…`);
  };
}

const SUCCESS: ReadonlySet<string> = new Set(['committed', 'done', 'noop']);

// The fields of a failed publisher or branch result that are printed.
interface FailedResult {
  kind: unknown;
  state: string;
  code?: string;
  message?: string;
  diagnostics?: Diagnostic[];
}

// Site block definition warnings: the target code changes or lacks a definition live pages were compiled with.
function printBlockWarnings(warnings: readonly BlockDefinitionWarning[] | undefined): void {
  for (const warning of warnings ?? []) {
    console.log(`Warning: ${warning.message}`);
    if (warning.code.startsWith('COLLECTION_')) continue; // its message says what to do
    console.log('  Check these pages with the new code in preview; republish them to compile them with the new definition.');
  }
}

// Blocks the previewed pages show as text, grouped by page like the errors of pages left out.
function printPageWarnings(warnings: readonly Diagnostic[] = [], verbose = false): void {
  const problems = contentProblems(warnings);
  if (problems.length === 0) return;
  console.log(headerLine(['Blocks shown as text'], problems));
  for (const line of problemLines(problems, { verbose, indent: '  ', dim: canDim() })) console.log(line);
}

// What a failed operation did not change, for its header line.
const UNCHANGED: Readonly<Record<string, string>> = {
  preview: 'Preview not updated · published pages unchanged',
  publish: 'Nothing published · live pages unchanged',
};

/** A failure: a header, every problem grouped by page with what to do; codes and the engine's text with --verbose. */
function printFailure(result: FailedResult, verbose = false): void {
  const problems = contentProblems(result.diagnostics ?? []);
  const kind = String(result.kind);
  console.log(headerLine([UNCHANGED[kind] ?? `${kind} failed`], problems));
  if (result.message && (problems.length === 0 || verbose)) console.log(`  ${result.message}`);
  for (const line of problemLines(problems, { verbose, indent: '  ', dim: canDim() })) console.log(line);
  if (verbose) console.log(`  [${result.state}${result.code ? ` ${result.code}` : ''}]`);
  else if (result.code) console.log(`Technical details: --verbose. [${result.code}]`);
}

// Host for printed URLs: the site's first live host / preview base host.
function channelHost(config: CredentialedSite, channel: Channel): string {
  return channel === 'preview' ? config.previewBaseHost : config.liveHosts[0];
}

async function pageUrls(store: Pick<Store, 'get'>, channel: Channel, pageIds: string[], port: number, host: string): Promise<string[]> {
  const current = await channelEntries(store, channel);
  if (!current) return [];
  return pageIds
    .map((id) => current.entries.get(id))
    .filter((entry) => entry !== undefined)
    .map((entry) => `http://${host}:${port}${entry.path}`);
}

/**
 * The page URLs printed after a commit, read best-effort: the commit already stands, so a store that fails
 * now (the same outage a post-commit recheck reports) leaves the URLs out with a note, never a failure exit.
 */
export async function committedPageUrls(read: () => Promise<string[]>): Promise<{ urls: string[]; note?: string }> {
  try {
    return { urls: await read() };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { urls: [], note: `The page URLs could not be read (${reason}); the commit stands.` };
  }
}

interface FinishInput {
  publisher: Publisher;
  store: Store;
  config: CredentialedSite;
  result: PublishResult;
  options: CommandOptions;
  verb: string;
  pages: string[];
  channel?: Channel;
  /** What the command changes (the wording of a pending cache refresh). */
  operation: CommittedOperation;
}

async function finishOperation({ publisher, store, config, result, options, verb, pages, channel = 'live', operation }: FinishInput): Promise<number> {
  if (!SUCCESS.has(result.state)) {
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else printFailure(result, options.verbose);
    return 1;
  }
  if (result.state === 'noop') {
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`Nothing to do: ${result.message ?? 'already up to date.'}`);
    return 0;
  }
  if (!options.json) {
    const port = channel === 'preview' ? config.previewPort : config.originPort;
    const host = channelHost(config, channel);
    const read = async (): Promise<string[]> => (pages.length ? pageUrls(store, channel, pages, port, host) : []);
    const { urls, note } = await committedPageUrls(read);
    const subject = pages.length ? ` ${pages.join(', ')}` : '';
    console.log(`${verb}${subject} → release ${result.generation} (${result.siteRelease})`);
    for (const url of urls) console.log(`  ${url}`);
    if (note) console.log(`Note: ${note}`);
    // Successful results can still carry a warning, e.g. pages left out of a preview: those are listed with why.
    const leftOut = leftOutProblems(result.leftOut ?? []);
    if (leftOut.length > 0) {
      console.log(headerLine([`${result.leftOut?.length ?? 0} page(s) left out of the preview`, 'their published version is unchanged'], leftOut));
      for (const line of problemLines(leftOut, { verbose: options.verbose, indent: '  ', dim: canDim() })) console.log(line);
      if (options.verbose && result.message) console.log(`  [${result.message}]`);
    } else if (result.message) console.log(`Note: ${result.message}`);
    // Live pages compiled with site block definitions this code changes or lacks.
    printBlockWarnings(result.blockWarnings);
    if (channel === 'preview') printPageWarnings(result.warnings, options.verbose);
  }
  let final: PublishResult & { cacheRefresh?: CacheRefresh } = result;
  const fact = committedFact(result);
  if (fact === 'not_required') {
    final = { ...result, cacheRefresh: { state: 'not_required', reason: NO_CACHE } };
    if (!options.json) console.log(`No cache is configured: nothing to refresh.`);
  } else if (fact === 'refresh_pending') {
    if (options.wait) {
      // Committed = success: only this operation's own refresh is awaited, bounded; a failure is reported, not thrown.
      const timeoutMs = waitTimeoutMs(options, refreshTimeoutMs(config));
      if (!options.json) console.log(`Cache refresh pending; waiting up to ${Math.ceil(timeoutMs / 1000)} s for it…`);
      // Opt-in timings: the bounded wait for this operation's refresh, incl. the delayed final purge (measured, unchanged).
      const settled = await phase('cache.settle', () => settleCommitted(publisher, result, timeoutMs));
      final = { ...settled.result, cacheRefresh: settled.refresh };
      if (!options.json) console.log(settled.refresh.state === 'done' ? 'Cache refresh done.' : refreshPendingMessage(operation, { channel, generation: result.generation, siteRelease: result.siteRelease, reason: settled.refresh.reason }));
    } else {
      final = { ...result, cacheRefresh: { state: 'pending', reason: 'not awaited (no --wait)' } };
      if (!options.json) console.log(`Cache refresh pending. Run \`${C} operation recover --wait\` later, or use --wait.`);
    }
  }
  if (options.json) console.log(JSON.stringify(final, null, 2));
  return 0;
}

// ---------- commands ----------

/** What every command handler receives. */
interface CommandContext {
  args: string[];
  options: CommandOptions;
  config: CredentialedSite;
}

// Preview/publish pin the content root between two reads of the source selections
// (src/operations/source-inputs.ts), which travel with the operation; `--content` has none (null).
async function openPinnedContent(options: CommandOptions, config: CredentialedSite): Promise<{ content: ContentRoot; inputs: SourceInputs | null }> {
  if (options.content) return { content: await openContentRoot(options, config, { persistIdentity: true }), inputs: null };
  return pinWithInputs(config, () => openContentRoot(options, config, { persistIdentity: true }));
}

/** Refusals of an expected-version publication that a new review resolves. */
const REVIEW_AGAIN_CODES: ReadonlySet<string> = new Set(['PUBLISH_PREVIEW_CHANGED', 'PUBLISH_NOT_PREVIEWED', 'PUBLISH_PREVIEW_UNVERIFIED', 'PUBLISH_CODE_CHANGED']);

/** `--expect <sr_…>` (the plain preview host's pair) or `<sr_…@cd_…>` (what a branch host showed). */
function expectOption(options: CommandOptions): ExpectedVersion | null {
  if (options.expect === undefined) return null;
  const expected = parseExpectedVersion(options.expect.trim());
  if (expected) return expected;
  throw new UsageError(`--expect must be the reviewed preview release ID (sr_<32 hex>), as \`${C} preview\` and \`${C} site status\` print it, or the X-Publish-Expect value of a branch host (sr_…@cd_…); got "${options.expect}".`);
}

/** What the author does with a preview once it is saved. */
function printPublishAdvice(siteRelease: string, version: PreviewVersion | null): void {
  if (version?.prepared_for_code) {
    console.log(`This preview was prepared for code ${version.prepared_for_code}, so \`publish --expect\` refuses it. To publish these pages: make that code live with \`${C} code release\`, prepare the preview again without --code, and review that.`);
    return;
  }
  console.log(`After reviewing it on the preview host, publish exactly this version with \`${C} publish <page-id>… --expect ${siteRelease}\`. A branch host shows other code: there, use the X-Publish-Expect value of its response.`);
}

/** True when the site has a snapshot-mode content source (any source that is not a working folder; disabled ones included). */
function hasSnapshotSources(config: CredentialedSite): boolean {
  return config.sources.some((source) => !isWorkingFolder(source));
}

/**
 * On a site with a snapshot source, `publish` requires `--expect` (a
 * usage error before anything is pinned). Local-folder-only sites keep the
 * old behaviour with a warning. Whenever `--expect` is given, every check of
 * the expected version applies, whatever the source types.
 */
function requireExpect(options: CommandOptions, config: CredentialedSite, args: readonly string[]): ExpectedVersion | null {
  const expect = expectOption(options);
  if (expect) return expect;
  const pages = args.length ? args.join(' ') : '<page-id>…';
  if (hasSnapshotSources(config)) {
    throw new UsageError(
      `--expect <preview release> is required: this site has snapshot sources, so only a reviewed preview can be published. Run \`${C} preview ${pages}\`, review it, then \`${C} publish ${pages} --expect <sr_…>\` with the release it prints (\`${C} site status\` shows it as "Version").`,
    );
  }
  console.error(`Warning: publishing without --expect: the pages are taken from the working folders as they are now, not checked against a reviewed preview. Pass --expect <preview release> (\`${C} preview\` and \`${C} site status\` print it) to publish only what you reviewed.`);
  return null;
}

async function runOperation(name: string, { args, options, config }: CommandContext): Promise<number> {
  // Only preview and publish read content.
  if (name === 'publish') expectOption(options); // a malformed --expect fails before anything is pinned
  if (name === 'publish' && options.expect === undefined && hasSnapshotSources(config)) requireExpect(options, config, args); // Usage error before pinning
  const pinnedBase = name === 'preview' && args.length > 0 ? await readPreviewPin(config) : undefined; // before the pin
  const open = () => phase('content.open', () => openPinnedContent(options, config));
  // A page kept unread by the latest sync is read again by ID before it is published (publish-resync.ts).
  const resync = name === 'publish' && !options.content;
  const { content, inputs } = resync ? await openResynced(config, args, { credentials: null }, open) : await open();
  try {
    return await runOperationOn(name, { args, options, config }, content, inputs, pinnedBase);
  } finally {
    await content.dispose();
  }
}

/** The collections a request names; no member without one. */
function collectionsOf({ collection = [] }: CommandOptions) {
  return collection.length > 0 ? { collections: collection } : {};
}

async function runOperationOn(name: string, { args, options, config }: CommandContext, content: ContentRoot, inputs: SourceInputs | null = null, pinnedBase: string | null | undefined = undefined): Promise<number> {
  const intent = 'use' as const;
  const opening = { ...publisherRoot(content), config, onProgress: progressPrinter(options.json), intent };
  const { publisher, store } = await phase('publisher.open', () => openSitePublisher(opening));
  try {
    const context = { publisher, store, config, options };
    switch (name) {
      case 'publish': {
        refuseStale(content, args, options, 'live');
        refusePublishedPathClashes(content, args, 'live');
        const expect = requireExpect(options, config, args);
        const result = await publisher.publish({ pages: args, requestedBy: 'cli', ...(expect ? { expect } : {}), ...(inputs ? { inputs } : {}), ...collectionsOf(options) });
        if (!SUCCESS.has(result.state) && REVIEW_AGAIN_CODES.has(result.code ?? '') && !options.json) {
          console.error(`Review the preview again: \`${C} preview ${args.join(' ')}\`, check it, then \`${C} publish ${args.join(' ')} --expect <new preview release>\`.`);
        }
        return await finishOperation({ ...context, result, verb: 'Published', pages: args, operation: 'publish' });
      }
      case 'preview': {
        refuseStale(content, args.length ? args : null, options, 'preview');
        refusePublishedPathClashes(content, args.length ? args : null, 'preview');
        const result = await publisher.preview({
          pages: args.length ? args : undefined,
          requestedBy: 'cli',
          ...(inputs ? { inputs } : {}),
          ...(pinnedBase !== undefined ? { pinnedBase } : {}),
          ...(options.code ? { compilationCode: options.code } : {}),
          ...collectionsOf(options),
        });
        const code = await finishOperation({ ...context, result, verb: 'Preview updated', pages: args, channel: 'preview', operation: 'preview' });
        if (code === 0 && !options.json && result.state !== 'noop') {
          console.log(`Serve it with \`${C} serve preview\`.`);
          if (result.siteRelease) {
            if (inputs) console.log(`Built from: ${describeInputs(inputs)}.`);
            const version = await publisher.previewVersion();
            if (version) console.log(`Rendered with code ${version.code_release} (the live code; if live code changes before publishing, preview again).`);
            if (options.code) console.log(`Compiled against code ${options.code}: see it on a branch that selects this code; pages using what only this code has answer 409 on the preview host.`);
            printPublishAdvice(result.siteRelease, version);
          }
        }
        return code;
      }
      default:
        throw new Error(`Unhandled command ${name}`);
    }
  } finally {
    publisher.close();
  }
}

const NO_CACHE = 'no cache is configured';
/** `--wait-timeout <seconds>` (validated by the parser) or the default. */
const waitTimeoutMs = (options: CommandOptions, fallback: number): number => (options['wait-timeout'] !== undefined ? Math.round(Number(options['wait-timeout']) * 1000) : fallback);

/** Commands that report phase timings with --timings (or FOLIWAKE_TIMINGS=1 / FOLIWAKE_TIMINGS_FILE). */
const TIMED_COMMANDS: ReadonlySet<string> = new Set(['preview', 'publish']);

export interface Command {
  name: CommandName;
  args: string[];
  options: CommandOptions;
}

/** Runs one of the three; resolves to its exit status. Throws UsageError for a refused command line. */
export async function runCommand(command: Command): Promise<number> {
  return traceEntry(command.name, () => {
    if (!TIMED_COMMANDS.has(command.name)) return runUntimedCommand(command);
    return timedCommand(command.name, { requested: command.options.timings === true, json: command.options.json === true }, () => runUntimedCommand(command));
  });
}

async function runUntimedCommand({ name, args, options }: Command): Promise<number> {
  const { selectSite } = await import('../sites/config.js');
  const config = selectSite(await loadProject(options.config), options.site);
  if (name === 'preview' && options.sync) {
    const { syncPreviewedPages } = await import('./preview-sync.js');
    const failed = await phase('sync', () => syncPreviewedPages(config, args, options));
    if (failed !== null) return failed;
  }
  return runOperation(name, { args, options, config });
}
