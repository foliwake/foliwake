import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { redirectVersion } from '@foliwake/release-formats/redirect-object';
import { REDIRECT_PROBE } from '@foliwake/release-formats/redirects';
import type { Channel } from '../publish/records.js';
import type { CredentialedSite } from './config.js';
import { CONFIG_FILE_NAME } from './config-types.js';

type Endpoint = string | { url: string; host: string };

/** Only the installation supplies addresses. Never send a preview token or follow a redirect to another host. */
function probe(site: string, channel: Channel, endpoint: Endpoint, required: number): Promise<string | null> {
  const url = new URL(typeof endpoint === 'string' ? endpoint : endpoint.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.href !== url.origin + '/') return Promise.resolve(null);
  const client = url.protocol === 'https:' ? https : http;
  const nonce = randomBytes(16).toString('hex');
  const host = typeof endpoint === 'string' ? url.host : endpoint.host;
  if (typeof host !== 'string' || !host) return Promise.resolve(null);
  const headers = { Host: host, 'X-Foliwake-Probe': nonce, 'Cache-Control': 'no-cache' };
  const requestHeaders = { ...headers, 'X-Foliwake-Redirect-Formats': 'max' };
  const options = { method: 'HEAD', headers: requestHeaders, signal: AbortSignal.timeout(5000) };
  return new Promise((resolve) => {
    const request = client.request(new URL(REDIRECT_PROBE, url), options, (response) => {
      response.resume();
      const challenge = channel === 'preview' && response.statusCode === 401;
      if (response.statusCode !== 204 && !challenge) return resolve(null);
      const value = response.headers['x-foliwake-redirects'];
      if (typeof value !== 'string') return resolve(null);
      const format = value.split(' ')[0];
      if (redirectVersion(format) < required) return resolve(null);
      const prefix = [format, site, channel, nonce].join(' ');
      const kind = ['origin', 'worker'].find((name) => value === prefix + ' ' + name);
      resolve(kind ?? null);
    });
    request.on('error', () => resolve(null));
    request.end();
  });
}

type Site = Pick<CredentialedSite, 'id' | 'cache' | 'configFile' | 'previewBaseHost' | 'liveHosts'>;

// Publishers can outlive a server and several installations can share a process. Keep each bound port
// only for the lifetime of its listener. The site's hosts come from the current configuration.
const listeners = new Map<string, Set<string>>();
const starting = new Map<string, Promise<void>>();

/** Recovery can reach its delivery check while the server is still opening its other listeners. */
export function startingRedirectListener(configFile: string) {
  const file = path.resolve(configFile);
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    finish = resolve;
  });
  starting.set(file, ready);
  return () => {
    if (starting.get(file) === ready) starting.delete(file);
    finish();
  };
}

export function registerRedirectListener(configFile: string, { address, port }: AddressInfo) {
  const file = path.resolve(configFile);
  const host = address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '::1' : address;
  const url = 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
  const urls = listeners.get(file) ?? new Set<string>();
  urls.add(url);
  listeners.set(file, urls);
  return () => {
    urls.delete(url);
    if (!urls.size) listeners.delete(file);
  };
}

// The image shares these settings with commands run in the container. Never guess a port or dial a site host.
function containerListener(file: string): string[] {
  const { FOLIWAKE_DEFAULT_CONFIG: config, FOLIWAKE_DATA_DIR: data } = process.env;
  if (!config || !data || !path.isAbsolute(data) || file !== config || file !== path.resolve(data, CONFIG_FILE_NAME)) {
    return [];
  }
  const { FOLIWAKE_LISTEN_HOST: host, FOLIWAKE_PORT: port } = process.env;
  if (!port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return [];
  if (host === '0.0.0.0' || host === '127.0.0.1') return [`http://127.0.0.1:${port}`];
  if (host === '::' || host === '::1') return [`http://[::1]:${port}`];
  return [];
}

function localEndpoints(site: Site, channel: Channel): Endpoint[] {
  if (!site.configFile) return [];
  const file = path.resolve(site.configFile);
  const urls = listeners.get(file) ?? containerListener(file);
  const hosts = channel === 'preview' ? [site.previewBaseHost] : site.liveHosts;
  return [...urls].flatMap((url) => hosts.map((host) => ({ url, host })));
}

function extras(site: Site, channel: Channel): Endpoint[] {
  const inventory = JSON.parse(process.env.FOLIWAKE_REDIRECT_ORIGINS?.trim() || '{}');
  const extra = inventory[site.id]?.[channel] ?? [];
  if (!Array.isArray(extra)) throw new TypeError();
  return extra;
}

function workerAdvice(site: Site) {
  return `Add the Cloudflare Worker URL to FOLIWAKE_REDIRECT_ORIGINS under "${site.id}".live and check its broker.`;
}

function missingListener(site: Site, channel: Channel) {
  return `No ${channel} listener is listed for "${site.id}". Run this operation through the server's core API.`;
}

const invalid = 'Check FOLIWAKE_REDIRECT_ORIGINS. Use a JSON map of sites and channels to lists of listener URLs.';

/** Known gaps still matter when an emergency or a retained table needs no network probe. */
export function redirectInventoryWarning(site: Site, channel: Channel) {
  try {
    if (extras(site, channel).length) return;
    const { provider, several } = site.cache;
    if (channel === 'live' && (provider === 'cloudflare' || several?.cloudflare)) return workerAdvice(site);
    if (!localEndpoints(site, channel).length) return missingListener(site, channel);
  } catch {
    return invalid;
  }
}

/** Check both the server's own routing and any additional listeners the installation names. */
export function redirectDelivery(site: Site) {
  return async (channel: Channel, explain: (message: string) => void = () => {}, required = 1): Promise<boolean> => {
    try {
      if (site.configFile) await starting.get(path.resolve(site.configFile));
      const endpoints = [...localEndpoints(site, channel), ...extras(site, channel)];
      const kinds = await Promise.all(endpoints.map((endpoint) => probe(site.id, channel, endpoint, required)));
      if (required > 1 && kinds.includes(null)) {
        explain('Update every origin, Worker and broker for prefix redirects, then check the listener list.');
        return false;
      }
      const { provider, several } = site.cache;
      if (channel === 'live' && (provider === 'cloudflare' || several?.cloudflare) && !kinds.includes('worker')) {
        explain(workerAdvice(site));
        return false;
      }
      if (!endpoints.length) {
        explain(missingListener(site, channel));
        return false;
      }
      if (kinds.includes(null)) {
        explain(`Check the ${channel} listener for "${site.id}" and any reserves in FOLIWAKE_REDIRECT_ORIGINS.`);
        return false;
      }
      if (channel === 'preview') return kinds.every((kind) => kind === 'origin');
      if (several?.varnish && !kinds.includes('origin')) {
        explain(`Add the origin behind Varnish to FOLIWAKE_REDIRECT_ORIGINS under "${site.id}".live.`);
        return false;
      }
      return true;
    } catch {
      explain(invalid);
      return false;
    }
  };
}
