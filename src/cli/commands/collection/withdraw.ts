import { Args, Flags } from '@oclif/core';
import type { LookupVersionId } from '@foliwake/release-formats/lookups';

import type { WithdrawalPlan } from '../../../operations/lookup-withdrawal.js';
import type { PublishResult } from '../../../publish/index.js';
import type { CredentialedSite } from '../../../sites/config.js';
import { ask, isAttended } from '../../ask.js';
import { DirectCommand } from '../../DirectCommand.js';
import { UsageError } from '../../describe-error.js';

export default class CollectionWithdraw extends DirectCommand {
  static summary = "Withdraw versions of a collection's lookup from live, or take that back with --undo";

  static description =
    'Live answers 410 for a withdrawn version in every language, scope and key, from the release that this command ' +
    'makes. Name the versions, or a field: then every version that has it. The command shows the versions with their ' +
    'dates and records, and asks. With neither it only lists them. The stored files stay, and so does everything ' +
    'else of the site. A withdrawn version cannot be published again before --undo, not by a rollback either. When ' +
    'the current version is withdrawn, the lookup has none until the next publication: publish the correction first.';

  static examples = [
    '<%= config.bin %> collection withdraw recipes',
    '<%= config.bin %> collection withdraw recipes --field hint',
    `<%= config.bin %> collection withdraw recipes --version cp_${'0123456789abcdef'.repeat(4)} --undo`,
  ];

  static enableJsonFlag = true;

  static args = { name: Args.string({ description: 'the collection', required: true }) };

  static flags = {
    ...DirectCommand.siteFlags,
    version: Flags.string({ multiple: true, helpValue: 'cp_…', description: 'this version (several allowed)' }),
    field: Flags.string({
      helpValue: 'name',
      description: 'every version that has this field',
      exclusive: ['version'],
    }),
    undo: Flags.boolean({ default: false, description: 'answer withdrawn versions again' }),
    yes: Flags.boolean({ description: 'do not ask; needed without a terminal' }),
  };

  async run(): Promise<unknown> {
    const { args, flags } = await this.parse(CollectionWithdraw);
    const { version: versions, field, undo } = flags;
    const changes = versions !== undefined || field !== undefined;
    const mustAsk = changes && !flags.yes;
    if (mustAsk && (this.jsonEnabled() || !isAttended())) {
      throw new UsageError(
        'Nobody can be asked here: look at the versions without --version or --field, then add --yes.',
      );
    }
    const { loadProject } = await import('../../config-file.js');
    const { selectSite } = await import('../../../sites/config.js');
    const { openStoreToRead } = await import('../../../store/index.js');
    const { withdrawalPlan } = await import('../../../operations/lookup-withdrawal.js');
    const { planLines, withdrawalQuestion } = await import('../../render/lookup-withdrawal.js');
    const site = selectSite(await loadProject(flags.config), flags.site);
    const query = { collection: args.name, versions: versions as LookupVersionId[] | undefined, field, undo };
    const plan = await withdrawalPlan(openStoreToRead(site.store), query);
    // Where the question is, so that whoever answers it has seen the versions.
    for (const line of planLines(plan, undo)) mustAsk ? this.logToStderr(line) : this.log(line);
    if (!changes || plan.versions.length === 0) return { plan };
    if (mustAsk && !(await ask(withdrawalQuestion(plan, undo)))) {
      this.log('Nothing was changed.');
      return { plan };
    }
    return { plan, result: await this.withdrawn(site, plan, undo) };
  }

  /** Exactly the versions that were shown, over the live release they were read from. */
  private async withdrawn(site: CredentialedSite, plan: WithdrawalPlan, undo: boolean): Promise<PublishResult> {
    const { openSitePublisher } = await import('../../../operations/site-content.js');
    const { refreshTimeoutMs, settleCommitted } = await import('../../../operations/content-operation.js');
    const { refuseWhilePaused } = await import('../../../operations/storage-move/publishing-hold.js');
    const { resultLines } = await import('../../render/lookup-withdrawal.js');
    await refuseWhilePaused(site.dbPath, site.id);
    const opening = {
      contentRoot: site.contentRoot,
      sourceRoots: null,
      config: site,
      onProgress: undefined,
      intent: 'use' as const,
    };
    const { publisher } = await openSitePublisher(opening);
    try {
      const versions = plan.versions.map(({ version }) => version);
      const request = { collection: plan.collection, versions, undo, expectLive: plan.live, requestedBy: 'cli' };
      const made = await publisher.withdraw(request);
      const settled =
        made.state === 'committed' ? await settleCommitted(publisher, made, refreshTimeoutMs(site)) : null;
      const result = settled?.result ?? made;
      for (const line of resultLines(result, settled?.refresh ?? null, undo)) this.log(line);
      if (!['committed', 'done', 'noop'].includes(result.state)) process.exitCode = 1;
      return result;
    } finally {
      publisher.close();
    }
  }
}
