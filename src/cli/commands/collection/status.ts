import { Flags } from '@oclif/core';

import type { CollectionStatus as Status } from '../../../collections/status.js';
import { DirectCommand } from '../../DirectCommand.js';

export default class CollectionStatus extends DirectCommand {
  static summary = 'Show which pages are "data updated": the data they show changed since their preview';

  static description =
    "For the preview (or live), each collection's version derived now from the selected tables, the versions the " +
    'pages are bound to, and the pages whose shown values differ, with the references as they wrote them. Marking ' +
    'reads the usage index of the release (built from the uses records when missing) and no page body. Nothing is ' +
    'rebuilt by itself: with --preview the marked pages are previewed, and more than 200 of them need --yes.';

  static examples = [
    '<%= config.bin %> collection status',
    '<%= config.bin %> collection status --channel live --json',
    '<%= config.bin %> collection status --preview',
  ];

  static enableJsonFlag = true;

  static flags = {
    ...DirectCommand.siteFlags,
    channel: Flags.string({
      options: ['preview', 'live'],
      default: 'preview',
      description: 'the pages of this channel',
    }),
    preview: Flags.boolean({ description: 'then preview the marked pages (and those whose usage is unknown)' }),
    yes: Flags.boolean({ description: 'confirm a preview of more than 200 marked pages' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(CollectionStatus);
    const { loadProject } = await import('../../config-file.js');
    const { selectSite } = await import('../../../sites/config.js');
    const { openStore } = await import('../../../store/index.js');
    const { siteReading } = await import('../../../collections/reading.js');
    const { collectionStatus } = await import('../../../collections/status.js');
    const { statusJson, statusLines } = await import('../../render/collection-status.js');
    const site = selectSite(await loadProject(flags.config), flags.site);
    const reading = site.collections === true ? siteReading(site) : null;
    const channel = flags.channel as 'preview' | 'live';
    const status = await collectionStatus(reading, openStore(site.store), channel);
    if (status === null) this.log(`The site has no ${channel} release yet.`);
    else for (const line of statusLines(status)) this.log(line);
    if (flags.preview && status !== null) await this.previewMarked(status, flags);
    return statusJson(status);
  }

  /** Previews the marked pages, behind the bulk guard. */
  private async previewMarked(status: Status, flags: { yes: boolean; site?: string; config?: string }): Promise<void> {
    const { bulkPreviewRefusal } = await import('../../../collections/bulk-guard.js');
    const pages = [...status.pages.marked, ...status.pages.unknown].map((page) => page.id);
    if (pages.length === 0) return this.log('No page to preview.');
    const refusal = bulkPreviewRefusal(pages.length, flags.yes);
    if (refusal !== null) this.error(refusal, { exit: 1 });
    const { runContentCommand } = await import('../../content-command.js');
    await runContentCommand('preview', pages, { site: flags.site, config: flags.config });
  }
}
