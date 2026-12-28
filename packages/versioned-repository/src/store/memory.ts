// In-memory store implementing the store interface.
// Used by publication tests. Faults can be injected per call to simulate a
// lost response after the write applied, or a failure before it was sent.
import { createHash } from 'node:crypto';

import { deadlinePassed } from './bounded-body.js';
import { admitted } from './bounded-read.js';
import { streamFromBytes } from './byte-ranges.js';
import { StoreError, type StoreErrorKind } from './errors.js';
import { memoryMultipart } from './memory-multipart.js';
import { cancelQuietly, guardedBody, readGuarded } from './stream-body.js';
import type {
  BoundedReadOptions,
  BoundedReadResult,
  MultipartStore,
  GetResult,
  HeadResult,
  PutCreateOnlyResult,
  PutIfMatchResult,
  Store,
  StreamPutOptions,
  StreamResult,
} from './types.js';

type Op =
  | 'get'
  | 'head'
  | 'getStream'
  | 'readBounded'
  | 'putCreateOnly'
  | 'putStreamCreateOnly'
  | 'putIfMatch'
  | 'createMultipart'
  | 'putPart'
  | 'completeMultipart'
  | 'abortMultipart';

/** An injected failure: before the call is applied, or after it applied (lost response). */
export interface Fault {
  op: Op | '*';
  key?: string | RegExp;
  when: 'before' | 'after';
  kind: StoreErrorKind;
  times?: number;
}

export interface MemoryStore extends Store, MultipartStore {
  head(key: string): Promise<HeadResult>;
  getStream(key: string, options?: { range?: string }): Promise<StreamResult>;
  putStreamCreateOnly(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: StreamPutOptions,
  ): Promise<PutCreateOnlyResult>;
  injectFault(fault: Fault): void;
  clearFaults(): void;
  keys(): string[];
  /** How many multipart uploads are open (neither completed nor aborted). */
  openUploads(): number;
  readonly log: Array<[Op, string]>;
}

function tokenFor(bytes: Uint8Array, counter: number): string {
  // Opaque token; deliberately not the content hash, so callers cannot rely on it.
  return `"mem-${counter}-${createHash('md5').update(bytes).digest('hex').slice(0, 8)}"`;
}

function factsOf(object: { body: Buffer; contentType: string } | undefined): HeadResult {
  return object
    ? { status: 'ok', size: object.body.byteLength, contentType: object.contentType }
    : { status: 'missing' };
}

/** The injected faults of one store: each matching call takes one, until its `times` are used. */
function createFaults() {
  const faults: Fault[] = [];

  function matchFault(op: Op, key: string, when: Fault['when']): Fault | null {
    const index = faults.findIndex(
      (f) =>
        (f.op === op || f.op === '*') &&
        f.when === when &&
        (f.key === undefined || (f.key instanceof RegExp ? f.key.test(key) : f.key === key)),
    );
    if (index === -1) return null;
    const fault = faults[index] as Fault; // index found above
    fault.times = (fault.times ?? 1) - 1;
    if (fault.times <= 0) faults.splice(index, 1);
    return fault;
  }

  return {
    maybeFail(op: Op, key: string, when: Fault['when']): void {
      const fault = matchFault(op, key, when);
      if (fault) throw new StoreError(fault.kind, `injected ${fault.kind} ${when} ${op} ${key}`);
    },
    inject(fault: Fault): void {
      faults.push({ ...fault });
    },
    clear(): void {
      faults.length = 0;
    },
  };
}

/** What a streamed write needs of a memory store. */
interface StreamedWriteTarget {
  has(key: string): boolean;
  write(key: string, bytes: Uint8Array, contentType: string): string;
  maybeFail(op: Op, key: string, when: Fault['when']): void;
}

// A memory store holds every object whole: the body is read whole, held to its size and SHA-256, then stored.
async function putStreamed(
  target: StreamedWriteTarget,
  key: string,
  body: ReadableStream<Uint8Array>,
  options: StreamPutOptions,
): Promise<PutCreateOnlyResult> {
  try {
    target.maybeFail('putStreamCreateOnly', key, 'before');
  } catch (error) {
    await cancelQuietly(body, error);
    throw error;
  }
  if (target.has(key)) {
    await cancelQuietly(body);
    return { status: 'exists' };
  }
  const guarded = guardedBody(body, options, `putStreamCreateOnly ${key}`);
  const bytes = await readGuarded(guarded);
  if (target.has(key)) return { status: 'exists' };
  const token = target.write(key, bytes, guarded.declared.contentType ?? 'application/octet-stream');
  target.maybeFail('putStreamCreateOnly', key, 'after');
  return { status: 'created', token };
}

/** An object as the memory store holds it. */
interface Held {
  body: Buffer;
  token: string;
  contentType: string;
}

/**
 * readBounded(): the held object's length is checked, and admitted by the caller, before it is copied; a larger
 * or refused one is never copied.
 */
