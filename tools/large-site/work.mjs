// How much a piece of work looks at, in numbers that are the same on every machine: list entries visited, rows read
// from the state database, characters of JSON parsed and written, and requests and bytes of the store. Time says
// little on a shared runner; a search through all pages for each page shows in the first number at once.
//
// The built-in functions that walk a list are replaced while the work runs, so this is for tests and measurements in
// a process of their own. `for...of` over an array is not seen by itself, but the list it walks usually is, where it
// was made (Object.entries, map, filter). Walks inside Node.js itself are not counted.
import { StatementSync } from 'node:sqlite';

const OBJECT_WALKS = ['entries', 'keys', 'values', 'fromEntries'];
const ARRAY_WALKS = [
  'every',
  'filter',
  'find',
  'findIndex',
  'flatMap',
  'forEach',
  'includes',
  'indexOf',
  'map',
  'reduce',
  'some',
];

const lengthOf = (value) => value?.length ?? 0;

/** Every replaced function: where it is, and what one call of it adds. */
function countedCalls(work) {
  const walked = (list) => (work.visited += lengthOf(list));
  const objects = OBJECT_WALKS.map((name) => [
    Object,
    name,
    ([given], result) => walked(name === 'fromEntries' ? given : result),
  ]);
  const arrays = ARRAY_WALKS.map((name) => [Array.prototype, name, (args, result, list) => walked(list)]);
  return [
    ...objects,
    ...arrays,
    [StatementSync.prototype, 'all', (args, rows) => (work.rows += rows.length)],
    [StatementSync.prototype, 'get', (args, row) => (work.rows += row === undefined ? 0 : 1)],
    [JSON, 'parse', ([text]) => (work.parsed += lengthOf(text))],
    [JSON, 'stringify', (args, text) => (work.serialized += lengthOf(text))],
  ];
}

/** Replaces one function by itself plus `note`; returns what puts it back. */
function noteCalls([owner, name, note]) {
  const original = owner[name];
  const descriptor = Object.getOwnPropertyDescriptor(owner, name);
  function noted(...args) {
    const result = Reflect.apply(original, this, args);
    note(args, result, this);
    return result;
  }
  Object.defineProperty(owner, name, { ...descriptor, value: noted });
  return () => Object.defineProperty(owner, name, descriptor);
}

/** The store with every call counted into `work`: requests, and bytes sent and received. */
function countedStore(store, current) {
  const methods = ['get', 'head', 'getStream', 'readBounded', 'putCreateOnly', 'putIfMatch', 'putStreamCreateOnly'];
  const counted = Object.fromEntries(
    methods.map((name) => [
      name,
      async (key, ...rest) => {
        const result = await store[name](key, ...rest);
        const work = current();
        if (work) noteRequest(work, name, rest[0], result);
        return result;
      },
    ]),
  );
  return Object.assign(Object.create(store), { kind: store.kind }, counted);
}

function noteRequest(work, name, sent, result) {
  work.requests += 1;
  if (name.startsWith('put')) work.bytesUp += sent?.byteLength ?? 0;
  else work.bytesDown += result.body?.byteLength ?? 0;
}

const NOTHING = { visited: 0, rows: 0, parsed: 0, serialized: 0, requests: 0, bytesUp: 0, bytesDown: 0 };

/** A store to work with, and `measure(run)`: what `run` returned, its work and its milliseconds. */
export function workCounter(store) {
  let current = null;
  async function measure(run, { counting = true } = {}) {
    const work = { ...NOTHING };
    current = work;
    const restore = counting ? countedCalls(work).map(noteCalls) : [];
    const from = performance.now();
    try {
      const result = await run();
      return { result, work, ms: Math.round(performance.now() - from) };
    } finally {
      for (const putBack of restore) putBack();
      current = null;
    }
  }
  return { store: countedStore(store, () => current), measure };
}
