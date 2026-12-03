// The answers of `foliwake docker install`: each from its flag, else asked in a terminal, else its
// default, or a refusal where there is none (exit 2, nothing written). Secrets (the S3 key, OTLP
// headers) are asked hidden, or without a terminal taken from this command's environment; never
// from a flag. Nothing here changes Docker or the disk.
import { type CachePlan, applyCache, chooseCache } from './cache-plan.js';
import net from 'node:net';

import { traceUrlTemplateProblem } from '../observability/trace-link.js';
import { askerOf } from './asker.js';
import { type Asker, type DockerContext, DockerUsageError } from './context.js';
import { DEFAULT_IMAGE } from './compose-file.js';
import { DEFAULT_INSTANCE, type Instance, TRACES_MODES, type TracesMode, dataVolume, discoverInstances, foreignUse, instanceNameProblem } from './instance.js';
import { DEFAULT_JAEGER_PORT, DEFAULT_PORT, firstFreePort, parsePort, portProblem, portsInUse } from './ports.js';
import type { EnvValues } from './env-keys.js';

export interface InstallRequest {
  name?: string;
  port?: string;
  bind?: string;
  publicOrigin?: string;
  domain?: string;
  ownerEmail?: string;
  storage?: string;
  storageEndpoint?: string;
  storageRegion?: string;
  storageBucket?: string;
  storageCreateBuckets?: boolean;
  traces?: string;
  jaegerStore?: string;
  jaegerPort?: string;
  otlpEndpoint?: string;
  traceUrlTemplate?: string;
  image?: string;
  /** `none` (default) or `varnish` (cache-plan.ts). */
  cache?: string;
  cachePort?: string;
}

export type StoragePlan =
  | { kind: 'volume' }
  | {
      kind: 's3';
      endpoint: string;
      region: string;
      bucket: string;
      createBuckets: boolean;
      accessKeyId: string;
      secretKey: string;
    };

