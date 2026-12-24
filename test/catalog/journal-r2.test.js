// The catalog journal conformance suite on Cloudflare R2, run on demand (never in GitHub Actions): credentials come
// from a git-ignored .env (test/store/r2-env.js). Every run works under its own prefix and removes it. Missing
// credentials skip with a visible reason; that is a verification gap, not a pass.
import '../isolate-ledger.js';
import { after, before, describe } from 'node:test';

import { createPrefixedStore } from '../../dist/store/prefixed.js';
import { loadR2Env, r2Run } from '../store/r2-env.js';
import { defineJournalConformance } from './journal-conformance.js';
import { defineJournalEdges } from './journal-edges.js';

const r2 = loadR2Env();
const skip = r2.missing ? `NOT VERIFIED: ${r2.missing}` : false;

describe('catalog journal on Cloudflare R2', { skip }, () => {
  let run;
  let second;
  let n = 0;
  before(() => {
    run = r2Run(r2.config);
    second = r2Run(r2.config);
  });
  after(async () => {
    const deleted = await run.cleanup();
    console.log(`# R2 cleanup: ${deleted} object(s) under ${run.prefix}`);
  });

  const fresh = () => {
    const prefix = `${run.prefix}journal-${++n}/`;
    return { store: createPrefixedStore(run.base, prefix), second: createPrefixedStore(second.base, prefix) };
  };
  defineJournalConformance(fresh, { timeout: 1_800_000 });
  defineJournalEdges(fresh, { timeout: 1_800_000 });
});
