// `update` (pull and recreate; the data volume stays) and `configure` (change answers of
// `install`, then recreate). Both need the instance's files on this computer; both regenerate
// compose.yaml from the template of this CLI, so a newer CLI brings its template along.
import { traceUrlTemplateProblem } from '../observability/trace-link.js';
import { askerOf } from './asker.js';
import { backupInstance } from './backup.js';
import { applyCache, cacheOf, chooseCache } from './cache-plan.js';
import { composeFile } from './compose-file.js';
import { type DockerContext, DockerFailure, DockerUsageError } from './context.js';
import { jaegerTraceUrl, originProblem, proxyTrustOf } from './install-plan.js';
import { type PullPolicy, pullImage } from './install.js';
import { type Instance, TRACES_MODES, type TracesMode, containerOf } from './instance.js';
import { translatePortError } from './lifecycle.js';
import { parsePort, portProblem, portsInUse, firstFreePort, DEFAULT_JAEGER_PORT } from './ports.js';
import { discoverInstances, foreignUse } from './instance.js';
import { failureText } from './runner.js';
import type { EnvFile } from './env-block.js';
import type { EnvValues } from './env-keys.js';
import { writeVerified } from './env-verify.js';
import { composeArgs, composeEnv, instanceDir, readEnvFile, undoWrite } from './settings-files.js';

async function filesOf(ctx: DockerContext, instance: Instance): Promise<EnvFile> {
  const files = await readEnvFile(ctx.env, instance.name);
  if (!files) {
    throw new DockerUsageError(
      `The settings of ${instance.name} are not on this computer (${instanceDir(ctx.env, instance.name)}); ` +
      `\`update\` and \`configure\` need them. start, stop, restart, logs, link and remove work without ` +
      `them.`,
    );
  }
  return files;
}

const tracesOf = (files: EnvFile, instance: Instance): TracesMode => {
  const value = files.values.FOLIWAKE_TRACES ?? containerOf(instance, 'server')?.traces ?? 'none';
  return (TRACES_MODES as readonly string[]).includes(value) ? (value as TracesMode) : 'none';
};

/** The compose.yaml of the instance's settings (its traces and its cache). */
function composeFileOf(ctx: DockerContext, instance: Instance, files: EnvFile): Promise<string> {
  const traces = tracesOf(files, instance);
  return composeFile({ name: instance.name, traces, cliVersion: ctx.cliVersion, cache: cacheOf(files.values) });
}

async function writeAndUp(ctx: DockerContext, instance: Instance, files: EnvFile): Promise<void> {
  const compose = await composeFileOf(ctx, instance, files);
  await writeVerified(ctx, instance.name, { compose, env: files });
  const upArgs = composeArgs(ctx.env, instance.name, ['up', '-d', '--wait', '--wait-timeout', '180', '--remove-orphans']);
  const up = await ctx.docker.run(upArgs, { env: composeEnv(ctx.env) });
  if (up.code !== 0) {
    throw new DockerFailure(
      `${instance.name} did not start: ${translatePortError(failureText(up), instance.name)}\nSee \`foliwake ` +
      `docker logs ${instance.name}\`.`,
    );
  }
}

async function imageFacts(ctx: DockerContext, ref: string): Promise<{ id: string; digest: string | null } | null> {
  const result = await ctx.docker.run(['image', 'inspect', '--format', 'json', ref]);
  if (result.code !== 0) return null;
  const [image] = JSON.parse(result.stdout) as Array<{ Id: string; RepoDigests?: string[] }>;
  return image ? { id: image.Id, digest: image.RepoDigests?.[0] ?? null } : null;
}

const short = (id: string) => id.replace(/^sha256:/, '').slice(0, 12);

/**
 * Before the switch: a backup of the data volume (./backup.ts), unless the caller skips it. It runs in the
 * image the instance switches to (`image`, an id): a backup the old image cannot take still precedes the update.
 */
async function backupBeforeSwitch(ctx: DockerContext, instance: Instance, image: string, backup: boolean) {
  if (!containerOf(instance, 'server')) return;
  if (!backup) {
    ctx.err(`No backup was taken (--no-backup).`);
    return;
  }
  const file = await backupInstance(ctx, instance, undefined, image);
  ctx.out(`Backed up the data of ${instance.name} to ${file} before the update.`);
}

/**
 * After the switch: every site's caches drop their HTML, which the old engine composed
 * (`foliwake data refresh-caches` in the new server). A failure is reported; the update stands.
 */
