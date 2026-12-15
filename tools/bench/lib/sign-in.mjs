// The owner's first sign-in on the bench server, then a CLI token by the device flow, both over HTTP as a
// browser and the CLI do them (test/server/one-port-flow.js does the same with the real CLI).
import { cookiesOf, request, textOf } from './http.mjs';

const OWNER_LINK = /one-time sign-in link \([^)]*\): (\S+)/;

/** The session cookie from the owner's one-time link in the first start's log. */
export async function ownerSession(target, startLog) {
  const link = OWNER_LINK.exec(startLog)?.[1];
  if (!link) throw new Error('the first start printed no owner sign-in link');
  if (new URL(link).origin !== target.origin) throw new Error(`the sign-in link is not on ${target.origin}`);
  const response = await request(target.port, link);
  const session = cookiesOf(response).find((cookie) => cookie.includes('session_token='));
  if (response.status !== 302 || !session) throw new Error(`signing in with the link failed: HTTP ${response.status}`);
  return session;
}

async function postJson(target, route, body) {
  const response = await request(target.port, `${target.origin}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: JSON.parse(textOf(response) || '{}') };
}

/** Approves the device code in the "browser" with the owner's session. */
async function approveDevice(target, session, userCode) {
  const url = `${target.origin}/device?code=${encodeURIComponent(userCode)}`;
  const page = await request(target.port, url, { headers: { cookie: session } });
  const csrf = /name="csrf" value="([^"]+)"/.exec(textOf(page))?.[1];
  if (page.status !== 200 || !csrf) throw new Error(`the device approval page failed: HTTP ${page.status}`);
  const approved = await request(target.port, `${target.origin}/device/approve`, {
    method: 'POST',
    headers: {
      cookie: [session, ...cookiesOf(page)].join('; '),
      origin: target.origin,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ csrf, code: userCode }).toString(),
  });
  if (approved.status !== 200) throw new Error(`approving the device code failed: HTTP ${approved.status}`);
}

/** A CLI token for the owner: device code, approval, token. */
export async function deviceToken(target, session) {
  const started = await postJson(target, '/api/auth/device/code', { client: 'foliwake-bench', host: 'bench' });
  if (started.status !== 200) throw new Error(`the device sign-in did not start: HTTP ${started.status}`);
  await approveDevice(target, session, started.json.user_code);
  const token = await postJson(target, '/api/auth/device/token', { device_code: started.json.device_code });
  if (token.status !== 200 || !token.json.access_token) throw new Error(`no token: HTTP ${token.status}`);
  return token.json.access_token;
}
