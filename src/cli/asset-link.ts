// The server a local project asks about the media catalog items its pages name (docs/contracts/media-catalog.md §6.2):
// the one its folder is linked to (`.foliwake/connection.json`), with the sign-in this computer keeps for it. A folder
// that is not linked asks nobody: the server this computer happens to be signed in to is never consulted.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { piecesOf } from '@foliwake/versioned-repository/store';

import type { AssetFacts, AssetLink, AssetServer, ItemVersionRef, NamedItem, Reading } from '../catalog/index.js';
import { OriginalUnavailable, VersionsUnknown, classOfKind } from '../catalog/index.js';
import type { CoreError } from '../core/errors.js';
import type { ResolvedNames } from '../core/media/schemas.js';
import { UNKNOWN_KEY } from '../core/unknown-key.js';
import type { Site } from '../sites/config.js';

interface Connection {
  origin: string;
  site: string;
}

const UNLINKED: AssetLink = {
  kind: 'unasked',
  why: 'Pictures and files named `asset:…` cannot be looked up: this folder is not linked to a site.',
  fix: 'Link it: `foliwake connect`.',
};

const signedOut = ({ origin, site }: Connection): AssetLink => ({
  kind: 'unasked',
  of: { site, origin },
  why: `Pictures and files named \`asset:…\` cannot be looked up: this computer is not signed in to ${origin}.`,
  fix: `Sign in: \`foliwake login ${origin}\`.`,
});

/** The link of a project folder; null without one, or for a file that is none. */
export async function connectionOf(folder: string): Promise<Connection | null> {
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
  const { id, path: at, kind, alt, state, current, size, versions, versionsComplete } = item;
  const { n, sha256, ext, bytes, original } = current;
  // The class follows from the kind; a kind of a newer server is shown by no page of this engine.
  const file = { sha256, ext, kind, bytes, class: classOfKind(kind) ?? 'private' };
  const version = { ...file, ...(original ? { original } : {}) };
  const facts: AssetFacts = { id, path: at, n, version, alt, isTrashed: state === 'trashed' };
  return { name, item: { ...facts, size, versions, versionsComplete }, near };
}

interface NamesInput {
  site: string;
  names: readonly string[];
  versions?: true;
}

interface MediaCaller {
  media: { resolve(input: NamesInput): Promise<ResolvedNames> };
}

/**
 * Whether a server refused the question because it holds a word it does not know (core/errors.ts). It says so of the
 * whole question, and `versions` is the one word that older servers lack. A refusal without details may be that too.
 */
function isUnknownWord(error: unknown): boolean {
  const refused = (error as { coreError?: CoreError } | null)?.coreError;
  if (refused?.code !== 'INVALID_INPUT') return false;
  return refused.fields?.some(({ path: at, message }) => at === '' && message === UNKNOWN_KEY) ?? true;
}

/** Asks with the versions of the items. */
async function askWithVersions({ media }: MediaCaller, input: NamesInput): Promise<ResolvedNames> {
  try {
    return await media.resolve({ ...input, versions: true });
  } catch (error) {
    throw isUnknownWord(error) ? new VersionsUnknown() : error;
  }
}

/** The most names one request may hold (core `media.resolve`), and the most characters of them in its address. */
const NAMES_AT_ONCE = 200;
const ADDRESS_CHARS = 6_000;

/** The first names that fit one request: a query is sent in the address, whose length servers limit. */
export function firstRequest(names: readonly string[]): readonly string[] {
  let left = ADDRESS_CHARS;
  const end = names.findIndex((name, at) => {
    left -= encodeURIComponent(JSON.stringify(name)).length + 3; // and its comma
    return at === NAMES_AT_ONCE || (at > 0 && left < 0);
  });
  return end === -1 ? names : names.slice(0, end);
}

/** The answers that are about the file of one version; any other failure is about the site or the connection. */
const LOST: Readonly<Record<string, OriginalUnavailable['why']>> = {
  MEDIA_ORIGINAL_MISSING: 'missing',
  MEDIA_ORIGINAL_UNREAD: 'unread',
  FILE_NOT_STREAMED: 'unstreamed',
  DOWNLOADS_BUSY: 'busy',
};

/** An answer without the file as what it says. */
async function fileFailure(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
  const code = body?.error?.code;
  const why = typeof code === 'string' && Object.hasOwn(LOST, code) ? LOST[code] : undefined;
  return why === undefined ? new Error(`it answered ${response.status} for a file`) : new OriginalUnavailable(why);
}

/**
 * The body of an answer that began well. One that ends early is about this picture alone: a server that finds a file
 * damaged at its end cuts its answer off, since the answer has begun then. That a server is gone shows at the next one.
 */
async function wholeBody(response: Response): Promise<Buffer> {
  try {
    return Buffer.from(await response.arrayBuffer());
  } catch {
    throw new OriginalUnavailable('cut');
  }
}

/** The same for a body that is read as it comes; `reading` ends it with its own reason. */
async function* bodyPieces(response: Response, { signal, moved }: Reading): AsyncGenerator<Uint8Array> {
  if (response.body === null) return;
  try {
    for await (const piece of piecesOf(response.body, signal)) {
      moved();
      yield piece;
    }
  } catch {
    signal.throwIfAborted();
    throw new OriginalUnavailable('cut');
  }
}

async function linkedServer({ origin, site }: Connection, token: string): Promise<AssetServer> {
  const { createRemoteCaller } = await import('@foliwake/cli');
  // The procedure is newer than the contract the package was made with.
  const manifest = { 'media.resolve': 'query' } as never;
  const caller = createRemoteCaller({ origin, token, manifest, fetch: within(NAMES_MS) }) as unknown as MediaCaller;
  async function askFile({ id, n }: ItemVersionRef, signal: AbortSignal): Promise<Response> {
    const url = `${origin}/api/sites/${encodeURIComponent(site)}/media/items/${id}/versions/${n}`;
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal });
    if (!response.ok) throw await fileFailure(response);
    return response;
  }
  return {
    title: origin,
    of: { site, origin },
    signIn: JSON.stringify([origin, site, token]),
    firstRequest,
    async resolve(names, { versions }) {
      const input = { site, names };
      const answer = await (versions ? askWithVersions(caller, input) : caller.media.resolve(input));
      return { names: answer.names.map(namedItem), maxBytes: answer.maxBytes };
    },
    original: async (version) => wholeBody(await askFile(version, AbortSignal.timeout(PICTURE_MS))),
    pieces: async (version, reading) => bodyPieces(await askFile(version, reading.signal), reading),
    held: async () => 0,
  };
}

/** Who answers now about the items the pages of `site` name, for a local project. */
export async function projectAssetLink(site: Pick<Site, 'codeRoot'>, env = process.env): Promise<AssetLink> {
  const connection = await connectionOf(site.codeRoot);
  if (connection === null) return UNLINKED;
  const { tokenFor } = await import('@foliwake/cli');
  const token = tokenFor(connection.origin, env);
  if (token === null) return signedOut(connection);
  return { kind: 'server', server: await linkedServer(connection, token) };
}