async function refreshCaches(ctx: DockerContext, instance: Instance): Promise<void> {
  const exec = ['exec', '-T', 'foliwake', 'foliwake', 'data', 'refresh-caches'];
  const ran = await ctx.docker.run(composeArgs(ctx.env, instance.name, exec), { env: composeEnv(ctx.env) });
  for (const line of ran.stdout.trim().split('\n').filter(Boolean)) ctx.out(`  cache refresh ${line}`);
  if (ran.code !== 0) {
    ctx.err(`Some caches were not refreshed: ${failureText(ran)}`);
    ctx.err(`Run it again: foliwake docker exec ${instance.name} -- data refresh-caches`);
  }
}

/**
 * `update [--image REF] [--pull missing] [--no-backup]`: pull, compare; when the image changed, back up the
 * data volume, recreate, then refresh every site's cached HTML. A failed pull fails; `--pull missing`
 * (explicit) uses an image already on this engine, e.g. to roll back to a local build by its id.
 */
export async function runUpdate(
  ctx: DockerContext,
  instance: Instance,
  image: string | undefined,
  pull: PullPolicy = 'always',
  { backup = true }: { backup?: boolean } = {},
): Promise<number> {
  const files = await filesOf(ctx, instance);
  const server = containerOf(instance, 'server');
  if (image !== undefined) files.values.FOLIWAKE_IMAGE = image;
  const ref = files.values.FOLIWAKE_IMAGE as string;
  const compose = await composeFileOf(ctx, instance, files);
  const written = await writeVerified(ctx, instance.name, { compose, env: files });
  try {
    await pullImage(ctx, instance.name, ref, pull);
  } catch (error) {
    // A failed pull changes nothing: both files go back exactly as they were (an --image is not kept).
    await undoWrite(ctx.env, instance.name, written.previous);
    throw error;
  }
  const now = await imageFacts(ctx, ref);
  if (!now) throw new DockerFailure(`The image ${ref} is not on this engine after the pull.`);
  if (server && server.imageId === now.id && server.image === ref) {
    // Compose recreates the container only if its settings changed (a line added to .env).
    await writeAndUp(ctx, instance, files);
    ctx.out(`${instance.name} is already up to date (${ref} @${short(now.id)}); its settings are applied.`);
    return 0;
  }
  const before = server ? await imageFacts(ctx, server.imageId) : null;
  // A registry image rolls back by its digest (pulled again if need be); a local build only by its
  // id, which no registry has: that takes --pull missing.
  const previous = before?.digest ?? (server ? server.imageId : null);
  const rollbackPull = before?.digest ? '' : ' --pull missing';
  if (previous) files.values.FOLIWAKE_PREVIOUS_IMAGE = previous;
  await backupBeforeSwitch(ctx, instance, now.id, backup);
  await writeAndUp(ctx, instance, files);
  await refreshCaches(ctx, instance);
  ctx.out(
    `Updated ${instance.name}: ${server ? `${server.image} @${short(server.imageId)}` : '(no container)'} ` +
    `→ ${ref} @${short(now.id)}. The data volume is unchanged.`,
  );
  if (previous) ctx.out(`Roll back: foliwake docker update ${instance.name} --image ${previous}${rollbackPull}`);
  return 0;
}

export interface ConfigureRequest {
  traces?: string;
  port?: string;
  bind?: string;
  publicOrigin?: string;
  domain?: string;
  image?: string;
  jaegerStore?: string;
  jaegerPort?: string;
  otlpEndpoint?: string;
  /** The collector's trace page with `{traceId}`; '' removes it. Only with external traces. */
  traceUrlTemplate?: string;
  /** `none` or `varnish` (cache-plan.ts), with its port. */
  cache?: string;
  cachePort?: string;
}

/** --trace-url-template: set the collector's trace page, or remove it with ''. */
function applyTraceUrl(values: EnvValues, template: string | undefined): void {
  if (template === undefined) return;
  if (template === '') {
    delete values.FOLIWAKE_TRACE_URL_TEMPLATE;
    return;
  }
  const problem = traceUrlTemplateProblem(template);
  if (problem) throw new DockerUsageError(`--trace-url-template: ${problem}`);
  values.FOLIWAKE_TRACE_URL_TEMPLATE = template;
}

