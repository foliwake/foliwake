// The parts of Installation › Members: the header (title, organisation, Invite someone), a person with
// their avatar, the phone labels of the stacked table, and who may not be removed.
import type { Member, Organization } from '../api/core';
import { PhoneActionBar } from '../shell/ActionBar';

import { ICON } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';

/** The one admin, on their own row: removing them is refused by core, so it is not offered. */
export function soleAdmin(member: Member, members: Member[], me: string): boolean {
  if (member.email !== me || member.role !== 'admin' || member.sites !== null) return false;
  return members.filter((m) => m.role === 'admin' && m.sites === null && !m.disabled).length === 1;
}

/** A label shown before a cell's value where the table stacks (phone width). */
export function PhoneLabel({ children }: { children: string }) {
  return <span className="text-muted-foreground mr-2 inline-block w-16 text-xs md:hidden">{children}</span>;
}

export function Person({ member, you }: { member: Member; you: boolean }) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      <span
        className="bg-muted grid size-8 shrink-0 place-items-center rounded-full border font-semibold uppercase"
        aria-hidden="true"
      >
        {(member.name ?? member.email).slice(0, 1)}
      </span>
      <span className="grid min-w-0">
        <strong className="flex flex-wrap items-center gap-1.5 font-semibold">
          {member.name ?? member.email}
          {you ? <Badge variant="neutral">you</Badge> : null}
          {member.disabled ? <Badge variant="warning">disabled</Badge> : null}
        </strong>
        {member.name ? <span className="text-muted-foreground truncate text-xs">{member.email}</span> : null}
      </span>
    </span>
  );
}

function InviteButton({ onInvite, testId }: { onInvite: () => void; testId: string }) {
  return (
    <Button type="button" data-testid={testId} onClick={onInvite}>
      <ICON.add aria-hidden="true" />
      Invite someone
    </Button>
  );
}

interface HeaderProps {
  org: Organization;
  orgs: Organization[];
  onOrg: (id: string) => void;
  /** Null: this account does not invite. */
  onInvite: (() => void) | null;
}

export function MembersHeader({ org, orgs, onOrg, onInvite }: HeaderProps) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="grid gap-1">
        <h1 className="text-2xl leading-tight md:text-3xl">Members</h1>
        <p className="text-muted-foreground">People in {org.name}.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {orgs.length > 1 ? (
          <NativeSelect aria-label="Organisation" value={org.id} onChange={(e) => onOrg(e.target.value)}>
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </NativeSelect>
        ) : null}
        {onInvite ? (
          <span className="max-md:hidden">
            <InviteButton onInvite={onInvite} testId="invite-open" />
          </span>
        ) : null}
      </div>
      {onInvite ? (
        <PhoneActionBar>
          <InviteButton onInvite={onInvite} testId="invite-open-phone" />
        </PhoneActionBar>
      ) : null}
    </div>
  );
}
