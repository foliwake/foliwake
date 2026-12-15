// Core over HTTP, as the CLI speaks it on `/api/rpc` (tRPC's plain wire, no transformer, no batching):
// a query is `GET <path>?input=<JSON>`, a mutation `POST <path>` with the JSON input; the answer is
// `{ result: { data } }` or `{ error: { message, data } }`. The bench submits every operation this way,
// with a Bearer token from the device sign-in, exactly as a signed-in user's CLI does.
import { request, textOf } from './http.mjs';

/** The procedures the bench reads; every other one it calls is a mutation. */
const QUERIES = new Set([
  'sites.status',
  'sites.get',
  'sites.list',
  'sources.list',
  'channels.changes',
  'operations.get',
  'operations.wait',
  'operations.list',
  'whoami',
]);

/** The server refused or failed a call; `coreError` is the server's error object when it sent one. */
export class RpcError extends Error {
  constructor(procedure, message, coreError) {
    super(`${procedure}: ${coreError ? `${coreError.code}: ` : ''}${message}`);
    this.coreError = coreError;
  }
}

/** The answer's JSON, or a transport failure naming the status. */
function answerOf(procedure, response) {
  try {
    return JSON.parse(textOf(response));
  } catch {
    throw new RpcError(procedure, `HTTP ${response.status} without a tRPC answer`, null);
  }
}

function wireRequest(procedure, input, token) {
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json', 'x-foliwake-cli': 'foliwake-bench' };
  if (QUERIES.has(procedure)) {
    const query = input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`;
    return { path: `/api/rpc/${procedure}${query}`, options: { method: 'GET', headers } };
  }
  const body = JSON.stringify(input ?? {});
  return {
    path: `/api/rpc/${procedure}`,
    options: { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body },
  };
}

/**
 * A client of one server: `call(procedure, input)` resolves to the procedure's data. `guard.check()` runs before
 * every request; what it promises (and its one-second window) is in ownership.mjs, endpointGuard.
 */
export function rpcClient({ origin, port, token, timeoutMs = 120_000, guard }) {
  async function call(procedure, input) {
    await guard.check();
    const { path, options } = wireRequest(procedure, input, token);
    const response = await request(port, `${origin}${path}`, { ...options, timeoutMs });
    const answer = answerOf(procedure, response);
    if (answer.error) throw new RpcError(procedure, answer.error.message ?? 'error', answer.error.data?.coreError);
    return answer.result?.data;
  }
  return { call };
}
