// The cache check an app hook waits for (contract §8.7.3): after the final purges were acknowledged, the
// engine reads a sample of objects back through the configured Varnish (`cache.url`, with the site's live
// Host) and sends the hook only when each of them carries the new generation. A BAN is a rule over object
// headers, not a list, so one object of each class it tells apart proves the purge: a page, its
// `.plain.html`, an index file. Path purges of small publications are each checked (at most SAMPLE_SIZE).
import http from 'node:http';
import https from 'node:https';

import type { HookRelease } from '../publish/purge-types.js';

export const SAMPLE_SIZE = 8;
const PROBE_TIMEOUT_MS = 5000;

/** What one GET through the cache answered. */
export interface ProbeAnswer {
  status: number;
  generation: number | null;
  codeRelease: string | null;
}

/** Reads one path through the cache, as the app would. */
export type CacheProbe = (path: string) => Promise<ProbeAnswer>;

const isPagePath = (path: string): boolean => path === '/' || /^(\/[a-z0-9]+(?:[-_][a-z0-9]+)*)+$/.test(path);
const isIndexFile = (path: string): boolean => path.endsWith('.json');

function plainOf(pages: readonly string[]): string[] {
  const page = pages.find((path) => path !== '/');
  return page ? [`${page}.plain.html`] : [];
}

/**
 * The paths to read back. `urls` are the purged paths; `all` adds one live page (from `release.livePage`)
 * when no page path is among them. Sitemaps are left out: they carry no generation.
 */
export function samplePaths(urls: readonly string[], all: boolean, livePage: string | null | undefined): string[] {
  const pages = urls.filter(isPagePath);
  if (all && pages.length === 0 && livePage) pages.push(livePage);
  const indexes = urls.filter(isIndexFile);
  const legacy = urls.filter((path) => !isPagePath(path) && !isIndexFile(path) && !path.endsWith('.xml'));
  const count = SAMPLE_SIZE - (legacy.length ? 3 : 2);
  const ordered = [
    ...pages.slice(0, count),
    ...plainOf(pages),
    ...legacy.slice(0, 1),
    ...indexes,
    ...pages.slice(count),
    ...legacy.slice(1),
  ];
  return [...new Set(ordered)].slice(0, SAMPLE_SIZE);
}

function staleReason(path: string, answer: ProbeAnswer, release: HookRelease, codeChanged: boolean): string | null {
  if (![200, 301, 302, 308, 404, 410].includes(answer.status)) {
    return `the cache answered ${answer.status} for ${path}`;
  }
  if (answer.generation === null) return `the cache served ${path} without X-Site-Generation`;
  if (answer.generation < release.generation)
    return `cache still serves generation ${answer.generation} at ${path} (expected ${release.generation} or newer)`;
  const sameGeneration = answer.generation === release.generation;
  const otherCode =
    codeChanged && sameGeneration && answer.codeRelease !== null && answer.codeRelease !== release.codeRelease;
  return otherCode
    ? `cache still serves code ${answer.codeRelease} at ${path} (expected ${release.codeRelease})`
    : null;
}

/** Throws (the hook row is retried) unless every path is served at the release's generation or newer. */
export async function checkThroughCache(
  probe: CacheProbe,
  paths: readonly string[],
  release: HookRelease,
  codeChanged: boolean,
): Promise<void> {
  for (const path of paths) {
    const reason = staleReason(path, await probe(path), release, codeChanged);
    if (reason !== null) throw new Error(reason);
  }
}

function headerNumber(value: string | string[] | undefined): number | null {
  const text = Array.isArray(value) ? value[0] : value;
  return text !== undefined && /^\d+$/.test(text) ? Number(text) : null;
}

function headerText(value: string | string[] | undefined): string | null {
  const text = Array.isArray(value) ? value[0] : value;
  return text ?? null;
}

/**
 * GETs through `cacheUrl` with `Host: host` (fetch() cannot set Host). Only the headers are read; the body
 * is discarded.
 */
export function cacheProbe(cacheUrl: string, host: string): CacheProbe {
  const base = new URL(cacheUrl);
  const client = base.protocol === 'https:' ? https : http;
  return (path) =>
    new Promise((resolve, reject) => {
      const target = new URL(path, base);
      if (target.origin !== base.origin) throw new Error('The cache sample must stay on its configured origin.');
      const headers = { Host: host, 'User-Agent': 'foliwake-cache-check' };
      const request = client.get(target, { headers, timeout: PROBE_TIMEOUT_MS }, (response) => {
        response.resume();
        const { headers: got } = response;
        const answer = {
          status: response.statusCode ?? 0,
          generation: headerNumber(got['x-site-generation']),
          codeRelease: headerText(got['x-code-release']),
        };
        resolve(answer);
      });
      request.on('timeout', () => request.destroy(new Error(`the cache check of ${path} timed out`)));
      request.on('error', reject);
    });
}
