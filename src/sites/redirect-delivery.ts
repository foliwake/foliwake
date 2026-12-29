import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { REDIRECT_SCHEMA } from '@foliwake/release-formats/redirect-object';
import { REDIRECT_PROBE } from '@foliwake/release-formats/redirects';
import type { Channel } from '../publish/records.js';
import type { CredentialedSite } from './config.js';

type Endpoint = string | { url: string; host: string };

/** Only the installation supplies addresses. Never send a preview token or follow a redirect to another host. */
function probe(site: string, channel: Channel, endpoint: Endpoint): Promise<string | null> {
  const url = new URL(typeof endpoint === 'string' ? endpoint : endpoint.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.href !== url.origin + '/') return Promise.resolve(null);
  const client = url.protocol === 'https:' ? https : http;
  const nonce = randomBytes(16).toString('hex');
  const host = typeof endpoint === 'string' ? url.host : endpoint.host;
  if (typeof host !== 'string' || !host) return Promise.resolve(null);
  const headers = { Host: host, 'X-Foliwake-Probe': nonce, 'Cache-Control': 'no-cache' };
  const options = { method: 'HEAD', headers, signal: AbortSignal.timeout(5000) };
  return new Promise((resolve) => {
    const request = client.request(new URL(REDIRECT_PROBE, url), options, (response) => {
      response.resume();
      const challenge = channel === 'preview' && response.statusCode === 401;
      if (response.statusCode !== 204 && !challenge) return resolve(null);
      const value = response.headers['x-foliwake-redirects'];
      const prefix = [REDIRECT_SCHEMA, site, channel, nonce].join(' ');
      const kind = ['origin', 'worker'].find((name) => value === prefix + ' ' + name);
      resolve(kind ?? null);
    });
    request.on('error', () => resolve(null));
    request.end();
  });
}

/** Re-probe the complete operator inventory on each activation, including a recovered conditional write. */
export function redirectDelivery(site: Pick<CredentialedSite, 'id' | 'cache'>) {
  return async (channel: Channel): Promise<boolean> => {
    try {
      const inventory = JSON.parse(process.env.FOLIWAKE_REDIRECT_ORIGINS ?? '{}');
      const endpoints = inventory[site.id]?.[channel];
      if (!Array.isArray(endpoints) || !endpoints.length) return false;
      const kinds = await Promise.all(endpoints.map((endpoint) => probe(site.id, channel, endpoint)));
      if (kinds.includes(null)) return false;
      if (channel === 'preview') return kinds.every((kind) => kind === 'origin');
      const { provider, several } = site.cache;
      if ((provider === 'cloudflare' || several?.cloudflare) && !kinds.includes('worker')) return false;
      if (several?.varnish && !kinds.includes('origin')) return false;
      return true;
    } catch {
      return false;
    }
  };
}
