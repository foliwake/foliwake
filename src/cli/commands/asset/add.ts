// `foliwake asset add <file>…` (file-layer §6.3): each file is read and hashed, uploaded unless the site's store has
// it, and only then is `<file>.ptr` written beside it (and the file ignored in git). An interrupted add leaves no
// pointer to a blob the store does not hold.
import { DirectCommand } from '../../DirectCommand.js';
import { assetFlags } from '../../asset-target.js';

export default class AssetAdd extends DirectCommand {
  static summary = 'Upload files to the site and put a pointer (<file>.ptr) beside each';

  static description =
    'A pointer stands for a large file in a source: commit the pointer, not the file. The file is always read and ' +
    'hashed again; the pointer is written only after the server accepted the file. An indexed file (.fwix) over 64 ' +
    'MB is checked whole by the server after the upload, which can take minutes: the command waits, and when it is ' +
    'stopped the same command goes on without sending anything again.';

  static examples = ['<%= config.bin %> asset add content/maps/basemap.mp3'];

  static strict = false;

  static enableJsonFlag = true;

  static flags = { ...assetFlags };

  async run(): Promise<unknown> {
    const { argv, flags } = await this.parse(AssetAdd);
    const files = argv as string[];
    const { UsageError } = await import('../../describe-error.js');
    if (files.length === 0) throw new UsageError('Name the files to add: `asset add <file>…`.');
    const { assetClientOf, assetPathOf } = await import('../../asset-target.js');
    const places = await Promise.all(files.map((file) => assetPathOf(file)));
    const { addAsset } = await import('../../../files/local/assets.js');
    const { printedStages } = await import('../../asset-stages.js');
    const onStage = printedStages((line) => this.logToStderr(line));
    const client = { ...(await assetClientOf(flags)), onStage };
    const added = [];
    for (const file of places) {
      const one = await addAsset(client, file);
      added.push(one);
      const sent = one.sent === 0 ? 'already stored' : `${one.sent} bytes sent`;
      this.log(`${one.pointer}: ${one.sha256.slice(0, 12)}… (${one.bytes} bytes; ${sent})`);
    }
    return { added };
  }
}