async function applyTraces(ctx: DockerContext, instance: Instance, values: EnvValues, request: ConfigureRequest, used: Map<number, string>): Promise<void> {
  const traces = request.traces as TracesMode;
  if (!TRACES_MODES.includes(traces)) throw new DockerUsageError(`--traces must be none, jaeger or external; got ${JSON.stringify(request.traces)}.`);
  const was = values.FOLIWAKE_TRACES;
  const previous = { store: values.JAEGER_CONFIG, port: values.JAEGER_UI_PORT ? parsePort(values.JAEGER_UI_PORT) : null };
  values.FOLIWAKE_TRACES = traces;
  delete values.JAEGER_CONFIG;
  delete values.JAEGER_UI_PORT;
  if (traces === 'none') {
    const traceKeys = [
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'OTEL_EXPORTER_OTLP_HEADERS',
      'FOLIWAKE_ENVIRONMENT',
      'FOLIWAKE_TRACE_URL_TEMPLATE',
    ] as const;
    for (const key of traceKeys) {
      delete values[key];
    }
    return;
  }
  // The link to this instance's Jaeger goes with it; a collector's template stays unless replaced.
  if (was === 'jaeger') delete values.FOLIWAKE_TRACE_URL_TEMPLATE;
  values.FOLIWAKE_ENVIRONMENT = instance.name;
  if (traces === 'external') {
    const endpoint = request.otlpEndpoint ?? (was === 'external' ? values.OTEL_EXPORTER_OTLP_ENDPOINT : undefined);
    if (!endpoint || !/^https?:\/\/\S+$/.test(endpoint)) throw new DockerUsageError('--traces external needs --otlp-endpoint (an http(s) address).');
    values.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
    let headers = ctx.env.OTEL_EXPORTER_OTLP_HEADERS ?? '';
    if (!headers && ctx.interactive) {
      headers = await askerOf(ctx).secret('OTLP headers (key=value,…; Enter to keep or leave none)', { optional: true });
    }
    if (headers) values.OTEL_EXPORTER_OTLP_HEADERS = headers;
    else if (was !== 'external') delete values.OTEL_EXPORTER_OTLP_HEADERS;
    applyTraceUrl(values, request.traceUrlTemplate);
    return;
  }
  // Jaeger already there: what is not given stays as it is (its store, its UI port).
  const keep = was === 'jaeger';
  if (!keep) {
    const foreign = await foreignUse(ctx, instance.name);
    if (foreign) {
      throw new DockerUsageError(
        `Jaeger is not added: ${foreign} has a name of this instance but is not part of it, and Compose would ` +
        `use it. It is left alone.`,
      );
    }
  }
  const store = request.jaegerStore ?? (keep ? previous.store : undefined) ?? 'memory';
  if (store !== 'memory' && store !== 'badger') throw new DockerUsageError(`--jaeger-store must be memory or badger; got ${JSON.stringify(store)}.`);
  // The server's own port is taken too: the UI never gets it.
  const reserved = new Map(used);
  reserved.set(Number(values.FOLIWAKE_HOST_PORT), `${instance.name} (its server)`);
  const ownUi = containerOf(instance, 'jaeger')?.ports.find((published) => published.containerPort === 16686)?.port;
  let port: number | null;
  if (request.jaegerPort !== undefined) {
    port = parsePort(request.jaegerPort);
    if (port === null) throw new DockerUsageError(`--jaeger-port must be a port number; got ${JSON.stringify(request.jaegerPort)}.`);
    const problem = port === ownUi ? null : await portProblem(ctx, reserved, '127.0.0.1', port);
    if (problem) throw new DockerUsageError(`Jaeger UI port ${problem}.`);
  } else if (keep && previous.port !== null) port = previous.port;
  else port = await firstFreePort(ctx, reserved, '127.0.0.1', DEFAULT_JAEGER_PORT);
  if (port === null) throw new DockerUsageError('No usable port for the Jaeger UI: choose one with --jaeger-port.');
  values.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://jaeger:4318';
  delete values.OTEL_EXPORTER_OTLP_HEADERS;
  values.JAEGER_CONFIG = store;
  values.JAEGER_UI_PORT = String(port);
  values.FOLIWAKE_TRACE_URL_TEMPLATE = jaegerTraceUrl(port);
}

/** --cache / --cache-port; the port the instance's own Varnish publishes now stays its own. */
async function configureCache(
  ctx: DockerContext,
  instance: Instance,
  values: EnvValues,
  request: ConfigureRequest,
  used: Map<number, string>,
): Promise<void> {
  const own = containerOf(instance, 'cache')?.ports[0]?.port ?? null;
  const cache = request.cache ?? cacheOf(values);
  const typed = request.cachePort === undefined ? null : parsePort(request.cachePort);
  if (cache === 'varnish' && own !== null && (request.cachePort === undefined || typed === own)) {
    return applyCache(values, { cache: 'varnish', cachePort: own });
  }
  const reserved = new Map(used);
  reserved.set(Number(values.FOLIWAKE_HOST_PORT), `${instance.name} (its server)`);
  const bind = values.FOLIWAKE_BIND ?? '127.0.0.1';
  applyCache(values, await chooseCache(ctx, { cache, cachePort: request.cachePort }, reserved, bind));
}

