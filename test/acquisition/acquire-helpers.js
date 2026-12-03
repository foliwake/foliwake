// Shared setup of the engine-level acquisition tests: an emulator with
// repositories, and AcquisitionSessions wired like the coordinator wires
// them (shared job budget, SecretSet, ledger, test seam).
import { createHash } from 'node:crypto';

import { AcquisitionSession } from '../../dist/sources/acquisition/acquire.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { checkRepositoryRequest } from '../../dist/sources/acquisition/request.js';
import { SecretSet } from '../../dist/sources/secrets.js';
import { blobOid } from '../../dist/sources/acquisition/githash.js';

export const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

/** A session like the coordinator's. Returns { session, access, budget, secrets, logs }. */
export function session(emulator, { stateDir, sourceId = 'git', request, token = null, credential = 'token', ledger = new HostLedger({ dir: null }), limits = {}, options = {}, deadlineMs = 60_000, signal = new AbortController().signal, maxDownloadBytes } = {}) {
  const credentials = token ? { [credential]: token } : {};
  const checked = checkRepositoryRequest(request, { credentialNames: [credential], credentials, httpsPorts: [] });
  const secrets = new SecretSet(Object.values(credentials));
  const budget = { requests: 0, downloaded: 0, ...(maxDownloadBytes !== undefined ? { maxDownloadBytes } : {}) };
  const logs = [];
  const s = new AcquisitionSession({
    stateDir,
    sourceId,
    request: checked,
    token,
    secrets,
    ledger,
    budget,
    limits: { maxRequests: 10_000, maxPageBytes: 1024 * 1024, maxMediaBytes: 20 * 1024 * 1024, maxDiskBytes: 1024 ** 3, ...limits },
    policy: { allowHosts: [] },
    httpsPorts: [],
    options: { idleMs: 5000, ...options },
    seam: emulator.seam,
    log: (level, message) => logs.push(`${level}: ${secrets.redactText(message)}`),
  });
  const op = { signal, deadline: Date.now() + deadlineMs };
  return { session: s, access: s.access(op), budget, secrets, logs, ledger };
}

export const gh = (project, extra = {}) => ({ kind: 'git', repository: `https://github.com/${project}`, ref: { kind: 'branch', name: 'main' }, subfolder: 'docs', ...extra });
export const gl = (project, extra = {}) => ({ kind: 'git', repository: `https://gitlab.com/${project}`, ref: { kind: 'branch', name: 'main' }, subfolder: 'docs', ...extra });

/** The expected entries: `git ls-tree -r -t` of the folder (path, type, mode, oid). */
export async function expectedEntries(repos, project, commit, folder) {
  return (await repos.lsTree(project, commit, folder)).map((r) => ({ path: r.path, type: r.type, mode: r.mode, oid: r.oid }));
}

/** Checks that every readable entry reads back exactly as its blob id says. */
export async function readAllReadable(access) {
  const out = {};
  for (const e of await access.entries()) {
    if (!e.readable) continue;
    const bytes = Buffer.from(await access.read(e.path, 1 << 30));
    if (blobOid(bytes) !== e.oid) throw new Error(`read ${e.path}: wrong bytes`);
    out[e.path] = createHash('sha256').update(bytes).digest('hex');
  }
  return out;
}

/** Requests to each host since `from` (emulator hits). */
export function hostsSince(emulator, from) {
  const out = {};
  for (const h of emulator.stats.hits.slice(from)) out[h.host] = (out[h.host] ?? 0) + 1;
  return out;
}
