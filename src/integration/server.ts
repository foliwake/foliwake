// `foliwake integration serve`: the integration API for
// an external editor backend (Drupal) and the review route.
//
//   /integration/v1/connections/{id}/…  bearer service token of that connection
//                                       (constant-time compare) + actor assertion
//                                       on mutations (HMAC, max age)
//   /review/{targetId}{path}            Basic login of the target's connection;
//                                       serves exactly the target's preview
//                                       release (never refs/preview.json), no-store
//   /media/{hash}.{ext}                 Basic login; only media of that connection's
//                                       review targets (page bodies reference media
//                                       root-relative and are served unmodified)
//
// Errors are `{ "error": { "code", "message" } }` and never contain a secret.
// The listener binds 127.0.0.1 unless the connections file names another host.
import { createHash, timingSafeEqual } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import path from 'node:path';

import { tokenMatches } from '../admin/auth.js';
import { composeReleasePage, insertAfterBodyStart } from '@foliwake/origin/server';
import { canonicalJson } from '../shared/canonical.js';
import { escapeHtml } from '../server/html.js';
import { type AssertionKind, verifyAssertion } from './assertion.js';
import { type ConnectionSecrets, INTEGRATION_PROTOCOL } from './config.js';
import { FRESHNESS_PROTOCOL, RelatedNotVerifiable } from './freshness.js';
import { type PreviewRelease, readChannel, readDescriptor, readPreviewBody, readPreviewRelease, readReviewFrame, readTemplates } from './release.js';
import { reviewMediaKey } from './release.js';
import { type Actor, type CommandRow, IdempotencyConflict, type PageRef, type ReviewRecord, type ReviewTarget, newId } from './store.js';
import { type ConnectionRuntime, type Worker } from './worker.js';
import { CODE_ASSET_TYPES, codeFileHeaders } from '@foliwake/release-formats/code-files';

const MAX_BODY = 256 * 1024;
const MAX_PAGES = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^[A-Za-z0-9._:-]{1,200}$/;
const PAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const TARGET_ID = /^rt_[0-9a-f]{32}$/;
const RECORD_ID = /^rr_[0-9a-f]{32}$/;
const COMMAND_ID = /^cmd_[0-9a-f]{32}$/;

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  ...CODE_ASSET_TYPES, // every font and image type a code release may hold (shared/code-files.ts)
};

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ServerRuntime extends ConnectionRuntime {
  secrets: ConnectionSecrets;
}

export interface IntegrationServerOptions {
  runtimes: ReadonlyMap<string, ServerRuntime>;
  worker: Worker;
  /** Browser-facing base URL of this server (capabilities `reviewBaseUrl`); default the listener's own origin. */
  reviewBaseUrl?: string | null;
  now?: () => Date;
  log?: (line: string) => void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

function send(res: ServerResponse, status: number, payload: unknown, method = 'GET'): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { ...JSON_HEADERS, 'Content-Length': Buffer.byteLength(body) });
  res.end(method === 'HEAD' ? undefined : body);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new ApiFailure(413, 'BODY_TOO_LARGE', 'The request body is too large.');
    chunks.push(chunk as Buffer);
  }
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new ApiFailure(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the request body as application/json.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiFailure(400, 'BAD_JSON', 'The request body is not valid JSON.');
  }
  if (!isRecord(parsed)) throw new ApiFailure(400, 'BAD_REQUEST', 'The request body must be a JSON object.');
  return parsed;
}

function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return header.slice(7).trim();
}

