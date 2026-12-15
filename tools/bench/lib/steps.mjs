// One server operation, submitted through core over HTTP and followed until it is done, with its times kept
// apart: the client's submit call, the server's accepted and finished times (the operation's row), the moment
// the client saw it committed (its wait returned), and the moment its delivery work was seen done.
const SLICE_MS = 25_000;
const STEP_DEADLINE_MS = 15 * 60_000;
const BUSY_LIMIT_MS = 120_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether the operation is past `until` (commit: finished; delivery: its delivery no longer pending). */
function reached(operation, until) {
  if (operation.state === 'queued' || operation.state === 'running') return false;
  const delivery = operation.delivery;
  return until === 'commit' || delivery?.state !== 'pending' || delivery.reason !== undefined;
}

/** Waits in slices, as the CLI does, until the operation reached `until` or the step's deadline passed. */
export async function waitFor(core, operation, until) {
  const deadline = Date.now() + STEP_DEADLINE_MS;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`operation ${operation.id} did not reach ${until} in time`);
    const input = { site: operation.site, id: operation.id, until, timeoutMs: Math.min(SLICE_MS, remaining) };
    const current = await core.call('operations.wait', input);
    if (reached(current, until)) return current;
  }
}

/** Calls `submit` again while the server answers a retryable `busy` refusal (PUSH_BUSY, PREVIEW_BUSY). */
async function whileBusy(submit) {
  const deadline = Date.now() + BUSY_LIMIT_MS;
  for (let delay = 500; ; delay = Math.min(delay * 2, 5_000)) {
    try {
      return await submit();
    } catch (error) {
      const busy = error.coreError?.category === 'busy' && error.coreError.retryable;
      if (!busy || Date.now() + delay > deadline) throw error;
      await sleep(delay);
    }
  }
}

const isoMs = (value) => (value ? Date.parse(value) : null);

/** Submits one operation and follows it to its delivery: the step's record. */
export async function runStep(core, name, submit) {
  const started = performance.now();
  const submittedAt = new Date().toISOString();
  const accepted = await whileBusy(submit);
  const submitMs = performance.now() - started;
  const done = await waitFor(core, accepted, 'commit');
  const clientMs = performance.now() - started;
  const delivered = await waitFor(core, accepted, 'delivery');
  const deliveryClientMs = performance.now() - started;
  const serverMs = done.finishedAt ? isoMs(done.finishedAt) - isoMs(done.startedAt) : null;
  return {
    name,
    op: accepted.id,
    trace: done.trace?.id ?? null,
    state: done.state,
    error: done.error ? { code: done.error.code, message: done.error.message } : null,
    submittedAt,
    acceptedAt: done.startedAt,
    finishedAt: done.finishedAt ?? null,
    serverMs,
    submitMs,
    clientMs,
    deliveryClientMs,
    delivery: delivered.delivery?.state ?? null,
    result: done.result ?? null,
  };
}

/** The step failed (not `succeeded`): an Error naming it, with the step attached as evidence. */
export function failedStep(step) {
  const error = new Error(`${step.name} ${step.op} ended ${step.state}${step.error ? `: ${step.error.code}` : ''}`);
  error.step = step;
  return error;
}
