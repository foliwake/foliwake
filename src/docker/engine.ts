// Before a command touches anything: the Docker engine answers, and Compose is at least 2.24.
// What the commands need from Compose: `up --wait` (Compose 2.1.1, release notes) and
// `--wait-timeout`, `config --format json` (read after every write, env-verify.ts), and `env_file`
// with the .env read as current Compose reads it (last definition wins; single-quoted values
// literal). The Jaeger configurations travel in environment variables (`--config=env:…`), so
// inline `configs: content:` is not needed any more. 2.24 (January 2024) is kept as the floor: it
// is the oldest Compose these commands were designed against, and the release notes do not say
// when `--wait-timeout` and `config --format json` arrived, so an older floor is not proven.
// Whatever the version, env-verify.ts checks Compose's own reading after each write.
import type { DockerContext } from './context.js';
import { DockerUsageError } from './context.js';

export const MIN_COMPOSE = [2, 24] as const;

/** Major and minor of a `docker compose version --format json` answer ("v2.29.1", "2.24.0-desktop.1"), or null. */
export function composeVersion(stdout: string): [number, number] | null {
  let version: unknown;
  try {
    version = (JSON.parse(stdout) as { version?: unknown }).version;
  } catch {
    return null;
  }
  const match = typeof version === 'string' ? /^v?(\d+)\.(\d+)/.exec(version) : null;
  return match ? [Number(match[1]), Number(match[2])] : null;
}

const atLeast = ([major, minor]: [number, number]): boolean => major > MIN_COMPOSE[0] || (major === MIN_COMPOSE[0] && minor >= MIN_COMPOSE[1]);

/** Refuses (exit 2, nothing changed) when the engine does not answer or Compose is too old. */
export async function checkEngine(ctx: DockerContext): Promise<void> {
  const info = await ctx.docker.run(['version', '--format', 'json']);
  let server: unknown = null;
  try {
    server = (JSON.parse(info.stdout) as { Server?: unknown }).Server ?? null;
  } catch {
    server = null;
  }
  if (!server) {
    throw new DockerUsageError(
      'The Docker engine does not answer. Start Docker (Docker Desktop, OrbStack, colima or the docker ' +
      'service) and check `docker info`; a remote engine is used through `docker context use` or DOCKER_HOST.',
    );
  }
  const compose = await ctx.docker.run(['compose', 'version', '--format', 'json']);
  const version = compose.code === 0 ? composeVersion(compose.stdout) : null;
  const need = `${MIN_COMPOSE[0]}.${MIN_COMPOSE[1]}`;
  if (!version) {
    throw new DockerUsageError(
      `Docker Compose v2 (\`docker compose\`, at least ${need}) is needed and was not found. Install it: ` +
      `https://docs.docker.com/compose/install/`,
    );
  }
  if (!atLeast(version)) {
    throw new DockerUsageError(
      `Docker Compose ${version.join('.')} is too old: at least ${need} is needed (\`up --wait\`, ` +
      `\`config --format json\`). Update Docker or the Compose plugin: https://docs.docker.com/compose/install/`,
    );
  }
}
