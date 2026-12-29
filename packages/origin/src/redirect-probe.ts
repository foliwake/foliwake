import { REDIRECT_SCHEMA } from '@foliwake/release-formats/redirect-object';
import { REDIRECT_PROBE } from '@foliwake/release-formats/redirects';
import type { HandlerState } from './handler-state.js';
import { type Exchange, send } from './responses.js';

/** No draft facts or credentials. A protected preview keeps its normal Basic challenge. */
export async function redirectProbe(state: HandlerState, exchange: Exchange, path: string) {
  if (exchange.method !== 'HEAD' || path !== REDIRECT_PROBE) return false;
  const nonce = exchange.req.headers['x-foliwake-probe'];
  if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) return false;
  const broker = state.access?.redirect;
  const ready = broker ? await state.access?.redirectReady?.().catch(() => false) : state.boundedRedirectReads;
  if (!ready) {
    send(state, exchange, 503, { 'Cache-Control': 'no-store' }, '');
    return true;
  }
  const kind = broker ? 'worker' : 'origin';
  const value = [REDIRECT_SCHEMA, state.site, state.channel, nonce, kind].join(' ');
  exchange.res.setHeader('X-Foliwake-Redirects', value);
  if (state.authToken !== null) return false;
  send(state, exchange, 204, { 'Cache-Control': 'no-store' }, '');
  return true;
}