function heldWithin(key: string, object: Held | undefined, maxBytes: number, options: BoundedReadOptions) {
  if (!object) return { status: 'missing' } satisfies BoundedReadResult;
  const size = object.body.byteLength;
  if (size > maxBytes || !admitted(key, options, size))
    return { status: 'too_large', size } satisfies BoundedReadResult;
  const body = Buffer.from(object.body);
  return { status: 'ok', body, token: object.token, contentType: object.contentType } satisfies BoundedReadResult;
}

/** What the memory store's bounded read uses of it. */
interface BoundedReadsOf {
  objects: Map<string, Held>;
  log: Array<[Op, string]>;
  maybeFail(op: Op, key: string, when: Fault['when']): void;
}

/** The store's readBounded, logged; a bounded read is a get for injected faults. */
function boundedReads({ objects, log, maybeFail }: BoundedReadsOf) {
  return async (key: string, maxBytes: number, options: BoundedReadOptions = {}): Promise<BoundedReadResult> => {
    log.push(['readBounded', key]);
    if (options.signal?.aborted) throw deadlinePassed(key);
    maybeFail('get', key, 'before');
    return heldWithin(key, objects.get(key), maxBytes, options);
  };
}

export function createMemoryStore(): MemoryStore {
  const objects = new Map<string, Held>();
  let counter = 0;
  const faults = createFaults();
  const maybeFail = faults.maybeFail;
  const log: Array<[Op, string]> = [];

  function write(key: string, bytes: Uint8Array, contentType: string): string {
    const body = Buffer.from(bytes);
    const token = tokenFor(body, ++counter);
    objects.set(key, { body, token, contentType });
    return token;
  }

  return {
    kind: 'memory',
    async get(key): Promise<GetResult> {
      log.push(['get', key]);
      maybeFail('get', key, 'before');
      const object = objects.get(key);
      return object
        ? { status: 'ok', body: Buffer.from(object.body), token: object.token, contentType: object.contentType }
        : { status: 'missing' };
    },
    async head(key): Promise<HeadResult> {
      log.push(['head', key]);
      maybeFail('head', key, 'before');
      return factsOf(objects.get(key));
    },
    async getStream(key, { range } = {}): Promise<StreamResult> {
      log.push(['getStream', key]);
      maybeFail('getStream', key, 'before');
      const object = objects.get(key);
      if (!object) return { status: 'missing' };
      const facts = { token: object.token, contentType: object.contentType };
      return streamFromBytes(object.body, facts, range, (part) => Buffer.from(part));
    },
    readBounded: boundedReads({ objects, log, maybeFail }),
    async putCreateOnly(key, bytes, contentType = 'application/octet-stream'): Promise<PutCreateOnlyResult> {
      log.push(['putCreateOnly', key]);
      maybeFail('putCreateOnly', key, 'before');
      if (objects.has(key)) return { status: 'exists' };
      const token = write(key, bytes, contentType);
      maybeFail('putCreateOnly', key, 'after');
      return { status: 'created', token };
    },
    putStreamCreateOnly(key, body, options): Promise<PutCreateOnlyResult> {
      log.push(['putStreamCreateOnly', key]);
      return putStreamed({ has: (k) => objects.has(k), write, maybeFail }, key, body, options);
    },
    async putIfMatch(key, bytes, token, contentType = 'application/json'): Promise<PutIfMatchResult> {
      log.push(['putIfMatch', key]);
      maybeFail('putIfMatch', key, 'before');
      const current = objects.get(key);
      if (!current) return { status: 'missing' };
      if (current.token !== token) return { status: 'precondition_failed' };
      const newToken = write(key, bytes, contentType);
      maybeFail('putIfMatch', key, 'after');
      return { status: 'ok', token: newToken };
    },
    ...loggedMultipart(
      memoryMultipart({ has: (k) => objects.has(k), write, tokenFor: (b) => tokenFor(b, ++counter) }),
      log,
    ),
    // Test controls (not part of the store interface).
    injectFault(fault: Fault) {
      faults.inject(fault);
    },
    clearFaults() {
      faults.clear();
    },
    keys() {
      return [...objects.keys()].sort();
    },
    log,
  };
}

// The multipart members, each call logged with its key.
function loggedMultipart<T extends MultipartStore>(members: T, log: Array<[Op, string]>): T {
  return {
    ...members,
    createMultipart: (key, options) => {
      log.push(['createMultipart', key]);
      return members.createMultipart(key, options);
    },
    putPart: (key, id, n, body, options) => {
      log.push(['putPart', key]);
      return members.putPart(key, id, n, body, options);
    },
    completeMultipartCreateOnly: (key, id, parts) => {
      log.push(['completeMultipart', key]);
      return members.completeMultipartCreateOnly(key, id, parts);
    },
    abortMultipart: (key, id) => {
      log.push(['abortMultipart', key]);
      return members.abortMultipart(key, id);
    },
  };
}
