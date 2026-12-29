// What a recorded refresh covered. Pages alone are not the whole site: indexes, sitemaps and cached 404s are
// refreshed only by a purge that says so (`all_mutable`), which purges recorded by older versions do not.
import type { IntentInvalidation } from './db.js';

export const purgedWholeSite = (invalidation: IntentInvalidation | null): boolean =>
  invalidation?.all_html === true && invalidation.all_mutable === true;
