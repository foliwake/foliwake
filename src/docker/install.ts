// `foliwake docker install [name]`: the answers (install-plan.ts) → the files in
// ~/.config/foliwake/docker/<name>/ → pull → `up -d --wait` → the address, the owner's one-time
// sign-in link and the next commands. Until the containers exist a failure removes the files again,
// so a second try starts clean.
import { askerOf } from './asker.js';
import { composeFile } from './compose-file.js';
import { type DockerContext, DockerFailure } from './context.js';
import { type InstallPlan, type InstallRequest, planEnv, planInstall, planSummary } from './install-plan.js';
import { writeVerified } from './env-verify.js';
import { composeArgs, composeEnv, undoWrite } from './settings-files.js';
import { failureText } from './runner.js';
import { translatePortError } from './lifecycle.js';

const READY = 'Foliwake is ready at ';
const LINK = /one-time sign-in link \([^)]*\): (\S+)/;

export interface InstallOptions {
  /** Skip the final «Install?» question. */
  yes?: boolean;
  /** Open the sign-in link in the browser: true/false, or undefined = ask in a terminal. */
  open?: boolean;
  /** When to pull the image (default always). */
  pull?: PullPolicy;
  /** How long to wait for the ready line in the log (ms). */
  readyTimeoutMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** When to pull: `always` (the default; a failed pull fails) or `missing` (only when the engine lacks the image). */
export type PullPolicy = 'always' | 'missing';

/**
 * `docker compose pull` of the server image. A failed pull always fails the command (an expired
 * registry sign-in must not pass for "up to date"); an image already on the engine is used
 * without pulling only with the `missing` policy, chosen explicitly (`install --pull missing`).
 */
export async function pullImage(ctx: DockerContext, name: string, image: string, policy: PullPolicy = 'always'): Promise<void> {
  if (policy === 'missing') {
    const local = await ctx.docker.run(['image', 'inspect', '--format', '{{.Id}}', image]);
    if (local.code === 0) {
      ctx.err(`Using ${image} as it is on this engine (--pull missing).`);
      return;
    }
  }
  const pulled = await ctx.docker.run(composeArgs(ctx.env, name, ['pull', '--quiet', 'foliwake']), { env: composeEnv(ctx.env) });
  if (pulled.code === 0) return;
  const denied = /denied|unauthorized|authentication required/i.test(pulled.stderr);
  let hint = '';
  if (denied && image.startsWith('ghcr.io/')) {
    hint =
      ' The image is private: sign in to the registry once with `docker login ghcr.io -u <GitHub user>` ' +
      '(a token with read:packages), then try again.';
  }
  const local = policy === 'always' ? ' An image built on this engine is used with `install --pull missing`.' : '';
  throw new DockerFailure(`Could not pull ${image}: ${failureText(pulled)}${hint}${local}`);
}

/** The ready block of the log once it is printed (or null after the timeout). */
async function readyLog(ctx: DockerContext, name: string, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const logs = await ctx.docker.run(['compose', '-p', name, 'logs', '--no-log-prefix', 'foliwake'], { env: composeEnv(ctx.env) });
    const at = logs.stdout.lastIndexOf(READY);
    if (at !== -1) return logs.stdout.slice(at);
    if (Date.now() > deadline) return null;
    await sleep(500);
  }
}

async function confirmPlan(ctx: DockerContext, plan: InstallPlan, options: InstallOptions): Promise<boolean> {
  const summary = planSummary(plan);
  if (!ctx.interactive || options.yes) {
    ctx.err(`Installing ${summary}`);
    return true;
  }
  return askerOf(ctx).confirm(`Ready: ${summary}. Install?`, true);
}

/** Runs `install`; resolves to the exit status. Throws DockerUsageError (2) or DockerFailure (1). */
export async function runInstall(ctx: DockerContext, request: InstallRequest, options: InstallOptions = {}): Promise<number> {
  if (ctx.interactive) askerOf(ctx).intro('Install Foliwake in Docker');
  const plan = await planInstall(ctx, request);
  if (!(await confirmPlan(ctx, plan, options))) {
    ctx.err('Nothing was changed.');
    return 130;
  }
  const cache = plan.cache?.cache ?? 'none';
  const compose = await composeFile({ name: plan.name, traces: plan.traces, cliVersion: ctx.cliVersion, cache });
  const { dir, previous } = await writeVerified(ctx, plan.name, { compose, env: { values: planEnv(plan) } });
  try {
    await pullImage(ctx, plan.name, plan.image, options.pull ?? 'always');
  } catch (error) {
    // Only a folder this install created is removed; files that were there come back as they were.
    await undoWrite(ctx.env, plan.name, previous);
    throw error;
  }
  ctx.err(`Starting ${plan.name} (settings in ${dir}) …`);
  const started = Date.now();
  const up = await ctx.docker.run(composeArgs(ctx.env, plan.name, ['up', '-d', '--wait', '--wait-timeout', '180']), { env: composeEnv(ctx.env) });
  if (up.code !== 0) {
    throw new DockerFailure(
      `${plan.name} did not start: ${translatePortError(failureText(up), plan.name)}\nSee \`foliwake docker ` +
      `logs ${plan.name}\`; \`foliwake docker remove ${plan.name}\` takes it away again.`,
    );
  }
  ctx.err(`Started; healthy after ${Math.round((Date.now() - started) / 1000)} s.`);
  const log = await readyLog(ctx, plan.name, options.readyTimeoutMs ?? 30_000);
  const link = log ? LINK.exec(log)?.[1] : undefined;
  ctx.out(`Foliwake is ready at ${plan.publicOrigin}/`);
  if (link) {
    ctx.out(`Owner ${plan.ownerEmail ?? ''}: one-time sign-in link (15 minutes): ${link}`);
    ctx.err('Keep this link and the log private: until the owner has signed in once, anyone with it can sign in as the owner.');
    const open = options.open ?? (ctx.interactive ? await askerOf(ctx).confirm('Open it in your browser now?', true) : false);
    if (open) (ctx.openBrowser ?? defaultOpenBrowser)(link);
  } else ctx.out(`A sign-in link for an account: foliwake docker link ${plan.name}${plan.ownerEmail ? '' : ' --email <address>'}`);
  if (plan.jaeger) ctx.out(`Traces: Jaeger at http://127.0.0.1:${plan.jaeger.port}/ (service foliwake)`);
  ctx.out(`Next: foliwake login ${plan.publicOrigin} · foliwake create mysite`);
  ctx.out(`Later: foliwake docker status ${plan.name} · logs · link · update · remove`);
  return 0;
}

function defaultOpenBrowser(url: string): void {
  void import('../shared/open-browser.js').then(({ openBrowser }) => openBrowser(url));
}
