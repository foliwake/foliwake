// A made-up server for the removal of a source in the dashboard's unit tests: it keeps the settings, the retirement and
// the preview as core does, answers plans from them, and lets a test lose an answer or change something in between.
const REMOVED_AT = '2026-12-20T10:00:00.000Z';
export const REMOVABLE_AFTER = '2026-12-27T10:00:00.000Z';

export const failure = (code, message = `${code} happened`) => Object.assign(new Error(message), { code });

export const network = () => failure('NETWORK', 'The admin server could not be reached.');

/** A preview as the admin server lists its jobs, and near enough to how core records an operation. */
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
  /** The states the next preview goes through after it was accepted; `abandoned`: it runs, and its worker is gone. */
  previewStates = ['running', 'succeeded'];
  /** Of «Update preview», kept by the admin server. */
  jobs = [];
  /** What core recorded: the previews of a removal, here or from the command line. */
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

  /** A preview starts in place of `expected`; `list`: the jobs, or the operations of core. */
  accept(list = this.operations, expected = this.preview) {
    const work = jobOf({ id: `op_${this.jobs.length + this.operations.length + 1}` });
    Object.assign(work, { states: [...this.previewStates], expected });
    list.unshift(work);
    return work;
  }

  /** It is committed only in place of the preview it was asked for. */
  commit(work) {
    if (work.expected !== this.preview) return this.fail(work, 'PREVIEW_CHANGED', 'The preview changed.');
    this.preview = `sr_of_${work.id}`;
    this.madeAfter = this.preview;
    work.result = { state: 'done', siteRelease: this.preview };
  }

  fail(work, code, message) {
    Object.assign(work, { state: 'failed', code, message, error: { code, message } });
  }

  /** A recovery ends what stopped halfway, as `state`. */
  recover(state, work = this.operations[0]) {
    work.states = [state];
  }

  /** The list one read later. */
  advance(list) {
    for (const work of list) {
      const next = work.states.shift();
      if (next === undefined) continue;
      if (next === 'abandoned') Object.assign(work, { state: 'running', abandoned: true });
      else Object.assign(work, { state: next, abandoned: undefined });
      if (work.state === 'succeeded') this.commit(work);
      else if (work.state === 'failed') this.fail(work, 'PAGE_INVALID', 'A page has no title.');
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
      startPreview: (expected) => {
        this.sent.push({ name: 'preview', expected });
        return this.answer('preview', () => this.accept(this.operations, expected));
      },
      operation: (id) =>
        this.answer('operation', () => this.advance(this.operations).operations.find((one) => one.id === id)),
      jobs: () => this.answer('jobs', () => this.advance(this.jobs)),
      operations: () => this.answer('operations', () => this.advance(this.operations)),
    };
  }
}
