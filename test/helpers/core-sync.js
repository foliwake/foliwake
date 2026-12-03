// `source sync` in this process, through core, for tests that ran the old command
// in-process: the operation's result (`results`, one per source) and an exit code.
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';

export async function syncThroughCore({ configFile, site, source, full = false, code } = {}) {
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  const core = createOperatorCaller(runtime);
  try {
    const accepted = await core.sources.sync({ site, target: source === undefined ? { all: true } : { source }, allowWorkingFolder: true, ...(full ? { full } : {}), ...(code ? { validationCode: code } : {}) });
    const operation = await core.operations.wait({ site, id: accepted.id, until: 'commit', timeoutMs: 600_000 });
    return { code: operation.state === 'succeeded' ? 0 : 1, json: { site, ...(operation.result ?? { results: [] }) }, operation };
  } finally {
    await closeCore(runtime);
  }
}

/** `source adopt-pages` through core, as the CLI calls it (the answer is the operation's whole result). */
export async function adoptPagesThroughCore({ configFile, site, source }) {
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  try {
    return { code: 0, json: await createOperatorCaller(runtime).sources.adoptPages({ site, source }) };
  } finally {
    await closeCore(runtime);
  }
}

/** `code prepare` then `code release --latest-live` through core, as the CLI calls them; the operations. */
export async function releaseCodeThroughCore({ configFile, site }) {
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  const core = createOperatorCaller(runtime);
  const finished = async (accepted) => core.operations.wait({ site, id: accepted.id, until: 'delivery', timeoutMs: 600_000 });
  try {
    const prepared = await finished(await core.code.prepare({ site }));
    if (prepared.state !== 'succeeded') return { prepared, released: null };
    const live = (await core.sites.status({ site })).live.site_release;
    const released = await finished(await core.code.release({ site, code: prepared.result.codeRelease, expect: { live } }));
    return { prepared, released };
  } finally {
    await closeCore(runtime);
  }
}

/** `code prepare` through core, as the CLI calls it (release 1 on a site without a live release); the operation and an exit code. */
export async function codePrepareThroughCore({ configFile, site }) {
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  const core = createOperatorCaller(runtime);
  try {
    const accepted = await core.code.prepare({ site });
    const operation = await core.operations.wait({ site, id: accepted.id, until: 'delivery', timeoutMs: 600_000 });
    return { code: operation.state === 'succeeded' ? 0 : 1, json: operation };
  } finally {
    await closeCore(runtime);
  }
}
