// results.json: the build's series and phase reports and the scenarios' raw samples, summarized. Raw samples
// stay in series.jsonl, phases.jsonl and measure.json beside it; no total is computed from traces' spans.
import { summary } from './stats.mjs';

const BINS = 5;

/** `items` grouped by `keyOf(item)`: { key: [items] }. */
function groupBy(items, keyOf) {
  const groups = {};
  for (const item of items) (groups[keyOf(item)] ??= []).push(item);
  return groups;
}

/** `object` with every value replaced by `change(value, key)`. */
function mapValues(object, change) {
  return Object.fromEntries(Object.entries(object).map(([key, value]) => [key, change(value, key)]));
}

const values = (list, field) => list.map((item) => item[field]).filter((value) => Number.isFinite(value));
const wrongCount = (list) => list.filter((item) => item.correct === false).length;
const errorCount = (list) => list.filter((item) => item.error).length;
/** Samples recorded before answers were checked (no `correct` field): neither right nor wrong. */
const unverifiedCount = (list) => list.filter((item) => item.correct === undefined).length;

/** Whether a phase report holds its operation's root span (a trace fetched early may not). */
const hasRoot = (report) => Boolean(report?.rootName?.startsWith('foliwake.operation.'));

function opRecords(series) {
  return series.filter((record) => record.type === 'op');
}

/**
 * Acceptance to trace start: the operation root's start minus the row's acceptance. The root starts before the
 * executor's claim, so this is not the queue delay; it bounds it from below until claim times exist.
 */
function queueOf(step, report) {
  if (!hasRoot(report)) return null;
  return report.rootStartMs - Date.parse(step.acceptedAt);
}

/** Every step of every operation, with its phase report and its operation's kind, depth and adjacency. */
function stepsWithPhases(series, phases) {
  const byOp = new Map(phases.map((report) => [report.op, report]));
  return opRecords(series).flatMap((record) =>
    record.steps.map((step) => {
      const report = byOp.get(step.op);
      const context = { kind: record.kind, depth: record.depthBefore, adjacent: record.adjacent };
      return { ...step, ...context, report, queueMs: queueOf(step, report) };
    }),
  );
}

function kindSummary(records) {
  return {
    mainServerMs: summary(records.map((record) => record.main.serverMs)),
    mainClientMs: summary(records.map((record) => record.main.clientMs)),
    totalMs: summary(values(records, 'totalMs')),
  };
}

function stepSummary(list) {
  return {
    serverMs: summary(values(list, 'serverMs')),
    clientMs: summary(values(list, 'clientMs')),
    submitMs: summary(values(list, 'submitMs')),
    acceptToTraceStartMs: summary(values(list, 'queueMs')),
    storeRequests: summary(
      list.map((step) => step.report?.counters?.['foliwake.store.requests']).filter(Number.isFinite),
    ),
    incompleteTraces: list.filter((step) => step.report?.incomplete).length,
    missingTraces: list.filter((step) => !hasRoot(step.report)).length,
  };
}

/** The bin of the chain's depth a record falls in, named by its range. */
function binOf(depthBefore, depth) {
  const width = Math.max(1, Math.ceil(depth / BINS));
  const bin = Math.min(BINS - 1, Math.floor(depthBefore / width));
  return `${bin * width}-${(bin + 1) * width - 1}`;
}

/** The main step's server time of each kind against depth (exploratory: a mixed workload). */
function curve(records, depth) {
  const byKind = groupBy(records, (record) => record.kind);
  return mapValues(byKind, (list) => {
    const bins = groupBy(list, (record) => binOf(record.depthBefore, depth));
    return mapValues(bins, (inBin) => summary(inBin.map((record) => record.main.serverMs)));
  });
}

/** Median time of each phase over the given publish steps. */
function phaseMedians(steps) {
  const times = {};
  for (const step of steps) {
    for (const [name, phase] of Object.entries(step.report.phases)) (times[name] ??= []).push(phase.totalMs);
  }
  return mapValues(times, (list) => summary(list).p50);
}

/** The publish step's phases in the first and the last fifth of the chain. */
function publishPhases(steps, depth) {
  const complete = (step) => hasRoot(step.report) && !step.report.incomplete;
  const publish = steps.filter((step) => step.name === 'publish' && complete(step) && !step.adjacent);
  const width = depth / BINS;
  const first = publish.filter((step) => step.depth < width);
  const last = publish.filter((step) => step.depth >= depth - width);
  return { first: phaseMedians(first), last: phaseMedians(last) };
}

/** Summaries of `field` per value of `by`, with the count of wrong answers. */
export function summarizeBy(samples, by, field = 'ttfbMs') {
  const groups = groupBy(samples, (sample) => sample[by]);
  const counts = (list) => ({ wrong: wrongCount(list), unverified: unverifiedCount(list) });
  return mapValues(groups, (list) => ({ ...summary(values(list, field)), ...counts(list) }));
}

/** The probe's publish phases: median ms of each phase per depth (complete reports only). */
function probePhases(samples) {
  const byDepth = groupBy(samples, (sample) => sample.depth);
  return mapValues(byDepth, (list) => {
    const reports = list
      .flatMap((sample) => sample.steps ?? [])
      .filter((step) => step.name === 'publish' && hasRoot(step.report) && !step.report.incomplete)
      .map((step) => step.report);
    const times = {};
    for (const report of reports) {
      for (const [name, phase] of Object.entries(report.phases)) (times[name] ??= []).push(phase.totalMs);
    }
    return mapValues(times, (values) => summary(values).p50);
  });
}

