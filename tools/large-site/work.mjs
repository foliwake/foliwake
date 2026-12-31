// How much a piece of work looks at, in numbers that are the same on every machine: members of lists visited, rows
// read from the state database, characters of JSON parsed and written, and requests and bytes of the store. Time says
// little on a shared runner; a search through all pages for each page shows in the first number at once.
//
// The built-in functions that walk a list are replaced while the work runs, so this is for tests and measurements in
// a process of their own. A search counts what it compared: it ends where it found something. Counted too is what a
// loop (`for...of`), a spread or a constructor takes from an array, a Map or a Set. Not seen: a loop by index or by
// `for...in`, the comparisons of a sort (a sort counts as one walk), copies such as `slice`, and work inside Node.js.
//
// The counter's own code takes no array apart (`[first] = list`) and loops by index: that would count itself.
import { StatementSync } from 'node:sqlite';

const OBJECT_WALKS = ['entries', 'keys', 'values', 'fromEntries'];
/** They visit every member. */
const WHOLE_WALKS = ['filter', 'flatMap', 'forEach', 'map', 'reduce', 'sort'];
/** They call their first argument for each member they look at, and may end early. */
const SEARCHES = ['every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some'];

const iteratorOf = (iterable) => Object.getPrototypeOf(iterable[Symbol.iterator]());
/** What gives a loop its next member. */
const ITERATORS = [iteratorOf([]), iteratorOf(new Map()), iteratorOf(new Set())];

const lengthOf = (value) => value?.length ?? 0;

/** Puts `make(original)` in the place of a function; returns what puts the original back. */
function replace(owner, name, make) {
  const descriptor = Object.getOwnPropertyDescriptor(owner, name);
  Object.defineProperty(owner, name, { ...descriptor, value: make(descriptor.value) });
  return () => Object.defineProperty(owner, name, descriptor);
}

/** The function plus `note` of its arguments, its result and what it was called on. */
const noting = (note) => (original) =>
  function noted(...args) {
    const result = Reflect.apply(original, this, args);
    note(args, result, this);
    return result;
  };

/** A search whose test counts each member it is asked about. */
const countedSearch = (work) => (original) =>
  function search(test, thisArg) {
    if (typeof test !== 'function') return Reflect.apply(original, this, [test, thisArg]);
    const counted = function counted(...member) {
      work.visited += 1;
      return Reflect.apply(test, this, member);
    };
    return Reflect.apply(original, this, [counted, thisArg]);
  };

/** How many members a search from the front compared: up to the one it found, or all. */
const comparedUntil = (index, list) => (index < 0 ? list.length : index + 1);

function countLists(work) {
  const walked = (count) => (work.visited += count);
  const { indexOf } = Array.prototype;
  const position = (list, value) => Reflect.apply(indexOf, list, [value]);
  const objects = OBJECT_WALKS.map((name) => {
    const walkedOf = (args, result) => walked(lengthOf(name === 'fromEntries' ? args[0] : result));
    return () => replace(Object, name, noting(walkedOf));
  });
  const wholes = WHOLE_WALKS.map((name) => () => {
    return replace(
      Array.prototype,
      name,
      noting((args, result, list) => walked(lengthOf(list))),
    );
  });
  const searches = SEARCHES.map((name) => () => replace(Array.prototype, name, countedSearch(work)));
  const compared = (args, result, list) => walked(comparedUntil(position(list, args[0]), list));
  const comparisons = ['includes', 'indexOf'].map((name) => () => {
    return replace(Array.prototype, name, noting(compared));
  });
  const collections = [Map, Set].map(({ prototype }) => () => {
    return replace(
      prototype,
      'forEach',
      noting((args, result, collection) => walked(collection.size)),
    );
  });
  const next = noting((args, { done }) => walked(done ? 0 : 1));
  const loops = ITERATORS.map((iterator) => () => replace(iterator, 'next', next));
  return [...objects, ...wholes, ...searches, ...comparisons, ...collections, ...loops];
}

function countDatabaseAndJson(work) {
  const rows = (count) => (work.rows += count);
  const parsed = (args) => (work.parsed += lengthOf(args[0]));
  const serialized = (args, text) => (work.serialized += lengthOf(text));
  return [
    () =>
      replace(
        StatementSync.prototype,
        'all',
        noting((args, found) => rows(found.length)),
      ),
    () =>
      replace(
        StatementSync.prototype,
        'get',
        noting((args, row) => rows(row === undefined ? 0 : 1)),
      ),
    () => replace(JSON, 'parse', noting(parsed)),
    () => replace(JSON, 'stringify', noting(serialized)),
  ];
}

/** Every counted function replaced; returns what puts all of them back. */
function startCounting(work) {
  const replacements = [...countLists(work), ...countDatabaseAndJson(work)];
  const restores = [];
  for (let n = 0; n < replacements.length; n += 1) restores[n] = replacements[n]();
  return () => {
    for (let n = restores.length - 1; n >= 0; n -= 1) restores[n]();
  };
}

/** The stream, with the bytes that pass through it counted as `name`. */
function countedStream(stream, work, name) {
  const count = new TransformStream({
    transform(chunk, controller) {
      work[name] += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  return stream.pipeThrough(count);
}

const isStream = (value) => value instanceof ReadableStream;

/** The arguments of a request, with the body it sends counted: bytes at once, a stream as it is read. */
function countedBody(work, args) {
  for (let n = 0; n < args.length; n += 1) {
    if (isStream(args[n])) args[n] = countedStream(args[n], work, 'bytesUp');
    else if (ArrayBuffer.isView(args[n])) work.bytesUp += args[n].byteLength;
  }
  return args;
}

/** The answer of a request, with the body it brings counted in the same way. */
function countedAnswer(work, answer) {
  if (isStream(answer?.stream)) return { ...answer, stream: countedStream(answer.stream, work, 'bytesDown') };
  work.bytesDown += answer?.body?.byteLength ?? 0;
  return answer;
}

const REQUESTS = [
  'get',
  'getIfNoneMatch',
  'head',
  'getStream',
  'readBounded',
  'putCreateOnly',
  'putIfMatch',
  'putStreamCreateOnly',
  'createMultipart',
  'putPart',
  'completeMultipartCreateOnly',
  'abortMultipart',
];

/** The store with each request counted. It has the members the store has, so a caller finds the same abilities. */
function countedStore(store, current) {
  const counted = Object.create(store);
  for (const name of REQUESTS.filter((request) => typeof store[request] === 'function')) {
    counted[name] = async (...args) => {
      const work = current();
      if (work === null) return Reflect.apply(store[name], store, args);
      work.requests += 1;
      return countedAnswer(work, await Reflect.apply(store[name], store, countedBody(work, args)));
    };
  }
  return counted;
}

const NOTHING = { visited: 0, rows: 0, parsed: 0, serialized: 0, requests: 0, bytesUp: 0, bytesDown: 0 };

/**
 * A store to work with, and `measure(run)`: what `run` returned, its work and its milliseconds. Requests are counted
 * for this store object only: work that opens the store again by its settings is not seen in `requests`, `bytesUp`
 * and `bytesDown`.
 */
export function workCounter(store) {
  let current = null;
  async function measure(run, { counting = true } = {}) {
    const work = { ...NOTHING };
    current = work;
    const stopCounting = counting ? startCounting(work) : () => {};
    const from = performance.now();
    try {
      const result = await run();
      return { result, work, ms: Math.round(performance.now() - from) };
    } finally {
      stopCounting();
      current = null;
    }
  }
  return { store: countedStore(store, () => current), measure };
}
