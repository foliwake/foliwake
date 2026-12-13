// How a streamed PUT (s3-stream-put.ts) reaches the store. Node's fetch reads a ReadableStream request body ahead
// of the socket (a 150 MB body grew the heap by about 150 MB on Node 22.23), so the real transport is node:http(s),
// which writes the body only as fast as the socket takes it. A store given its own `fetch` (tests, fakes) gets the
// request through that `fetch`, so faults stay injectable.
import http from 'node:http';
import https from 'node:https';
import { Readable, pipeline } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

/** The answer of a streamed PUT: status, headers and its small body, read whole. */
export interface StreamedAnswer {
  status: number;
  headers: Headers;
  body: Buffer;
}

/** How a transport is stopped, and where it counts the answer's bytes as they arrive (kept when it fails). */
export interface TransportControl {
  signal: AbortSignal;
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

async function answerOf(response: http.IncomingMessage, received: { bytes: number }): Promise<StreamedAnswer> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    chunks.push(chunk as Buffer);
    received.bytes += (chunk as Buffer).byteLength;
  }
  return { status: response.statusCode ?? 0, headers: headersOf(response), body: Buffer.concat(chunks) };
}

/** node:http(s): the body is piped with backpressure; an abort or a failed body destroys the request. */
export const nodeTransport: StreamTransport = (request, body, { signal, received }) =>
  new Promise<StreamedAnswer>((resolve, reject) => {
    const url = new URL(request.url);
    const send = url.protocol === 'https:' ? https.request : http.request;
    const headers = Object.fromEntries(request.headers.entries());
    const outgoing = send(url, { method: request.method, headers, signal }, (response) => {
      answerOf(response, received).then(resolve, reject);
    });
    outgoing.on('error', reject);
    pipeline(Readable.fromWeb(body as NodeReadableStream<Uint8Array>), outgoing, (error) => {
      if (error) outgoing.destroy(error);
    });
  });

/** A given `fetch`: the signed request sent again with the body, read as that fetch reads it. */
export function fetchTransport(fetchImpl: typeof globalThis.fetch): StreamTransport {
  return async (request, body, { signal, received }) => {
    const init = { method: request.method, headers: request.headers, body, signal, duplex: 'half' } as RequestInit;
    const response = await fetchImpl(new Request(request.url, init));
    const answer = Buffer.from(await response.arrayBuffer());
    received.bytes += answer.byteLength;
    return { status: response.status, headers: response.headers, body: answer };
  };
}
