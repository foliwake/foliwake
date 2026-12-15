// Work an operation keeps until it ends: the pinned content of its preparation, whose data files its uploads stream
// from (src/publish/upload-files.ts). The guard of every operation body (intent-lifecycle.ts) opens the scope and
// runs what was deferred to it when the body ends, however it ends. Process memory only: an operation runs in one
// process, and what it defers (a temporary folder) does not outlive that process's use of it.
const scopes = new Map<string, { depth: number; disposers: Array<() => Promise<void>> }>();

/** Runs `body` inside the scope of operation `operationId`; the outermost call disposes what was deferred. */
export async function withOperationScope<T>(operationId: string, body: () => Promise<T>): Promise<T> {
  const scope = scopes.get(operationId) ?? { depth: 0, disposers: [] };
  scopes.set(operationId, scope);
  scope.depth += 1;
  try {
    return await body();
  } finally {
    scope.depth -= 1;
    if (scope.depth === 0) {
      scopes.delete(operationId);
      await disposeAll(scope.disposers);
    }
  }
}

// Every disposer runs; one failing does not keep the others (temporary folders) from going.
async function disposeAll(disposers: ReadonlyArray<() => Promise<void>>): Promise<void> {
  await Promise.allSettled(disposers.map((dispose) => dispose()));
}

/** Defers `dispose` to the end of operation `operationId`; false when no scope of it is open. */
export function deferToOperationEnd(operationId: string, dispose: () => Promise<void>): boolean {
  const scope = scopes.get(operationId);
  if (!scope) return false;
  scope.disposers.push(dispose);
  return true;
}
