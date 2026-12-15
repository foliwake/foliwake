// Docker and Docker Compose for the bench, every call with a hard timeout.
import { execFile } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 120_000;

/** Runs `docker <args>`: its stdout; a failure (or the timeout) rejects with stderr in the message. */
export function docker(args, { timeoutMs = DEFAULT_TIMEOUT_MS, env } = {}) {
  return new Promise((resolve, reject) => {
    const options = { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: env ?? process.env };
    execFile('docker', args, options, (error, stdout, stderr) => {
      if (error) reject(new Error(`docker ${args.slice(0, 4).join(' ')}… failed: ${stderr || error.message}`));
      else resolve(stdout);
    });
  });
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

/** One label of a container or a volume, or null. */
export async function labelOf(kind, name, label) {
  const command = kind === 'volume' ? ['volume', 'inspect'] : ['container', 'inspect'];
  const labels = kind === 'volume' ? '.Labels' : '.Config.Labels';
  const text = await docker([...command, name, '--format', `{{index ${labels} "${label}"}}`]);
  const value = text.trim();
  return value === '' || value === '<no value>' ? null : value;
}
