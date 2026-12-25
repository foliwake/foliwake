// The server a local project asks about the media catalog items its pages name (docs/contracts/media-catalog.md §6.2):
// the one its folder is linked to (`.foliwake/connection.json`), with the sign-in this computer keeps for it. A folder
// that is not linked asks nobody: the server this computer happens to be signed in to is never consulted.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { AssetFacts, AssetLink, AssetServer, NamedItem } from '../catalog/index.js';
import { ServerRefused, forgetSite } from '../catalog/index.js';
import type { ResolvedNames } from '../core/media/schemas.js';
import type { Site } from '../sites/config.js';

interface Connection {
  origin: string;
  site: string;
}

const UNLINKED: AssetLink = {
  kind: 'unasked',
  why: 'Pictures named `asset:…` cannot be looked up: this folder is not linked to a site.',
  fix: 'Link it: `foliwake connect`.',
};

const signedOut = (origin: string): AssetLink => ({
  kind: 'unasked',
  why: `Pictures named \`asset:…\` cannot be looked up: this computer is not signed in to ${origin}.`,
  fix: `Sign in: \`foliwake login ${origin}\`.`,
});

/** The link of a project folder; null without one, or for a file that is none. */
async function connectionOf(folder: string): Promise<Connection | null> {
  const { serverOrigin } = await import('@foliwake/cli');
  try {
    const file = path.join(folder, '.foliwake', 'connection.json');
    const { server, site } = JSON.parse(await readFile(file, 'utf8')) as { server?: unknown; site?: unknown };
    if (typeof server !== 'string' || typeof site !== 'string') return null;
    return { origin: serverOrigin(server), site };
  } catch {
    return null;
  }
}

/** How long a request for names may take, which a page load waits for, and one for a whole picture. */
const NAMES_MS = 5_000;
const PICTURE_MS = 60_000;

const within =
  (ms: number): typeof fetch =>
  (input, init) =>
    fetch(input, { ...init, signal: AbortSignal.timeout(ms) });

type Resolved = ResolvedNames['names'][number];

function namedItem({ name, item, near }: Resolved): NamedItem {
  if (item === null) return { name, item, near };
  const { id, path: at, kind, alt, current, size } = item;
  const { n, sha256, ext, bytes } = current;
  // An original is of the private class; what a page is built from is told by the server that builds it.
  const version = { sha256, ext, kind, bytes, class: 'private' as const };
  const facts: AssetFacts = { id, path: at, n, version, alt };
  return { name, item: { ...facts, size }, near };
}

interface MediaCaller {
  media: { resolve(input: { site: string; names: readonly string[] }): Promise<ResolvedNames> };
}

/** The most names one request may hold (core `media.resolve`), and the most characters of them in its address. */
const NAMES_AT_ONCE = 200;
const ADDRESS_CHARS = 6_000;

/** The names in requests that a server reads: a query is sent in the address, whose length servers limit. */
export function requestsOf(names: readonly string[]): string[][] {
  const requests: string[][] = [];
  let left = 0;
  for (const name of names) {
    const chars = encodeURIComponent(JSON.stringify(name)).length + 3; // and its comma
    if (requests.length === 0 || chars > left || requests.at(-1)!.length === NAMES_AT_ONCE) {
      requests.push([]);
      left = ADDRESS_CHARS;
    }
    requests.at(-1)!.push(name);
    left -= chars;
  }
  return requests;
}

/** The categories of a core error that are a "no" to this person; any other failure is no answer. */
const REFUSALS: ReadonlySet<unknown> = new Set(['unauthorized', 'forbidden', 'not_found', 'refused']);

/** A failure of a call as what it says: a "no" of the server, or no answer. */
function answerOf(error: unknown): unknown {
  const core = (error as { coreError?: { category?: string; message: string } } | null)?.coreError;
  return core !== undefined && REFUSALS.has(core.category) ? new ServerRefused(core.message, 'site') : error;
}

/** The same of an answer without the picture. */
function pictureFailure(status: number): Error {
  if (status === 404) return new ServerRefused('it has no such picture', 'picture');
  if (status === 401 || status === 403) return new ServerRefused('it does not let you see its pictures', 'site');
  return new Error(`it answered ${status} for the picture`);
}

async function linkedServer({ origin, site }: Connection, token: string): Promise<AssetServer> {
  const { createRemoteCaller } = await import('@foliwake/cli');
  // The procedure is newer than the contract the package was made with.
  const manifest = { 'media.resolve': 'query' } as never;
  const caller = createRemoteCaller({ origin, token, manifest, fetch: within(NAMES_MS) }) as unknown as MediaCaller;
  return {
    title: origin,
    memory: { origin, site },
    async resolve(names) {
      const answers: ResolvedNames[] = [];
      try {
        for (const some of requestsOf(names)) answers.push(await caller.media.resolve({ site, names: some }));
      } catch (error) {
        throw answerOf(error);
      }
      const { maxBytes } = answers.at(-1)!;
      return { names: answers.flatMap((answer) => answer.names.map(namedItem)), maxBytes };
    },
    async original({ id, n }) {
      const url = `${origin}/api/sites/${encodeURIComponent(site)}/media/items/${id}/versions/${n}`;
      const response = await within(PICTURE_MS)(url, {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
      });
      if (!response.ok) throw pictureFailure(response.status);
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

/** Who answers about the items the pages of `site` name, for a local project. */
export async function projectAssetLink(site: Pick<Site, 'codeRoot'>, env = process.env): Promise<AssetLink> {
  const connection = await connectionOf(site.codeRoot);
  if (connection === null) return UNLINKED;
  const { tokenFor } = await import('@foliwake/cli');
  const token = tokenFor(connection.origin, env);
  if (token === null) {
    await forgetSite(connection); // whoever signed out may no longer see what was kept
    return signedOut(connection.origin);
  }
  return { kind: 'server', server: await linkedServer(connection, token) };
}
