// Answers for the S3 bounded-read tests: real answers whose bodies are given only when the reader pulls,
// counting pulls, bytes and cancellations, and made-up answers for a store with no server behind it.
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

const KiB = 1024;

/** A body that gives `bytes` in pieces of `piece` bytes, one piece per pull, and counts what it gave. */
export function demandBody(bytes, piece = 4 * KiB) {
  const meter = { pulls: 0, given: 0, cancels: 0 };
  let offset = 0;
  const pull = (controller) => {
    meter.pulls += 1;
    if (offset >= bytes.length) return controller.close();
    const part = bytes.subarray(offset, offset + piece);
    offset += part.length;
    meter.given += part.length;
    controller.enqueue(new Uint8Array(part));
  };
  const cancel = () => {
    meter.cancels += 1;
  };
  const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  return { stream, meter };
}

/** A fetch whose GET answers keep their status and headers, with `body(response)` in place of their body. */
export function answeringWith(body) {
  const seen = { ranges: [] };
  async function fetchReplaced(input, init) {
    const request = new Request(input, init);
    const response = await fetch(request);
    if (request.method !== 'GET') return response;
    seen.ranges.push(request.headers.get('range'));
    const replaced = await body(response);
    return new Response(replaced.stream, {
      status: replaced.status ?? response.status,
      headers: replaced.headers ?? response.headers,
    });
  }
  return { fetchReplaced, seen };
}

/** The real answer's body, given on demand. */
export async function onDemand(response, meters) {
  const real = Buffer.from(await response.arrayBuffer());
  const { stream, meter } = demandBody(real);
  meters.push(meter);
  return { stream };
}

/** A store whose every request is answered by `answer(request)`, recording the requests. */
export function madeUpStore(answer) {
  const requests = [];
  const fetchAnswer = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    return answer(request);
  };
  const config = { endpoint: 'http://127.0.0.1:9', bucket: 'made-up', accessKeyId: 'k', secretAccessKey: 's' };
  return { store: createS3Store({ ...config, fetch: fetchAnswer, throttleRetries: 0 }), requests };
}

/**
 * A body that gives `first` and then nothing; `cancel` runs when it is cancelled, `stalled` when it stalls. With
 * `ends`, it ends after `first` instead of stalling.
 */
export function stallingBody(first, cancel, stalled = () => {}, ends = false) {
  let given = false;
  const pull = (controller) => {
    if (given && ends) return controller.close();
    if (given) {
      stalled();
      return new Promise(() => {});
    }
    given = true;
    controller.enqueue(new Uint8Array(first));
  };
  return new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
}

/** One turn of the event loop. */
export const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
