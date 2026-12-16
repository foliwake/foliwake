// Retained code files and media of a history host (origin.ts): served only when the version declares
// them, verified against their recorded digests, never fetched from the current website.

import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import path from 'node:path';

import { NOT_SENT_WHOLE } from '../files/side-view.js';
import { digestBytes, sha256Hex } from '../shared/canonical.js';
import { codeFileHeaders } from '@foliwake/release-formats/code-files';
import { TEXT_NO_STORE } from './headers.js';
import { CONTENT_TYPES, type ReleaseView, type SiteState, mediaMatches } from './origin-types.js';
import { isTooLargeToShow, readObject } from './origin-records.js';

type Send = (
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: OutgoingHttpHeaders,
  body: string | Buffer,
) => void;

/** One retained object of the version, verified and answered with its type and an ETag. */
export function historyAssetStep({ send, log }: { send: Send; log: (text: string) => unknown }) {
  async function asset(
    req: IncomingMessage,
    res: ServerResponse,
    state: SiteState,
    key: string,
    verify: (bytes: Buffer) => boolean,
    headers: Record<string, string>,
  ): Promise<void> {
    const bytes = await readObject(state, key);
    if (!bytes) {
      return send(
        req,
        res,
        404,
        { ...TEXT_NO_STORE, ...headers, 'X-Foliwake-History-Problem': 'missing-object' },
        `This retained object is missing from storage: ${key}\nIt is not fetched from the current website.\n`,
      );
    }
    if (!verify(bytes)) {
      log(`[history] ${state.config.id}: ${key} failed its digest check`);
      return send(
        req,
        res,
        500,
        { ...TEXT_NO_STORE, ...headers, 'X-Foliwake-History-Problem': 'integrity' },
        `This retained object failed its integrity check: ${key}\n`,
      );
    }
    const etag = `"${sha256Hex(bytes)}"`;
    const assetHeaders = {
      ...headers,
      ...codeFileHeaders(path.extname(key).toLowerCase()),
      'Content-Type': CONTENT_TYPES[path.extname(key).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'private, no-cache',
      ETag: etag,
    };
    const match = req.headers['if-none-match'];
    if (
      match &&
      match
        .split(',')
        .map((v) => v.trim())
        .includes(etag)
    )
      return send(req, res, 304, assetHeaders, '');
    return send(req, res, 200, assetHeaders, bytes);
  }

  return { asset };
}

export function historyAssetSteps({
  send,
  asset,
}: {
  send: Send;
  asset: ReturnType<typeof historyAssetStep>['asset'];
}) {
  async function code(
    req: IncomingMessage,
    res: ServerResponse,
    state: SiteState,
    view: ReleaseView,
    segments: string[],
    headers: Record<string, string>,
  ): Promise<void> {
    const [, cdId, ...rest] = segments;
    const file = rest.join('/');
    // Only the release's own recorded code release, only its declared files.
    if (
      cdId !== view.sr.code_release ||
      !Object.hasOwn(view.cd.files, file) ||
      rest.some((s) => s === '' || s.startsWith('.'))
    ) {
      return send(req, res, 404, { ...TEXT_NO_STORE, ...headers }, 'Not found in this version\n');
    }
    const digest = view.cd.files[file];
    return asset(req, res, state, `code/${cdId}/${file}`, (b) => digestBytes(b) === digest, headers);
  }

  async function media(
    req: IncomingMessage,
    res: ServerResponse,
    state: SiteState,
    view: ReleaseView,
    name: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const key = `media/${name}`;
    const used =
      /^[0-9a-f]{64}\.[a-z0-9]+$/.test(name) &&
      Object.values(view.cr.entries).some((entry) => (entry.media ?? []).includes(key));
    if (!used) return send(req, res, 404, { ...TEXT_NO_STORE, ...headers }, 'Not found in this version\n');
    if (await isTooLargeToShow(state, key)) {
      return send(req, res, 403, { ...TEXT_NO_STORE, ...headers }, NOT_SENT_WHOLE);
    }
    return asset(req, res, state, key, (b) => mediaMatches(key, b), headers);
  }
  return { code, media };
}

export type HistoryAssetSteps = ReturnType<typeof historyAssetSteps>;
