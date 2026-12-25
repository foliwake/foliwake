// Core's media procedures in a process of their own (media-child.mjs), over the same project and state folders.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'media-child.mjs');

/** Starts `media.<name>(input)` in another process: `answer` is what it prints (null when killed), `kill()` ends it. */
export function mediaProcess(file, name, input) {
  const child = spawn(process.execPath, [CHILD, file, name, JSON.stringify(input)], { timeout: 90_000 });
  let out = '';
  let problems = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (problems += chunk));
  const answer = new Promise((resolve, reject) => {
    child.on('close', (code) => {
      if (out !== '') resolve(JSON.parse(out));
      else if (child.killed) resolve(null);
      else reject(new Error(`the process ended with ${code}: ${problems}`));
    });
  });
  const kill = () => {
    child.kill('SIGKILL');
    return answer;
  };
  return { answer, kill };
}
