// A store for the history oracle and the deterministic schedules of the catalog journal (docs/contracts/media-
// catalog.md §3.4): it logs every call with the invocation and the logical request it belongs to, when it was invoked,
// when (if ever) it was applied, when its answer reached the caller and when the caller abandoned it, and it injects
// the faults a rule names. The invocation is the one `as(...)` runs.
import { AsyncLocalStorage } from 'node:async_hooks';

import { StoreError } from '@foliwake/versioned-repository/store';

import { createMemoryStore } from '../../dist/store/index.js';

const context = new AsyncLocalStorage();

/** Runs `work` as invocation `invocation` of the logical request `request` ({id, payload}). */
export const as = (invocation, request, work) => context.run({ invocation, request }, work);

/** The faults that throw before anything is applied, and the kind of StoreError each throws. */
const THROWN_BEFORE = { 'ambiguous-before': 'ambiguous', unavailable: 'unavailable', integrity: 'integrity' };
/** The faults that apply the call, then throw. */
const THROWN_AFTER = { 'ambiguous-after': 'ambiguous', 'unsupported-after': 'unsupported' };

/**
 * A store over `base` that applies `rules`. A rule is taken by the first calls matching its `op` (get, putCreateOnly,
 * putIfMatch) and `key` (a RegExp, or a function of the key and the bytes), `times` times (default 1). Its `fault`:
 *   ambiguous-before  not applied; the caller sees an ambiguous failure
 *   ambiguous-after   applied; the reply is lost (ambiguous)
 *   unavailable       not applied; certainly so
 *   unsupported-after applied; then the store breaks its capability (unsupported)
 *   integrity         an integrity failure; nothing applied
 *   hang              the call never answers; with `landAfterMs` it is applied that much later (a delayed write)
 *   gate              the call runs as usual; with `gate` (a promise) on any rule, the call waits for it first
 *   damaged           a get answers the bytes `body` instead of the stored ones
 *   answer            the call is not applied and answers `result` (a get `{status: 'missing'}`, say)
 * `onCall(call)` runs when the rule is taken, before its fault; `afterApply(call)` after a call it let through was
 * applied. With `invocation`, only calls of that invocation take the rule.
 */
