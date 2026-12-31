// What the tests of the server's own looks at a site share: a site whose clock has gone on for long enough, an
// approval, and what the look left.
import { lookAfterSite } from '../../dist/operations/detail-removal/look-after.js';
import { noteSeen, openForNotes } from '../../dist/operations/detail-removal/looks.js';
import { makeCleaningTables, writeApproval } from '../../dist/operations/detail-removal/records.js';
import { withDatabase } from './detail-apply-site.js';
import { NOW, daysAgo } from './detail-removal-site.js';

export const APPROVED = { by: 'operator:test', at: daysAgo(10) };

export function approve(site, keepDays) {
  withDatabase(site, (db) => {
    makeCleaningTables(db);
    writeApproval(db, site.id, { keepDays, ...APPROVED });
  });
}

/** The looks of the eight days before NOW, one each day. */
export function observeForAWeek(site) {
  const db = openForNotes(site.dbPath);
  try {
    for (let days = 8; days > 0; days--) noteSeen(db, site.id, daysAgo(days), () => new Date(daysAgo(days)));
  } finally {
    db.close();
  }
}

export const look = (site, more = {}) => lookAfterSite({ site, now: () => NOW, pauseMs: 0, ...more });

/** The row of the last look; undefined: there is none. */
export const noted = (site) =>
  withDatabase(site, (db) => {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'operation_looks'").get();
    return has && db.prepare('SELECT * FROM operation_looks WHERE site = ?').get(site.id);
  });
