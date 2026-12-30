// Organisation › Members: members with role, live access and sites; invitations
// (admins only). Every change goes to core with the signed-in account's grant;
// core decides, this screen only hides what the role cannot do.
import { useCallback, useEffect, useState } from 'react';

import { linkCommand } from '../../../src/accounts/link-command';
import { ApiError } from '../api/client';
import { type CoreClient, type Invitation, type InvitationSent, type Member, type MembershipValue, type Organization, valueOf } from '../api/core';
import { InviteForm, Invitations } from './Invitations';
import { MembersHeader, Person, PhoneLabel, soleAdmin } from './MemberParts';
import { MembershipFields, describeSites, roleName } from './MembershipFields';

import { buttonVariants } from '@/components/ui/button';
import { dataTableClass, noticeBlockClass, panelClass, textButtonClass } from '@/lib/classes';
import { day } from '@/lib/time';
import { cn } from '@/lib/utils';

const message = (error: unknown) => (error instanceof Error ? error.message : 'The request failed.');
/** Core said this role may not read it (any more): nothing to show, not an error. */
const forbidden = (error: unknown) => error instanceof ApiError && (error.code === 'ROLE_FORBIDS' || error.code === 'FORBIDDEN');

export function MembersScreen({ core, org, orgs, me, onOrg, onMembershipChanged }: { core: CoreClient; org: Organization; orgs: Organization[]; me: { email: string; installation: boolean }; onOrg: (id: string) => void; onMembershipChanged: () => Promise<void> }) {
  const manage = me.installation || (org.membership?.role === 'admin' && org.membership.sites === null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [sites, setSites] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ member: Member; value: MembershipValue } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [sent, setSent] = useState<InvitationSent | null>(null);

  // Each read stands on its own: an invitations list the role may no longer read (after a
  // self-demotion) is empty, and never discards the members that were read.
  const load = useCallback(async () => {
    const [list, open, all] = await Promise.allSettled([core.members(org.id), manage ? core.invitations(org.id) : Promise.resolve([]), manage ? core.sites() : Promise.resolve({ sites: [] })]);
    if (list.status === 'fulfilled') setMembers(list.value);
    else if (forbidden(list.reason)) setMembers([]);
    setInvitations(open.status === 'fulfilled' ? open.value : []);
    setSites(all.status === 'fulfilled' ? all.value.sites.filter((site) => site.org === org.id).map((site) => site.id) : []);
    const failed = [list, open, all].find((result) => result.status === 'rejected' && !forbidden(result.reason));
    if (failed?.status === 'rejected') setError(message(failed.reason));
  }, [core, org.id, manage]);

  useEffect(() => {
    setMembers(null);
    void load();
  }, [load]);

  // The notice follows the reloaded list, so what it says is what the list shows.
  // A membership change can be the signed-in account's own: the organisations (and so `manage`) are read again.
  const openInvite = () => {
    setInviting(true);
    setSent(null);
  };

  const act = async (work: () => Promise<unknown>, done: string, membership = false) => {
    setError(null);
    setNotice(null);
    let ok = false;
    try {
      await work();
      ok = true;
    } catch (failure) {
      setError(failure instanceof ApiError && failure.code === 'MEMBERSHIP_CHANGED' ? `${failure.message} The list now shows the current state.` : message(failure));
    }
    setEditing(null);
    setRemoving(null);
    await load();
    if (ok && membership) await onMembershipChanged();
    if (ok) setNotice(done);
  };

  return (
    <section data-testid="members-screen">
      <MembersHeader org={org} orgs={orgs} onOrg={onOrg} onInvite={manage ? openInvite : null} />
      {error ? <p className="text-destructive text-sm" role="alert" data-testid="people-error">{error}</p> : null}
      {notice ? <p className="text-success text-sm" role="status" data-testid="people-notice">{notice}</p> : null}
      {inviting ? (
        <InviteForm
          sites={sites}
          onCancel={() => setInviting(false)}
          onInvite={async (email, value) => {
            try {
              const result = await core.invite(org.id, email, value);
              setSent(result);
              setInviting(false);
              setError(null);
              await load();
            } catch (failure) {
              setError(message(failure));
            }
          }}
        />
      ) : null}
      {sent ? <SentNotice sent={sent} /> : null}
      <div className={panelClass}>
        <table className={dataTableClass} data-testid="members">
          <thead>
            <tr>
              <th>Person</th>
              <th>Role</th>
              <th>Sites</th>
              <th>Joined</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {(members ?? []).map((member) => (
              <tr key={member.account} data-email={member.email}>
                <td>
                  <Person member={member} you={member.email === me.email} />
                </td>
                <td>
                  <PhoneLabel>Role</PhoneLabel>
                  <span data-testid="member-role">
                    {roleName(member.role)}
                    {member.role === 'developer' && member.live ? ' · live' : ''}
                  </span>
                </td>
                <td>
                  <PhoneLabel>Sites</PhoneLabel>
                  {describeSites(member.sites)}
                </td>
                <td>
                  <PhoneLabel>Joined</PhoneLabel>
                  {day(new Date(member.joinedAt))}
                </td>
                <td>
                  {!manage ? null : soleAdmin(member, members ?? [], me.email) ? (
                    <span className="text-muted-foreground text-xs" data-testid="only-admin">
                      The only admin
                    </span>
                  ) : removing === member.account ? (
                    <span className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className={buttonVariants({ variant: 'outline' })}
                        data-testid="remove-confirm"
                        onClick={() => void act(() => core.removeMember(org.id, member.account, valueOf(member)), `${member.email} was removed.`, true)}
                      >
                        Remove {member.email}
                      </button>
                      <button type="button" className={textButtonClass} onClick={() => setRemoving(null)}>
                        Keep
                      </button>
                    </span>
                  ) : (
                    <span className="flex flex-wrap items-center gap-x-4 gap-y-2">
                      <button type="button" className={textButtonClass} data-testid="member-change" onClick={() => setEditing({ member, value: valueOf(member) })}>
                        Change role
                      </button>
                      <button type="button" className={textButtonClass} data-testid="member-remove" onClick={() => setRemoving(member.account)}>
                        Remove
                      </button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {members === null ? <p className="text-muted-foreground" role="status">Loading members…</p> : null}
      </div>
      {editing ? (
        <form
          className={cn(panelClass, 'mb-4 max-w-2xl')}
          data-testid="member-editor"
          onSubmit={(e) => {
            e.preventDefault();
            void act(() => core.updateMember(org.id, editing.member.account, editing.value, valueOf(editing.member)), `${editing.member.email} is now ${roleName(editing.value.role).toLowerCase()}.`, true);
          }}
        >
          <h2>Change the role of {editing.member.email}</h2>
          <MembershipFields idPrefix="edit" value={editing.value} sites={sites} onChange={(value) => setEditing({ ...editing, value })} />
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={buttonVariants()} data-testid="member-save" disabled={editing.value.sites?.length === 0}>
              Save
            </button>
            <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
      {manage ? (
        <Invitations
          invitations={invitations}
          onRevoke={(invitation) => void act(() => core.revokeInvitation(org.id, invitation.id), `The invitation of ${invitation.email} was revoked.`)}
          onResend={async (invitation) => {
            try {
              setSent(await core.resendInvitation(org.id, invitation.id));
              setError(null);
            } catch (failure) {
              setError(message(failure));
            }
            await load();
          }}
        />
      ) : null}
    </section>
  );
}

/** With the address of this server: the shell where the command is run may not have it. */
const linkCommandFor = ({ invitation, signIn }: InvitationSent): string =>
  linkCommand({ email: invitation.email, publicOrigin: new URL(signIn, window.location.href).origin });

function SentNotice({ sent }: { sent: InvitationSent }) {
  return (
    <div className={noticeBlockClass} role="status" data-testid="invite-sent">
      <p>
        Sent: {sent.invitation.email} is invited as {roleName(sent.invitation.role).toLowerCase()} until {day(new Date(sent.invitation.expiresAt))}.
      </p>
      {sent.mailed ? (
        <p className="text-muted-foreground">An invitation mail is on its way.</p>
      ) : (
        <p>
          No mail was sent from this server. Whoever runs it prints a one-time sign-in link for this address and passes
          it on: <code data-testid="invite-link">{linkCommandFor(sent)}</code>
        </p>
      )}
    </div>
  );
}
