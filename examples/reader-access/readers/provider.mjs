// The TEST provider of this demonstration. It gives a membership to whoever can run `demo.mjs` on this computer: never
// connect it to a real site. A real provider has the same shape, and asks the system that knows the members.
//
// Foliwake loads this file when it starts (FOLIWAKE_READERS) and asks `read` for every request of a page with closed
// blocks. The browser's cookie holds a random session ID. What the session may read is kept here, in memory, so nothing
// that a browser can send names a role or a right. A restart of the server ends all sessions.
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import net from 'node:net';

import { COOKIE, SOCKET } from './shared.mjs';

/** What each role of the demonstration may read. The names of the rights are the site's (`readers` in site.yaml). */
const RIGHTS = { reader: [], member: ['club.read'], gold: ['club.gold'] };
const GUEST = { kind: 'session', state: 'guest', rights: [], validUntil: null };

const sessions = new Map();
let isBroken = false;
let asked = 0;

function sessionOf(cookies = '') {
  const pairs = cookies.split(';').map((pair) => pair.trim().split('='));
  return sessions.get(pairs.find(([name]) => name === COOKIE)?.[1]);
}

async function read({ headers }) {
  asked += 1;
  if (isBroken) throw new Error('the demonstration asked the provider to fail');
  const session = sessionOf(headers.cookie);
  return session ? { kind: 'session', state: 'signed-in', ...session } : GUEST;
}

/** One provider for each site; null for a site that this file does not know. */
export default function readersOf(siteId) {
  return siteId === 'readers' ? { read } : null;
}

// ---- What `demo.mjs` asks for, through a socket file inside the container. No network address leads here.

const COMMANDS = {
  open({ role, seconds = 3600 }) {
    const id = randomBytes(24).toString('base64url');
    sessions.set(id, { rights: RIGHTS[role], validUntil: Date.now() + seconds * 1000 });
    return { id };
  },
  close({ id }) {
    if (id === undefined) sessions.clear();
    else sessions.delete(id);
    return {};
  },
  break({ broken }) {
    isBroken = broken;
    return {};
  },
  asked: () => ({ asked }),
};

function answer(connection) {
  connection.on('error', () => connection.destroy());
  connection.once('data', (data) => {
    const { command, ...values } = JSON.parse(data.toString('utf8'));
    connection.end(JSON.stringify(COMMANDS[command](values)));
  });
}

rmSync(SOCKET, { force: true });
net.createServer(answer).listen(SOCKET).unref();
