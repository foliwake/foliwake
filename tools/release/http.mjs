// One request of the release script. An answer that the caller did not name as good is an error with the method, the
// path and the status, never with a token.

const TIMEOUT_MS = 60_000;

/** `good`: the statuses that are no error, such as 404 where "not there" is an answer. */
export async function send(url, { method = 'GET', headers = {}, body, good = [200], timeoutMs = TIMEOUT_MS } = {}) {
  const { host, pathname } = new URL(url);
  const what = `${method} ${host}${pathname}`;
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetch(url, { method, headers, body, signal }).catch((error) => {
    throw new Error(`${what}: no answer (${error.cause?.code ?? error.name}).`);
  });
  if (good.includes(response.status)) return response;
  const text = await response.text().catch(() => '');
  throw new Error(`${what}: status ${response.status}. ${text.slice(0, 300)}`);
}
