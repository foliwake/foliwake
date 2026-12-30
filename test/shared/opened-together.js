// Several processes that open the same database at the same moment, one database after the other: what finds a race
// between them. Four processes, and enough databases for a race that is lost only now and then.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ENGINE = fileURLToPath(new URL('../../dist/', import.meta.url));
const PROCESSES = 4;

// A line is `<moment>\t<place>`. All processes wait for the same moment, then open what is there.
const script = (opened) => `
  import { createInterface } from 'node:readline';
  const load = (name) => import(process.argv[1] + name);
  const opened = await (${opened})(load);
  console.log('ready');
  for await (const line of createInterface({ input: process.stdin })) {
    const [moment, place] = line.split('\\t');
    while (Date.now() < Number(moment));
    const answer = await Promise.resolve(place).then(opened).catch((error) => 'failed: ' + error.message);
    console.log(answer.replaceAll('\\n', ' '));
  }`;

/**
 * What the processes said, each once for every place. `opened`: a function that stands alone, as its text runs in the
 * processes: it gets `load` (a module of the engine by its path in dist/) and answers a function from place to text.
 */
export async function openedTogether(opened, places) {
  const args = ['--no-warnings', '--input-type=module', '-e', script(opened), ENGINE];
  const children = Array.from({ length: PROCESSES }, () =>
    spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] }),
  );
  try {
    const lines = children.map((child) => createInterface({ input: child.stdout })[Symbol.asyncIterator]());
    const next = async () => (await Promise.all(lines.map((line) => line.next()))).map(({ value }) => value);
    assert.deepEqual(new Set(await next()), new Set(['ready']));
    const answers = [];
    for (const place of places) {
      const moment = Date.now() + 20;
      for (const child of children) child.stdin.write(`${moment}\t${place}\n`);
      answers.push(...(await next()));
    }
    return answers;
  } finally {
    for (const child of children) child.kill('SIGKILL');
  }
}
