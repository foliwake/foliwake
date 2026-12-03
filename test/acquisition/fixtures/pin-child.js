// Child process of the "two processes, one binding" test: pins a repository
// through the engine acquisition against the parent's emulator and prints
// what it did (test-only).
import { AcquisitionSession } from '../../../dist/sources/acquisition/acquire.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { checkRepositoryRequest } from '../../../dist/sources/acquisition/request.js';
import { SecretSet } from '../../../dist/sources/secrets.js';
import { EMULATED_HOSTS } from '../helpers.js';

const { port, ca, stateDir, request } = JSON.parse(process.argv[2]);
const session = new AcquisitionSession({
  stateDir,
  sourceId: 'git',
  request: checkRepositoryRequest(request, { credentialNames: [], credentials: {}, httpsPorts: [] }),
  token: null,
  secrets: new SecretSet([]),
  ledger: new HostLedger({ dir: null }),
  budget: { requests: 0, downloaded: 0 },
  limits: { maxRequests: 1000, maxPageBytes: 1 << 20, maxMediaBytes: 1 << 24, maxDiskBytes: 1 << 30 },
  policy: { allowHosts: [] },
  httpsPorts: [],
  options: { idleMs: 5000 },
  seam: { connect: Object.fromEntries(EMULATED_HOSTS.map((h) => [h, { address: '127.0.0.1', port }])), ca },
});
const pin = await session.access({ signal: new AbortController().signal, deadline: Date.now() + 60_000 }).pin();
await session.close();
process.stdout.write(JSON.stringify({ commit: pin.commit, method: session.report.method, downloaded: session.report.downloaded }));
