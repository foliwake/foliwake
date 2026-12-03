// The commands that need only the instance's name, not its files: start, stop, restart, logs,
// link and exec. Compose finds the project by its labels (`-p <name>`), so they work also when
// this computer has no settings folder for the instance (another admin installed it).
import type { DockerContext } from './context.js';
import { DockerFailure, DockerUsageError } from './context.js';
import { type Instance, containerOf } from './instance.js';
import { failureText } from './runner.js';
import { composeEnv } from './settings-files.js';

/** Compose's "port is already allocated" in words that say what to do. */
export function translatePortError(text: string, name: string): string {
  const port = /(?:Bind for [^:]*:|bind [^:]*:|:)(\d+) failed: port is already allocated|address already in use/i.exec(text);
  if (!port) return text;
  const which = port[1] ? `Port ${port[1]}` : 'A port of the instance';
  return (
    `${which} is taken by another program or container since the instance was set up. Free it, or move ` +
    `the instance: \`foliwake docker configure ${name} --port <port>\`.`
  );
}

export type LifecycleVerb = 'start' | 'stop' | 'restart';

const DONE: Record<LifecycleVerb, string> = { start: 'Started', stop: 'Stopped', restart: 'Restarted' };

/** `docker compose -p <name> start|stop|restart`. */
export async function runLifecycle(ctx: DockerContext, instance: Instance, verb: LifecycleVerb): Promise<number> {
  const result = await ctx.docker.run(['compose', '-p', instance.name, verb], { env: composeEnv(ctx.env) });
  if (result.code !== 0) throw new DockerFailure(`Could not ${verb} ${instance.name}: ${translatePortError(failureText(result), instance.name)}`);
  ctx.out(`${DONE[verb]} ${instance.name}.`);
  return 0;
}

export interface LogsOptions {
  follow?: boolean;
  since?: string;
  tail?: string;
  service?: string;
}

/** `docker compose -p <name> logs` of one service, with this terminal attached. */
export async function runLogs(ctx: DockerContext, instance: Instance, options: LogsOptions): Promise<number> {
  const service = options.service ?? 'foliwake';
  if (service !== 'foliwake' && service !== 'jaeger') throw new DockerUsageError(`--service must be foliwake or jaeger; got ${JSON.stringify(service)}.`);
  if (service === 'jaeger' && !containerOf(instance, 'jaeger')) {
    throw new DockerUsageError(
      `Instance ${instance.name} has no Jaeger (\`foliwake docker configure ${instance.name} --traces jaeger\` ` +
      `adds one).`,
    );
  }
  if (service === 'foliwake') ctx.err('The log holds one-time sign-in links: keep it private.');
  const args = ['compose', '-p', instance.name, 'logs', '--no-log-prefix'];
  if (options.follow) args.push('--follow');
  if (options.since) args.push('--since', options.since);
  if (options.tail) args.push('--tail', options.tail);
  return ctx.docker.attached([...args, service], { env: composeEnv(ctx.env) });
}

function serverContainer(instance: Instance) {
  const server = containerOf(instance, 'server');
  if (!server) {
    throw new DockerUsageError(
      `Instance ${instance.name} has no server container (data only?): \`foliwake docker install ${instance.name}\` ` +
      `starts it again.`,
    );
  }
  if (server.state !== 'running') throw new DockerUsageError(`Instance ${instance.name} is ${server.state}: \`foliwake docker start ${instance.name}\` first.`);
  return server;
}

/** A new one-time sign-in link (`foliwake account link` in the container); the owner's by default. */
export async function runLink(ctx: DockerContext, instance: Instance, email: string | undefined): Promise<number> {
  const server = serverContainer(instance);
  const address = email ?? server.env.ownerEmail;
  if (!address) throw new DockerUsageError(`The owner's e-mail of ${instance.name} is not known: pass --email.`);
  const result = await ctx.docker.run(['exec', server.id, 'foliwake', 'account', 'link', '--email', address]);
  if (result.code !== 0) throw new DockerFailure(failureText(result));
  ctx.out(result.stdout.trim());
  ctx.err('The link works once, for 15 minutes; anyone who has it can sign in as that account.');
  return 0;
}

/** The CLI inside the server container, with this terminal attached. */
export async function runExec(ctx: DockerContext, instance: Instance, args: readonly string[], tty: boolean): Promise<number> {
  const server = serverContainer(instance);
  return ctx.docker.attached(['exec', '-i', ...(tty ? ['-t'] : []), server.id, 'foliwake', ...args]);
}
