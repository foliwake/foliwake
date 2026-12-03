// `foliwake config trust [<file>]`: lets commands use ./foliwake.config.json
// found in a folder (src/shared/config-trust.ts). It shows what the file makes a
// command send where, then records the file's real path and sha256; any later
// change makes it untrusted again.
import path from 'node:path';

import { Args, Command } from '@oclif/core';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Where a site's storage keys go. */
function storageLine(storage: Json): string {
  const defaults = 'FOLIWAKE_S3_ACCESS_KEY / FOLIWAKE_S3_SECRET_KEY (the defaults)';
  const keys = storage.accessKeyEnv ? `${storage.accessKeyEnv} / ${storage.secretKeyEnv}` : defaults;
  return `storage ${storage.endpoint} bucket ${storage.bucket}: keys from ${keys}`;
}

/** Where a site's configuration sends values from the environment, for a person to read. */
function destinations(site: Json): string[] {
  const lines: string[] = [];
  if (isObject(site.storage)) lines.push(storageLine(site.storage));
  else lines.push('no storage (a local project): nothing is sent for it');
  if (site.previewTokenEnv) lines.push(`preview token from ${site.previewTokenEnv}`);
  const cache = isObject(site.cache) ? site.cache : null;
  if (cache?.purgeTokenEnv) lines.push(`cache purge token from ${cache.purgeTokenEnv}${cache.zoneIdEnv ? `, zone from ${cache.zoneIdEnv}` : ''}`);
  for (const source of Array.isArray(site.sources) ? site.sources : []) {
    if (isObject(source) && isObject(source.credentials)) lines.push(`source ${source.id} (${source.plugin}): credentials from ${Object.values(source.credentials).join(', ')}`);
  }
  return lines;
}

export default class ConfigTrust extends Command {
  static description = 'Trust a project configuration on this computer, so commands run in its folder may use it without --config';

  static examples = ['<%= config.bin %> config trust', '<%= config.bin %> config trust ../my-site/foliwake.config.json'];

  static args = {
    file: Args.string({ description: 'the configuration to trust (default: ./foliwake.config.json)' }),
  };

  async run(): Promise<{ file: string; sha256: string; record: string }> {
    const { args } = await this.parse(ConfigTrust);
    const { CONFIG_FILE_NAME, ConfigError, loadProjectConfig } = await import('../../../sites/config.js');
    const { readFile } = await import('node:fs/promises');
    const { trustConfig } = await import('../../../shared/config-trust.js');
    const file = path.resolve(process.cwd(), args.file ?? CONFIG_FILE_NAME);
    let raw: Json;
    try {
      // The engine's own rules, without the environment: nothing is read from it, nothing is sent.
      await loadProjectConfig({ file, env: {} });
      raw = JSON.parse(await readFile(file, 'utf8')) as Json;
    } catch (error) {
      if (error instanceof ConfigError || (error as NodeJS.ErrnoException).code === 'ENOENT') this.error(`Not trusted: ${(error as Error).message}`, { exit: 1 });
      throw error;
    }
    const trusted = trustConfig(file);
    this.log(`Configuration ${trusted.real} (sha256 ${trusted.sha256.slice(0, 12)}…)`);
    if (isObject(raw.cache) && raw.cache.url) this.log(`  cache ${raw.cache.url}`);
    for (const site of Array.isArray(raw.sites) ? raw.sites : []) {
      if (!isObject(site)) continue;
      this.log(`  site ${site.id}:`);
      for (const line of destinations(site)) this.log(`    ${line}`);
    }
    this.log(`Trusted on this computer (${trusted.record}). Any change to the file makes it untrusted again.`);
    return { file: trusted.real, sha256: trusted.sha256, record: trusted.record };
  }
}
