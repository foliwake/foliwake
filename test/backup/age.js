// `age` for the tests: the real program where it is installed, else the stand-in; and the stand-in alone for the tests
// that need it to fail.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STAND_IN = fileURLToPath(new URL('./age-stand-in.mjs', import.meta.url));
const isInstalled = (program) => spawnSync(program, ['--version'], { stdio: 'ignore' }).status === 0;
const ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

/** A public key that has the form of one, the same for the same `n`. */
export const recipientLike = (n) => `age1${ALPHABET[n % 32].repeat(58)}`;

/** `n`: which pair. The private key is written to a file of its own. */
function standInPair(folder, n) {
  const recipient = recipientLike(n);
  const identityFile = path.join(folder, `key-${n}.txt`);
  writeFileSync(identityFile, `AGE-SECRET-KEY-${recipient}\n`, { mode: 0o600 });
  return { recipient, identityFile };
}

function realPair(folder, n) {
  const identityFile = path.join(folder, `key-${n}.txt`);
  const text = execFileSync('age-keygen', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  writeFileSync(identityFile, text, { mode: 0o600 });
  return { recipient: /public key: (age1\w+)/.exec(text)[1], identityFile };
}

/** Puts a stand-in first on the PATH of this process, until `remove()`. */
export function useStandIn(tmp) {
  const folder = mkdtempSync(path.join(tmp, 'age-'));
  const script = `#!/bin/sh\nexec '${process.execPath}' '${STAND_IN}' '${folder}' "$@"\n`;
  writeFileSync(path.join(folder, 'age'), script);
  chmodSync(path.join(folder, 'age'), 0o755);
  const { PATH } = process.env;
  process.env.PATH = `${folder}:${PATH}`;
  const calls = path.join(folder, 'calls');
  return {
    isReal: false,
    pair: (n) => standInPair(folder, n),
    /** `plain`: nothing is encrypted; `die:<bytes>`: it ends with an error after so many;
     * `short`: the first line alone; `hang`: nothing, and it does not end. */
    setMode: (mode) => writeFileSync(path.join(folder, 'mode'), mode),
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8') : ''),
    remove() {
      process.env.PATH = PATH;
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

/** The real program when it is here. */
export function useAge(tmp) {
  if (!isInstalled('age')) return useStandIn(tmp);
  const folder = mkdtempSync(path.join(tmp, 'age-'));
  return { isReal: true, pair: (n) => realPair(folder, n), remove: () => {} };
}
