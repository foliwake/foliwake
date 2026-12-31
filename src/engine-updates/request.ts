// The one request of the check for a newer engine: a GET without a word about this installation. GitHub sees the
// address it comes from, as it does when an image is pulled. Every limit is here: hosts, redirects, time and size.
import type { IncomingMessage } from 'node:http';
import https from 'node:https';

import { RELEASES } from './feed.js';

export const FEED_URL = `${RELEASES}/latest/download/releases.json`;
export const MAX_FEED_BYTES = 64 * 1024;
const TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;

const SITE = 'github.com';
/** Where GitHub sends a download of a release file; the last name is the older one. */
const HOSTS = [SITE, 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'];
const REDIRECTS = [301, 302, 303, 307, 308];
/** All that is sent, apart from Host. An encoded answer could be larger than it looks, so none is asked for. */
const HEADERS = { 'User-Agent': 'foliwake', 'Accept-Encoding': 'identity', Connection: 'close' };

/** Why there is no answer, in words for the log: never an address or anything of the answer. */
export class FeedFailure extends Error {}

export interface FeedRequest {
  /** Ends the request at once. */
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Tests: connections to a server of their own. */
  agent?: https.Agent;
}

function get(url: URL, signal: AbortSignal, agent?: https.Agent): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: HEADERS, signal, ...(agent ? { agent } : {}) }, resolve).on('error', reject);
  });
}

/** The next address of a redirect, when it may be followed. */
function targetOf(response: IncomingMessage, from: URL): URL {
  const { location } = response.headers;
  const target = location ? URL.parse(location, from.href) : null;
  const isAllowed =
    target?.protocol === 'https:' &&
    HOSTS.includes(target.hostname) &&
    target.port === '' &&
    target.username === '' &&
    target.password === '';
  if (!target || !isAllowed) throw new FeedFailure('a redirect led to an address that is not allowed');
  return target;
}

async function follow(signal: AbortSignal, agent?: https.Agent): Promise<{ response: IncomingMessage; url: URL }> {
  let url = new URL(FEED_URL);
  for (let redirects = 0; ; redirects++) {
    const response = await get(url, signal, agent);
    if (!REDIRECTS.includes(response.statusCode ?? 0)) return { response, url };
    response.destroy();
    if (redirects === MAX_REDIRECTS) throw new FeedFailure('too many redirects');
    url = targetOf(response, url);
  }
}

async function textOf(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_FEED_BYTES) throw new FeedFailure('the answer is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The answer's text; null when no release has the file yet. */
async function read(signal: AbortSignal, agent?: https.Agent): Promise<string | null> {
  const { response, url } = await follow(signal, agent);
  try {
    if (response.statusCode === 404 && url.hostname === SITE) return null;
    if (response.statusCode !== 200) throw new FeedFailure(`the answer had status ${response.statusCode}`);
    const encoding = response.headers['content-encoding'] ?? 'identity';
    if (encoding !== 'identity') throw new FeedFailure('the answer is encoded');
    return await textOf(response);
  } finally {
    response.destroy();
  }
}

/** Asks for the list of releases: its text, or null when there is none yet. Any failure is a FeedFailure. */
export async function requestFeed({ signal, timeoutMs = TIMEOUT_MS, agent }: FeedRequest = {}): Promise<string | null> {
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    return await read(signal ? AbortSignal.any([signal, deadline]) : deadline, agent);
  } catch (error) {
    if (error instanceof FeedFailure) throw error;
    if (deadline.aborted) throw new FeedFailure('no complete answer in time');
    throw new FeedFailure('no connection');
  }
}
