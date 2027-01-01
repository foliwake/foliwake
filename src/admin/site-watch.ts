// What an open dashboard asks about a site by itself, read-only: the edits waiting in its sources (pending.ts, once a
// minute) and where its preview and live are (site-refs.ts, every few seconds).
import type { Env } from '@foliwake/release-formats/brand';

import type { Site } from '../sites/config.js';
import type { PluginRegistry } from '../sources/registry.js';
import { PendingChecks } from './pending.js';
import { SiteRefs } from './site-refs.js';

const PENDING = '/pending';
const REFS = '/refs';
/** A check of the sources may take longer than the reads of the bucket. */
const SOURCES_TIMEOUT_MS = 60_000;

interface Asked {
  registry: () => Promise<PluginRegistry>;
  env: Env;
  timeoutMs: number;
}

export class SiteWatch {
  readonly #pending = new PendingChecks();
  readonly #refs = new SiteRefs();

  isAsked(method: string, rest: string): boolean {
    return method === 'GET' && (rest === PENDING || rest === REFS);
  }

  /** `url`: of the request; `?force=1` asks the sources again («Check now»). */
  async answer(site: Site, url: string, { registry, env, timeoutMs }: Asked): Promise<object> {
    const { pathname, searchParams } = new URL(url, 'http://admin.invalid');
    if (pathname.endsWith(REFS)) return this.#refs.run(site, timeoutMs);
    return this.#pending.run(site, {
      registry: await registry(),
      env,
      timeoutMs: Math.max(timeoutMs, SOURCES_TIMEOUT_MS),
      force: searchParams.get('force') === '1',
    });
  }
}
