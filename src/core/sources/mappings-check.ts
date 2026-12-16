// The work of `sources.mappingsCheck` (`foliwake source mappings check`): a dry run of a source's path
// mappings over the documents it already has — a snapshot source's selected snapshot, a working
// folder's files — without reading upstream and without changing anything. Each document's page path
// with the rules the pages are compiled with now (before) and with the checked rules (after), and the
// problems the next sync would report. Advisory: nothing is saved or refused here.
import { z } from 'zod';

import { buildSite } from '../../content/site.js';
import { type Diagnostic, makeDiagnostic } from '../../content/diagnostics.js';
import type { PageMapping } from '../../content/page-mapping.js';
import { createPublishMediaProvider } from '../../media/index.js';
import { type SourceConfig, ownsPath } from '../../sources/config.js';
import { type MappingRule, pageMapperOf, parseMappings } from '../../sources/mappings.js';
import { documentPageIds } from '../../sources/snapshot-manifest.js';
import {
  findSource,
  isWorkingFolder,
  markdownFiles,
  readManifest,
  readSelection,
  snapshotFilesDir,
} from '../../sources/snapshots.js';
import { openWorkingFolder } from '../../sources/working-folder.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { refusal } from '../errors.js';
import { scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { credentialedSite } from '../sites/settings.js';
import { diagnosticSchema } from '../content/schemas.js';
import { ruleCoverage, ruleCoverageRow } from './mappings-coverage.js';

export const mappingsCheckInput = z.strictObject({
  site: z.string().min(1),
  /** One source; absent: every source that has path mappings. */
  source: z.string().min(1).optional(),
  /** Rules to check instead of the configured ones (`--file`); needs `source`. */
  mappings: z.unknown().optional(),
});

const documentRow = z.object({
  document: z.string(),
  /** The page path with the rules the pages are compiled with now; null: not a page. */
  before: z.string().nullable(),
  /** The page path with the checked rules; null: not a page. */
  after: z.string().nullable(),
  outcome: z.enum(['page', 'ignored', 'unmapped', 'invalid']),
  /** The rule that matched (`rule N of source "x"`); null: none. */
  rule: z.string().nullable(),
});

const sourceCheck = z.object({
  source: z.string(),
  mode: z.enum(['snapshot', 'working-folder']),
  /** The snapshot the documents are from (snapshot mode); null: none selected, nothing checked. */
  snapshot: z.string().nullable(),
  /** Problems of the checked rules themselves (`--file`); with any, no document is checked. */
  ruleProblems: z.array(z.string()),
  documents: z.array(documentRow),
  /** What each checked rule catches (mappings-coverage.ts); [] when nothing was checked. */
  rules: z.array(ruleCoverageRow),
  diagnostics: z.array(diagnosticSchema),
  errors: z.number(),
  warnings: z.number(),
});

export const mappingsCheckSchema = z.object({ site: z.string(), sources: z.array(sourceCheck) });

type Row = z.infer<typeof documentRow>;

// Page path of every document of `root` with `rules` (front matter applied), and the build's diagnostics.
// `pageIds`: a snapshot's engine-assigned page IDs (its documents may leave `id` out).
async function pathsWith(
  root: string,
  source: SourceConfig,
  rules: readonly MappingRule[],
  pageIds?: ReadonlyMap<string, string>,
) {
  const mapper = pageMapperOf([{ prefix: '', source: source.id, rules, ...(pageIds ? { pageIds } : {}) }]);
  const media = createPublishMediaProvider({ contentRoot: root });
  const built = await buildSite({ cwd: root, contentRoot: root, media, renderPages: () => false, mapper });
  return { mapper, built, paths: new Map(built.pages.map((page) => [page.source, page.path])) };
}

function outcomeOf(mapping: PageMapping | null): Row['outcome'] {
  if (mapping === null || mapping.kind === 'page' || mapping.kind === 'assigned') return 'page';
  if (mapping.kind === 'ignore') return 'ignored';
  return mapping.code === 'SOURCE_PATH_UNMAPPED' ? 'unmapped' : 'invalid';
}

type CheckedSite = Awaited<ReturnType<typeof credentialedSite>>;
type Compiled = Awaited<ReturnType<typeof pathsWith>>;

/** The documents a source already has: its folder or its selected snapshot, with the rules they are compiled with. */
interface SourceTree {
  root: string;
  snapshot: string | null;
  rules: readonly MappingRule[];
  pageIds?: ReadonlyMap<string, string>;
}

/** null: a snapshot source without a selected snapshot. */
async function treeOf(config: CheckedSite, source: SourceConfig): Promise<SourceTree | null> {
  if (isWorkingFolder(source)) {
    return { root: await openWorkingFolder(source), snapshot: null, rules: source.mappings ?? [] };
  }
  const selection = await readSelection(config, source.id);
  if (!selection) return null;
  const { snapshot } = selection;
  const manifest = await readManifest(config, source.id, snapshot);
  const root = snapshotFilesDir(config, source.id, snapshot);
  return { root, snapshot, rules: manifest.mappings ?? [], pageIds: documentPageIds(manifest) };
}

function rowOf(document: string, before: Compiled, after: Compiled): Row {
  const mapping = after.mapper?.(document) ?? null;
  return {
    document,
    before: before.paths.get(document) ?? null,
    after: after.paths.get(document) ?? null,
    outcome: outcomeOf(mapping),
    rule: mapping?.kind === 'page' || mapping?.kind === 'ignore' ? mapping.rule : null,
  };
}

function ownershipProblem({ document, after }: Row, source: SourceConfig): Diagnostic | null {
  if (after === null || ownsPath(source.ownership, after)) return null;
  return makeDiagnostic({
    code: 'SOURCE_PATH_NOT_OWNED',
    file: document,
    field: 'path',
    message: `Page path ${after} is not owned by source "${source.id}" (owns ${source.owns.join(', ')}).`,
    fix: 'Change the rule\'s "path", or the ownership of the source.',
  });
}

/** The documents of the tree before and after `rules`, and every problem the next sync would report. */
async function evaluate(source: SourceConfig, tree: SourceTree, rules: readonly MappingRule[]) {
  const before = await pathsWith(tree.root, source, tree.rules, tree.pageIds);
  const after = await pathsWith(tree.root, source, rules, tree.pageIds);
  const files = await markdownFiles(tree.root);
  const coverage = ruleCoverage(rules, files, source.id, { snapshot: tree.snapshot !== null });
  const documents = files.map((document) => rowOf(document, before, after));
  const owned = documents.map((row) => ownershipProblem(row, source)).filter((problem) => problem !== null);
  const diagnostics = [...after.built.diagnostics, ...coverage.diagnostics, ...owned];
  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  return { documents, rules: coverage.rows, diagnostics, errors, warnings: diagnostics.length - errors };
}

async function checkSource(config: CheckedSite, source: SourceConfig, replacement: unknown) {
  const empty = {
    source: source.id,
    mode: isWorkingFolder(source) ? ('working-folder' as const) : ('snapshot' as const),
    snapshot: null as string | null,
    ruleProblems: [] as string[],
    documents: [] as Row[],
    rules: [] as ReturnType<typeof ruleCoverage>['rows'],
    diagnostics: [] as Diagnostic[],
    errors: 0,
    warnings: 0,
  };
  let rules: readonly MappingRule[] = source.mappings ?? [];
  if (replacement !== undefined) {
    const parsed = parseMappings(replacement);
    if (!parsed.ok) return { ...empty, ruleProblems: parsed.problems, errors: parsed.problems.length };
    rules = parsed.rules.map((compiled) => compiled.rule);
  }
  const tree = await treeOf(config, source);
  if (!tree) return empty;
  return { ...empty, snapshot: tree.snapshot, ...(await evaluate(source, tree, rules)) };
}

export async function checkMappings(runtime: CoreRuntime, site: CoreSite, input: z.infer<typeof mappingsCheckInput>) {
  const config = await credentialedSite(runtime, site.id);
  if (input.mappings !== undefined && input.source === undefined) {
    const message = 'Name the source the rules are for (--source) when checking rules from a file.';
    throw refusal('SOURCE_MAPPINGS_SOURCE_REQUIRED', 'refused', message);
  }
  const sources =
    input.source !== undefined
      ? [findSource(config, input.source)]
      : config.sources.filter((source) => source.mappings);
  const scrub = scrubberFor(site.privateValues);
  const scrubMessage = messageScrub(scrub);
  const checked = [];
  for (const source of sources) {
    const result = await checkSource(config, source, input.mappings);
    const diagnostics = result.diagnostics.map((d) => ({
      ...d,
      file: scrub(d.file),
      message: scrubMessage(d.message),
      fix: d.fix && scrubMessage(d.fix),
    }));
    checked.push({ ...result, ruleProblems: result.ruleProblems.map(scrubMessage), diagnostics });
  }
  return { site: site.id, sources: checked };
}
