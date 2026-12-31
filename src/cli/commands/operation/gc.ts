import { Flags } from '@oclif/core';

import type { CleaningResult } from '../../../operations/detail-removal/cleaning.js';
import type { InspectedSite } from '../../../operations/detail-removal/site-report.js';
import type { ReportConfig } from '../../render/operation-gc.js';
import type { Site } from '../../../sites/config.js';
import { DirectCommand } from '../../DirectCommand.js';
import { UsageError } from '../../describe-error.js';

/** Whether somebody sees the question and can answer it. */
const isAttended = (): boolean => process.stdin.isTTY === true && process.stderr.isTTY === true;

async function ask(message: string): Promise<boolean> {
  const { confirm, isCancel } = await import('@clack/prompts');
  const answer = await confirm({ message, initialValue: false, input: process.stdin, output: process.stderr });
  return !isCancel(answer) && answer === true;
}

export default class OperationGc extends DirectCommand {
  static summary = 'Show how much the long lists of old operations hold, and remove them with --apply';

  static description =
    'An old sync keeps a list of its items. An old preview or publication keeps the details of the pages it ' +
    'prepared; those can go, the IDs of its pages stay, and so do the operations. The site setting ' +
    '`operationDetails.keepDays` says after how many days (90; 7 to 3650, or "forever"). Without --apply it only ' +
    'reads: how much is how old, what stays and why, and what blocks a site. With --apply it shows the same, asks, ' +
    'and removes the lists for good; it can be stopped, and run again. It works on the state databases of this ' +
    'computer, never on the store.';

  static examples = [
    '<%= config.bin %> operation gc',
    '<%= config.bin %> operation gc --site my-site --json',
    '<%= config.bin %> operation gc --site my-site --apply',
  ];

  static enableJsonFlag = true;

  static flags = {
    ...DirectCommand.configFlag,
    site: Flags.string({ description: 'only this site (default: every site of the configuration)' }),
    apply: Flags.boolean({ description: 'remove the lists, after a question', dependsOn: ['site'] }),
    yes: Flags.boolean({ description: 'with --apply: do not ask; needed without a terminal', dependsOn: ['apply'] }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(OperationGc);
    if (flags.site?.trim() === '') throw new UsageError('--site is empty: name the site.');
    if (flags.config?.trim() === '') throw new UsageError('--config is empty: name the configuration file.');
    const mustAsk = flags.apply && !flags.yes;
    if (mustAsk && (this.jsonEnabled() || !isAttended())) {
      throw new UsageError('Nobody can be asked here: look at the report without --apply, then add --yes.');
    }
    const { requireConfigChoice } = await import('../../config-file.js');
    const { chooseSite } = await import('../../../sites/config.js');
    // Not the usual loader: it would make or migrate the database of sites.
    const { readProjectReadOnly } = await import('../../../sites/read-only-project.js');
    const { inspectSite } = await import('../../../operations/detail-removal/site-report.js');
    const { HOW_TO_APPLY, detailReportLines } = await import('../../render/operation-gc.js');
    const config = requireConfigChoice(flags.config);
    const project = await readProjectReadOnly(config.file);
    const sites = flags.site === undefined ? [...project.sites.values()] : [chooseSite(project, flags.site)];
    const inspected: InspectedSite[] = [];
    for (const site of sites) inspected.push(await inspectSite(site));
    const reports = inspected.map(({ report }) => report);
    const shownConfig = { file: project.file, isNamed: config.source !== 'folder' };
    for (const line of detailReportLines(reports, shownConfig)) this.log(line);
    const [site] = sites;
    const [found] = inspected;
    if (flags.apply && site && found) return this.apply(site, found, shownConfig, mustAsk);
    this.log(HOW_TO_APPLY);
    return { dryRun: true, sites: reports };
  }

  /** The lists of one site, as its report has just shown them. */
  private async apply(site: Site, found: InspectedSite, config: ReportConfig, mustAsk: boolean): Promise<unknown> {
    const { report } = found;
    const { appliedLines, applyQuestion, beforeApplyLines } = await import('../../render/operation-gc.js');
    const answer = (cleaning: CleaningResult | null) => ({ dryRun: false, sites: [report], cleaning });
    if (report.blocked !== null) {
      this.log('Nothing was approved or removed: the site is blocked.');
      process.exitCode = 1;
      return answer(null);
    }
    if (report.database === null) {
      this.log('Nothing to approve or remove.');
      return answer(null);
    }
    // Where the question is: whoever answers it has these lines before them, also when the report goes into a file.
    const say = (line: string): void => (mustAsk ? this.logToStderr(line) : this.log(line));
    beforeApplyLines(report).forEach(say);
    if (mustAsk && !(await ask(applyQuestion(report)))) {
      this.log('Nothing was changed.');
      return answer(null);
    }
    const cleaning = await this.cleaned(site, found);
    const { reportSite } = await import('../../../operations/detail-removal/site-report.js');
    const { database } = await reportSite(site);
    for (const line of appliedLines(cleaning, { site: site.id, database, config })) this.log(line);
    if (cleaning.ended !== 'done') process.exitCode = 1;
    return { ...answer(cleaning), database };
  }

  /** Ctrl+C and SIGTERM end it after the batch that is being done. */
  private async cleaned(site: Site, { report: shown, candidates }: InspectedSite): Promise<CleaningResult> {
    const { cleanSite } = await import('../../../operations/detail-removal/cleaning.js');
    const stop = new AbortController();
    const onSignal = (): void => stop.abort();
    process.on('SIGINT', onSignal).on('SIGTERM', onSignal);
    try {
      return await cleanSite({ site, shown, candidates, by: 'operator:cli', signal: stop.signal });
    } finally {
      process.off('SIGINT', onSignal).off('SIGTERM', onSignal);
    }
  }
}
