// Runs the upload server of upload-server.mjs as a process of its own, so that a test can kill it and measure its memory.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('./upload-server.mjs', import.meta.url));

/** Starts the server; resolves with it once it listens. */
export function startServer(settings) {
  const child = fork(server, [], {
    execArgv: ['--expose-gc'],
    env: { ...process.env, FOLIWAKE_UPLOAD_SERVER: JSON.stringify(settings) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  // The IPC channel alone does not keep this process waiting for the answer: a timer does, until a deadline; a server
  // that exits meanwhile fails the question.
  const ask = (message, field) =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(() => settle(new Error(`no answer to ${message} within 60 s`)), 60_000);
      const exited = () => settle(new Error(`the upload server exited before it answered ${message}`));
      const answer = (reply) => reply[field] !== undefined && settle(null, reply[field]);
      function settle(error, value) {
        clearTimeout(deadline);
        child.off('message', answer);
        child.off('exit', exited);
        if (error) reject(error);
        else resolve(value);
      }
      child.on('message', answer);
      child.once('exit', exited);
      child.send(message);
    });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the upload server exited (${code})`)));
    child.on('message', (message) => {
      if (message.ready)
        resolve({
          child,
          base: message.base,
          key: message.key,
          reset: () => ask('reset', 'reset'),
          report: () => ask('report', 'report'),
        });
    });
  });
}

// Ended: by its own exit, or by a signal (a SIGKILL leaves exitCode null).
export const stopped = (child) =>
  new Promise((resolve) =>
    child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve),
  );
