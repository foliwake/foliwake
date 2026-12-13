// The data file limits a site works with (`sites.status` `files`): each data kind's effective limit, what the site
// set, the registry's default and the installation's ceiling, and the release total. Null on a site without
// `files`, or when its settings cannot be read.
import { DATA_KINDS } from '../../files/kinds.js';
import { limitOf } from '../../files/size-limits.js';
import type { CoreRuntime } from '../runtime.js';

function limitsOf(data: Parameters<typeof limitOf>[1]) {
  return Object.fromEntries(
    DATA_KINDS.map((kind) => {
      const limit = limitOf(kind, data);
      const shown = { maxBytes: limit.maxBytes, siteMaxBytes: limit.siteMaxBytes, defaultBytes: kind.maxBytes };
      return [kind.id, { ...shown, ceilingBytes: limit.ceilingBytes }];
    }),
  );
}

/** The site's data file limits for its status; null without the `files` setting. */
export async function fileLimitsStatus(runtime: CoreRuntime, siteId: string) {
  try {
    const data = (await runtime.siteSettings(siteId)).data;
    if (!data) return null;
    return { maxReleaseBytes: data.maxReleaseBytes, limits: limitsOf(data) };
  } catch {
    return null;
  }
}
