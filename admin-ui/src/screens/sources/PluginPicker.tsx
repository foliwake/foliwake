// Choosing a source plugin and filling in its settings and credential references.
import { useApp } from '../../app-context';
import {
  isInstalled,
  type DisabledPlugin,
  type PluginDescriptor,
  type PluginOrigin,
  type SourceView,
  type UnavailablePlugin,
} from '../../api/types';
import { OptionalFields, needsShowing } from '../../forms/OptionalFields';
import { SchemaFields } from '../../forms/SchemaForm';
import type { FieldErrors } from '../../forms/schema';

import { CredentialField, FieldError } from '@/components/fields';
import { monoClass, optionCardClass, sectionIntroClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

/**
 * Badge and plain remedy of a plugin that cannot be chosen: disabled by configuration, or unavailable
 * (missing or failed to load). The loader's own message (package paths, commands) goes under Details.
 */
export function notChoosable(p: UnavailablePlugin | DisabledPlugin): {
  badge: string;
  origin: PluginOrigin | null;
  remedy: string;
} {
  return p.status === 'disabled'
    ? {
        badge: 'Disabled by configuration',
        origin: p.origin,
        remedy: 'Turned off in this server’s plugin registry. Ask the operator to enable it.',
      }
    : {
        badge: 'Unavailable',
        origin: p.origin,
        remedy: `${unavailableRemedy(p)} It is never replaced by another connector.`,
      };
}

/**
 * The concrete action for an unavailable plugin: which registry entry, file or package to fix (the exact error stays
 * under Details).
 */
function unavailableRemedy(p: UnavailablePlugin): string {
  const file = p.registryFile ? ` (${p.registryFile})` : '';
  const pkg = p.package ?? p.id;
  if (p.fault === 'registry-entry')
    return `Its entry for ${pkg} in the plugin registry file${file} is invalid. Ask the operator to correct that entry (the exact problem is under Details), then restart Foliwake.`;
  if (p.fault === 'registry-file')
    return `The plugin registry file${file} cannot be used. Ask the operator to fix that file (see Details), then restart Foliwake.`;
  if (p.code === 'SOURCE_API_INCOMPATIBLE')
    return `${pkg} does not support this Foliwake’s plugin API. Ask the operator to install a compatible version of ${pkg}, then restart Foliwake.`;
  if (p.origin === 'shipped')
    return `The connector shipped with the engine (${pkg}) could not be loaded. Ask the operator to reinstall the engine’s dependencies or rebuild the image (see Details), then restart Foliwake.`;
  if (p.fault === 'package')
    return `The package ${pkg} could not be loaded. Ask the operator to install or repair ${pkg} next to the plugin registry file${file}, then restart Foliwake.`;
  return 'Could not be loaded on this server. Ask the operator to install or repair it (see Details).';
}

/**
 * One not-choosable plugin: a short state and remedy (the real error goes under Details, outside the option's label).
 */
function NotChoosableText({ plugin }: { plugin: UnavailablePlugin | DisabledPlugin }) {
  const info = notChoosable(plugin);
  return (
    <small data-testid={`plugin-state-${plugin.id}`}>
      {info.badge}
      {info.origin === 'shipped' ? ' (shipped with the engine)' : ''} — {info.remedy}
    </small>
  );
}

/** The installed plugins to choose from, with the unavailable, disabled and planned ones shown disabled. */
export function PluginPicker({
  name,
  selected,
  onChoose,
}: {
  name: string;
  selected: string;
  onChoose: (id: string) => void;
}) {
  const { plugins } = useApp();
  return (
    <fieldset className="grid gap-2" data-testid="plugin-picker">
      <legend className="mb-2 text-sm font-medium">Source type</legend>
      {plugins.plugins.map((p) => (
        <div key={p.id} className="grid gap-2">
          <label
            className={cn(
              optionCardClass,
              '[&_small]:text-muted-foreground text-sm [&_small]:mt-0.5 [&_small]:block [&_small]:text-xs',
              !isInstalled(p) && 'bg-muted/50 text-muted-foreground cursor-not-allowed',
            )}
          >
            <input
              type="radio"
              className="accent-primary mt-0.5 size-4"
              name={name}
              value={p.id}
              checked={selected === p.id}
              disabled={!isInstalled(p)}
              onChange={() => onChoose(p.id)}
            />
            <span>
              <strong>{p.displayName}</strong>{' '}
              {isInstalled(p) ? <span className="text-muted-foreground">{pluginVersionText(p)}</span> : null}
              {!isInstalled(p) ? <NotChoosableText plugin={p} /> : <small>{capabilitiesText(p)}</small>}
            </span>
          </label>
          {!isInstalled(p) && p.reason ? (
            <details
              className="text-muted-foreground mt-1 text-xs [&>summary]:cursor-pointer"
              data-testid={`plugin-details-${p.id}`}
            >
              <summary>
                Details<span className="sr-only"> of {p.displayName}</span>
              </summary>
              <p className={cn(monoClass, 'text-xs')}>{p.reason}</p>
            </details>
          ) : null}
        </div>
      ))}
      {/* Planned providers ("Not available yet") are listed in the plugin catalogue only, not offered here. */}
    </fieldset>
  );
}

export const ORIGIN_TEXT: Record<PluginOrigin, string> = {
  bundled: 'bundled',
  shipped: 'shipped with the engine',
  package: 'installed package',
};

/** A bundled plugin has no version of its own: it is the engine's. */
export const pluginVersionText = (p: PluginDescriptor): string =>
  p.origin === 'bundled' ? 'part of Foliwake' : p.packageVersion;

export const capabilitiesText = (p: PluginDescriptor): string =>
  `${p.capabilities.readMode === 'immutable-revision' ? 'Pinned revisions' : 'Reads the current state'} · ${p.capabilities.media ? 'images' : 'no images'} · ${ORIGIN_TEXT[p.origin]}`;

/** Settings and credential references of one plugin, rendered from its descriptor. */
export function PluginFields({
  plugin,
  base,
  settings,
  credentials,
  errors,
  view,
  onSettings,
  onCredential,
}: {
  plugin: PluginDescriptor;
  base: string;
  settings: Record<string, unknown>;
  credentials: Record<string, string>;
  errors: FieldErrors;
  view?: SourceView | undefined;
  onSettings: (settings: Record<string, unknown>) => void;
  onCredential: (name: string, env: string) => void;
}) {
  const general = errors[`${base}.settings`];
  return (
    <>
      <hr className="my-2" />
      <h3>{plugin.displayName} settings</h3>
      <p className={sectionIntroClass}>Rendered from the plugin’s declared settings schema.</p>
      {general ? <FieldError>{general}</FieldError> : null}
      <div className="grid gap-4" data-plugin={plugin.id}>
        <SchemaFields
          schema={plugin.configSchema}
          value={settings}
          path={`${base}.settings`}
          errors={errors}
          onChange={onSettings}
          split
        />
      </div>
      {plugin.credentialSchema.length > 0 ? (
        <>
          <hr className="my-2" />
          <h3>Credential references</h3>
          <p className={sectionIntroClass}>
            Environment-variable names only. Secret values stay on the server and are never shown.
          </p>
          <CredentialFields
            plugin={plugin}
            base={base}
            credentials={credentials}
            errors={errors}
            view={view}
            onCredential={onCredential}
          />
        </>
      ) : null}
    </>
  );
}

type CredentialSpec = PluginDescriptor['credentialSchema'][number];

/** The required credential references, then the optional ones folded away unless one is set or has a problem. */
function CredentialFields({
  plugin,
  base,
  credentials,
  errors,
  view,
  onCredential,
}: {
  plugin: PluginDescriptor;
  base: string;
  credentials: Record<string, string>;
  errors: FieldErrors;
  view?: SourceView | undefined;
  onCredential: (name: string, env: string) => void;
}) {
  const path = (field: CredentialSpec) => `${base}.credentials.${field.name}`;
  const one = (field: CredentialSpec) => (
    <CredentialField
      key={field.name}
      label={field.label}
      name={path(field)}
      value={credentials[field.name] ?? ''}
      onChange={(env) => onCredential(field.name, env)}
      status={view?.credentials[field.name]?.status ?? null}
      savedName={view?.credentials[field.name]?.env ?? null}
      required={field.required}
      error={errors[path(field)]}
      help={field.description}
    />
  );
  const optional = plugin.credentialSchema.filter((field) => !field.required);
  return (
    <>
      {plugin.credentialSchema.filter((field) => field.required).map(one)}
      <OptionalFields
        label="More credential references"
        count={optional.length}
        open={optional.some((field) => needsShowing(credentials[field.name], errors, path(field)))}
        testId="optional-credentials"
      >
        {optional.map(one)}
      </OptionalFields>
    </>
  );
}
