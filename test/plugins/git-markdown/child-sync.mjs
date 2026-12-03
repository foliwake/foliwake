// TEST-ONLY child process of gaq.test.js: one sync of the git-markdown
// connector in ANOTHER process, sharing the parent's ledger directory and
// reaching the parent's forge emulator through the acquisition test seam.
// argv[2]: JSON { dir, registryFile, ledgerDir, seam, settings }. Prints the
// SyncResult as JSON on stdout.
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { NO_PUBLISHED, makeSite } from '../../sources/helpers.js';

const { dir, registryFile, ledgerDir, seam, settings } = JSON.parse(process.argv[2]);
const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryFile } });
const site = makeSite({ dir, registry, sources: [{ id: 'docs', plugin: 'git-markdown', owns: ['/docs'], settings }] });
const result = await syncSource(site, 'docs', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: new HostLedger({ dir: ledgerDir }), testSeams: { acquisition: seam }, acquisition: { idleMs: 5000 } });
process.stdout.write(JSON.stringify({ pid: process.pid, status: result.status, code: result.code, retryAfterMs: result.retryAfterMs ?? null, diagnostics: result.diagnostics }));
