// How a streamed PUT (s3-stream-put.ts) reaches the store. Node's fetch reads a ReadableStream request body ahead
// of the socket (a 150 MB body grew the heap by about 150 MB on Node 22.23), so the real transport is node:http(s):
// it writes one piece at a time and waits until the request took it, counts each piece only then, and answers only
// once the whole body was written (a store's 200 before that is not trusted: s3-stream-put.ts). A store given its own
// `fetch` (tests, fakes) gets the request through that `fetch`, so faults stay injectable; there `sent` is unknown.
import http from 'node:http';
import https from 'node:https';

/** The answer of a streamed PUT: status, headers, its small body read whole, and whether the body was all written. */
export interface StreamedAnswer {
  status: number;
  headers: Headers;
  body: Buffer;
  /** True: the transport wrote the whole body; false: it did not; null: it cannot tell (an injected fetch). */
  bodyWritten: boolean | null;
}

/** How a transport is stopped, and where it counts bytes as they go and arrive (kept when it fails). */
export interface TransportControl {
  signal: AbortSignal;
  sent: { bytes: number };
  received: { bytes: number };
}

/** Sends `request` (signed, without a body) with `body` streamed after it. */
export type StreamTransport = (
  request: Request,
  body: ReadableStream<Uint8Array>,
  control: TransportControl,
) => Promise<StreamedAnswer>;

function headersOf(response: http.IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

async function bodyOf(chunks: AsyncIterable<Uint8Array>, received: { bytes: number }): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of chunks) {
    parts.push(Buffer.from(chunk));
    received.bytes += chunk.byteLength;
  }
  return Buffer.concat(parts);
}

// One piece written; resolved once the request took it (its callback), so the next waits: backpressure.
function writePiece(outgoing: http.ClientRequest, piece: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => outgoing.write(piece, (error) => (error ? reject(error) : resolve())));
}

/** Writes the whole body, counting each piece once the request took it, then ends the request. */
async function writeBody(outgoing: http.ClientRequest, body: ReadableStream<Uint8Array>, sent: { bytes: number }) {
  const reader = body.getReader();
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      await writePiece(outgoing, next.value);
      sent.bytes += next.value.byteLength;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  }
  await new Promise<void>((resolve) => outgoing.end(resolve));
}

/**
 * node:http(s). A 200 is answered only once the whole body was written (bodyWritten tells whether it was); any other
 * answer at once, and the request is then stopped (a 412 may come before the store reads the body).
 */
export const nodeTransport: StreamTransport = (request, body, { signal, sent, received }) =>
  new Promise<StreamedAnswer>((resolve, reject) => {
    const url = new URL(request.url);
    const send = url.protocol === 'https:' ? https.request : http.request;
    const headers = Object.fromEntries(request.headers.entries());
    const writing = { done: null as boolean | null, waiting: null as ((wrote: boolean) => void) | null };
    const outgoing = send(url, { method: request.method, headers, signal }, (response) => {
      answerOf(response, received).then((answer) => {
        const finish = (wrote: boolean) => resolve({ ...answer, bodyWritten: wrote });
        if (writing.done === null && answer.status !== 200) outgoing.destroy(); // the store will not read more
        if (writing.done !== null || answer.status !== 200) return finish(writing.done ?? false);
        writing.waiting = finish;
      }, reject);
    });
    outgoing.on('error', reject);
    writeBody(outgoing, body, sent).then(
      () => settleWriting(writing, true),
      (error) => {
        outgoing.destroy(error);
        settleWriting(writing, false);
      },
    );
  });

function settleWriting(writing: { done: boolean | null; waiting: ((wrote: boolean) => void) | null }, wrote: boolean) {
  writing.done = wrote;
  writing.waiting?.(wrote);
}

async function answerOf(response: http.IncomingMessage, received: { bytes: number }) {
  const body = await bodyOf(response, received);
  return { status: response.statusCode ?? 0, headers: headersOf(response), body };
}

/** A given `fetch`: the signed request sent again with the body; its answer read as it arrives. */
export function fetchTransport(fetchImpl: typeof globalThis.fetch): StreamTransport {
  return async (request, body, { signal, received }) => {
    const init = { method: request.method, headers: request.headers, body, signal, duplex: 'half' } as RequestInit;
    const response = await fetchImpl(new Request(request.url, init));
    const answer = response.body ? await bodyOf(response.body, received) : Buffer.alloc(0);
    return { status: response.status, headers: response.headers, body: answer, bodyWritten: null };
  };
}
