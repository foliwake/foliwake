// `foliwake asset import`: a migration tool, run once from its branch and never part of a release. It brings the pictures
// behind the art keys of a folder into the media catalog of its site, and writes their names into the pages.
import path from 'node:path';

import { Flags } from '@oclif/core';

import type { Plan } from '../../../asset-import/plan.js';
import { DirectCommand } from '../../DirectCommand.js';
import { UsageError } from '../../describe-error.js';

const STEPS = ['verify', 'plan', 'apply', 'rewrite'] as const;

type Flagged = Awaited<ReturnType<AssetImport['read']>>;

export default class AssetImport extends DirectCommand {
  static summary = 'Migration tool: move the pictures behind art keys (`art:…`) into the media catalog';

  static description = `\
In this order:
1. --verify: live and preview must be the same for every page. Else preview and publish first.
2. --plan <file> --source <id> --root <folder>: writes the plan and changes nothing. Read what it prints.
3. --apply <plan>: uploads each picture and creates its item. Run it again when it was stopped.
4. --rewrite <plan>: writes the names into the pages of the working copy. Look at \`git diff\`, commit, push, sync the \
source and preview the site.
5. --verify again: every page must still be what is live. Then publish.

--verify compares what a visitor gets: the whole HTML of every page and its .plain.html on both hosts, and the stored \
images each page lists. The password of the preview is read from the variable --preview-password-env names.`;

  static flags = {
    ...DirectCommand.configFlag,
    verify: Flags.boolean({ description: 'compare every page of the live host with the preview host' }),
    plan: Flags.string({ description: 'write a new plan to this file', helpValue: '<file>' }),
    apply: Flags.string({ description: 'create the items of this plan', helpValue: '<plan>' }),
    rewrite: Flags.string({ description: 'write the names of this plan into the pages', helpValue: '<plan>' }),
    source: Flags.string({ description: 'with --plan: the source of the project configuration whose pages these are' }),
    root: Flags.string({ description: "with --plan: the source's pages folder (default: this folder)" }),
    library: Flags.string({ description: 'with --plan: a copy of the shared art library manifest' }),
    live: Flags.string({ description: 'with --verify: the live host (default: as the server links it)' }),
    preview: Flags.string({ description: 'with --verify: the preview host (default: as the server links it)' }),
    'preview-password-env': Flags.string({ description: "with --verify: the variable with the preview's password" }),
    server: Flags.string({
      description: "the server (default: the folder's link, $FOLIWAKE_SERVER, your default server)",
    }),
    site: Flags.string({ description: "the site's id (default: the plan's, else the folder's link)" }),
  };

  private async read() {
    return (await this.parse(AssetImport)).flags;
  }

  async run(): Promise<void> {
    const flags = await this.read();
    const steps = STEPS.filter((step) => flags[step] !== undefined && flags[step] !== false);
    if (steps.length !== 1) throw new UsageError('Name one step: --verify, --plan, --apply or --rewrite.');
    if (flags.verify) return this.verify(flags);
    if (flags.plan !== undefined) return this.plan(flags, flags.plan);
    const { readPlan } = await import('../../../asset-import/plan.js');
    const file = (flags.apply ?? flags.rewrite)!;
    const plan = await readPlan(file);
    return flags.apply === undefined ? this.rewrite(flags, plan, file) : this.apply(flags, plan);
  }

  private async verify(flags: Flagged): Promise<void> {
    const { compareHosts } = await import('../../../asset-import/verify.js');
    const server = await this.serverOf(flags);
    const variable = flags['preview-password-env'];
    const password = variable === undefined ? null : (process.env[variable] ?? null);
    if (variable !== undefined && password === null) throw new UsageError(`The variable ${variable} is not set.`);
    const links = (await server.pages()).pages.map((page) => page.links);
    const hostOf = (channel: 'live' | 'preview') => {
      const address = flags[channel] ?? links.find((link) => link[channel] !== null)?.[channel];
      if (!address) throw new UsageError(`Name the host: --${channel} <address>.`);
      return new URL(address).origin;
    };
    const hosts = { live: hostOf('live'), preview: hostOf('preview'), password };
    this.log(`Comparing ${hosts.live} with ${hosts.preview}`);
    const { paths, differences } = await compareHosts(server, hosts);
    for (const difference of differences) this.log(`differs ${difference}`);
    this.log(differences.length === 0 ? `All ${paths} path(s) are the same.` : `${differences.length} difference(s).`);
    if (differences.length > 0) process.exitCode = 1;
  }