export function faultStore({ base = createMemoryStore(), rules = [] } = {}) {
  const log = [];
  const phases = [];
  const looks = [];
  let order = 0;
  let current = null;
  let stoodStill = 0;

  /** The time of this store: the monotonic clock, and what `standStill` added to it. */
  const time = () => performance.now() + stoodStill;

  /**
   * The clock a catalog over this store is given: the monotonic one, noting each look with the invocation and the
   * order it came after. A look counts as the time of the one thing its invocation does next in the same synchronous
   * step (sending a call, beginning a work): the machine may stand still between the two, and the engine decided by
   * what it read. It counts once: a second call in that step needs a look of its own.
   */
  const clock = {
    now() {
      const { invocation = null } = context.getStore() ?? {};
      const look = { ms: time(), after: order, invocation };
      looks.push(look);
      current = look;
      queueMicrotask(() => {
        if (current === look) current = null;
      });
      return look.ms;
    },
  };

  /** Takes the look the running invocation made for what it does now: undefined when it made none. */
  function takeLook() {
    const { invocation = null } = context.getStore() ?? {};
    if (current?.invocation !== invocation) return undefined;
    const { ms } = current;
    current = null;
    return ms;
  }

  /** Notes that the running invocation began another kind of work, and when that work ends (`onPhase` of a catalog). */
  function phase(name, endsAtMs) {
    const { invocation = null } = context.getStore() ?? {};
    phases.push({ name, endsAtMs, invocation, at: ++order, atMs: takeLook() ?? time() });
  }

  function take(op, key, bytes) {
    const { invocation = null } = context.getStore() ?? {};
    const mine = (candidate) => candidate.invocation === undefined || candidate.invocation === invocation;
    const fits = (candidate) => candidate.op === op && mine(candidate) && matches(candidate, key, bytes);
    const rule = rules.find((candidate) => fits(candidate) && left(candidate));
    if (rule) rule.taken = (rule.taken ?? 0) + 1;
    return rule ?? null;
  }

  function record(op, key, bytes) {
    const { invocation = null, request = null } = context.getStore() ?? {};
    const lookedAtMs = takeLook();
    const sent = { invokedAt: ++order, invokedAtMs: lookedAtMs ?? time(), hasLook: lookedAtMs !== undefined };
    const call = { op, key, bytes, invocation, request, ...sent, appliedAt: null, outcome: null };
    log.push(call);
    return call;
  }

  /**
   * Runs the real call. A write that took effect is stamped with the order it was applied in; a get with the order
   * it answered in and the bytes it returned (its observation of the store).
   */
  async function perform(call, real) {
    const result = await real();
    call.doneAtMs = time();
    if (call.op === 'get') {
      call.observedAt = ++order;
      call.returned = result.status === 'ok' ? result.body : null;
    } else if (result.status === 'created' || result.status === 'ok') call.appliedAt = ++order;
    return result;
  }

  /** A get answered by a rule instead of the store: what it returned, as an observation. */
  function observed(call, result) {
    call.doneAtMs = time();
    call.observedAt = ++order;
    call.returned = result.status === 'ok' ? result.body : null;
    return result;
  }

  async function faulted(call, rule, real) {
    await rule?.onCall?.(call);
    const fault = rule?.fault;
    if (rule?.gate) await rule.gate;
    if (fault in THROWN_BEFORE) throw new StoreError(THROWN_BEFORE[fault], `test: ${fault} ${call.op} ${call.key}`);
    if (fault === 'damaged') return observed(call, { status: 'ok', body: Buffer.from(rule.body), token: '"d"' });
    if (fault === 'answer') return call.op === 'get' ? observed(call, rule.result) : rule.result;
    if (fault === 'hang') {
      if (rule.landAfterMs !== undefined) setTimeout(() => void perform(call, real).catch(() => {}), rule.landAfterMs);
      return new Promise(() => {});
    }
    const result = await perform(call, real);
    await rule?.afterApply?.(call);
    if (fault in THROWN_AFTER) throw new StoreError(THROWN_AFTER[fault], `test: ${fault} ${call.op} ${call.key}`);
    return result;
  }

  /** Stamps when the caller's signal gave the call up, if it did so before the call answered. */
  function watchAbandon(call, signal) {
    if (signal === undefined) return;
    const abandon = () => {
      if (call.answeredAt === undefined) call.abandonedAt = ++order;
    };
    if (signal.aborted) abandon();
    else signal.addEventListener('abort', abandon, { once: true });
  }

  /** Runs one call; its answer, a result or a failure, is stamped with the order it reached the caller in. */
  async function logged(op, key, bytes, real, signal) {
    const call = record(op, key, bytes);
    watchAbandon(call, signal);
    try {
      const result = await faulted(call, take(op, key, bytes), real);
      call.outcome = result.status;
      return result;
    } catch (error) {
      call.outcome = error instanceof StoreError ? error.kind : 'error';
      throw error;
    } finally {
      call.answeredAt = ++order;
    }
  }

  return {
    kind: 'fault',
    base,
    log,
    phases,
    phase,
    looks,
    clock,
    time,
    /** The machine stands still for `ms` at this point: every time taken after it is that much later. */
    standStill: (ms) => void (stoodStill += ms),
    rules,
    /** A point in the order of calls and applications: when an answer was delivered. */
    mark: () => ++order,
    get: (key, options) => logged('get', key, null, () => base.get(key), options?.signal),
    putCreateOnly: (key, bytes, type, options) =>
      logged('putCreateOnly', key, bytes, () => base.putCreateOnly(key, bytes, type), options?.signal),
    putIfMatch: (key, bytes, token, type, options) =>
      logged('putIfMatch', key, bytes, () => base.putIfMatch(key, bytes, token, type), options?.signal),
  };
}

function matches(rule, key, bytes) {
  if (rule.key === undefined) return true;
  if (rule.key instanceof RegExp) return rule.key.test(key);
  return rule.key(key, bytes);
}

const left = (rule) => (rule.taken ?? 0) < (rule.times ?? 1);

/** A promise and the function that opens it: a gate a schedule holds a call at. */
export function gate() {
  let open;
  const promise = new Promise((resolve) => (open = resolve));
  return { promise, open };
}
