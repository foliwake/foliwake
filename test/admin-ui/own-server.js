// `foliwake server` with a new data folder, as a newcomer starts it: its storage is a folder of its own, so it needs
// no object store. The owner is signed in, in a browser and with the command line.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { CLI } from '../admin/helpers.js';
import { cliLogin, signInWithLink, waitReady } from '../server/one-port-flow.js';

const COMMAND_TIMEOUT_MS = 90_000;
const SERVER_NAMES = ['CONFIG', 'PUBLIC_ORIGIN', 'PREVIEW_TOKEN', 'PREVIEW_SECRET', 'STORAGE_ENDPOINT', 'AUTH_SECRET'];

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function serverEnv(data, port) {
  const env = { ...process.env, NODE_NO_WARNINGS: '1', FOLIWAKE_DATA_DIR: data, FOLIWAKE_PORT: String(port) };
  for (const name of SERVER_NAMES) delete env[`FOLIWAKE_${name}`];
  return { ...env, FOLIWAKE_OWNER_EMAIL: 'owner@example.com' };
}

/** Starts the server; `close()` stops it and removes its data. */
async function startServer() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-first-steps-'));
  const port = await freePort();
  const child = spawn(process.execPath, [CLI, 'server'], { env: serverEnv(path.join(dir, 'data'), port) });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (text) => (output += text));
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const close = async () => {
    child.kill('SIGTERM');
    await exited;
    await rm(dir, { recursive: true, force: true });
  };
  const origin = `http://localhost:${port}`;
  return { target: { origin, port, ownerEmail: 'owner@example.com', logs: async () => output }, close };
}

/**
 * The server with its owner signed in. `cookie`: of the browser session, `name=value`. `run(args, folder)` runs the
 * command line there (the client's own folder without one) and answers what it printed.
 */
export async function ownServer() {
  const { target, close: stop } = await startServer();
  try {
    const cookie = await signInWithLink(target, await waitReady(target));
    const client = await cliLogin(target, cookie);
    const run = async (args, folder = client.home) => {
      const options = { cwd: folder, env: client.env, timeout: COMMAND_TIMEOUT_MS };
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args], options);
      return `${stdout}${stderr}`;
    };
    const close = async () => {
      client.close();
      await stop();
    };
    return { origin: target.origin, cookie, home: client.home, run, close };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** A page of this browser, signed in to the server's dashboard. Its errors are collected in `errors`. */
export async function dashboardPage(browser, server, errors, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const at = server.cookie.indexOf('=');
  const [name, value] = [server.cookie.slice(0, at), server.cookie.slice(at + 1)];
  await context.addCookies([{ name, value, url: server.origin, httpOnly: true, sameSite: 'Lax' }]);
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
  const answer = await page.goto(`${server.origin}/`);
  assert.equal(answer.status(), 200);
  return page;
}
