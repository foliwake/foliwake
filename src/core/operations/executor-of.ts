// The executor of a runtime: created with the first long operation, closed by
// the client when it is done (`closeCore`). A CLI command runs its work in its
// own process; closing waits for it and leaves a cache refresh still waiting
// to recovery.
import { branchBootstrapHandler, branchRemoveHandler, branchUpdateHandler } from '../branches/write-handlers.js';
import { rollbackHandler, unpreviewHandler, unpublishHandler } from '../channels/handlers.js';
import { isPagePreview, previewPageHandler } from '../authors/preview-page.js';
import { previewHandler } from '../channels/preview.js';
import { publishHandler } from '../channels/publish.js';
import { codePrepareHandler, codeReleaseHandler, codeRollbackHandler } from '../code/handlers.js';
import type { CoreRuntime } from '../runtime.js';
import { createHandler } from '../sites/create.js';
import { resetStorageHandler } from '../sites/reset-storage.js';
import { syncHandler } from '../sources/sync.js';
import { type Executor, type Handler, createExecutor } from './executor.js';

const HANDLERS = {
  sync: syncHandler,
  unpublish: unpublishHandler,
  unpreview: unpreviewHandler,
  rollback: rollbackHandler,
  create: createHandler,
  // An author's page preview (authors.previewPage) is a preview too, with its own sync first.
  preview: ((work) => (isPagePreview(work.input) ? previewPageHandler(work) : previewHandler(work))) as Handler,
  publish: publishHandler,
  'code.prepare': codePrepareHandler,
  'code.release': codeReleaseHandler,
  'code.rollback': codeRollbackHandler,
  'branches.update': branchUpdateHandler,
  'branches.remove': branchRemoveHandler,
  'branches.bootstrap': branchBootstrapHandler,
  'site.reset-storage': resetStorageHandler,
};

const executors = new WeakMap<CoreRuntime, Executor>();

export function executorOf(runtime: CoreRuntime): Executor {
  let executor = executors.get(runtime);
  if (!executor) {
    executor = createExecutor({ handlers: HANDLERS });
    executors.set(runtime, executor);
  }
  return executor;
}

/** Takes no new work for this runtime and waits for the work that runs. */
export async function closeCore(runtime: CoreRuntime): Promise<void> {
  const executor = executors.get(runtime);
  executors.delete(runtime);
  await executor?.close();
}
