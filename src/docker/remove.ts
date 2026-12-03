// `remove [name] [--delete-data] [--yes]`: stop and remove the containers and the network
// (`docker compose -p <name> down`) and this computer's settings folder. The data volume is kept
// unless deleting it is asked for, and then only after the instance name is typed (in a terminal,
// always) or with --delete-data --yes (without one). `list` shows a kept volume as "data only";
// `install` reuses it.
import { askerOf } from './asker.js';
import { type DockerContext, DockerFailure, DockerUsageError } from './context.js';
import { type Instance, dataVolume } from './instance.js';
import { failureText, printable } from './runner.js';
import { composeEnv, removeInstanceFiles } from './settings-files.js';

export interface RemoveRequest {
  deleteData?: boolean;
  yes?: boolean;
}

function describe(instance: Instance): string {
  const services = instance.containers.map((container) => container.service || container.name);
  const containers = services.length > 1 ? 'containers' : 'container';
  const what = services.length ? `${services.length} ${containers} (${services.join(', ')}), network` : 'no containers';
  const volumeNames = instance.volumes.map((volume) => volume.name);
  const parts = [what, volumeNames.length ? `volumes ${volumeNames.join(', ')}` : 'no volumes'];
  return `Instance ${instance.name}: ${parts.join(', ')}.`;
}

/** Whether to delete the volumes: from the flags, else asked (typing the name); null: cancelled. */
async function decide(ctx: DockerContext, instance: Instance, request: RemoveRequest): Promise<boolean | null> {
  if (!ctx.interactive) {
    if (!request.yes) {
      const kept = request.deleteData ? '' : ' (the data volume is kept unless --delete-data is given too)';
      throw new DockerUsageError(`Without a terminal, \`remove\` needs --yes${kept}.`);
    }
    return request.deleteData === true;
  }
  const asker = askerOf(ctx);
  if (!request.yes && !(await asker.confirm('Stop and remove it?', false))) return null;
  const choices = [
    { value: 'keep', label: 'Keep' },
    { value: 'delete', label: 'Delete', hint: 'cannot be undone' },
  ];
  const remove = request.deleteData ?? (await asker.select('The data volume (sites, accounts, storage)', choices, 'keep')) === 'delete';
  if (!remove) return false;
  // In a terminal, deleting the data always takes the name typed, --yes or not.
  const typed = await asker.text(`Type ${instance.name} to delete its data for good`);
  if (typed !== instance.name) {
    ctx.err('The name did not match; the data is kept.');
    return false;
  }
  return true;
}

export async function runRemove(ctx: DockerContext, instance: Instance, request: RemoveRequest): Promise<number> {
  ctx.err(printable(describe(instance)));
  if (!instance.containers.length && request.deleteData !== true && !ctx.interactive) {
    ctx.out(`Only the data of ${instance.name} is left; \`--delete-data --yes\` deletes it.`);
    return 0;
  }
  const deleteData = await decide(ctx, instance, request);
  if (deleteData === null) {
    ctx.err('Nothing was changed.');
    return 130;
  }
  if (instance.containers.length) {
    const down = await ctx.docker.run(['compose', '-p', instance.name, 'down', '--remove-orphans'], { env: composeEnv(ctx.env) });
    if (down.code !== 0) throw new DockerFailure(`Could not remove ${instance.name}: ${failureText(down)}`);
  }
  if (deleteData) {
    for (const volume of instance.volumes) {
      const removed = await ctx.docker.run(['volume', 'rm', volume.name]);
      if (removed.code !== 0) throw new DockerFailure(`Could not delete volume ${volume.name}: ${failureText(removed)}`);
    }
  }
  await removeInstanceFiles(ctx.env, instance.name);
  const kept = instance.volumes.find((volume) => volume.name === dataVolume(instance.name));
  if (deleteData) ctx.out(`Removed ${instance.name} and its data.`);
  else if (kept) ctx.out(`Removed ${instance.name}. Data kept in ${kept.name}; \`foliwake docker install ${instance.name}\` offers to reuse it.`);
  else ctx.out(`Removed ${instance.name}.`);
  return 0;
}
