// Small HTTP helpers of the API listener.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { PLAIN_PAGE_CSP } from '../shared/plain-page.js';

export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  // Not `no-referrer`: with it a browser posts the /device forms with `Origin: null`, refused
  // by the same-origin check. `same-origin` sends no referrer to other sites.
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'",
});

export class HttpRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function sendJson(res: ServerResponse, status: number, payload?: unknown): void {
  res.statusCode = status;
  if (payload === undefined) {
    res.end();
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

/** One of the engine's plain pages (the approval pages), with their own policy (../shared/plain-page.ts). */
export function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', PLAIN_PAGE_CSP);
  res.end(html);
}

async function readRaw(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpRefusal(413, 'BODY_TOO_LARGE', 'The request body is too large.');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A JSON object body. JSON only: a cross-site form cannot send it without a preflight nobody answers. */
export async function readJson(req: IncomingMessage, limit = 4096): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpRefusal(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the request body as application/json.');
  const raw = await readRaw(req, limit);
  let parsed: unknown;
  try {
    parsed = raw === '' ? {} : JSON.parse(raw);
  } catch {
    throw new HttpRefusal(400, 'BAD_JSON', 'The request body is not valid JSON.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpRefusal(400, 'BAD_REQUEST', 'The request body must be a JSON object.');
  return parsed as Record<string, unknown>;
}

/** A form post of the approval page. */
export async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpRefusal(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the form as application/x-www-form-urlencoded.');
  return new URLSearchParams(await readRaw(req, 4096));
}

export function bearerOf(req: IncomingMessage): string | null {
  const match = /^Bearer ([A-Za-z0-9_\-.~+/]+=*)$/.exec(req.headers.authorization ?? '');
  return match ? match[1] : null;
}

/** The client's address: the socket's, or with a trusted proxy in front the last `X-Forwarded-For` entry it added. */
export function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').map((part) => part.trim()).filter(Boolean);
    if (forwarded.length) return forwarded[forwarded.length - 1];
  }
  return req.socket.remoteAddress ?? 'unknown';
}

const UNTRUSTED_FORWARD =
  'requests carry X-Forwarded-For but FOLIWAKE_TRUST_PROXY is off: every client behind that proxy shares ' +
  "its address, so one client's sign-in limits refuse them all. Set FOLIWAKE_TRUST_PROXY=1 when only the proxy " +
  'reaches this port.';

/**
 * `clientAddress` for a listener, which warns once when a proxy seems to be in front but is not
 * trusted: the limits keyed by address then hold every browser behind it together.
 */
export function clientKeyFor(trustProxy: boolean, warn: (message: string) => void): (req: IncomingMessage) => string {
  let warned = trustProxy;
  return (req) => {
    if (!warned && req.headers['x-forwarded-for'] !== undefined) {
      warned = true;
      warn(UNTRUSTED_FORWARD);
    }
    return clientAddress(req, trustProxy);
  };
}
