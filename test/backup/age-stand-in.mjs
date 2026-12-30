// Stands in for the program `age` where it is not installed, with the same command line and the same promises: a new
// key for each file, only a named recipient can read it, and a file that was cut off or changed is refused. NO
// encryption to be trusted: tests only. `<folder>/mode` makes it fail in a chosen way; `<folder>/calls` notes its
// arguments and variables.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, createReadStream, existsSync, openSync, readFileSync, writeSync } from 'node:fs';

const [folder, ...args] = process.argv.slice(2);
const HEADER = 'age-encryption.org/v1\n';
const mode = existsSync(`${folder}/mode`) ? readFileSync(`${folder}/mode`, 'utf8') : '';
appendFileSync(`${folder}/calls`, `${JSON.stringify({ args, env: process.env })}\n`);

const all = (name) => args.flatMap((arg, i) => (arg === name ? [args[i + 1]] : []));
const keyOf = (seed) => createHash('sha256').update(seed).digest();
const cut = (error) => {
  process.stderr.write(`age: error: ${error}\n`);
  process.exit(1);
};
const [output] = all('--output');
const target = output === undefined ? 1 : openSync(output, 'w');
const write = (bytes) => {
  for (let at = 0; at < bytes.length;) {
    try {
      at += writeSync(target, bytes, at);
    } catch (error) {
      if (error.code !== 'EAGAIN') throw error;
    }
  }
};

async function encrypt() {
  if (mode === 'plain') return void (await copy());
  if (mode === 'short') return write(Buffer.from(HEADER));
  if (mode === 'hang') return void setInterval(() => {}, 1000);
  const seed = randomBytes(16).toString('hex');
  write(Buffer.from(`${HEADER}${JSON.stringify({ seed, for: all('--recipient') })}\n`));
  const cipher = createCipheriv('aes-256-gcm', keyOf(seed), Buffer.alloc(12));
  let seen = 0;
  for await (const chunk of process.stdin) {
    write(cipher.update(chunk));
    seen += chunk.length;
    if (mode.startsWith('die') && seen >= Number(mode.slice(4))) cut('something broke');
  }
  cipher.final();
  write(cipher.getAuthTag());
  if (mode === 'linger') {
    closeSync(1);
    setInterval(() => {}, 1000);
  }
}

async function copy() {
  for await (const chunk of process.stdin) write(chunk);
}

async function decrypt() {
  const identity = readFileSync(all('--identity')[0], 'utf8').trim();
  if (!identity.startsWith('AGE-SECRET-KEY-')) cut(`malformed secret key: ${identity}`);
  const chunks = [];
  // The last argument may name a file, as for the real program.
  const input = args.length > 3 ? createReadStream(args.at(-1)) : process.stdin;
  for await (const chunk of input) chunks.push(chunk);
  const file = Buffer.concat(chunks);
  const end = file.indexOf('\n', HEADER.length);
  if (file.subarray(0, HEADER.length).toString() !== HEADER || end === -1) cut('failed to read header');
  const about = JSON.parse(file.subarray(HEADER.length, end).toString());
  if (!about.for.includes(identity.slice('AGE-SECRET-KEY-'.length))) cut('no identity matched any of the recipients');
  const decipher = createDecipheriv('aes-256-gcm', keyOf(about.seed), Buffer.alloc(12));
  decipher.setAuthTag(file.subarray(-16));
  write(decipher.update(file.subarray(end + 1, -16)));
  try {
    decipher.final();
  } catch {
    cut('failed to decrypt and authenticate payload chunk');
  }
}

if (args[0] === '--version') process.stdout.write('stand-in\n');
else if (args[0] === '--encrypt') await encrypt();
else if (args[0] === '--decrypt') await decrypt();
else cut('unknown arguments');
