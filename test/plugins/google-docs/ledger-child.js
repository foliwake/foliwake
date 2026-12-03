// TEST-ONLY child process of ledger.test.js: one sync of a Google Docs source
// in ANOTHER process, through the real engine (coordinator, approved fetch)
// and a HostLedger on the shared ledger directory. Started as
//   node --import ./loopback-google.js ledger-child.js
// with FOLIWAKE_TEST_GOOGLE_LOOPBACK (port + CA file) and
// FOLIWAKE_TEST_GDOCS_CHILD = { siteDir, ledgerDir, sourceId, settings, credentials }
// (credential values come through the child's environment, named by
// `credentials`). Prints one JSON line: { status, code, retryAfterMs }.
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { createPlugin } from './installed.js';
import { NO_PUBLISHED, inlineRegistry, makeSite } from '../../sources/helpers.js';
import { loopbackNetwork } from './loopback-google.js';

const job = JSON.parse(process.env.FOLIWAKE_TEST_GDOCS_CHILD);
const plugin = createPlugin();
const registry = inlineRegistry(plugin);
const site = makeSite({ dir: job.siteDir, sources: [{ id: job.sourceId, plugin: 'google-docs', owns: ['/guides'], settings: job.settings, credentials: job.credentials }], registry });
const ledger = new HostLedger({ dir: job.ledgerDir });
try {
  const r = await syncSource(site, job.sourceId, { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env: process.env });
  process.stdout.write(`${JSON.stringify({ status: r.status, code: r.code, retryAfterMs: r.retryAfterMs ?? null })}\n`);
} finally {
  ledger.close();
}
