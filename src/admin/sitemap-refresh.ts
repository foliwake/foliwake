// The one refresh that every site's caches need when an engine that delivers the sitemap of site.yaml first runs on it:
// an older one may have left another sitemap, or a 404, at any address (docs/contracts/releases-delivery.md §3.7). Read
// from the site's state database, without opening a publisher.
import { existsSync } from 'node:fs';

import { cachePurger } from '../cdn/purger.js';
import { SITEMAP_REFRESH_KEY } from '../publish/recover.js';
import type { Site } from '../sites/config.js';

/** `due`: not queued yet; `waiting`: queued, and a cache has not acknowledged it; `done`: nothing left to do. */
export type SitemapRefresh = 'due' | 'waiting' | 'done';

async function storedRefresh(dbPath: string): Promise<SitemapRefresh> {
  if (!existsSync(dbPath)) return 'done';
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const hasTables =
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'invalidations')";
    if (db.prepare(hasTables).get()?.n !== 2) return 'done'; // no publisher has worked here yet
    const operation = db.prepare('SELECT value FROM meta WHERE key = ?').get(SITEMAP_REFRESH_KEY)?.value ?? null;
    if (operation === null) return 'due';
    const pending = "SELECT 1 FROM invalidations WHERE operation_id = ? AND state = 'pending' LIMIT 1";
    return db.prepare(pending).get(operation) === undefined ? 'done' : 'waiting';
  } finally {
    db.close();
  }
}

/** Whether a cache keeps this site's answers; an app that is told of releases is none. */
async function hasCache(site: Site): Promise<boolean> {
  const purger = await cachePurger(site);
  return purger !== null && (purger.members ?? [purger]).some((member) => member.after !== 'caches');
}

export async function sitemapRefreshOf(site: Site): Promise<SitemapRefresh> {
  const state = await storedRefresh(site.dbPath);
  return state === 'due' && !(await hasCache(site)) ? 'done' : state;
}
