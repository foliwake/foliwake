// The editable draft of a content source and the raw configuration entry saved from it. Pure (no React):
// test/admin-ui/source-draft.test.js runs it in node.
import type { PluginDescriptor, RawSourceConfig, SourceView } from '../../api/types';
import { defaultValue, pruneEmpty } from '../../forms/schema';
import { parseList } from '../../validation';

export interface SourceDraft {
  id: string;
  plugin: string;
  displayName: string;
  /** One `owns` entry per line. */
  owns: string;
  enabled: boolean;
  settings: Record<string, unknown>;
  credentials: Record<string, string>;
}

export function draftFrom(view: SourceView, raw: RawSourceConfig | undefined): SourceDraft {
  const credentials: Record<string, string> = {};
  for (const [name, ref] of Object.entries(view.credentials)) credentials[name] = ref.env;
  for (const [name, env] of Object.entries(raw?.credentials ?? {})) credentials[name] = env;
  return {
    id: view.id,
    plugin: view.plugin,
    displayName: raw?.displayName ?? '',
    owns: (raw?.owns ?? view.owns).join('\n'),
    enabled: raw?.enabled ?? view.enabled,
    settings: structuredClone(raw?.settings ?? view.settings),
    credentials,
  };
}

/** The draft of a new source: the first installed plugin with its default settings. */
export function newDraft(installed: readonly PluginDescriptor[]): SourceDraft {
  return {
    id: '',
    plugin: installed[0]?.id ?? '',
    displayName: '',
    owns: '',
    enabled: true,
    settings: installed[0] ? (defaultValue(installed[0].configSchema) as Record<string, unknown>) : {},
    credentials: {},
  };
}

/**
 * Raw entry for the file: the original entry with the edited fields. The
 * operator-only `operator` key is never sent: the server keeps the file's
 * value byte-for-byte.
 */
export function toRawSource(
  original: RawSourceConfig | undefined,
  draft: SourceDraft,
  plugin: PluginDescriptor,
): RawSourceConfig {
  const credentials = Object.fromEntries(
    Object.entries(draft.credentials)
      .filter(([, env]) => env.trim() !== '')
      .map(([k, env]) => [k, env.trim()]),
  );
  const { operator: _operator, ...rest } = original ?? ({} as RawSourceConfig);
  void _operator;
  const out: RawSourceConfig = {
    ...rest,
    id: draft.id,
    plugin: draft.plugin,
    owns: parseList(draft.owns),
    settings: pruneEmpty(plugin.configSchema, draft.settings),
  };
  if (draft.enabled && !Object.hasOwn(original ?? {}, 'enabled')) delete out.enabled;
  else out.enabled = draft.enabled;
  if (draft.displayName.trim()) out.displayName = draft.displayName.trim();
  else delete out.displayName;
  if (Object.keys(credentials).length > 0) out.credentials = credentials;
  else delete out.credentials;
  return out;
}
