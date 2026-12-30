// The organisation and account destinations: in the
// installation's workspace beside the site destinations, and on their own for
// an account without installation authority.
import { useMemo, useRef } from 'react';

import type { AdminApi } from '../api/client';
import { CoreClient } from '../api/core';
import { roleLabel, useOrganizations, type Organizations } from '../organizations';
import { type Route, orgHash } from '../routes';
import { AccountMenu } from '../shell/AccountMenu';
import { AppShell } from '../shell/AppShell';
import { Brand } from '../shell/Brand';
import { InstallationGroup } from '../shell/RailNav';
import type { SignedInAccount } from '../signed-in-account';
import { ComputersScreen } from './ComputersScreen';
import { MembersScreen } from './MembersScreen';

import { noticeBlockClass } from '@/lib/classes';

type PeopleRoute = Extract<Route, { kind: 'org' } | { kind: 'account' }>;

/** Members or Signed-in computers, from the account's organisations (read by the caller). */
export function PeopleScreen({
  core,
  route,
  email,
  installation,
  organizations,
}: {
  core: CoreClient;
  route: PeopleRoute;
  email: string;
  installation: boolean;
  organizations: Organizations;
}) {
  const { orgs, error } = organizations;
  if (route.kind === 'account') return <ComputersScreen core={core} />;
  if (error)
    return (
      <p className="text-destructive text-sm" role="alert">
        {error}
      </p>
    );
  if (!orgs)
    return (
      <p className="text-muted-foreground" role="status">
        Loading…
      </p>
    );
  // Authors see no member list: their page work comes to the dashboard with the Sites slice.
  const visible = orgs.filter((o) => installation || (o.membership && o.membership.role !== 'author'));
  const org = visible.find((o) => o.id === route.org) ?? visible[0];
  if (!org) {
    return (
      <div className={noticeBlockClass} data-testid="no-people">
        <h1>Members</h1>
        <p>Your role does not show the members of your organisation. Ask an admin of it about people and access.</p>
      </div>
    );
  }
  return (
    <MembersScreen
      key={org.id}
      core={core}
      org={org}
      orgs={visible}
      me={{ email, installation }}
      onOrg={(id) => (window.location.hash = orgHash(id))}
      onMembershipChanged={organizations.reload}
    />
  );
}

/** The dashboard of an account without installation authority: its organisations and its computers. */
export function PeopleApp({
  api,
  route,
  account: { email, engine },
  onSignOut,
}: {
  api: AdminApi;
  route: Route;
  account: SignedInAccount;
  onSignOut: () => void;
}) {
  const people: PeopleRoute = route.kind === 'org' || route.kind === 'account' ? route : { kind: 'org', org: null };
  const core = useMemo(() => new CoreClient(api), [api]);
  const organizations = useOrganizations(core, true);
  const mainRef = useRef<HTMLElement>(null);
  const account = { email, engine, role: roleLabel(organizations, false, null), onSignOut, core };
  return (
    <AppShell rail={<PeopleRail route={people} />} topbar={<AccountMenu {...account} />} mainRef={mainRef}>
      <PeopleScreen core={core} route={people} email={email} installation={false} organizations={organizations} />
    </AppShell>
  );
}

function PeopleRail({ route }: { route: PeopleRoute }) {
  return (
    <>
      <Brand />
      <p className="text-muted-foreground px-2.5 text-xs">
        Page work for your sites: use the <code className="font-mono">foliwake</code> command for now.
      </p>
      <InstallationGroup route={route} sites={false} />
    </>
  );
}
