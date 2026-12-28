// The `Range` of a request, when it counts: of a GET only, and with an `If-Range` only for the version it names. For
// any other version the reader wants the whole file (RFC 9110 §13.1.5).
import type { IncomingHttpHeaders } from 'node:http';

export interface RangeRequest {
  method: string | undefined;
  headers: IncomingHttpHeaders;
}

/** The value to read with `resolveByteRange`; undefined when the whole file is meant. `etag`: of the file now. */
export function askedRange({ method, headers }: RangeRequest, etag: string): string | undefined {
  const ifRange = headers['if-range'];
  const isOtherVersion = ifRange !== undefined && ifRange !== etag;
  return method !== 'GET' || isOtherVersion ? undefined : headers.range;
}