/** Scenario A: latency from probes whose result was checked right only; failed probes are counted apart. */
function scenarioA(samples) {
  const good = samples.filter((sample) => sample.correct === true);
  const stepsNamed = (name) =>
    good.flatMap((sample) =>
      (sample.steps ?? []).filter((step) => step.name === name).map((step) => ({ ...step, depth: sample.depth })),
    );
  const publishSteps = stepsNamed('publish').map((step) => ({ ...step, queueMs: queueOf(step, step.report) }));
  return {
    checks: summarizeBy(samples, 'depth', 'totalMs'),
    mainServerMs: summarizeBy(good, 'depth', 'mainServerMs'),
    mainClientMs: summarizeBy(good, 'depth', 'mainClientMs'),
    totalMs: summarizeBy(good, 'depth', 'totalMs'),
    acceptToTraceStartMs: summarizeBy(publishSteps, 'depth', 'queueMs'),
    steps: mapValues({ sync: 0, preview: 0, publish: 0 }, (_, name) =>
      summarizeBy(stepsNamed(name), 'depth', 'serverMs'),
    ),
    phases: probePhases(good),
  };
}

function requestSummary({ samples, ...rest }) {
  return {
    ...rest,
    ttfbMs: summary(values(samples, 'ttfbMs')),
    errors: errorCount(samples),
    wrong: wrongCount(samples),
  };
}

function scenarioD(D) {
  return {
    warmUp: { n: (D.warmUp ?? []).length, wrong: wrongCount(D.warmUp ?? []), errors: errorCount(D.warmUp ?? []) },
    warm: mapValues(D.warm, (samples) => summarizeBy(samples, 'key')[samples[0].key]),
    concurrency: D.concurrency.map(requestSummary),
    openLoop: D.openLoop ? requestSummary(D.openLoop) : null,
    bursts: mapValues(D.bursts, requestSummary),
  };
}

function scenarioE(samples) {
  const byKey = groupBy(samples, (sample) => sample.key);
  return mapValues(byKey, (list) =>
    mapValues(
      groupBy(list, (sample) => sample.depth),
      (atDepth) => ({
        ttfbMs: summary(values(atDepth, 'ttfbMs')),
        containerMemoryMiB: summary(values(atDepth, 'containerMemoryMiB')),
        wrong: wrongCount(atDepth),
      }),
    ),
  );
}

/**
 * The scenarios' overall result as `measure` decided it: passed, failed (with the wrong answers per cell), or
 * unverified for samples recorded before answers were checked.
 */
function statusOf(measured) {
  if (!measured.failures) return { status: 'unverified', failures: null };
  const failed = Object.keys(measured.failures).length > 0;
  return { status: failed ? 'failed' : 'passed', failures: measured.failures };
}

function scenarios(measured) {
  if (!measured) return null;
  return {
    ...statusOf(measured),
    depths: measured.depthsMeasured,
    A: scenarioA(measured.A),
    C: summarizeBy(measured.C, 'key'),
    D: scenarioD(measured.D),
    E: scenarioE(measured.E),
  };
}

function checkpointSummary(checkpoint) {
  return {
    index: checkpoint.index,
    depth: checkpoint.depth,
    keep: checkpoint.keep,
    times: checkpoint.times,
    dataBytes: checkpoint.files.data.bytes,
    storeBytes: checkpoint.walk.store.bytes,
  };
}

function flagsOf(series, records) {
  const perOperation = records.flatMap((record) => record.flags.map((flag) => ({ index: record.index, ...flag })));
  return [...perOperation, ...series.filter((record) => record.type === 'flag')];
}

const byKindOf = (records) =>
  mapValues(
    groupBy(records, (record) => record.kind),
    kindSummary,
  );
const byStepOf = (steps) =>
  mapValues(
    groupBy(steps, (step) => step.name),
    stepSummary,
  );

/** The build's summaries; checkpoint-adjacent operations and their steps are summarized apart. */
function buildResults({ plan, series, phases, checkpoints }) {
  const records = opRecords(series);
  const steady = records.filter((record) => !record.adjacent);
  const steps = stepsWithPhases(series, phases);
  return {
    operations: records.length,
    byKind: byKindOf(steady),
    adjacent: byKindOf(records.filter((record) => record.adjacent)),
    steps: byStepOf(steps.filter((step) => !step.adjacent)),
    adjacentSteps: byStepOf(steps.filter((step) => step.adjacent)),
    curve: curve(steady, plan.depth),
    publishPhases: publishPhases(steps, plan.depth),
    flags: flagsOf(series, records),
    checkpoints: checkpoints.map(checkpointSummary),
  };
}

/** The results object. */
export function analyse(inputs) {
  const { manifest, measured } = inputs;
  return {
    run: manifest.id,
    profile: manifest.profile.name,
    image: manifest.image,
    achieved: manifest.achieved,
    measurement: inputs.measurement ?? null,
    build: buildResults(inputs),
    scenarios: scenarios(measured),
    limits: manifest.limits,
  };
}
