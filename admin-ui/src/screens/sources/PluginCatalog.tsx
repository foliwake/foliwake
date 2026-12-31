// The plugins on this server: installed, unavailable, disabled by configuration and planned.
import { useApp } from '../../app-context';
import { isInstalled, type DisabledPlugin, type UnavailablePlugin } from '../../api/types';
import { capabilitiesText, notChoosable, pluginVersionText } from './PluginPicker';

import { Note } from '@/components/note';
import { Badge } from '@/components/ui/badge';
import { monoClass, sectionIntroClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export function PluginCatalog() {
  const { plugins } = useApp();
  const installed = plugins.plugins.filter(isInstalled);
  const unavailable = plugins.plugins.filter((p): p is UnavailablePlugin => p.status === 'unavailable');
  const disabled = plugins.plugins.filter((p): p is DisabledPlugin => p.status === 'disabled');
  return (
    <section className="mt-8 grid gap-2" aria-labelledby="catalog-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="catalog-title">Plugins on this server</h2>
        <Badge variant="neutral">
          {installed.length} installed · {disabled.length} disabled · {plugins.planned.length + unavailable.length}{' '}
          unavailable
        </Badge>
      </div>
      <p className={sectionIntroClass}>
        Plugins are installed by the operator on the server (foliwake.plugins.json); the dashboard never installs
        packages. Connectors shipped with the engine that the registry does not select are disabled by configuration.
        Disabled and unavailable entries cannot be selected or saved as sources.
      </p>
      {plugins.problems && plugins.problems.length > 0 ? (
        <Note title="Plugin registry problems" warning>
          <ul data-testid="registry-problems">
            {plugins.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          Only the plugins named here are unavailable; everything else keeps working.
        </Note>
      ) : null}
      <div className="mt-2" data-testid="plugin-catalog">
        {installed.map((p) => (
          <div
            className="flex items-start gap-3 border-t py-4 aria-disabled:[&_h4]:text-muted-foreground"
            key={p.id}
            data-plugin={p.id}
          >
            <span
              className="bg-muted mt-0.5 grid size-9 shrink-0 place-items-center rounded-md border text-xs font-semibold"
              aria-hidden="true"
            >
              {p.displayName.slice(0, 2)}
            </span>
            <div className="grid min-w-0 gap-1 [&_h4]:text-sm [&_h4]:font-semibold [&_p]:text-muted-foreground [&_p]:text-xs">
              <h4>
                {p.displayName} <span className="text-muted-foreground">{pluginVersionText(p)}</span>
              </h4>
              <p>
                <Badge variant="good">Installed</Badge> {p.package ?? 'bundled'} · API {p.apiVersion} ·{' '}
                {capabilitiesText(p)}
              </p>
            </div>
          </div>
        ))}
        {unavailable.map((p) => (
          <div
            className="flex items-start gap-3 border-t py-4 aria-disabled:[&_h4]:text-muted-foreground"
            key={p.id}
            data-plugin={p.id}
            aria-disabled="true"
          >
            <span
              className="bg-muted mt-0.5 grid size-9 shrink-0 place-items-center rounded-md border text-xs font-semibold"
              aria-hidden="true"
            >
              {p.displayName.slice(0, 2)}
            </span>
            <div className="grid min-w-0 gap-1 [&_h4]:text-sm [&_h4]:font-semibold [&_p]:text-muted-foreground [&_p]:text-xs">
              <h4>{p.displayName}</h4>
              <p>
                <Badge variant="warning">Unavailable</Badge> {p.origin === 'shipped' ? 'Shipped with the engine. ' : ''}
                {notChoosable(p).remedy}
              </p>
              {p.reason ? (
                <p className={cn(monoClass, 'text-muted-foreground text-xs')} data-testid={`catalog-reason-${p.id}`}>
                  {p.reason}
                </p>
              ) : null}
            </div>
          </div>
        ))}
        {disabled.map((p) => (
          <div
            className="flex items-start gap-3 border-t py-4 aria-disabled:[&_h4]:text-muted-foreground"
            key={p.id}
            data-plugin={p.id}
            data-state="disabled"
            aria-disabled="true"
          >
            <span
              className="bg-muted mt-0.5 grid size-9 shrink-0 place-items-center rounded-md border text-xs font-semibold"
              aria-hidden="true"
            >
              {p.displayName.slice(0, 2)}
            </span>
            <div className="grid min-w-0 gap-1 [&_h4]:text-sm [&_h4]:font-semibold [&_p]:text-muted-foreground [&_p]:text-xs">
              <h4>{p.displayName}</h4>
              <p>
                <Badge variant="neutral">Disabled by configuration</Badge> {notChoosable(p).remedy}
              </p>
              {p.reason ? (
                <p className={cn(monoClass, 'text-muted-foreground text-xs')} data-testid={`catalog-reason-${p.id}`}>
                  {p.reason}
                </p>
              ) : null}
            </div>
          </div>
        ))}
        {plugins.planned.map((p) => (
          <div
            className="flex items-start gap-3 border-t py-4 aria-disabled:[&_h4]:text-muted-foreground"
            key={p.id}
            data-plugin={p.id}
            aria-disabled="true"
          >
            <span
              className="bg-muted mt-0.5 grid size-9 shrink-0 place-items-center rounded-md border text-xs font-semibold"
              aria-hidden="true"
            >
              {p.displayName.slice(0, 2)}
            </span>
            <div className="grid min-w-0 gap-1 [&_h4]:text-sm [&_h4]:font-semibold [&_p]:text-muted-foreground [&_p]:text-xs">
              <h4>{p.displayName}</h4>
              <p>
                <Badge variant="warning">Not available yet</Badge> {p.reason}
              </p>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
