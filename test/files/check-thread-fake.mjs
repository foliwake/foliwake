// A check thread for the pool's tests (src/files/check-pool): what it does with a file is in the file's label.
//   pass        reads the first 8 bytes, then passes        hang   never answers, in one synchronous loop
//   wait:<ms>   passes after a while                        exit   its thread ends        throw   an uncaught error
import { parentPort } from 'node:worker_threads';

const pass = () => parentPort.postMessage({ type: 'verdict', checked: { ok: true } });

function hang() {
  for (;;);
}

const BEHAVIOURS = {
  pass: () => parentPort.postMessage({ type: 'read', offset: 0, length: 8 }),
  wait: (ms) => setTimeout(pass, Number(ms)),
  hang,
  exit: () => process.exit(3),
  throw: () =>
    setImmediate(() => {
      throw new Error('a bug in the check');
    }),
};

parentPort.on('message', (message) => {
  if (message.type === 'bytes') return pass();
  const [name, value] = (message.label.match(/(pass|wait|hang|exit|throw)(?::(\d+))?/) ?? ['', 'pass']).slice(1);
  BEHAVIOURS[name](value);
});
