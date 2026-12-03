// `--cache varnish` of `docker install` and `docker configure`: a Varnish of the instance in front of its
// live sites (config/docker/compose.varnish.yaml), on a port of its own (default: the first free one from
// 8090). Off by default. The .env values tell the server to write the VCL into the shared volume
// (src/server/one-port/varnish-vcl.ts) and where to send its BANs; without the cache they are removed.
import { CACHE_MODES, type CacheMode } from './compose-file.js';
import { type DockerContext, DockerUsageError } from './context.js';
import type { EnvValues } from './env-keys.js';
import { firstFreePort, parsePort, portProblem } from './ports.js';

export const DEFAULT_CACHE_PORT = 8090;

export interface CachePlan {
  cache: CacheMode;
  /** The Varnish port on the instance's address; null without Varnish. */
  cachePort: number | null;
}

/** What the server reads (the VCL file, the cache's address, how the cache reaches the server). */
const SERVER_VALUES = {
  FOLIWAKE_CACHE_VCL_OUTPUT: '/varnish/default.vcl',
  FOLIWAKE_CACHE_URL: 'http://varnish:80',
  FOLIWAKE_CACHE_BACKEND: 'foliwake:8080',
} as const;

function cacheMode(value: string | undefined): CacheMode {
  const mode = value ?? 'none';
  if (!(CACHE_MODES as readonly string[]).includes(mode)) {
    throw new DockerUsageError(`--cache must be none or varnish; got ${JSON.stringify(value)}.`);
  }
  return mode as CacheMode;
}

/** The port asked for (refused when taken), else the first free one from 8090. */
async function cachePortOf(ctx: DockerContext, typed: string | undefined, used: Map<number, string>, bind: string) {
  if (typed === undefined) {
    const free = await firstFreePort(ctx, used, bind, DEFAULT_CACHE_PORT);
    if (free === null) throw new DockerUsageError('No free port for the cache: choose one with --cache-port.');
    return free;
  }
  const port = parsePort(typed);
  if (port === null) throw new DockerUsageError(`--cache-port must be a port number; got ${JSON.stringify(typed)}.`);
  const problem = await portProblem(ctx, used, bind, port);
  if (problem) throw new DockerUsageError(`Cache port ${problem}.`);
  return port;
}

export async function chooseCache(
  ctx: DockerContext,
  request: { cache?: string | undefined; cachePort?: string | undefined },
  used: Map<number, string>,
  bind: string,
): Promise<CachePlan> {
  const cache = cacheMode(request.cache);
  if (cache === 'none') {
    if (request.cachePort !== undefined) throw new DockerUsageError('--cache-port goes with --cache varnish.');
    return { cache, cachePort: null };
  }
  return { cache, cachePort: await cachePortOf(ctx, request.cachePort, used, bind) };
}

/** Writes the plan into the .env values (and removes what a cache no longer there left). */
export function applyCache(values: EnvValues, plan: CachePlan): void {
  values.FOLIWAKE_CACHE = plan.cache;
  for (const key of [...Object.keys(SERVER_VALUES), 'VARNISH_PORT'] as const) delete values[key as keyof EnvValues];
  if (plan.cache === 'none' || plan.cachePort === null) return;
  Object.assign(values, SERVER_VALUES);
  values.VARNISH_PORT = String(plan.cachePort);
}

/** The cache of an instance's settings. */
export const cacheOf = (values: EnvValues): CacheMode => (values.FOLIWAKE_CACHE === 'varnish' ? 'varnish' : 'none');
