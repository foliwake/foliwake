// The JSON of the management API, moved out of server.ts unchanged: a response with its status, an
// ApiError as `{ error }`, and a bounded JSON request body.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { type JsonObject, isObject } from './config-file.js';
import { ApiError } from './errors.js';

const MAX_BODY = 1_000_000;

export function send(res: ServerResponse, status: number, payload?: unknown): void {
  res.statusCode = status;
  if (payload === undefined) {
    res.end();
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

export function sendError(res: ServerResponse, error: ApiError): void {
  const { fields, ...extra } = error.extra;
  send(res, error.status, { error: { code: error.code, message: error.message, ...(fields && Object.keys(fields).length ? { fields } : {}), ...extra } });
}

export async function readBody(req: IncomingMessage, limit = MAX_BODY): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new ApiError(413, 'BODY_TOO_LARGE', 'The request body is too large.');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the request body as application/json.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'BAD_JSON', 'The request body is not valid JSON.');
  }
  if (!isObject(parsed)) throw new ApiError(400, 'BAD_REQUEST', 'The request body must be a JSON object.');
  return parsed;
}
