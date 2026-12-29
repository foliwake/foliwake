// A made-up server for the removal of a source in the dashboard's unit tests: it keeps the settings, the retirement and
// the preview as core does, answers plans from them, and lets a test lose an answer or change something in between.
const REMOVED_AT = '2026-12-20T10:00:00.000Z';
export const REMOVABLE_AFTER = '2026-12-27T10:00:00.000Z';

export const failure = (code, message = `${code} happened`) => Object.assign(new Error(message), { code });

export const network = () => failure('NETWORK', 'The admin server could not be reached.');

/** A preview job of the admin server, as far as a removal reads it. */
export const jobOf = (over = {}) => ({
  id: 'job_1',
  kind: 'preview',
  site: 'a',
  state: 'running',
  code: null,
  message: 'Previewing…',
  problems: [],
  progress: [],
  result: null,
  ...over,
});

export class RemovalServer {
  revision = 'rev-1';
  preview = 'sr_old';
  retired = null;
  inSettings = true;
  checked = false;
  lost = [];
  refusals = [];
  /** Why the next preview is not as it should be. */
  difference = null;
  /** The states the next preview goes through after it was accepted. */
  previewStates = ['running', 'succeeded'];
  jobs = [];
  /** Previews core recorded: of the command line. */
  operations = [];
  /** Every request that writes, in order. */
  sent = [];
  /** By procedure: called instead of the next request (`before`), or after it was done, before its answer (`after`). */
  before = {};
  after = {};

  /** The settings, or the preview, changed by somebody else. */
  editSettings() {
    this.revision = `${this.revision}+`;
  }

  problem() {
    if (this.madeAfter !== this.preview) return 'The preview was made before the removal.';
    return this.difference;
  }

  next() {
    if (this.refusals.length > 0) return 'blocked';
    if (this.lost.length > 0 || !this.retired || this.inSettings) return 'remove';
    if (!this.checked) return this.problem() ? 'preview' : 'remove';
    return 'wait';
  }

  plan() {
    const compared = this.checked
      ? { release: this.preview, problem: null, checked: true }
      : { release: this.preview, problem: this.problem(), checked: false };
    return {
      site: 'a',
      source: 'drive',
      plugin: 'google-docs',
      next: this.next(),
      expect: { revision: this.revision, preview: this.preview, repair: [...this.lost] },
      ...(this.retired ? { retired: { at: this.retired, by: 'owner@example.com' }, preview: compared } : {}),
      inSettings: this.inSettings,
      pages: { live: 0, previewOnly: 3, owned: 3 },
      files: { snapshots: 2, bytes: 2048, removableAfter: this.retired ? REMOVABLE_AFTER : null },
      credentials: [],
      refusals: this.refusals,
      warnings: [],
    };
  }

  /** One step of `sources.remove`. */
  step(expect) {
    const plan = this.plan();
    if (JSON.stringify(expect.repair) !== JSON.stringify(this.lost)) throw failure('SOURCE_REMOVE_CHANGED');
    if (plan.next === 'blocked') throw failure(this.refusals[0].code, this.refusals[0].message);
    if (expect.revision !== this.revision) throw failure('CONFIG_CONFLICT');
    if (expect.preview !== this.preview) throw failure('SOURCE_REMOVE_CHANGED');
    if (this.lost.length > 0) {
      this.lost = [];
      return;
    }
    this.retired ??= REMOVED_AT;
    if (this.inSettings && !this.isReadOnly) {
      this.inSettings = false;
      this.editSettings();
    }
    if (!this.problem()) this.checked = true;
  }

  /** A preview starts; `list`: the jobs, or the operations of core. */
  accept(list = this.jobs) {
    const job = jobOf({ id: `job_${this.jobs.length + this.operations.length + 1}` });
    job.states = [...this.previewStates];
    list.unshift(job);
    return job;
  }

  /** The list one read later. */
  advance(list) {
    for (const job of list) {
      job.state = job.states.shift() ?? job.state;
      if (job.state === 'succeeded' && !job.result) {
        this.preview = `sr_of_${job.id}`;
        this.madeAfter = this.preview;
        job.result = { state: 'done', siteRelease: this.preview };
      }
      if (job.state === 'failed') Object.assign(job, { code: 'PAGE_INVALID', message: 'A page has no title.' });
    }
    return { operations: list };
  }

  async answer(name, work) {
    const instead = this.before[name]?.shift();
    if (instead) await instead();
    const value = work();
    const after = this.after[name]?.shift();
    if (after) await after();
    return structuredClone(value);
  }

  /** What a run asks of it. */
  get requests() {
    return {
      plan: () => this.answer('plan', () => this.plan()),
      remove: (source, expect) => {
        this.sent.push({ name: 'remove', source, expect });
        return this.answer('remove', () => {
          this.step(expect);
          return this.plan();
        });
      },
      startPreview: () => {
        this.sent.push({ name: 'preview' });
        return this.answer('preview', () => ({ job: this.accept() }));
      },
      jobs: () => this.answer('jobs', () => this.advance(this.jobs)),
      operations: () => this.answer('operations', () => this.advance(this.operations)),
    };
  }
}
