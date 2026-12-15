// Docker and Docker Compose for the bench, every call with a hard timeout and a controlled environment: no
// inherited variable reaches Docker or Compose (an inherited FOLIWAKE_BIND, FOLIWAKE_IMAGE, COMPOSE_* or
// DOCKER_* would win over the run's own settings), and every call goes to the local daemon only (a unix
// socket), never to another Docker context.
import { execFile } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 120_000;
/** The variables Docker needs to find itself and its own configuration; nothing else is passed on. */
const PASSED = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR'];

/** The controlled base environment from `source` (process.env by default). */
export function baseEnv(source = process.env) {
  const env = {};
  for (const name of PASSED) if (source[name] !== undefined) env[name] = source[name];
  return env;
}

function exec(args, env, timeoutMs) {
  return new Promise((resolve, reject) => {
    const options = { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env };
    execFile('docker', args, options, (error, stdout, stderr) => {
      if (error) reject(new Error(`docker ${args.slice(0, 4).join(' ')}… failed: ${stderr || error.message}`));
      else resolve(stdout);
    });
  });
}

/** Whether `host` is a local daemon endpoint (a unix socket). */
export const isLocalEndpoint = (host) => typeof host === 'string' && host.startsWith('unix://');

let endpoint = null;

/** The current Docker context's endpoint; refuses one that is not a local unix socket. */
export async function localEndpoint() {
  if (endpoint) return endpoint;
  const text = await exec(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], baseEnv(), 30_000);
  const host = text.trim();
  if (!isLocalEndpoint(host))
    throw new Error(`refusing Docker endpoint ${host}: the bench runs on a local daemon only`);
  endpoint = host;
  return endpoint;
}

/** Runs `docker <args>` against the local daemon: its stdout; a failure (or the timeout) rejects. */
export async function docker(args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const env = { ...baseEnv(), DOCKER_HOST: await localEndpoint() };
  return exec(args, env, timeoutMs);
}

/** The value of `docker version` for the manifest: client and server versions. */
export async function dockerVersions() {
  const text = await docker(['version', '--format', '{{json .}}']);
  const parsed = JSON.parse(text);
  return { client: parsed.Client?.Version ?? null, server: parsed.Server?.Version ?? null };
}

/** The image's ID (its content digest), repo digests and revision label; refuses an image not present. */
export async function imageFacts(image) {
  const text = await docker(['image', 'inspect', image, '--format', '{{json .}}']);
  const facts = JSON.parse(text);
  return {
    ref: image,
    id: facts.Id,
    repoDigests: facts.RepoDigests ?? [],
    revision: facts.Config?.Labels?.['org.opencontainers.image.revision'] ?? null,
    created: facts.Created ?? null,
  };
}

/** The names of the containers (`kind` container) or volumes (`kind` volume) matching `filter`. */
export async function listByFilter(kind, filter) {
  const command = kind === 'volume' ? ['volume', 'ls'] : ['ps', '-a'];
  const format = kind === 'volume' ? '{{.Name}}' : '{{.Names}}';
  const text = await docker([...command, '--filter', filter, '--format', format]);
  return text.split('\n').filter(Boolean);
}

/** `docker inspect` of a container or a volume, or null when it does not exist. */
export async function inspect(kind, name) {
  const command = kind === 'volume' ? ['volume', 'inspect'] : ['container', 'inspect'];
  const text = await docker([...command, name]).catch((error) => {
    if (/no such/i.test(error.message)) return null;
    throw error;
  });
  return text === null ? null : JSON.parse(text)[0];
}
