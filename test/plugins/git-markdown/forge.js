// The forge emulator (test/acquisition/emulator.js, TEST-ONLY: real git
// http-backend / ls-tree / cat-file / archive behind fixed provider host
// names) with per-request accounting for the connector tests: every request
// (host, method, path) and the response bytes written, plus fault injection
// through `faults` (a list of functions (req, res, info) → true when they
// answered).
import { Repos, startEmulator } from '../../acquisition/emulator.js';
import { removeDir, tempDir } from './helpers.js';

export async function startForge({ private: priv = {}, ...options } = {}) {
  const root = await tempDir('forge');
  const counted = { requests: [], bytes: 0 };
  const faults = [];
  const emulator = await startEmulator({
    repos: new Repos(root),
    private: priv,
    ...options,
    hook: async (req, res, info) => {
      const entry = { host: info.host, method: info.method, path: info.path, bytes: 0, status: null };
      counted.requests.push(entry);
      const write = res.write.bind(res);
      const end = res.end.bind(res);
      const writeHead = res.writeHead.bind(res);
      const count = (chunk) => {
        if (chunk && typeof chunk !== 'function') {
          const n = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
          entry.bytes += n;
          counted.bytes += n;
        }
      };
      res.writeHead = (status, ...rest) => {
        entry.status = status;
        return writeHead(status, ...rest);
      };
      res.write = (chunk, ...rest) => {
        count(chunk);
        return write(chunk, ...rest);
      };
      res.end = (chunk, ...rest) => {
        count(chunk);
        return end(chunk, ...rest);
      };
      for (const fault of faults) if (await fault(req, res, info)) return true;
      return false;
    },
  });
  return {
    emulator,
    repos: emulator.repos,
    seam: emulator.seam,
    counted,
    faults,
    /** Requests and bytes since a mark. */
    mark: () => ({ requests: counted.requests.length, bytes: counted.bytes }),
    since: (m) => ({ requests: counted.requests.slice(m.requests), bytes: counted.bytes - m.bytes }),
    close: async () => {
      await emulator.close();
      await removeDir(root);
    },
  };
}

/** Requests per host in a list of counted requests. */
export function perHost(requests) {
  const out = {};
  for (const r of requests) out[r.host] = (out[r.host] ?? 0) + 1;
  return out;
}
