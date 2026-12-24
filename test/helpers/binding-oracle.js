// The `use` binding check as inspectBinding() made it before checkUseBinding() was extracted
// (src/sites/binding-use.ts): the same logic and texts, as plain JavaScript (long strings split), kept as the oracle
// of the equivalence tests. It must not change. It still inspects the publisher database when the state binding is
// absent, as the old check did.
import { inspectDatabase } from '../../dist/sites/binding-database.js';
import {
  SITE_BINDING_KEY,
  SiteBindingError,
  bucketHasLive,
  readSiteBinding,
  readStateBinding,
} from '../../dist/sites/binding-records.js';

const describe = (record) => `site "${record.site}" (${record.storage_target})`;

function checkStoreRecord(record, site) {
  if (record.site !== site.id || record.storage_target !== site.storageTarget) {
    throw new SiteBindingError(
      'SITE_BINDING_CONFLICT',
      `Bucket ${site.store.bucket} is bound to ${describe(record)}, ` +
        `not to site "${site.id}" (${site.storageTarget}). ` +
        'Check "storage" for this site in the project configuration; every site needs its own bucket. ' +
        'Nothing was changed.',
      { store: record },
    );
  }
}

function checkStateRecord(record, site) {
  if (record.site !== site.id || record.storage_target !== site.storageTarget) {
    throw new SiteBindingError(
      'SITE_STATE_CONFLICT',
      `State directory ${site.stateDir} belongs to ${describe(record)}, ` +
        `not to site "${site.id}" (${site.storageTarget}). ` +
        "Every site needs its own stateDir; never reuse another site's database. " +
        'Fix "stateDir" or "storage" in the project configuration. Nothing was changed.',
      { state: record },
    );
  }
}

export async function oracleUseBinding({ store, site }) {
  const intent = 'use';
  const [storeRead, stateRead, liveRead] = await Promise.allSettled([
    readSiteBinding(store),
    readStateBinding(site.stateDir),
    bucketHasLive(store),
  ]);
  if (storeRead.status === 'rejected') throw storeRead.reason;
  if (stateRead.status === 'rejected') throw stateRead.reason;
  const storeRecord = storeRead.value;
  const stateRecord = stateRead.value;
  if (storeRecord) checkStoreRecord(storeRecord, site);
  if (stateRecord) checkStateRecord(stateRecord, site);
  if (liveRead.status === 'rejected') throw liveRead.reason;
  const hasLive = liveRead.value;
  const database = stateRecord ? null : await inspectDatabase(site.dbPath);
  const report = {
    intent,
    store: storeRecord,
    state: stateRecord,
    database,
    live: hasLive,
    create: { store: false, state: false },
  };
  if (!storeRecord) {
    throw new SiteBindingError(
      'SITE_NOT_ADOPTED',
      hasLive
        ? `Bucket ${site.store.bucket} holds a published site but is not bound to site "${site.id}". ` +
            `Run \`foliwake site adopt --site ${site.id}\` to adopt it. Nothing was changed.`
        : `Site "${site.id}" is not initialized in bucket ${site.store.bucket} (no ${SITE_BINDING_KEY}). ` +
            `Run \`foliwake code prepare --site ${site.id}\` first (it makes release 1). Nothing was changed.`,
    );
  }
  if (!stateRecord) {
    throw new SiteBindingError(
      'SITE_NOT_ADOPTED',
      `State directory ${site.stateDir} is not bound to site "${site.id}" although its bucket is. ` +
        `If this is the site's state directory (for example a new machine or a restored backup), ` +
        `run \`foliwake site adopt --site ${site.id}\` to attach it; otherwise fix "stateDir". Nothing was changed.`,
    );
  }
  return report;
}
