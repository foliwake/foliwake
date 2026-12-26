// `foliwake asset import`: the pictures behind the art keys of a folder, brought into the media catalog of its site
// (src/asset-import/). An engine command, because the art manifests and the pages are the engine's to read; the server,
// the site and the sign-in are found as the other `asset` commands find them (@foliwake/cli).
import { Flags } from '@oclif/core';

import type { Plan } from '../../../asset-import/plan.js';
import type { ImportServer } from '../../../asset-import/server.js';
import { DirectCommand } from '../../DirectCommand.js';
import { UsageError } from '../../describe-error.js';

const STEPS = ['plan', 'apply', 'verify', 'rewrite'] as const;

type Flagged = Awaited<ReturnType<AssetImport['read']>>;

/** Where the pictures are: named on the command line, or as the plan has it. */
interface Folder {
  source: string;
  root: string;
  library: string | null;
}

export default class AssetImport extends DirectCommand {
  static summary = 'Bring the pictures behind art keys (`art:…`) into the media catalog: plan, apply, verify, rewrite';

  static description = `\
For a source whose pages name pictures by art key (\`![alt](art:signs/yield)\`), with an art manifest and the pictures \
in "<root>/_art" (\`foliwake art pull\`). After it the pages can say \`asset:signs/yield\`. Only --rewrite changes pages.

--plan <file> changes nothing on the server. First sync, preview and publish the source: a plan is made only when \
this folder is what the site's preview was made from, and every page of the source is on live the same. It writes a \
new file with every picture some page shows, the catalog path it goes to (the shared picture to "<key>", a country's \
own to "<country>/<key>"), the item it will be, and every place that shows it. It prints what to look at: what is \
already there, the same bytes under several names, entries no page uses, and whatever makes the plan impossible to \
apply (exit status 1): a key without an entry, a picture that is missing or is not the one of its entry, one the site \
does not take, two pictures for one path, a path that names another picture.

--apply <plan> uploads each picture and creates its item. It refuses a folder that changed since the plan, and a site \
that was published since. A run that was stopped is run again and goes on; a finished one changes nothing. A picture \
that cannot be created as planned is skipped and named (exit status 1). A plan creates items for 24 hours; after that \
make a new one, which finds what is there.

--rewrite <plan> writes the new names into the pages of your working folder: the characters of each key and no other \
byte. It builds the new pages in a copy first, and writes nothing unless every place then names its item. It refuses \
pages that are not as planned, a git working copy with changes, items that are not in the catalog yet, and a key \
written with escaped characters. Run it again when it was stopped. It never commits.

--verify <plan> is the proof: every place gets the item the plan names, with the bytes the art key had. One difference \
is exit status 1. With --preview it asks this of the site's preview, made from the rewritten pages, and every page of \
the source, art keys or not, must have the HTML that was live.

Only still images are imported. Recordings and data files that pages link are listed, not imported.`;

  static examples = [
    '<%= config.bin %> asset import --plan import.json --source lessons --root ../lessons',
    '<%= config.bin %> asset import --apply import.json',
    '<%= config.bin %> asset import --verify import.json',
    '<%= config.bin %> asset import --rewrite import.json',
    '<%= config.bin %> asset import --verify import.json --preview',
  ];

  static enableJsonFlag = true;

  static flags = {
    ...DirectCommand.configFlag,
    plan: Flags.string({ description: 'write a new plan to this file', helpValue: '<file>' }),
    apply: Flags.string({ description: 'create the items of this plan', helpValue: '<plan>' }),
    rewrite: Flags.string({ description: 'write the names of this plan into the pages', helpValue: '<plan>' }),
    verify: Flags.string({ description: 'compare every use of this plan', helpValue: '<plan>' }),
    preview: Flags.boolean({ description: "with --verify: compare the site's preview instead of the catalog" }),
    source: Flags.string({ description: 'with --plan: the source of the project configuration whose pages these are' }),
    root: Flags.string({ description: "the source's pages folder (default: this folder; with a plan, the plan's)" }),
    library: Flags.string({ description: 'a copy of the shared art library manifest, when the source uses one' }),
    server: Flags.string({
      description: "the server (default: the folder's link, $FOLIWAKE_SERVER, your default server)",
    }),
    site: Flags.string({ description: "the site's id (default: the plan's, else the folder's link)" }),
  };

  private async read() {
    return (await this.parse(AssetImport)).flags;
  }

  async run(): Promise<unknown> {
    const flags = await this.read();
    const named = STEPS.filter((step) => flags[step] !== undefined);
    if (named.length !== 1) throw new UsageError('Name one step: --plan <file>, --apply, --rewrite or --verify <plan>.');
    if (flags.preview && flags.verify === undefined) throw new UsageError('--preview goes with --verify.');
    if (flags.plan !== undefined) return this.plan(flags, flags.plan);
    const { readPlan } = await import('../../../asset-import/plan.js');
    const plan = await readPlan((flags.apply ?? flags.rewrite ?? flags.verify)!);
    const server = await this.serverOf(flags, plan);
    if (flags.apply !== undefined) return this.apply(flags, server, plan);
    if (flags.rewrite !== undefined) return this.rewrite(flags, server, plan, flags.rewrite);
    return this.verify(server, plan, flags.preview);
  }

