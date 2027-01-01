#!/usr/bin/env node
// One page, two versions, in the standard Foliwake image with a local volume (README.md):
//
//   node examples/reader-access/demo.mjs up             starts the site and publishes its pages
//   node examples/reader-access/demo.mjs role member    gives a link that signs your browser in as a member
//   node examples/reader-access/demo.mjs role reader    … as a reader without a membership
//   node examples/reader-access/demo.mjs role guest     ends every session
//   node examples/reader-access/demo.mjs check          goes through the acceptance list in a container of its own
//   node examples/reader-access/demo.mjs down           removes the container and its volume
import { randomBytes } from 'node:crypto';
import http from 'node:http';

import { buildImage, demoContainer } from './container.mjs';
import { COOKIE } from './readers/shared.mjs';
import { publishFirst } from './site-steps.mjs';

const PAGE = '/camera-quiz';
const PORT = Number(process.env.FOLIWAKE_DEMO_PORT ?? 18580);
const DEMO = demoContainer({ name: 'reader-access-demo', port: PORT });
const LINK_MS = 120_000;

async function up(container) {
  if (container.exists()) throw new Error('The demonstration is already there. Remove it first: demo.mjs down');
  buildImage(container.name);
  container.fillVolume();
  container.start();
  await container.waitReady();
  publishFirst(container);
}

/**
 * A link for one browser, answered once by this command: it puts the session's random ID into a cookie that no script
 * can read, and leads to the page. Cookies belong to a host name, whatever the port.
 */
function signInLink(session) {
  const secret = `/${randomBytes(16).toString('hex')}`;
  const { hostname } = new URL(DEMO.origin);
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      if (request.url !== secret) return response.writeHead(404).end();
      const cookie = `${COOKIE}=${session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600`;
      response.writeHead(302, { Location: `${DEMO.origin}${PAGE}`, 'Set-Cookie': cookie, 'Cache-Control': 'no-store' });
      response.end();
      close();
    });
    const unused = setTimeout(close, LINK_MS);
    function close() {
      clearTimeout(unused);
      server.close(resolve);
      server.closeAllConnections();
    }
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      console.log(`Open this link once, within two minutes:\n  http://${hostname}:${server.address().port}${secret}`);
    });
  });
}

async function role(name) {
  if (!['guest', 'reader', 'member'].includes(name)) throw new Error('Which role? guest, reader or member');
  if (name === 'guest') {
    DEMO.askProvider({ command: 'close' });
    console.log('Every session has ended. Load the page again.');
    return;
  }
  const { id } = DEMO.askProvider({ command: 'open', role: name });
  await signInLink(id);
}

async function check() {
  // Only this command needs the packages of the repository (a browser driver).
  const { runChecks } = await import('./checks.mjs');
  const container = demoContainer({ name: 'reader-access-demo-check', port: PORT + 1 });
  container.remove();
  try {
    await up(container);
    await runChecks(container, PAGE);
    console.log(`All checks passed. The engine was built from ${container.revision()}.`);
  } finally {
    container.remove();
  }
}

const COMMANDS = {
  async up() {
    await up(DEMO);
    console.log(`The engine:    built from ${DEMO.revision()}
The page:      ${DEMO.origin}${PAGE}
As a member:   node examples/reader-access/demo.mjs role member
As an author:  ${DEMO.previewOrigin}${PAGE}
               user: preview, password: ${DEMO.previewPassword}
               what a guest gets: add ?version=public`);
  },
  role,
  check,
  down: () => DEMO.remove(),
};

const [command, argument] = process.argv.slice(2);
if (!Object.hasOwn(COMMANDS, command ?? '')) {
  console.error('usage: demo.mjs up | role <guest|reader|member> | check | down');
  process.exit(2);
}
await COMMANDS[command](argument);
