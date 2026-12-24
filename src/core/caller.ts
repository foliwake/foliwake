// In-process callers of core. Each says where its grant comes from.
import { type Grant, OPERATOR_GRANT, SERVICE_GRANTS } from './grants.js';
import { coreRouter } from './router.js';
import type { CoreRuntime } from './runtime.js';
import { createCallerFactory } from './trpc.js';

const createRouterCaller = createCallerFactory(coreRouter);

export type CoreCaller = ReturnType<typeof createRouterCaller>;

/** `grant`: from the client's own sign-in check; null means no grant, and only public operations answer. */
export function createCaller(runtime: CoreRuntime, { grant }: { grant: Grant | null }): CoreCaller {
  return createRouterCaller({ runtime, grant });
}

/** The CLI on the server: whoever runs it runs the installation. */
export function createOperatorCaller(runtime: CoreRuntime): CoreCaller {
  return createRouterCaller({ runtime, grant: OPERATOR_GRANT, localOperator: true });
}

/** The principal is required: a caller that did not have to say which it is would take the broadest there is. */
export function createServiceCaller(runtime: CoreRuntime, principal: keyof typeof SERVICE_GRANTS): CoreCaller {
  return createCaller(runtime, { grant: SERVICE_GRANTS[principal] });
}