function basicMatches(req: IncomingMessage, user: string, password: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Basic ')) return false;
  const given = createHash('sha256').update(Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')).digest();
  const expected = createHash('sha256').update(`${user}:${password}`).digest();
  return timingSafeEqual(given, expected);
}

function parsePages(value: unknown, languages: readonly string[], { allowRelated = false }: { allowRelated?: boolean } = {}): { pages: PageRef[]; related: string[] } {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PAGES) throw new ApiFailure(400, 'BAD_REQUEST', `\`pages\` must list 1 to ${MAX_PAGES} pages as { uuid, lang }.`);
  const pages: PageRef[] = [];
  const related: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (allowRelated && isRecord(item) && typeof item.pageId === 'string' && item.uuid === undefined) {
      if (!PAGE_ID.test(item.pageId)) throw new ApiFailure(400, 'BAD_REQUEST', '`pageId` of a related page is not a page ID.');
      if (!seen.has(`page:${item.pageId}`)) related.push(item.pageId);
      seen.add(`page:${item.pageId}`);
      continue;
    }
    if (!isRecord(item) || typeof item.uuid !== 'string' || !UUID.test(item.uuid) || typeof item.lang !== 'string') throw new ApiFailure(400, 'BAD_REQUEST', 'Each page must be { uuid: "<node uuid>", lang: "<langcode>" }' + (allowRelated ? ' or a related page { pageId }.' : '.'));
    if (!languages.includes(item.lang)) throw new ApiFailure(400, 'LANGUAGE_NOT_CONFIGURED', `Language "${item.lang}" is not configured for this connection (${languages.join(', ')}).`);
    const key = `${item.uuid}:${item.lang}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pages.push({ uuid: item.uuid, lang: item.lang });
  }
  return { pages, related };
}

function parseActor(value: unknown): Actor & { iat: unknown; assertion: unknown } {
  if (!isRecord(value)) throw new ApiFailure(400, 'BAD_REQUEST', '`actor` must be { uid, name, iat, assertion }.');
  const uid = typeof value.uid === 'number' && Number.isSafeInteger(value.uid) ? String(value.uid) : value.uid;
  if (typeof uid !== 'string' || uid === '' || uid.length > 64) throw new ApiFailure(400, 'BAD_REQUEST', '`actor.uid` must be the Drupal user ID.');
  if (typeof value.name !== 'string' || value.name.length > 255) throw new ApiFailure(400, 'BAD_REQUEST', '`actor.name` must be a string.');
  return { uid, name: value.name, iat: value.iat, assertion: value.assertion };
}

export function startIntegrationServer({ runtimes, worker, reviewBaseUrl = null, now = () => new Date(), log = (line) => process.stderr.write(`${line}\n`) }: IntegrationServerOptions): Server & { reviewBase(): string } {
  let listenOrigin = '';

  function runtimeOf(id: string): ServerRuntime {
    const rt = runtimes.get(id);
    if (!rt) throw new ApiFailure(404, 'NOT_FOUND', 'Unknown connection.');
    return rt;
  }

  function authorize(rt: ServerRuntime, req: IncomingMessage): void {
    const token = bearer(req);
    if (token === null || !tokenMatches(token, rt.secrets.serviceToken)) throw new ApiFailure(401, 'UNAUTHORIZED', 'Missing or wrong service token for this connection.');
  }

  function checkAssertion(rt: ServerRuntime, actor: ReturnType<typeof parseActor>, kind: AssertionKind, pages: readonly PageRef[], related: readonly string[] = []): void {
    const problem = verifyAssertion({ token: rt.secrets.serviceToken, connectionId: rt.config.id, kind, uid: actor.uid, pages, related, iat: actor.iat, assertion: actor.assertion, maxAgeSeconds: rt.config.assertionMaxAgeSeconds, nowMs: now().getTime() });
    if (problem === 'ASSERTION_EXPIRED') throw new ApiFailure(403, problem, `The actor assertion is older than ${rt.config.assertionMaxAgeSeconds} s (or from the future). Submit the request again from Drupal.`);
    if (problem) throw new ApiFailure(403, problem, 'The actor assertion does not match this connection, action, user and pages.');
  }

  function requireActive(rt: ServerRuntime): void {
    if (!rt.isActive()) throw new ApiFailure(403, 'CONNECTION_INACTIVE', `Connection "${rt.config.id}" is suspended in the Foliwake integration configuration.`);
  }

  function reviewBase(): string {
    return `${(reviewBaseUrl ?? listenOrigin).replace(/\/+$/, '')}/review`;
  }

  const commandView = (rt: ServerRuntime, cmd: CommandRow) => {
    const target = cmd.reviewTargetId ? rt.store.getTarget(cmd.reviewTargetId) : null;
    const record = cmd.reviewRecordId ? rt.store.getRecord(cmd.reviewRecordId) : null;
    const result = cmd.result ?? {};
    return {
      commandId: cmd.commandId,
      kind: cmd.kind,
      state: cmd.state,
      stage: cmd.stage,
      pages: cmd.pages,
      ...(cmd.kind === 'publish-reviewed' ? { relatedPages: cmd.relatedPages } : {}),
      actor: cmd.actor,
      attempt: cmd.attempt,
      error: cmd.errorCode ? { code: cmd.errorCode, message: cmd.errorMessage } : null,
      reviewTarget: cmd.kind === 'update-preview' && target ? targetView(target) : null,
      targetId: cmd.reviewTargetId,
      ...(cmd.kind === 'publish-reviewed' ? { confirmCommand: cmd.confirmCommandId } : {}),
      reviewRecord: record,
      // publish-reviewed (§11): "published", or "already-published" (a no-op: the target was already live).
      ...(cmd.kind === 'publish-reviewed' ? { outcome: typeof result.outcome === 'string' ? result.outcome : null } : {}),
      liveRelease: typeof result.liveRelease === 'string' ? result.liveRelease : null,
      generation: typeof result.generation === 'number' ? result.generation : null,
      refresh: isRecord(result.refresh) ? result.refresh : null,
      // publish-reviewed: what the post-commit recheck found (RELEASE_OBJECT_MISSING / _RECHECK_FAILED); [] if none.
      ...(cmd.kind === 'publish-reviewed' ? { warnings: Array.isArray(result.warnings) ? result.warnings : [] } : {}),
      // W5: what the Update's sync actually read and retained (source scope; the preview covers every page).
      ...(cmd.kind === 'update-preview' ? { sync: isRecord(result.sync) ? result.sync : null } : {}),
      events: rt.store.events(cmd.commandId).slice(-20),
      createdAt: cmd.createdAt,
      updatedAt: cmd.updatedAt,
    };
  };

  const targetView = (target: ReviewTarget) => {
    const { media: _media, ...rest } = target;
    return {
      ...rest,
      related: target.related.map((r) => ({ ...r, selectable: r.proof !== null, reviewUrl: `${reviewBase()}/${target.targetId}${r.path}` })),
      reviewUrl: `${reviewBase()}/${target.targetId}${target.pages[0]?.path ?? '/'}`,
    };
  };

  // ---------------------------------------------------------------- API

  async function pageState(rt: ServerRuntime, page: PageRef, live: Awaited<ReturnType<typeof readChannel>>, preview: Awaited<ReturnType<typeof readChannel>>, selected: Awaited<ReturnType<ServerRuntime['engine']['selected']>>) {
    const item = selected?.items.find((i) => i.native_id === `${page.uuid}:${page.lang}`) ?? null;
    const pageId = item?.page_id ?? null;
    const where = (channel: typeof live) => {
      if (!channel) return null;
      const entry = pageId ? Object.entries(channel.cr.entries).find(([, e]) => e.page_id === pageId) : undefined;
      return { siteRelease: channel.siteRelease, generation: channel.generation, contains: Boolean(entry), path: entry ? entry[0] : null, bodySha256: entry ? entry[1].body.slice('sha256:'.length) : null };
    };
    const target = rt.store.latestTargetFor(rt.config.id, page);
    const proof = target?.freshness.find((f) => f.uuid === page.uuid && f.lang === page.lang)?.proof ?? null;
    const targetPage = target?.pages.find((p) => p.uuid === page.uuid && p.lang === page.lang) ?? null;
    const active = rt.store.activeCommandFor(rt.config.id, page);
    return {
      uuid: page.uuid,
      lang: page.lang,
      pageId,
      path: item?.path ?? targetPage?.path ?? null,
      nid: proof?.nid ?? targetPage?.nid ?? null,
      selectedSnapshot: selected?.snapshot ?? null,
      live: where(live),
      preview: where(preview),
      reviewTarget: target ? { targetId: target.targetId, previewRelease: target.previewRelease, createdAt: target.createdAt, current: preview?.siteRelease === target.previewRelease, bodySha256: targetPage?.bodySha256 ?? null, proof, reviewUrl: `${reviewBase()}/${target.targetId}${targetPage?.path ?? '/'}` } : null,
      activeCommand: active ? { commandId: active.commandId, kind: active.kind, state: active.state, stage: active.stage } : null,
    };
  }

  async function states(rt: ServerRuntime, pages: PageRef[]) {
    const [live, preview, selected] = await Promise.all([readChannel(rt.engine.store, 'live'), readChannel(rt.engine.store, 'preview'), rt.engine.selected(rt.config.sourceId)]);
    const out = [];
    for (const page of pages) out.push(await pageState(rt, page, live, preview, selected));
    return out;
  }

  async function postCommand(rt: ServerRuntime, body: Record<string, unknown>): Promise<{ status: number; payload: unknown }> {
    const kind = body.kind;
    if (kind !== 'update-preview' && kind !== 'publish-reviewed') throw new ApiFailure(400, 'BAD_REQUEST', '`kind` must be "update-preview" or "publish-reviewed".');
    if (typeof body.idempotencyKey !== 'string' || !KEY.test(body.idempotencyKey)) throw new ApiFailure(400, 'BAD_REQUEST', '`idempotencyKey` must be 1–200 characters of A–Z a–z 0–9 . _ : -');
    const actor = parseActor(body.actor);
    const { pages, related } = parsePages(body.pages, rt.config.languages, { allowRelated: kind === 'publish-reviewed' });
    let recordId: string | null = null;
    let confirmId: string | null = null;
    if (kind === 'publish-reviewed') {
      const byRecord = typeof body.reviewRecord === 'string' && RECORD_ID.test(body.reviewRecord);
      const byConfirm = typeof body.confirmCommand === 'string' && COMMAND_ID.test(body.confirmCommand);
      if (byRecord === byConfirm) throw new ApiFailure(400, 'BAD_REQUEST', 'Give exactly one of `reviewRecord` (rr_…, from a finished confirmation) or `confirmCommand` (cmd_…, the confirmation submitted just before).');
      recordId = byRecord ? (body.reviewRecord as string) : null;
      confirmId = byConfirm ? (body.confirmCommand as string) : null;
      if (pages.length === 0) throw new ApiFailure(400, 'BAD_REQUEST', 'Select at least one reviewed page ({ uuid, lang }); related pages are published only together with them.');
    } else if ((body.reviewRecord !== undefined && body.reviewRecord !== null) || (body.confirmCommand !== undefined && body.confirmCommand !== null)) {
      throw new ApiFailure(400, 'BAD_REQUEST', '`reviewRecord` / `confirmCommand` belong to publish-reviewed only.');
    }
    checkAssertion(rt, actor, kind, pages, related);
    requireActive(rt);
    const requestHash = sha256(canonicalJson({ kind, pages: pages.map((p) => `${p.uuid}:${p.lang}`).sort(), related: [...related].sort(), reviewRecord: recordId, confirmCommand: confirmId, uid: actor.uid }));
    let targetId: string | null = null;
    if (recordId || confirmId) {
      let target: ReviewTarget | null = null;
      if (recordId) {
        const record = rt.store.getRecord(recordId);
        if (!record || record.connectionId !== rt.config.id) throw new ApiFailure(404, 'REVIEW_NOT_FOUND', 'Unknown review record for this connection. Confirm the review first.');
        target = rt.store.getTarget(record.targetId);
      } else {
        const confirmCmd = rt.store.getCommand(confirmId as string);
        if (!confirmCmd || confirmCmd.connectionId !== rt.config.id || confirmCmd.kind !== 'confirm-review') throw new ApiFailure(404, 'REVIEW_NOT_FOUND', 'Unknown confirmation command for this connection. Submit the confirmation first.');
        target = confirmCmd.reviewTargetId ? rt.store.getTarget(confirmCmd.reviewTargetId) : null;
      }
      if (!target) throw new ApiFailure(404, 'REVIEW_NOT_FOUND', 'The review target of this confirmation no longer exists.');
      for (const p of pages) if (!target.pages.some((t) => t.uuid === p.uuid && t.lang === p.lang)) throw new ApiFailure(400, 'PAGE_NOT_IN_TARGET', `Node ${p.uuid} (${p.lang}) is not part of review target ${target.targetId}. Update the previews together, then review.`);
      for (const id of related) {
        const page = target.related.find((r) => r.pageId === id);
        if (!page) throw new ApiFailure(400, 'PAGE_NOT_IN_TARGET', `Page ${id} is not a related page of review target ${target.targetId}.`);
        if (!page.proof) throw new ApiFailure(400, 'RELATED_NOT_VERIFIABLE', new RelatedNotVerifiable(page.path, page.notVerifiable).message);
      }
      targetId = target.targetId;
    }
    return insert(rt, { kind, idempotencyKey: body.idempotencyKey, requestHash, actor, pages, relatedPages: related, reviewRecordId: recordId, reviewTargetId: targetId, confirmCommandId: confirmId });
  }

  // §4: never calls Drupal. Stores a durable confirm-review command (idempotent like every
  // command) and returns 202; the worker checks the pins and the freshness and creates the
  // review record, shown as `reviewRecord` in GET /commands/{id}.
  async function confirm(rt: ServerRuntime, targetId: string, body: Record<string, unknown>): Promise<{ status: number; payload: unknown }> {
    const target = rt.store.getTarget(targetId);
    if (!target || target.connectionId !== rt.config.id) throw new ApiFailure(404, 'NOT_FOUND', 'Unknown review target for this connection.');
    if (typeof body.idempotencyKey !== 'string' || !KEY.test(body.idempotencyKey)) throw new ApiFailure(400, 'BAD_REQUEST', '`idempotencyKey` must be 1–200 characters of A–Z a–z 0–9 . _ : -');
    const actor = parseActor(body.actor);
    const pages = target.pages.map((p) => ({ uuid: p.uuid, lang: p.lang }));
    // Optional (§10): the related pages the author intends to select, checked by the worker as well.
    const related = body.related === undefined || body.related === null ? [] : body.related;
    if (!Array.isArray(related) || !related.every((id) => typeof id === 'string' && PAGE_ID.test(id))) throw new ApiFailure(400, 'BAD_REQUEST', '`related` must list related page IDs of the target.');
    for (const id of related as string[]) {
      const page = target.related.find((r) => r.pageId === id);
      if (!page) throw new ApiFailure(400, 'PAGE_NOT_IN_TARGET', `Page ${id} is not a related page of review target ${targetId}.`);
      if (!page.proof) throw new ApiFailure(400, 'RELATED_NOT_VERIFIABLE', new RelatedNotVerifiable(page.path, page.notVerifiable).message);
    }
    checkAssertion(rt, actor, 'confirm', pages, related as string[]);
    requireActive(rt);
    const requestHash = sha256(canonicalJson({ kind: 'confirm-review', targetId, uid: actor.uid, related: [...new Set(related as string[])].sort() }));
    return insert(rt, { kind: 'confirm-review', idempotencyKey: body.idempotencyKey, requestHash, actor, pages, relatedPages: [...new Set(related as string[])], reviewTargetId: targetId });
  }

  function insert(rt: ServerRuntime, command: Omit<Parameters<ServerRuntime['store']['insertCommand']>[0], 'connectionId' | 'actor'> & { actor: Actor }): { status: number; payload: unknown } {
    let inserted: { command: CommandRow; created: boolean };
    try {
      inserted = rt.store.insertCommand({ ...command, connectionId: rt.config.id, actor: { uid: command.actor.uid, name: command.actor.name } }, now());
    } catch (error) {
      if (error instanceof IdempotencyConflict) throw new ApiFailure(409, 'IDEMPOTENCY_CONFLICT', `Idempotency key "${command.idempotencyKey}" was already used for a different request (command ${error.existingId}). Use a new key.`);
      throw error;
    }
    if (inserted.created) worker.kick(rt.config.id);
    return { status: inserted.created ? 202 : 200, payload: { commandId: inserted.command.commandId, state: inserted.command.state, replayed: !inserted.created } };
  }

  async function api(req: IncomingMessage, res: ServerResponse, segments: string[]): Promise<void> {
    // segments: ['integration','v1','connections',id, ...rest]
    const rt = runtimeOf(decodeURIComponent(segments[3] ?? ''));
    authorize(rt, req);
    const rest = segments.slice(4);
    const method = req.method ?? 'GET';
    const route = `${method} ${rest.map((s, i) => (i === 0 ? s : '*')).join('/')}`;
    if (route === 'GET capabilities' && rest.length === 1) {
      return send(res, 200, {
        protocol: INTEGRATION_PROTOCOL,
        connection: rt.config.id,
        site: rt.engine.siteId,
        source: rt.config.sourceId,
        languages: rt.config.languages,
        active: rt.isActive(),
        receiptTtlSeconds: rt.config.receiptTtlSeconds,
        assertionMaxAgeSeconds: rt.config.assertionMaxAgeSeconds,
        provisional: { receiptTtlSeconds: 'D14', assertionMaxAgeSeconds: 'D13', reviewLogin: 'D16' },
        freshnessProtocol: FRESHNESS_PROTOCOL,
        reviewBaseUrl: reviewBase(),
        commands: ['update-preview', 'publish-reviewed'],
        scopedAcquisition: false,
      });
    }
    if (method === 'GET' && rest[0] === 'pages' && rest.length === 4 && rest[3] === 'state') {
      const { pages } = parsePages([{ uuid: decodeURIComponent(rest[1]), lang: decodeURIComponent(rest[2]) }], rt.config.languages);
      return send(res, 200, (await states(rt, pages))[0]);
    }
    if (method === 'POST' && rest[0] === 'pages' && rest[1] === 'states' && rest.length === 2) {
      const body = await readBody(req);
      const { pages } = parsePages(body.pages, rt.config.languages);
      return send(res, 200, { pages: await states(rt, pages) });
    }
    if (method === 'POST' && rest[0] === 'commands' && rest.length === 1) {
      const out = await postCommand(rt, await readBody(req));
      return send(res, out.status, out.payload);
    }
    if (method === 'GET' && rest[0] === 'commands' && rest.length === 2) {
      const cmd = COMMAND_ID.test(rest[1]) ? rt.store.getCommand(rest[1]) : null;
      if (!cmd || cmd.connectionId !== rt.config.id) throw new ApiFailure(404, 'NOT_FOUND', 'Unknown command for this connection.');
      return send(res, 200, commandView(rt, cmd));
    }
    if (method === 'GET' && rest[0] === 'reviews' && rest.length === 2) {
      const target = TARGET_ID.test(rest[1]) ? rt.store.getTarget(rest[1]) : null;
      if (!target || target.connectionId !== rt.config.id) throw new ApiFailure(404, 'NOT_FOUND', 'Unknown review target for this connection.');
      const preview = await readChannel(rt.engine.store, 'preview');
      return send(res, 200, { ...targetView(target), current: preview?.siteRelease === target.previewRelease });
    }
    if (method === 'POST' && rest[0] === 'reviews' && rest.length === 3 && rest[2] === 'confirm') {
      if (!TARGET_ID.test(rest[1])) throw new ApiFailure(404, 'NOT_FOUND', 'Unknown review target for this connection.');
      const out = await confirm(rt, rest[1], await readBody(req));
      return send(res, out.status, out.payload);
    }
    throw new ApiFailure(404, 'NOT_FOUND', 'Unknown integration API route.');
  }

  // ---------------------------------------------------------------- review route

  const releases = new Map<string, PreviewRelease>(); // immutable per site release
  const descriptors = new Map<string, unknown>(); // code release ID -> its component descriptor (immutable)
  const descriptorProblems = new Set<string>(); // code release IDs whose descriptor failed (logged once)

  // The descriptor for the shell's component stylesheet links only: when it cannot be read
  // or parsed the page is reviewed without the links (logged once; not cached, so it is
  // read again next time) and the loader reports the problem in the browser.
  async function reviewDescriptor(rt: ServerRuntime, release: PreviewRelease): Promise<unknown> {
    const cd = release.sr.code_release;
    if (descriptors.has(cd)) return descriptors.get(cd);
    try {
      const descriptor = await readDescriptor(rt.engine.store, release);
      descriptors.set(cd, descriptor);
      return descriptor;
    } catch (error) {
      if (!descriptorProblems.has(cd)) {
        descriptorProblems.add(cd);
        log(`[integration] review: the component descriptor of ${cd} cannot be read (${error instanceof Error ? error.message : String(error)}); serving without component stylesheet links`);
      }
      return null;
    }
  }

  function findTarget(targetId: string): { rt: ServerRuntime; target: ReviewTarget } | null {
    for (const rt of runtimes.values()) {
      const target = rt.store.getTarget(targetId);
      if (target && target.connectionId === rt.config.id) return { rt, target };
    }
    return null;
  }

  function sendText(res: ServerResponse, status: number, text: string, method: string, extra: Record<string, string> = {}): void {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex', ...extra });
    res.end(method === 'HEAD' ? undefined : text);
  }

  function challenge(res: ServerResponse, method: string): void {
    sendText(res, 401, 'Authentication required\n', method, { 'WWW-Authenticate': 'Basic realm="Foliwake review", charset="UTF-8"' });
  }

  async function sendStored(res: ServerResponse, method: string, store: ServerRuntime['engine']['store'], key: string): Promise<void> {
    const object = await store.get(key);
    if (object.status !== 'ok') return sendText(res, 404, 'Not found\n', method);
    res.writeHead(200, {
      ...codeFileHeaders(path.extname(key).toLowerCase()),
      'Content-Type': CONTENT_TYPES[path.extname(key).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
      'Content-Length': object.body.length,
    });
    res.end(method === 'HEAD' ? undefined : object.body);
  }

  // §10 toolbar: outside <main>, so the reviewed body bytes inside <main> are unchanged.
  function toolbar(rt: ServerRuntime, target: ReviewTarget, pagePath: string, nid: number | null, title: string, related: boolean): string {
    const origin = rt.config.drupalOrigin;
    const edit = nid !== null ? `<a href="${escapeHtml(`${origin}/node/${nid}/edit`)}" target="_top" rel="noopener">Edit in Drupal</a>` : '';
    const publish = `<a href="${escapeHtml(`${origin}/admin/content/website/publish/${target.targetId}`)}" target="_top" rel="noopener">Publish to live</a>`;
    return `<aside data-foliwake-review-toolbar role="note" style="position:sticky;top:0;z-index:2147483647;display:flex;flex-wrap:wrap;gap:1em;align-items:center;padding:.5em 1em;font:14px/1.4 system-ui,sans-serif;background:#1d2733;color:#fff">`
      + `<strong>Review ${escapeHtml(target.targetId)}</strong>${related ? '<em data-foliwake-related>Related page — not published unless you select it</em>' : ''}<span>${escapeHtml(title || pagePath)} (${escapeHtml(pagePath)})</span><span>Prepared ${escapeHtml(target.createdAt)} · shown ${escapeHtml(now().toISOString())}</span>`
      + `<span style="margin-left:auto;display:flex;gap:1em">${edit}${publish}</span></aside>`;
  }

  async function review(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method not allowed\n', method, { Allow: 'GET, HEAD' });
    const match = /^\/review\/(rt_[0-9a-f]{32})(\/.*)?$/.exec(pathname);
    const found = match ? findTarget(match[1]) : null;
    if (!found) return sendText(res, 404, 'Not found\n', method);
    const { rt, target } = found;
    if (!basicMatches(req, rt.secrets.reviewUser, rt.secrets.reviewPassword)) return challenge(res, method);
    const rest = match?.[2] ?? '/';
    let release = releases.get(target.previewRelease);
    if (!release) {
      release = await readPreviewRelease(rt.engine.store, target.previewRelease);
      releases.set(target.previewRelease, release);
    }
    const code = /^\/code\/(cd_[0-9a-f]{32,64})\/(.+)$/.exec(rest);
    if (code) {
      if (code[1] !== target.codeRelease || !Object.hasOwn(release.cd.files, code[2])) return sendText(res, 404, 'Not found\n', method);
      return sendStored(res, method, rt.engine.store, `code/${code[1]}/${code[2]}`);
    }
    // Preview Markdown URLs are not offered on pinned review links in this slice: refuse
    // explicitly (never fall through to refs/preview.json or another release).
    if (rest.endsWith('.md')) {
      return sendText(res, 404, 'The Markdown view (<page>.md) is not available on review links. Open <page>.md on the protected preview host instead.\n', method, { 'X-Markdown-Unavailable': 'review-route' });
    }
    const page = target.pages.find((p) => p.path === rest);
    const related = page ? null : target.related.find((r) => r.path === rest);
    const pageId = page?.pageId ?? related?.pageId;
    const entry = pageId ? Object.entries(release.cr.entries).find(([p, e]) => p === rest && e.page_id === pageId)?.[1] : undefined;
    if (!entry) return sendText(res, 404, 'Not found\n', method);
    const body = await readPreviewBody(rt.engine.store, entry.body);
    const { shell, chrome } = await readReviewFrame(rt.engine.store, release, entry);
    const descriptor = (entry.metadata.components ?? []).length > 0 ? await reviewDescriptor(rt, release) : null;
    const templates = entry.metadata.template ? await readTemplates(rt.engine.store, release) : null;
    const html = insertAfterBodyStart(composeReleasePage({ entry, codeBase: `/review/${target.targetId}/code/${release.sr.code_release}/`, shell, htmlContract: release.cr.html_contract, body, env: 'preview', descriptor, templates, chrome }),
      toolbar(rt, target, rest, page?.nid ?? (related?.proof?.kind === 'article' ? related.proof.proof.nid : null), entry.metadata.title ?? '', related !== null && related !== undefined));
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
      'Referrer-Policy': 'no-referrer',
      'X-Review-Target': target.targetId,
      'X-Preview-Release': target.previewRelease,
      'X-Code-Release': release.sr.code_release,
      'X-Review-Body-Sha256': entry.body.slice('sha256:'.length),
      'Content-Length': Buffer.byteLength(html),
    });
    res.end(method === 'HEAD' ? undefined : html);
  }

  // Media referenced root-relative by reviewed bodies: only media a review target of the login's connection lists.
  async function media(req: IncomingMessage, res: ServerResponse, name: string): Promise<void> {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') return sendText(res, 405, 'Method not allowed\n', method, { Allow: 'GET, HEAD' });
    let authenticated = false;
    for (const rt of runtimes.values()) {
      if (!basicMatches(req, rt.secrets.reviewUser, rt.secrets.reviewPassword)) continue;
      authenticated = true;
      const key = reviewMediaKey(name, (listed) => rt.store.targetHasMedia(rt.config.id, listed));
      if (key) return sendStored(res, method, rt.engine.store, key);
    }
    if (!authenticated) return challenge(res, method);
    return sendText(res, 404, 'Not found\n', method);
  }

  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split(/[?#]/, 1)[0] || '/';
    void (async () => {
      try {
        if (/[\\\0]/.test(pathname) || pathname.split('/').some((s) => s === '.' || s === '..')) throw new ApiFailure(404, 'NOT_FOUND', 'Not found.');
        const segments = pathname.split('/').slice(1);
        if (segments[0] === 'integration' && segments[1] === 'v1' && segments[2] === 'connections' && segments.length >= 5) return await api(req, res, segments);
        if (segments[0] === 'review') return await review(req, res, pathname);
        if (segments[0] === 'media' && segments.length === 2 && /^[0-9a-f]{64}\.[a-z0-9]+$/.test(segments[1])) return await media(req, res, segments[1]);
        throw new ApiFailure(404, 'NOT_FOUND', 'Not found.');
      } catch (error) {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (error instanceof ApiFailure) return send(res, error.status, { error: { code: error.code, message: error.message } });
        log(`[integration] ${req.method} ${pathname.startsWith('/integration/') ? pathname.split('/').slice(0, 5).join('/') : pathname.split('/').slice(0, 3).join('/')}: ${error instanceof Error ? error.message : String(error)}`);
        return send(res, 500, { error: { code: 'INTERNAL', message: 'Internal error; see the integration server log.' } });
      }
    })();
  });
  server.on('listening', () => {
    const address = server.address();
    if (address && typeof address === 'object') listenOrigin = `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`;
  });
  return Object.assign(server, { reviewBase });
}
