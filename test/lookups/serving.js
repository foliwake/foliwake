// An origin over the store of a lookup site, for one test body. Not a test file.
import { startOrigin } from '@foliwake/origin/server';

/** Runs `body` with a `get` of an origin over the store; the origin is closed whatever happens. */
export async function served(store, body, options = {}) {
  const server = await startOrigin({ port: 0, log() {}, store, ...options });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, init = {}) => {
    const response = await fetch(origin + path, { redirect: 'manual', ...init });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: () => JSON.parse(text) };
  };
  try {
    return await body(get, origin);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

export const errorOf = ({ status, json }) => [status, json().error.code];
