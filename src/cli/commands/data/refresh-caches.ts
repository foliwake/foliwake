import path from 'node:path';

import { Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';

export default class DataRefreshCaches extends DirectCommand {
  static description =
    'Drop all cached HTML of every site of this server from its caches (Varnish, Cloudflare), as after an ' +
    'engine update; publishes nothing (`foliwake docker update` runs this)';

  static examples = ['<%= config.bin %> data refresh-caches --data /data'];

  static enableJsonFlag = true;

  static flags = {
    data: Flags.string({ description: 'the data folder (default: $FOLIWAKE_DATA_DIR, else /data)' }),
  };

  async run(): Promise<unknown> {
    const { flags } = await this.parse(DataRefreshCaches);
    const { refreshAllHtml } = await import('../../../server/cache-refresh.js');
    const data = path.resolve(flags.data ?? process.env.FOLIWAKE_DATA_DIR ?? '/data');
    const results = await refreshAllHtml(path.join(data, 'foliwake.config.json'));
    for (const r of results) this.log(`${r.site}: ${r.result}${r.message ? ` (${r.message})` : ''}`);
    if (results.some((r) => r.result === 'failed')) process.exitCode = 1;
    return { sites: results };
  }
}
