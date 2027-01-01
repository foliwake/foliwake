import { Args, Flags } from '@oclif/core';

import { DirectCommand } from '../../DirectCommand.js';
import { UsageError } from '../../describe-error.js';

export default class CollectionRelease extends DirectCommand {
  static summary = 'Review, publish, roll back or serve opt-in keyed collection releases';

  static enableJsonFlag = true;

  static args = {
    action: Args.string({ options: ['preview', 'inspect', 'publish', 'rollback', 'serve'], required: true }),
  };

  static flags = {
    ...DirectCommand.siteFlags,
    release: Flags.string({ description: 'the reviewed Preview or historical Live collection release ID' }),
    'expected-live': Flags.string({ description: 'the expected Live release ID, or "none" for first publish' }),
    collection: Flags.string({ description: 'name of the collection to inspect' }),
    key: Flags.string({ multiple: true, description: 'key to inspect, in request order' }),
    scope: Flags.string({ description: 'the record scope to inspect' }),
    language: Flags.string({ description: 'the projected language to inspect' }),
    port: Flags.integer({ min: 0, max: 65535, default: 8083, description: 'loopback lookup port for serve' }),
  };

  async run(): Promise<unknown> {
    const {
      args: { action },
      flags,
    } = await this.parse(CollectionRelease);
    const { loadProject } = await import('../../config-file.js');
    const { selectSite } = await import('../../../sites/config.js');
    const { openStore } = await import('../../../store/index.js');
    const site = selectSite(await loadProject(flags.config), flags.site);
    if (!site.collections)
      throw new UsageError('Set "collections": {} for this site before using collection releases.');
    const options = { store: openStore(site.store), site: site.id };
    if (action === 'serve') {
      const { startCollectionLookup } = await import('../../../collections/release-listener.js');
      const listener = await startCollectionLookup(options, flags.port);
      this.stopOnSignal(listener.close);
      this.log(`Collection lookup for ${site.id}: http://127.0.0.1:${listener.port}/v1/collections/lookup`);
      return;
    }
    const { createCollectionReleasePublisher, createCollectionPreviewReader } =
      await import('../../../collections/release-delivery.js');
    const { withCollectionReleaseWrite } = await import('../../../collections/release-lease.js');
    const publisher = createCollectionReleasePublisher(options);
    const write = <Result>(run: () => Promise<Result>) => withCollectionReleaseWrite(site, run);
    const releaseOf = () => {
      if (!flags.release) throw new UsageError(`Name the release to ${action} with --release.`);
      return flags.release;
    };
    const expectedLive = flags['expected-live'] === 'none' ? null : flags['expected-live'];
    if (action === 'publish') {
      const preview = releaseOf();
      const result = await write(() => publisher.publish({ preview, expectedLive }));
      this.log(result.release);
      return result;
    }
    if (action === 'rollback') {
      const release = releaseOf();
      const result = await write(() => publisher.rollback({ release, expectedLive }));
      this.log(result.release);
      return result;
    }
    if (action === 'inspect') {
      if (!flags.collection || !flags.key?.length) throw new UsageError('Use --collection and at least one --key.');
      const preview = await createCollectionPreviewReader(options).pin({ release: releaseOf() });
      const result = await preview.read({
        collection: flags.collection,
        keys: flags.key,
        scope: flags.scope,
        language: flags.language,
      });
      this.log(JSON.stringify(result, null, 2));
      return result;
    }
    const { collectionSiteOf, workingTreeCollectionFiles } = await import('../../../collections/site-code.js');
    const { siteReading } = await import('../../../collections/reading.js');
    const config = collectionSiteOf(await workingTreeCollectionFiles(site.codeRoot));
    if (!config) throw new UsageError('No collection definitions were found in the site code folder.');
    const reading = siteReading(site);
    const result = await write(async () =>
      publisher.preview({
        config,
        tables: reading.tables(null),
        leaksSecret: await reading.secrets(),
      }),
    );
    this.log(result.release);
    return result;
  }
}