/** `configure`: change the given settings, then recreate (the data volume stays). */
export async function runConfigure(ctx: DockerContext, instance: Instance, request: ConfigureRequest): Promise<number> {
  if (Object.values(request).every((value) => value === undefined)) {
    throw new DockerUsageError(
      'Nothing to change: pass --traces, --port, --bind, --public-origin, --domain, --image, --jaeger-store, ' +
      '--jaeger-port, --otlp-endpoint, --trace-url-template, --cache or --cache-port. The storage is fixed at ' +
      'the first start ' +
      '(see the Docker guide).',
    );
  }
  if (request.traceUrlTemplate !== undefined && request.traces !== undefined && request.traces !== 'external') {
    throw new DockerUsageError('--trace-url-template goes with --traces external (with Jaeger the CLI sets it).');
  }
  if (request.traces === undefined && (request.jaegerStore !== undefined || request.jaegerPort !== undefined || request.otlpEndpoint !== undefined)) {
    throw new DockerUsageError('--jaeger-store, --jaeger-port and --otlp-endpoint go with --traces.');
  }
  const files = await filesOf(ctx, instance);
  const values = files.values;
  const others = (await discoverInstances(ctx)).filter((other) => other.name !== instance.name);
  const used = portsInUse(others);
  if (request.bind !== undefined) values.FOLIWAKE_BIND = request.bind;
  if (request.port !== undefined) {
    const port = parsePort(request.port);
    if (port === null) throw new DockerUsageError(`--port must be a port number (1–65535); got ${JSON.stringify(request.port)}.`);
    const own = containerOf(instance, 'server')?.ports.some((published) => published.port === port) ?? false;
    const problem = own ? null : await portProblem(ctx, used, values.FOLIWAKE_BIND ?? '127.0.0.1', port);
    if (problem) throw new DockerUsageError(`Port ${problem}.`);
    const defaultOrigin = values.FOLIWAKE_PUBLIC_ORIGIN === `http://localhost:${values.FOLIWAKE_HOST_PORT}`;
    if (request.publicOrigin === undefined && defaultOrigin) {
      values.FOLIWAKE_PUBLIC_ORIGIN = `http://localhost:${port}`;
    } else if (request.publicOrigin === undefined) {
      ctx.err(
        `The public address stays ${values.FOLIWAKE_PUBLIC_ORIGIN}; change it with --public-origin if it ` +
        `named the old port.`,
      );
    }
    values.FOLIWAKE_HOST_PORT = String(port);
  }
  if (request.publicOrigin !== undefined) {
    const problem = originProblem(request.publicOrigin);
    if (problem) throw new DockerUsageError(problem);
    values.FOLIWAKE_PUBLIC_ORIGIN = request.publicOrigin;
  }
  // The proxy trust follows the public address and the bind, as at install (whichever way they changed).
  const bind = values.FOLIWAKE_BIND ?? '127.0.0.1';
  if (values.FOLIWAKE_PUBLIC_ORIGIN) values.FOLIWAKE_TRUST_PROXY = proxyTrustOf(ctx, values.FOLIWAKE_PUBLIC_ORIGIN, bind);
  if (request.domain !== undefined) values.FOLIWAKE_DOMAIN = request.domain;
  if (request.image !== undefined) values.FOLIWAKE_IMAGE = request.image;
  if (request.traces !== undefined) await applyTraces(ctx, instance, values, request, used);
  if (request.cache !== undefined || request.cachePort !== undefined) {
    await configureCache(ctx, instance, values, request, used);
  }
  else if (request.traceUrlTemplate !== undefined) {
    if (values.FOLIWAKE_TRACES !== 'external') {
      throw new DockerUsageError(
        '--trace-url-template is for traces sent to your own collector (--traces external); with Jaeger the ' +
        'CLI sets it.',
      );
    }
    applyTraceUrl(values, request.traceUrlTemplate);
  }
  await writeAndUp(ctx, instance, files);
  const changed = Object.entries(request).filter(([, value]) => value !== undefined).map(([key]) => key);
  ctx.out(`Reconfigured ${instance.name} (${changed.join(', ')}); the data volume is unchanged. \`foliwake docker status ${instance.name}\` shows the result.`);
  return 0;
}