  private async plan(flags: Flagged, file: string): Promise<void> {
    if (flags.source === undefined) throw new UsageError('Name the source of the pages: --source <id>.');
    const { makePlan } = await import('../../../asset-import/make-plan.js');
    const { writePlan } = await import('../../../asset-import/plan.js');
    const server = await this.serverOf(flags);
    const library = flags.library === undefined ? null : path.resolve(flags.library);
    const input = { ...(await this.sourceOf(flags, server.site, flags.source)), root: path.resolve(flags.root ?? '.') };
    const plan = await makePlan(server, { ...input, library });
    await writePlan(file, plan);
    const { rows, pages, sameBytes, unused, blocked } = plan;
    const there = rows.filter(({ request }) => request === null).length;
    this.log(`${pages.length} page(s) name ${rows.length} picture(s): ${there} there already.`);
    for (const paths of sameBytes) this.log(`same bytes: ${paths.join(', ')}`);
    for (const entry of unused) this.log(`not used, not imported: ${entry}`);
    for (const problem of blocked) this.log(`blocked: ${problem}`);
    this.log(`Written to ${file}.${blocked.length > 0 ? ' It cannot be used.' : ''}`);
    if (blocked.length > 0) process.exitCode = 1;
  }

  private async apply(flags: Flagged, plan: Plan): Promise<void> {
    const { applyPlan } = await import('../../../asset-import/apply.js');
    const server = await this.serverOf(flags, plan);
    const done = await applyPlan(server, plan, (line) => this.log(line));
    this.log(`${done} of ${plan.rows.length} item(s) are there.`);
    await this.requireItems(server, plan);
  }

  private async rewrite(flags: Flagged, plan: Plan, file: string): Promise<void> {
    const { rewritePages } = await import('../../../asset-import/rewrite.js');
    await this.requireItems(await this.serverOf(flags, plan), plan);
    const { source } = await this.sourceOf(flags, plan.site, plan.source);
    await rewritePages(plan, source, path.resolve(file), (line) => this.log(line));
    this.log('Nothing was committed. Next: look at `git diff`, commit, sync, preview, then `--verify`.');
  }

  private async requireItems(server: Awaited<ReturnType<AssetImport['serverOf']>>, plan: Plan): Promise<void> {
    const { rowsNotThere } = await import('../../../asset-import/apply.js');
    const missing = await rowsNotThere(server, plan);
    if (missing.length === 0) return void this.log(`Each of the ${plan.rows.length} item(s) shows the planned bytes.`);
    this.error(`Not as planned:\n${missing.join('\n')}`, { exit: 1 });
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

  /** The server and site of the command line, else of the plan, else of the folder's link. */
  private async serverOf(flags: Flagged, plan?: Plan) {
    const { resolveTarget, tokenFor } = await import('@foliwake/cli');
    const { connectionOf } = await import('../../asset-link.js');
    const { httpServer } = await import('../../../asset-import/server.js');
    const origin = resolveTarget({ server: flags.server ?? plan?.server })?.origin;
    if (origin === undefined) throw new UsageError('Name a server: --server <url>, or `foliwake login` first.');
    const site = flags.site ?? plan?.site ?? (await connectionOf(process.cwd()))?.site;
    if (site === undefined) throw new UsageError('Name the site: --site <id>, or run this in a linked folder.');
    if (plan !== undefined && (plan.server !== origin || plan.site !== site)) {
      throw new UsageError(`The plan is for the site ${plan.site} on ${plan.server}.`);
    }
    const token = tokenFor(origin);
    if (token === null) throw new UsageError(`Sign in first: \`foliwake login ${origin}\`.`);
    this.logToStderr(`Site ${site} on ${origin}`);
    return httpServer({ origin, site, token });
  }
}
