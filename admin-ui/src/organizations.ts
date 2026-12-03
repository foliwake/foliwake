// The signed-in account's organisations with its membership in each (`org.list`): the people screens
// list them, and the header names the account's role from them.
import { useCallback, useEffect, useState } from 'react';

import type { CoreClient, Organization, Role } from './api/core';

export interface Organizations {
  /** Null until read. */
  orgs: Organization[] | null;
  error: string | null;
  /** Reads them again (after a membership changed). */
  reload: () => Promise<void>;
}

/** Reads the organisations once `enabled` (signed in), and again on `reload`. */
export function useOrganizations(core: CoreClient, enabled: boolean): Organizations {
  const [orgs, setOrgs] = useState<Organization[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setOrgs(await core.organizations());
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not read the organisations.');
    }
  }, [core]);
  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, reload]);
  return { orgs, error, reload };
}

const ROLE_NAME: Record<Role, string> = { admin: 'Admin', developer: 'Developer', author: 'Author' };

/**
 * The account's role as the header shows it: the roles of its memberships that may cover `site` (one
 * for all the organisation's sites, or one naming it; without a site: every membership), led by
 * "Installation admin" when it has installation authority. "Member" while none is known yet; "role
 * unknown" when the last read failed: memberships read before (say, before a self-demotion) no longer
 * count. With memberships in several organisations every distinct role shows.
 */
export function roleLabel(organizations: Organizations, installation: boolean, site: string | null): string {
  if (organizations.error) return installation ? 'Installation admin · role unknown' : 'Role unknown';
  const roles = (organizations.orgs ?? []).flatMap(({ membership }) =>
    membership && (site === null || membership.sites === null || membership.sites.includes(site)) ? [ROLE_NAME[membership.role]] : [],
  );
  const role = [...new Set(roles)].join(', ');
  if (installation) return role ? `Installation admin · ${role}` : 'Installation admin';
  return role || 'Member';
}
