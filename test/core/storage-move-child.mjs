// A process that starts or resumes a storage move, cancels one or removes its old copy, and dies (SIGKILL)
// when the work reaches a phase: what a crash of the server looks like to recovery (storage-move-crash.test.js,
// storage-move-cancel.test.js, storage-move-back.test.js). Prints the operation's id first, written
// synchronously so it is out before the kill.
//   node storage-move-child.mjs <config file> <start|resume|cancel|remove> <input JSON> <phase>
// The phases of a cancel and a removal: `cancel-delete`, `remove-delete` (before their first batch of deletes),
// `cancel-ended`, `remove-ended` (after the move row recorded the end, before the operation did).
import '../isolate-ledger.js';
import { writeSync } from 'node:fs';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { createOperatorCaller } from '../../dist/core/index.js';
import { moveHandlerTestHooks } from '../../dist/core/sites/storage/move-handler.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { deleteTestHooks } from '../../dist/operations/storage-move/cancel.js';
import { sideEndTestHooks } from '../../dist/core/sites/storage/side-claim.js';

const [configFile, mode, payload, phase] = process.argv.slice(2);
moveTestHooks.atPhase = (reached) => {
  if (reached === phase) process.kill(process.pid, 'SIGKILL');
};
// `before-claim`: the work started, its operation admitted, the move row not claimed yet.
moveHandlerTestHooks.beforeClaim = async () => {
  if (phase === 'before-claim') process.kill(process.pid, 'SIGKILL');
};
deleteTestHooks.beforeBatch = (work) => {
  if (phase === `${work}-delete`) process.kill(process.pid, 'SIGKILL');
};
sideEndTestHooks.afterEnd = (work) => {
  if (phase === `${work}-ended`) process.kill(process.pid, 'SIGKILL');
};
const core = createOperatorCaller(createCliRuntime({ configFile, contentFolder: null, debug: false }));
const input = JSON.parse(payload);
const calls = {
  start: () => core.sites.moveStorage(input),
  resume: () => core.sites.resumeStorageMove(input),
  cancel: () => core.sites.cancelStorageMove(input),
  remove: () => core.sites.removePreviousStorage(input),
};
const operation = await calls[mode]();
writeSync(1, `${JSON.stringify({ operation: operation.id })}\n`);
const done = await core.operations.wait({ site: input.site, id: operation.id, until: 'commit', timeoutMs: 600_000 });
writeSync(1, `${JSON.stringify({ ended: done.state, error: done.error ?? null })}\n`);
process.exit(3);
