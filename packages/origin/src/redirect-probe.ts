import { PREFIX_SCHEMA, REDIRECT_SCHEMA, redirectVersion } from '@foliwake/release-formats/redirect-object';
import { REDIRECT_PROBE } from '@foliwake/release-formats/redirects';
import { SETTINGS_READER_LEVEL } from '@foliwake/release-formats/site-settings';
import type { HandlerState } from './handler-state.js';
import { type Exchange, send } from './responses.js';

/** No draft facts or credentials. A protected preview keeps its normal Basic challenge. */
export async function redirectProbe(state: HandlerState, exchange: Exchange, path: string) {
  if (exchange.method !== 'HEAD' || path !== REDIRECT_PROBE) return false;
  const nonce = exchange.req.headers['x-foliwake-probe'];
  if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) return false;
  const broker = state.access?.redirect;
  const maximum = redirectVersion(PREFIX_SCHEMA);
  const brokerVersion = broker && (await state.access?.redirectReady?.().catch(() => false));
  const ready = broker ? brokerVersion : state.boundedRedirectReads && maximum;
  if (!ready) {
    send(state, exchange, 503, { 'Cache-Control': 'no-store' }, '');
    return true;
  }
  const kind = broker ? 'worker' : 'origin';
  const negotiated = exchange.req.headers['x-foliwake-redirect-formats'] === 'max';
  const supportsPrefixes = typeof ready === 'number' && Number.isSafeInteger(ready) && ready >= maximum;
  const format = negotiated && supportsPrefixes ? PREFIX_SCHEMA : REDIRECT_SCHEMA;
  const identity = [state.site, state.channel, nonce, kind].join(' ');
  exchange.res.setHeader('X-Foliwake-Settings', `${SETTINGS_READER_LEVEL} ${identity}`);
  const value = `${format} ${identity}`;
  exchange.res.setHeader('X-Foliwake-Redirects', value);
  if (state.authToken !== null) return false;
  send(state, exchange, 204, { 'Cache-Control': 'no-store' }, '');
  return true;
}
