// How `foliwake docker` runs the docker CLI: execFile without a shell (arguments are never parsed
// by one), output captured for `--format json`; or with the terminal attached for `logs -f`,
// `exec` and pulls. Tests give their own runner (test/docker/fake-docker.js).
import { execFile, spawn } from 'node:child_process';

export interface DockerResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DockerCall {
  /** The process environment of the call (default: the command's own). */
  env?: NodeJS.ProcessEnv;
}

export interface DockerRunner {
  /** `docker <args>`, output captured. Never throws for a non-zero exit: the code says it. */
  run(args: readonly string[], call?: DockerCall): Promise<DockerResult>;
  /** `docker <args>` with this terminal's input and output; the exit code. */
  attached(args: readonly string[], call?: DockerCall): Promise<number>;
}

/** Docker itself could not be started (not installed, not on PATH). */
export class DockerMissing extends Error {}

const MAX_OUTPUT = 64 * 1024 * 1024;

export const execDocker: DockerRunner = {
  run(args, call = {}) {
    return new Promise((resolve, reject) => {
      execFile('docker', [...args], { env: call.env ?? process.env, maxBuffer: MAX_OUTPUT, encoding: 'utf8' }, (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { code?: unknown }) | null;
        if (failure && failure.code === 'ENOENT') return reject(new DockerMissing(
          'The `docker` command was not found. Install Docker (https://docs.docker.com/get-docker/) and try ' +
          'again.',
        ));
        const code = failure ? (typeof failure.code === 'number' ? failure.code : 1) : 0;
        resolve({ code, stdout, stderr });
      });
    });
  },
  attached(args, call = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn('docker', [...args], { env: call.env ?? process.env, stdio: 'inherit' });
      child.on('error', (error: NodeJS.ErrnoException) => reject(error.code === 'ENOENT' ? new DockerMissing('The `docker` command was not found.') : error));
      child.on('exit', (code, signal) => resolve(code ?? (signal ? 130 : 1)));
    });
  },
};

/** The JSON lines of `--format json` (one object per line; some commands print an array). */
export function jsonLines<T>(text: string): T[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  if (trimmed.startsWith('[')) return JSON.parse(trimmed) as T[];
  return trimmed.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as T);
}

/** A docker call that failed: its first lines of stderr, for a message. */
export function failureText(result: DockerResult): string {
  const text = result.stderr.trim() || result.stdout.trim();
  return text.split('\n').slice(-6).join('\n') || `exit code ${result.code}`;
}

// C0 and C1 controls, DEL, and the line and bidirectional controls that could reorder what is shown.
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * Text Docker reports (labels, environment values) as it may be printed in a terminal: anyone who can
 * reach the engine can set it, so a control character is shown as its \u escape, never sent as is.
 */
export function printable(text: string): string {
  return text.replace(UNPRINTABLE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
