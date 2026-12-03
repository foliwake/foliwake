// Between node:http and the fetch API the authentication adapter speaks.
import type { IncomingMessage, ServerResponse } from 'node:http';

const MAX_BODY = 64 * 1024;

export class BodyTooLarge extends Error {}

/** The request as `Request`, addressed on the public origin. The body is read only when `withBody`. */
export async function toRequest(req: IncomingMessage, publicOrigin: string, { withBody }: { withBody: boolean }): Promise<Request> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name === 'host') continue;
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
  }
  const method = req.method ?? 'GET';
  let body: Buffer | undefined;
  if (withBody && method !== 'GET' && method !== 'HEAD') {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new BodyTooLarge('The request body is too large.');
      chunks.push(chunk as Buffer);
    }
    body = Buffer.concat(chunks);
  }
  return new Request(new URL(req.url ?? '/', publicOrigin), { method, headers, ...(body ? { body } : {}) });
}

/** Writes a `Response`, every Set-Cookie kept. Headers set before stay unless it sets its own. */
export async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  for (const [name, value] of response.headers) if (name !== 'set-cookie') res.setHeader(name, value);
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  res.end(Buffer.from(await response.arrayBuffer()));
}
