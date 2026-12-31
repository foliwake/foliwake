// A pin of the smallest content folder, for pins.test.js and the process it starts.
import path from 'node:path';

import { pinSnapshot } from '../../dist/publish/snapshot.js';

const compilation = { codeRelease: `cd_${'a'.repeat(64)}`, pack: null, templates: null, authoring: null };

export const holdPin = (cwd, pinWithLinks) =>
  pinSnapshot({ cwd, contentRoot: path.join(cwd, 'content'), pageIds: null, pinWithLinks, compilation });