export interface InstallPlan {
  name: string;
  image: string;
  bind: string;
  port: number;
  publicOrigin: string;
  domain: string | null;
  ownerEmail: string | null;
  /** The instance's data volume exists already (kept by `remove`): its sites and accounts are used. */
  reuseData: boolean;
  storage: StoragePlan;
  traces: TracesMode;
  jaeger: { store: 'memory' | 'badger'; port: number } | null;
  otlp: { endpoint: string; headers: string | null } | null;
  /** With --traces external: the collector's trace page (FOLIWAKE_TRACE_URL_TEMPLATE), if given. */
  traceUrl?: string | null;
  /** A Varnish of the instance (cache-plan.ts); absent: none. */
  cache?: CachePlan;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Why `value` is not an http(s) origin without a path, or null. */
export function originProblem(value: string): string | null {
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  const bare = url !== null && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  if (url !== null && ['http:', 'https:'].includes(url.protocol) && bare && !value.endsWith('/')) return null;
  return `"${value}" is not an http(s) origin such as https://foliwake.example.com (no path, no trailing slash).`;
}

const HTTP_ADDRESS = /^https?:\/\/\S+$/;
const httpAddressProblem = (value: string): string | undefined => (HTTP_ADDRESS.test(value) ? undefined : 'An http(s) address');

const refuse = (message: string): never => {
  throw new DockerUsageError(message);
};

/** A flag value, else a question in a terminal, else the default (null: refused with `missing`). */
async function pick<T>(ctx: DockerContext, given: T | undefined, ask: (asker: Asker) => Promise<T>, fallback: T | null, missing?: string): Promise<T> {
  if (given !== undefined) return given;
  if (ctx.interactive) return ask(askerOf(ctx));
  if (fallback !== null) return fallback;
  return refuse(missing ?? 'A value is missing.');
}

async function chooseName(ctx: DockerContext, request: InstallRequest, instances: Instance[]): Promise<{ name: string; reuseData: boolean }> {
  const running = instances.filter((instance) => instance.containers.length);
  const taken = new Set(running.map((instance) => instance.name));
  const validate = (value: string): string | undefined => {
    const problem = instanceNameProblem(value);
    if (problem) return problem;
    return taken.has(value) ? `Instance ${value} exists already.` : undefined;
  };
  const askName = (asker: Asker) => asker.text('Instance name', { initial: DEFAULT_INSTANCE, validate });
  const name = await pick(ctx, request.name, askName, DEFAULT_INSTANCE);
  const problem = instanceNameProblem(name);
  if (problem) refuse(problem);
  if (taken.has(name)) {
    refuse(
      `Instance ${name} exists already on this Docker engine. Change it with \`foliwake docker configure ` +
      `${name}\` or \`update ${name}\`, or remove it first.`,
    );
  }
  const foreign = await foreignUse(ctx, name);
  if (foreign) {
    refuse(`The name ${name} is taken on this Docker engine by something that is not a Foliwake instance (${foreign}); it is left alone. Choose another name.`);
  }
  const earlier = instances.find((instance) => instance.name === name);
  const kept = earlier?.volumes.some((volume) => volume.name === dataVolume(name)) ?? false;
  if (!kept) return { name, reuseData: false };
  ctx.err(`The data volume ${dataVolume(name)} of an earlier instance ${name} exists (kept by \`remove\`).`);
  if (ctx.interactive) {
    const question = `Use its sites and accounts? (No: stop here; delete it with \`foliwake docker remove ${name} --delete-data\`)`;
    const reuse = await askerOf(ctx).confirm(question, true);
    if (!reuse) refuse('Nothing was changed.');
  }
  return { name, reuseData: true };
}

async function choosePort(ctx: DockerContext, request: InstallRequest, used: Map<number, string>, bind: string): Promise<number> {
  const free = await firstFreePort(ctx, used, bind, DEFAULT_PORT);
  if (request.port !== undefined) {
    const port = parsePort(request.port) ?? refuse(`--port must be a port number (1–65535); got ${JSON.stringify(request.port)}.`);
    const problem = await portProblem(ctx, used, bind, port);
    if (!problem) return port;
    if (!ctx.interactive) {
      const hint = free ? ` ${free} is free: --port ${free}.` : '';
      return refuse(`Port ${problem}.${hint}`);
    }
    if (free && (await askerOf(ctx).confirm(`Port ${problem}; use ${free}?`, true))) return free;
    return refuse('Nothing was changed.');
  }
  if (!ctx.interactive) return free ?? refuse(`No free port from ${DEFAULT_PORT}; choose one with --port.`);
  const message = `Port on this computer${free ? ` (${free} is free)` : ''}`;
  const validate = (value: string) => (parsePort(value) ? undefined : 'A port number, 1–65535');
  for (let initial = free ?? DEFAULT_PORT; ;) {
    const typed = await askerOf(ctx).text(message, { initial: String(initial), validate });
    const port = parsePort(typed) as number;
    const problem = await portProblem(ctx, used, bind, port);
    if (!problem) return port;
    const next = await firstFreePort(ctx, used, bind, port + 1);
    if (next && (await askerOf(ctx).confirm(`Port ${problem}; use ${next}?`, true))) return next;
    initial = next ?? port;
  }
}

const STORAGE_CHOICES = [
  { value: 'volume', label: 'The data volume', hint: 'single machine' },
  { value: 's3', label: 'S3-compatible storage', hint: 'S3, R2, MinIO' },
];

async function chooseStorage(ctx: DockerContext, request: InstallRequest): Promise<StoragePlan> {
  const kind = await pick(ctx, request.storage, (asker) => asker.select('Where to keep the sites', STORAGE_CHOICES, 'volume'), 'volume');
  if (kind === 'volume') return { kind };
  if (kind !== 's3') refuse(`--storage must be volume or s3; got ${JSON.stringify(kind)}.`);
  const askEndpoint = (asker: Asker) => asker.text('S3 endpoint (https://…)', { validate: httpAddressProblem });
  const endpoint = await pick(ctx, request.storageEndpoint, askEndpoint, null, '--storage s3 needs --storage-endpoint.');
  if (!HTTP_ADDRESS.test(endpoint)) refuse(`--storage-endpoint must be an http(s) address; got ${JSON.stringify(endpoint)}.`);
  const askRegion = (asker: Asker) => asker.text('Region (`auto` on R2)', { initial: 'us-east-1' });
  const region = await pick(ctx, request.storageRegion, askRegion, 'us-east-1');
  const askBucket = (asker: Asker) => asker.text('Bucket name of each site', { initial: 'foliwake-{org}-{site}' });
  const bucket = await pick(ctx, request.storageBucket, askBucket, 'foliwake-{org}-{site}');
  const askCreate = (asker: Asker) => asker.confirm('May the key create buckets?', true);
  const createBuckets = await pick(ctx, request.storageCreateBuckets, askCreate, true);
  const fromEnv = (key: string) => (ctx.env[key] ? ctx.env[key] : undefined);
  const keyMissing =
    'The S3 key is read from FOLIWAKE_STORAGE_ACCESS_KEY_ID and FOLIWAKE_STORAGE_SECRET_ACCESS_KEY in ' +
    'the environment of this command (never from a flag); set both.';
  const accessKeyId = await pick(ctx, fromEnv('FOLIWAKE_STORAGE_ACCESS_KEY_ID'), (asker) => asker.secret('Access key id'), null, keyMissing);
  const secretMissing = 'The S3 secret is read from FOLIWAKE_STORAGE_SECRET_ACCESS_KEY in the environment of this command (never from a flag).';
  const secretKey = await pick(ctx, fromEnv('FOLIWAKE_STORAGE_SECRET_ACCESS_KEY'), (asker) => asker.secret('Secret access key'), null, secretMissing);
  return { kind: 's3', endpoint, region, bucket, createBuckets, accessKeyId, secretKey };
}

const TRACES_CHOICES = [
  { value: 'none' as const, label: 'Off' },
  { value: 'jaeger' as const, label: 'Jaeger beside the server', hint: 'UI on this computer only' },
  { value: 'external' as const, label: 'My own OTLP collector' },
];

const JAEGER_STORE_CHOICES = [
  { value: 'memory', label: 'In memory', hint: 'until a restart' },
  { value: 'badger', label: 'On disk, a week' },
];

type TracesPlan = Pick<InstallPlan, 'traces' | 'jaeger' | 'otlp' | 'traceUrl'>;

/** Traces to your own collector: its endpoint, headers (secret) and trace page. */
async function chooseExternal(ctx: DockerContext, request: InstallRequest): Promise<TracesPlan> {
  const askEndpoint = (asker: Asker) => asker.text('OTLP/HTTP endpoint (https://…)', { validate: httpAddressProblem });
  const endpoint = await pick(ctx, request.otlpEndpoint, askEndpoint, null, '--traces external needs --otlp-endpoint.');
  if (!HTTP_ADDRESS.test(endpoint)) refuse(`--otlp-endpoint must be an http(s) address; got ${JSON.stringify(endpoint)}.`);
  let headers = ctx.env.OTEL_EXPORTER_OTLP_HEADERS ?? '';
  if (!headers && ctx.interactive) {
    headers = await askerOf(ctx).secret('OTLP headers (key=value,…; Enter for none)', { optional: true });
  }
  const traceUrl = request.traceUrlTemplate || null;
  const problem = traceUrl === null ? null : traceUrlTemplateProblem(traceUrl);
  if (problem) refuse(`--trace-url-template: ${problem}`);
  return { traces: 'external', jaeger: null, otlp: { endpoint, headers: headers || null }, traceUrl };
}

async function chooseTraces(ctx: DockerContext, request: InstallRequest, used: Map<number, string>): Promise<TracesPlan> {
  const askTraces = (asker: Asker) => asker.select('Traces', TRACES_CHOICES, 'none');
  const traces = await pick(ctx, request.traces as TracesMode | undefined, askTraces, 'none');
  if (!TRACES_MODES.includes(traces)) refuse(`--traces must be none, jaeger or external; got ${JSON.stringify(traces)}.`);
  if (request.traceUrlTemplate !== undefined && traces !== 'external') {
    refuse('--trace-url-template goes with --traces external (with Jaeger the CLI sets it).');
  }
  if (traces === 'none') return { traces, jaeger: null, otlp: null };
  if (traces === 'external') return chooseExternal(ctx, request);
  const askStore = (asker: Asker) => asker.select('Keep traces', JAEGER_STORE_CHOICES, 'memory');
  const store = await pick(ctx, request.jaegerStore, askStore, 'memory');
  if (store !== 'memory' && store !== 'badger') refuse(`--jaeger-store must be memory or badger; got ${JSON.stringify(store)}.`);
  let port: number | null;
  if (request.jaegerPort !== undefined) {
    port = parsePort(request.jaegerPort) ?? refuse(`--jaeger-port must be a port number; got ${JSON.stringify(request.jaegerPort)}.`);
    const problem = await portProblem(ctx, used, '127.0.0.1', port);
    if (problem) refuse(`Jaeger UI port ${problem}; choose another with --jaeger-port.`);
  } else {
    port = await firstFreePort(ctx, used, '127.0.0.1', DEFAULT_JAEGER_PORT);
  }
  if (port === null) refuse(`No free port from ${DEFAULT_JAEGER_PORT} for the Jaeger UI; choose one with --jaeger-port.`);
  const jaeger = { store: store as 'memory' | 'badger', port: port as number };
  return { traces, jaeger, otlp: { endpoint: 'http://jaeger:4318', headers: null } };
}

const BIND_CHOICES = [
  { value: '127.0.0.1', label: 'This computer only', hint: '127.0.0.1' },
  { value: '0.0.0.0', label: 'Everywhere', hint: '0.0.0.0; put HTTPS in front' },
];

/** The public address, and the domain of the sites when that address is not this computer. */
async function chooseAddress(ctx: DockerContext, request: InstallRequest, port: number): Promise<{ publicOrigin: string; domain: string | null }> {
  const defaultOrigin = `http://localhost:${port}`;
  const askOrigin = (asker: Asker) =>
    asker.text('Public address (browsers and `foliwake login`)', {
      initial: defaultOrigin,
      validate: (value) => originProblem(value) ?? undefined,
    });
  const publicOrigin = await pick(ctx, request.publicOrigin, askOrigin, defaultOrigin);
  const originError = originProblem(publicOrigin);
  if (originError) refuse(originError);
  const host = new URL(publicOrigin).hostname;
  if (LOCAL_HOSTS.has(host)) return { publicOrigin, domain: request.domain ?? null };
  const askDomain = (asker: Asker) => asker.text('Domain of the sites (<site>.live.<domain>)', { initial: host });
  const domain = await pick(ctx, request.domain, askDomain, host);
  return { publicOrigin, domain: domain || null };
}

/** The owner's e-mail; not needed when the data volume (with its owner) is reused. */
async function chooseOwner(ctx: DockerContext, request: InstallRequest, reuseData: boolean): Promise<string | null> {
  if (reuseData && request.ownerEmail === undefined) return null;
  const askOwner = (asker: Asker) =>
    asker.text('Owner e-mail (the first account; no mail is sent)', {
      validate: (value) => (EMAIL.test(value) ? undefined : 'An e-mail address'),
    });
  const ownerEmail = await pick(ctx, request.ownerEmail, askOwner, null, 'The first start needs the owner account: pass --owner-email.');
  if (!EMAIL.test(ownerEmail)) refuse(`--owner-email must be an e-mail address; got ${JSON.stringify(ownerEmail)}.`);
  return ownerEmail;
}

/** All answers of an install, or a refusal; asks in a terminal only for what the flags left open. */
export async function planInstall(ctx: DockerContext, request: InstallRequest): Promise<InstallPlan> {
  const instances = await discoverInstances(ctx);
  const used = portsInUse(instances);
  const { name, reuseData } = await chooseName(ctx, request, instances);
  const askBind = (asker: Asker) => asker.select('Reachable from', BIND_CHOICES, '127.0.0.1');
  const bind = await pick(ctx, request.bind, askBind, '127.0.0.1');
  if (!net.isIP(bind)) refuse(`--bind must be an IP address such as 127.0.0.1 or 0.0.0.0; got ${JSON.stringify(bind)}.`);
  const port = await choosePort(ctx, request, used, bind);
  // Reserved for the server, so the Jaeger UI below never gets the same port.
  used.set(port, `${name} (its server)`);
  const { publicOrigin, domain } = await chooseAddress(ctx, request, port);
  proxyTrustOf(ctx, publicOrigin, bind); // only its warning: planEnv writes the value
  const ownerEmail = await chooseOwner(ctx, request, reuseData);
  const storage = await chooseStorage(ctx, request);
  const traces = await chooseTraces(ctx, request, used);
  const cache = await chooseCache(ctx, request, used, bind);
  // Never asked: a newcomer has no reason to change it; --image pins a version or a local build.
  const image = request.image ?? DEFAULT_IMAGE;
  return { name, image, bind, port, publicOrigin, domain, ownerEmail, reuseData, storage, ...traces, cache };
}

const LOOPBACK_BINDS = new Set(['127.0.0.1', '::1']);

/**
 * FOLIWAKE_TRUST_PROXY: '1' (believe X-Forwarded-For) for a public address that is not this computer,
 * so an HTTPS proxy is in front, and only on a loopback port, which nothing but a proxy on this
 * computer reaches. On a port open to other networks a client could name any address there and
 * dodge the per-client sign-in limits, so it stays ''. install and configure both use it.
 */
export function trustProxyFor(publicOrigin: string, bind: string): string {
  return LOCAL_HOSTS.has(new URL(publicOrigin).hostname) || !LOOPBACK_BINDS.has(bind) ? '' : '1';
}

/** trustProxyFor, saying so when a public address keeps the trust off because its port is open. */
export function proxyTrustOf(ctx: DockerContext, publicOrigin: string, bind: string): string {
  const trust = trustProxyFor(publicOrigin, bind);
  if (!trust && !LOCAL_HOSTS.has(new URL(publicOrigin).hostname)) {
    ctx.err(
      `The port is open on ${bind}, so FOLIWAKE_TRUST_PROXY is not set: a client reaching it directly could ` +
        'name any address in X-Forwarded-For. Sign-in limits then count the proxy as one client for every ' +
        'browser. Bind to 127.0.0.1 (--bind) with the HTTPS proxy on this computer to have it set.',
    );
  }
  return trust;
}

/** The trace page of an operation in the instance's own Jaeger UI (FOLIWAKE_TRACE_URL_TEMPLATE). */
export const jaegerTraceUrl = (port: number): string => `http://127.0.0.1:${port}/trace/{traceId}`;

/** The .env values of a plan. */
export function planEnv(plan: InstallPlan): EnvValues {
  const values: EnvValues = {
    FOLIWAKE_INSTANCE: plan.name,
    FOLIWAKE_TRACES: plan.traces,
    FOLIWAKE_IMAGE: plan.image,
    FOLIWAKE_BIND: plan.bind,
    FOLIWAKE_HOST_PORT: String(plan.port),
    FOLIWAKE_PUBLIC_ORIGIN: plan.publicOrigin,
    FOLIWAKE_DOMAIN: plan.domain ?? '',
    FOLIWAKE_TRUST_PROXY: trustProxyFor(plan.publicOrigin, plan.bind),
    FOLIWAKE_OWNER_EMAIL: plan.ownerEmail ?? '',
  };
  if (plan.storage.kind === 's3') {
    Object.assign(values, {
      FOLIWAKE_STORAGE_ENDPOINT: plan.storage.endpoint,
      FOLIWAKE_STORAGE_REGION: plan.storage.region,
      FOLIWAKE_STORAGE_BUCKET: plan.storage.bucket,
      FOLIWAKE_STORAGE_CREATE_BUCKETS: plan.storage.createBuckets ? '1' : '0',
      FOLIWAKE_STORAGE_ACCESS_KEY_ID: plan.storage.accessKeyId,
      FOLIWAKE_STORAGE_SECRET_ACCESS_KEY: plan.storage.secretKey,
    });
  }
  if (plan.otlp) {
    values.OTEL_EXPORTER_OTLP_ENDPOINT = plan.otlp.endpoint;
    if (plan.otlp.headers) values.OTEL_EXPORTER_OTLP_HEADERS = plan.otlp.headers;
    values.FOLIWAKE_ENVIRONMENT = plan.name;
  }
  if (plan.traceUrl) values.FOLIWAKE_TRACE_URL_TEMPLATE = plan.traceUrl;
  if (plan.cache) applyCache(values, plan.cache);
  if (plan.jaeger) {
    values.JAEGER_CONFIG = plan.jaeger.store;
    values.JAEGER_UI_PORT = String(plan.jaeger.port);
    values.FOLIWAKE_TRACE_URL_TEMPLATE = jaegerTraceUrl(plan.jaeger.port);
  }
  return values;
}

/** One line of what will be installed (no secret). */
export function planSummary(plan: InstallPlan): string {
  let data = `data volume ${dataVolume(plan.name)}`;
  if (plan.reuseData) data = `existing ${data}`;
  else if (plan.storage.kind === 's3') data = `S3 ${plan.storage.endpoint}`;
  const traces = plan.jaeger ? `Jaeger http://127.0.0.1:${plan.jaeger.port}` : plan.otlp ? `OTLP ${plan.otlp.endpoint}` : 'no traces';
  const cache = plan.cache?.cachePort ? ` · Varnish ${plan.bind}:${plan.cache.cachePort}` : '';
  const address = `${plan.publicOrigin} (${plan.bind}:${plan.port})`;
  return `instance ${plan.name} · ${address} · ${data} · ${traces}${cache} · ${plan.image}`;
}
