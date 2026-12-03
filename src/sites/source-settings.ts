// The settings of a stored site's content sources, checked against their
// plugin's own schema before they are stored: the
// loader never imports plugins (delivery must work when one is broken), so in a
// file their settings were checked only when a command used them. In the
// database nothing unknown is kept: unknown settings and credential slots are
// refused, and a source of a plugin this server cannot load can be stored only
// as it already was. Also the source of truth for which settings are paths on
// the server (`kind: "server-path"`), which only the installation sets.
import { isDeepStrictEqual } from 'node:util';

import type { ObjectSchema, Schema } from '../sources/plugin-api.js';
import type { PluginRegistry } from '../sources/registry.js';
import { validateSettings } from '../sources/schema.js';
import type { JsonObject } from './store/types.js';

const isObject = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v);

export const sourcesOf = (entry: JsonObject | undefined): JsonObject[] => (entry && Array.isArray(entry.sources) ? entry.sources.filter(isObject) : []);

/** The source of `entry` with this id in the stored entry, if it is the same plugin. */
export function storedSource(source: JsonObject, stored: JsonObject | undefined): JsonObject | undefined {
  return sourcesOf(stored).find((other) => other.id === source.id && other.plugin === source.plugin);
}

/** Problems of the sources of `entry` that are new or changed against `stored`; prefixed like the loader's. */
export function sourceSettingsProblems(entry: JsonObject, stored: JsonObject | undefined, registry: PluginRegistry, configDir: string): string[] {
  const problems: string[] = [];
  for (const source of sourcesOf(entry)) {
    if (isDeepStrictEqual(source, storedSource(source, stored))) continue;
    const where = `site ${String(entry.id)}: sources (${String(source.id)})`;
    const plugin = typeof source.plugin === 'string' ? registry.get(source.plugin) : null;
    if (!plugin) {
      problems.push(`${where}: plugin ${JSON.stringify(source.plugin)} is not available on this server (${registry.unavailableReason(String(source.plugin)) ?? 'unknown'}); its settings cannot be checked, so the source cannot be added or changed`);
      continue;
    }
    const checked = validateSettings(plugin.descriptor.configSchema, source.settings ?? {}, { configDir });
    if (!checked.ok) for (const d of checked.diagnostics) problems.push(`${where}: ${d.message}`);
    const slots = new Set(plugin.descriptor.credentialSchema.map((field) => field.name));
    for (const key of Object.keys(isObject(source.credentials) ? source.credentials : {})) if (!slots.has(key)) problems.push(`${where}: unknown credential "${key}" (${plugin.id} takes ${[...slots].join(', ') || 'none'})`);
  }
  return problems;
}

// [dotted path, value] of every `server-path` setting present in `value`.
function serverPaths(schema: Schema, value: unknown, at: string, out: Array<[string, unknown]>): void {
  if (schema.type === 'string' && schema.kind === 'server-path') {
    if (value !== undefined) out.push([at, value]);
  } else if (schema.type === 'object' && isObject(value)) {
    for (const [key, child] of Object.entries(schema.properties)) serverPaths(child, value[key], at ? `${at}.${key}` : key, out);
  } else if (schema.type === 'array' && Array.isArray(value)) {
    value.forEach((item, i) => serverPaths(schema.items, item, `${at}[${i}]`, out));
  }
}

/** The server-path settings of a source as its plugin declares them; null when the plugin cannot be loaded. */
export function serverPathSettings(source: JsonObject, registry: PluginRegistry): Array<[string, unknown]> | null {
  const plugin = typeof source.plugin === 'string' ? registry.get(source.plugin) : null;
  if (!plugin) return null;
  const out: Array<[string, unknown]> = [];
  serverPaths(plugin.descriptor.configSchema as ObjectSchema, source.settings ?? {}, '', out);
  return out;
}
