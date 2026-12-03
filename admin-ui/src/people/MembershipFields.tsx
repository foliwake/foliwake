// Role, live access and site narrowing: the one form of a membership, for an
// invitation and for a change of a member.
import type { MembershipValue, Role } from '../api/core';

import { Checkbox } from '@/components/ui/checkbox';
import { NativeSelect } from '@/components/ui/native-select';

export const ROLE_TEXT: Record<Role, string> = {
  admin: 'Admin: sites, settings, sources, people',
  developer: 'Developer: previews and code; live only with live access',
  author: 'Author: preview, publish and unpublish pages',
};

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
      <label className="text-sm font-medium" htmlFor={`${idPrefix}-role`}>
        Role
      </label>
      <NativeSelect
        id={`${idPrefix}-role`}
        data-testid="role"
        value={value.role}
        onChange={(e) => onChange({ ...value, role: e.target.value as Role, live: e.target.value === 'developer' && value.live })}
      >
        {(Object.keys(ROLE_TEXT) as Role[]).map((role) => (
          <option key={role} value={role}>
            {ROLE_TEXT[role]}
          </option>
        ))}
      </NativeSelect>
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
          All sites of the organisation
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
