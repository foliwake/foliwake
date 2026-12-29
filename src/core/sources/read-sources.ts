// The work of `sources.list` and `sources.plugins`.
import { type RetiredSource, readIdentityFile } from '../../sources/identity.js';
import { type PluginRegistry, type RegistryFault, type RegistryProblem, loadRegistry } from '../../sources/registry.js';
import { withoutAbsolutePaths } from '../../shared/without-paths.js';
import { summarizeSources } from '../../sources/snapshots.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { credentialedSite } from '../sites/settings.js';

// A registry problem quotes whatever a plugin or the registry file failed with, which can hold a
// secret no scrubber knows. Clients get a fixed text by what failed; `logDetail` gets the original.
function publicFailure({ code, fault = 'package' }: { code: RegistryProblem['code']; fault?: RegistryFault | undefined }): string {
  if (code === 'SOURCE_API_INCOMPATIBLE') return 'This plugin was built for another plugin API version; install a compatible version.';
  if (fault === 'registry-file') return 'The plugin registry file is not valid.';
  if (fault === 'registry-entry') return 'The entry for this plugin in the registry file is not valid.';
  return 'This plugin cannot be loaded.';
}

function publicProblems(runtime: CoreRuntime, registry: PluginRegistry) {
  return registry.problems.map((problem) => {
    runtime.logDetail(`${problem.code}: ${problem.message}`);
    return { code: problem.code, package: problem.package, pluginId: problem.pluginId, message: publicFailure(problem) };
  });
}

const retiredRow = ({ source, plugin, retired_at }: RetiredSource) => ({ id: source, plugin, at: retired_at });

export async function listSources(runtime: CoreRuntime, site: CoreSite) {
  const config = await credentialedSite(runtime, site.id);
  const registry = await loadRegistry();
  const summary = await summarizeSources(config, registry);
  const state = await readIdentityFile(config.dbPath, config.id);
  const scrub = scrubberFor(site.privateValues);
  const failedPlugins = new Map(registry.unavailable.map((plugin) => [plugin.id, publicFailure(plugin)]));
  return {
    site: summary.site,
    sources: summary.sources.map((source) => ({
      ...source,
      displayName: scrub(source.displayName),
      problem: failedPlugins.get(source.plugin) ?? (source.problem && messageScrub(scrub)(source.problem)),
      selected: source.selected && { ...source.selected, revision: source.selected.revision && scrub(source.selected.revision) },
    })),
    ...(state.retired.length > 0 ? { retired: state.retired.map(retiredRow) } : {}),
    // The page ledger at a glance: reserved IDs by state and the verified store heads.
    identity: {
      ledger: {
        observed: state.ledger.filter((row) => row.state === 'observed').length,
        bound: state.ledger.filter((row) => row.state === 'bound').length,
        published: state.ledger.filter((row) => row.state === 'published').length,
      },
      acceptances: state.acceptances.length,
      backfilledAt: state.backfilledAt,
      verifiedHeads: state.heads,
    },
    registryProblems: publicProblems(runtime, registry),
  };
}

export async function listPlugins(runtime: CoreRuntime) {
  const registry = await loadRegistry();
  return {
    registryFile: registry.file !== null,
    apiVersion: registry.apiVersion,
    plugins: [...registry.plugins.values()].map((plugin) => ({
      id: plugin.id,
      displayName: plugin.descriptor.displayName,
      status: 'installed' as const,
      bundled: plugin.bundled,
      origin: plugin.origin,
      package: plugin.package,
      packageVersion: plugin.packageVersion,
      apiVersion: plugin.apiVersion,
      compatible: plugin.apiVersion === registry.apiVersion,
      normalizationVersion: plugin.normalizationVersion,
      capabilities: plugin.descriptor.capabilities,
      credentials: plugin.descriptor.credentialSchema.map((field) => field.name),
    })),
    unavailable: registry.unavailable.map((plugin) => ({ ...plugin, reason: publicFailure(plugin) })),
    // Written by the engine; it names the registry file, which is the installation's.
    disabled: registry.disabled.map((plugin) => ({ ...plugin, reason: withoutAbsolutePaths(plugin.reason) })),
    planned: [...registry.planned],
    problems: publicProblems(runtime, registry),
  };
}
