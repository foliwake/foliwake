// Core in a process of its own, over the same project and state folders: one media procedure (media-child.mjs), or a
// storage reset (reset-child.mjs).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** `media.<name>(input)` in another process. */
export const mediaProcess = (file, name, input) => started('media-child.mjs', [file, name, JSON.stringify(input)]);

/** A reset of the site's storage in another process. */
export const resetProcess = (file, site) => started('reset-child.mjs', [file, site]);

/** Starts a process: `answer` is the JSON it prints (null when killed), `kill()` ends it. */
function started(script, args) {
  const child = spawn(process.execPath, [path.join(HERE, script), ...args], { timeout: 90_000 });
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
