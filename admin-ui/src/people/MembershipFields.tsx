// Role, live access and site narrowing: the one form of a membership, for an
// invitation and for a change of a member.
import type { MembershipValue, Role } from '../api/core';

import { Checkbox } from '@/components/ui/checkbox';
import { optionCardClass } from '@/lib/classes';

/** Each role with its one-line description, in the order the choice lists them. */
export const ROLES: [Role, string, string][] = [
  ['author', 'Author', 'Updates the preview and publishes pages'],
  ['developer', 'Developer', 'Previews code; releases it only with live access'],
  ['admin', 'Admin', 'Everything on its sites, settings and people included'],
];

export const roleName = (role: Role): string => ROLES.find(([r]) => r === role)?.[1] ?? role;

export function describeSites(sites: string[] | null): string {
  return sites === null ? 'All sites' : sites.join(', ');
}

export function MembershipFields({ value, onChange, sites, idPrefix }: { value: MembershipValue; onChange: (next: MembershipValue) => void; sites: string[]; idPrefix: string }) {
  const narrowed = value.sites !== null;
  const toggle = (site: string, on: boolean) => {
    const current = new Set(value.sites ?? []);
    if (on) current.add(site);
    else current.delete(site);
    onChange({ ...value, sites: [...current].sort() });
  };
  return (
    <div className="grid gap-2">
      <fieldset className="grid gap-2 sm:grid-cols-3" data-testid="role">
        <legend className="mb-1 text-sm font-medium">Role</legend>
        {ROLES.map(([role, name, line]) => (
          <label key={role} className={optionCardClass}>
            <input
              type="radio"
              className="accent-primary mt-1 size-4"
              name={`${idPrefix}-role`}
              value={role}
              checked={value.role === role}
              onChange={() => onChange({ ...value, role, live: role === 'developer' && value.live })}
            />
            <span className="grid gap-0.5">
              <strong className="text-sm font-semibold">{name}</strong>
              <span className="text-muted-foreground text-xs">{line}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {value.role === 'developer' ? (
        <label className="flex items-start gap-2.5">
          <Checkbox className="mt-0.5" data-testid="live" checked={value.live} onChange={(e) => onChange({ ...value, live: e.target.checked })} />
          Live access: may release code and publish
        </label>
      ) : null}
      <fieldset className="grid gap-1.5">
        <legend className="mb-1 text-sm font-medium">Sites</legend>
        <label className="flex items-start gap-2.5">
          <input
            type="radio"
            className="accent-primary mt-0.5 size-4"
            name={`${idPrefix}-scope`}
            checked={!narrowed}
            onChange={() => onChange({ ...value, sites: null })}
          />
          All sites
        </label>
        <label className="flex items-start gap-2.5">
          <input
            type="radio"
            className="accent-primary mt-0.5 size-4"
            name={`${idPrefix}-scope`}
            data-testid="narrow"
            checked={narrowed}
            disabled={sites.length === 0}
            onChange={() => onChange({ ...value, sites: sites.slice(0, 1) })}
          />
          Only some sites
        </label>
        {narrowed
          ? sites.map((site) => (
              <label key={site} className="ml-6 flex items-start gap-2.5">
                <Checkbox
                  className="mt-0.5"
                  data-site={site}
                  checked={value.sites?.includes(site) ?? false}
                  onChange={(e) => toggle(site, e.target.checked)}
                />{' '}
                {site}
              </label>
            ))
          : null}
      </fieldset>
    </div>
  );
}