  private async plan(flags: Flagged, file: string): Promise<Plan> {
    if (flags.source === undefined) throw new UsageError('Name the source of the pages: --source <id>.');
    const { default: path } = await import('node:path');
    const { makePlan } = await import('../../../asset-import/make-plan.js');
    const { writePlan } = await import('../../../asset-import/plan.js');
    const { planLines } = await import('../../../asset-import/report.js');
    const library = flags.library === undefined ? null : path.resolve(flags.library);
    const folder = { source: flags.source, root: path.resolve(flags.root ?? '.'), library };
    const server = await this.serverOf(flags, null);
    const { inventory, source } = await this.inventoryOf(flags, server.site, folder);
    const plan = await makePlan(server, source, inventory);
    await writePlan(file, plan);
    for (const line of planLines(plan)) this.log(line);
    this.log(`Written to ${file}.`);
    if (plan.blocked.length > 0) process.exitCode = 1;
    return plan;
  }

  private async apply(flags: Flagged, server: ImportServer, plan: Plan): Promise<unknown> {
    const { applyPlan } = await import('../../../asset-import/apply.js');
    const { requireApplicable } = await import('../../../asset-import/plan.js');
    const { appliedLine, outcomeLine } = await import('../../../asset-import/report.js');
    requireApplicable(plan);
    const folder = await this.plannedFolder(flags, plan);
    const { inventory } = await this.inventoryOf(flags, plan.site, folder);
    const rows = await applyPlan(server, plan, inventory, {
      onRow: (outcome, done, of) => this.log(`[${done}/${of}] ${outcomeLine(outcome)}`),
    });
    this.log(appliedLine(rows));
    if (rows.some(({ outcome }) => outcome === 'skipped')) process.exitCode = 1;
    return { rows };
  }

  private async rewrite(flags: Flagged, server: ImportServer, plan: Plan, file: string): Promise<unknown> {
    const { default: path } = await import('node:path');
    const { verifyPlan } = await import('../../../asset-import/verify.js');
    const { rewritePages } = await import('../../../asset-import/rewrite.js');
    const { rewrittenLines, verdictLines } = await import('../../../asset-import/report.js');
    const verdict = await verifyPlan(server, plan);
    if (verdict.differences.length > 0) {
      for (const line of verdictLines(verdict)) this.log(line);
      this.error('The pages would not show the pictures of the plan. Run --apply first. Nothing was written.', { exit: 1 });
    }
    const folder = await this.plannedFolder(flags, plan);
    const input = { ...(await this.sourceOf(flags, plan.site, folder.source)), root: folder.root, library: folder.library };
    const report = await rewritePages(input, plan, {
      planFile: path.resolve(file),
      onPage: (source, done, of) => this.log(`[${done}/${of}] rewritten ${source}`),
    });
    for (const line of rewrittenLines(report, file)) this.log(line);
    return report;
  }

  private async verify(server: ImportServer, plan: Plan, preview: boolean): Promise<unknown> {
    const { verifyPlan } = await import('../../../asset-import/verify.js');
    const { verdictLines } = await import('../../../asset-import/report.js');
    const verdict = await verifyPlan(server, plan, { preview });
    for (const line of verdictLines(verdict)) this.log(line);
    if (verdict.differences.length > 0) process.exitCode = 1;
    return verdict;
  }

  /** The folder of a plan, or the one the command line names in its place. */
  private async plannedFolder(flags: Flagged, { content }: Plan): Promise<Folder> {
    const { default: path } = await import('node:path');
    return {
      source: content.source,
      root: flags.root === undefined ? content.folder : path.resolve(flags.root),
      library: flags.library === undefined ? (content.library?.file ?? null) : path.resolve(flags.library),
    };
  }

  /** The site and its source, as the project configuration has them. */
  private async sourceOf(flags: Flagged, siteId: string, id: string) {
    const { loadProject } = await import('../../config-file.js');
    const { chooseSite } = await import('../../../sites/config.js');
    const { findSource } = await import('../../../sources/snapshots.js');
    const project = await loadProject(flags.config);
    const site = chooseSite(project, project.sites.size === 1 ? undefined : siteId);
    return { site, source: findSource(site, id) };
  }

  /** The folder's pages and pictures. */
  private async inventoryOf(flags: Flagged, siteId: string, { source: id, root, library }: Folder) {
    const { takeInventory } = await import('../../../asset-import/inventory.js');
    const { site, source } = await this.sourceOf(flags, siteId, id);
    return { source, inventory: await takeInventory({ site, source, root, library }) };
  }

  /** The server and site of the command line, else of the plan, else of the folder's link. */
  private async serverOf(flags: Flagged, plan: Plan | null): Promise<ImportServer> {
    const { resolveTarget, tokenFor } = await import('@foliwake/cli');
    const { connectionOf } = await import('../../asset-link.js');
    const { httpServer } = await import('../../../asset-import/server.js');
    const origin = resolveTarget({ server: flags.server ?? plan?.server })?.origin;
    if (origin === undefined) throw new UsageError('Name a server: --server <url>, or `foliwake login` first.');
    const site = flags.site ?? plan?.site ?? (await connectionOf(process.cwd()))?.site;
    if (site === undefined) throw new UsageError('Name the site: --site <id>, or run this in a linked folder.');
    const token = tokenFor(origin);
    if (token === null) {
      throw new UsageError(`This computer is not signed in to ${origin}: run \`foliwake login ${origin}\`.`);
    }
    this.logToStderr(`Site ${site} on ${origin}`);
    return httpServer({ origin, site, token });
  }
}
