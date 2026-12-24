// `sites.storageGraph`: what a few pages use in storage, for the site's admins. The work and its limits are in
// src/inspect/; here are who may ask, for how much, and the fixed texts of its refusals.
import type { z } from 'zod';

import { InspectError, type InspectErrorCode } from '../../inspect/stop.js';
import { resolveLimits } from '../../inspect/limits.js';
import { StorageInspector } from '../../inspect/storage-graph.js';
import { assertCredentials } from '../../sites/config.js';
import { CoreFailure, type CoreError, refusal } from '../errors.js';
import { requireSiteAccess } from '../grants.js';
import type { CoreRuntime } from '../runtime.js';
import type { CoreContext } from '../trpc.js';
import { MAX_PAGES, type storageGraphInput, type storageGraphSchema } from './storage-graph-schema.js';

/** One per process: the slots and the kept answers are shared by every way in. */
const processInspector = new StorageInspector();

const inspectorOf = (runtime: CoreRuntime): StorageInspector => runtime.inspector ?? processInspector;

const TEXTS: Record<InspectErrorCode, Pick<CoreError, 'category' | 'message'>> = {
  INSPECT_BUSY: {
    category: 'busy',
    message: 'A storage graph of this site is still being read, or the server reads others now. Try again in a moment.',
  },
  INSPECT_LIMIT: {
    category: 'invalid',
    message: `A request may ask for ${MAX_PAGES} pages and the default limits; only the CLI on the server may raise them.`,
  },
  INSPECT_KEY_REFUSED: { category: 'internal', message: 'The inspection asked for something it may not read.' },
  INSPECT_NO_RELEASE: { category: 'not_found', message: 'This site has no release on that channel yet.' },
  INSPECT_RELEASE_UNKNOWN: { category: 'not_found', message: 'This release is not in the live history of the site.' },
  STORE_UNAVAILABLE: { category: 'unavailable', message: 'The storage of this site could not be read.' },
};

/** What the caller sees; the detail (it can name a folder or a key) stays in this process. */
function failureOf(error: InspectError, runtime: CoreRuntime): CoreFailure {
  runtime.logDetail(`${error.code}: ${error.message} ${JSON.stringify(error.details)}`);
  const { category, message } = TEXTS[error.code];
  const retryable = category === 'busy' || category === 'unavailable';
  return new CoreFailure({ code: error.code, category, message, retryable }, error);
}

type Input = z.output<typeof storageGraphInput>;
type Answer = z.output<typeof storageGraphSchema>;

async function readGraph(ctx: CoreContext, input: Input, siteId: string, signal?: AbortSignal): Promise<Answer> {
  const localOperator = ctx.localOperator === true;
  if (input.pages.length > MAX_PAGES && !localOperator) throw new InspectError('INSPECT_LIMIT', 'too many pages');
  const limits = resolveLimits(input.limits ?? {}, { localOperator });
  const site = await ctx.runtime.siteSettings(siteId);
  assertCredentials({ file: site.configFile }, site);
  return inspectorOf(ctx.runtime).graph({
    site,
    selectors: input.pages,
    channel: input.channel,
    at: input.at ?? null,
    diff: input.diff,
    refresh: input.refresh,
    limits,
    signal,
  });
}

export async function storageGraph(ctx: CoreContext, input: Input, signal?: AbortSignal): Promise<Answer> {
  const site = await requireSiteAccess(ctx, input.site, 'storage.inspect');
  if (ctx.batched === true) {
    throw refusal('INSPECT_NOT_BATCHABLE', 'invalid', 'A storage graph is asked for alone, not in a batch.');
  }
  try {
    return await readGraph(ctx, input, site.id, signal);
  } catch (error) {
    throw error instanceof InspectError ? failureOf(error, ctx.runtime) : error;
  }
}
