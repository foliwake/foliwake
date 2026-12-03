// How a procedure accepts a long operation: its input checked by its schema, then the role check
// for its action, then the row; the work runs in this runtime's executor. The answer is the
// operation as accepted, which the procedure's output schema checks; `operations.wait` follows it.
import { requireGrant, requireSiteAccess } from '../grants.js';
import type { Action } from '../permissions.js';
import type { CoreContext } from '../trpc.js';
import { executorOf } from './executor-of.js';
import type { Operation, OperationKind } from './schemas.js';

export async function submitOperation(ctx: CoreContext, input: { site: string; idempotencyKey?: string | undefined }, kind: OperationKind, action: Action): Promise<Operation> {
  const site = await requireSiteAccess(ctx, input.site, action);
  const { idempotencyKey = null, ...request } = input;
  return executorOf(ctx.runtime).submit({ runtime: ctx.runtime, grant: requireGrant(ctx.grant), site, kind, input: request, idempotencyKey });
}
