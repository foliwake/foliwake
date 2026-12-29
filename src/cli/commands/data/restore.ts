import path from 'node:path';

import { Command, Flags } from '@oclif/core';

import type { restoreDataDir } from '../../../server/data-backup.js';

type Restored = Awaited<ReturnType<typeof restoreDataDir>>;

export default class DataRestore extends Command {
  static description =
    'Restore a `data backup` archive into an empty data folder (or replace its data), the server stopped ' +
    '(`foliwake docker restore` runs this). The whole archive is checked before anything is changed. With --settings ' +
    "also the instance's .env, compose.yaml and included files, into a folder that has none. It never starts a server";

  static examples = [
    '<%= config.bin %> data restore --data /data --from /backup/foliwake.tar.gz',
    '<%= config.bin %> data restore --from /backup/foliwake.tar.gz --settings /instance',
  ];

  static enableJsonFlag = true;

  static flags = {
    data: Flags.string({ description: 'the data folder, empty (default: $FOLIWAKE_DATA_DIR, else /data)' }),
    from: Flags.string({ description: 'the archive `data backup` wrote', required: true }),
    settings: Flags.string({
      description: "the folder for the instance's settings, private files (an archive made with --instance)",
      exclusive: ['replace'],
    }),
    replace: Flags.boolean({ description: 'delete what the data folder holds first (cannot be undone)' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(DataRestore);
    const { DataBackupError, restoreDataDir } = await import('../../../server/data-backup.js');
    const data = path.resolve(flags.data ?? process.env.FOLIWAKE_DATA_DIR ?? '/data');
    const settingsDir = flags.settings === undefined ? null : path.resolve(flags.settings);
    try {
      const summary = await restoreDataDir(data, path.resolve(flags.from), { replace: flags.replace, settingsDir });
      const { databases, files, instance } = summary;
      this.log(`Restored ${flags.from} into ${data}: ${databases} databases, ${files} other files.`);
      if (instance) this.log(this.instanceLines(instance, settingsDir).join('\n'));
      return { databases, files, instance: instance ? withoutFiles(instance) : null };
    } catch (error) {
      if (error instanceof DataBackupError) this.error(error.message, { exit: 1 });
      throw error;
    }
  }

  /** What the archive says of the server, and what to do next. */
  private instanceLines(instance: NonNullable<Restored['instance']>, settingsDir: string | null): string[] {
    const image = [instance.image.ref, instance.image.digest].filter(Boolean).join(' @ ') || 'not recorded';
    const about = `The backup is of ${instance.madeAt}; the image of its server: ${image}.`;
    if (settingsDir === null) {
      return [about, 'It also holds the settings of the instance; they were not restored (--settings <folder>).'];
    }
    return [
      about,
      `The settings are in ${settingsDir}. The server is NOT started. Next, in the folder of compose.yaml:`,
      '  1. Read .env: addresses, ports, and FOLIWAKE_IMAGE, which should name the image above.',
      '  2. Make sure that no other server uses the same buckets any more.',
      '  3. docker compose run --rm --no-deps foliwake data compare   # each site against its bucket; changes nothing',
      '  4. docker compose up -d --wait',
    ];
  }
}

/** The manifest for --json, without its list of every file. */
function withoutFiles({ files: _files, ...rest }: NonNullable<Restored['instance']>): object {
  return rest;
}
