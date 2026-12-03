// Organisation › Members: members with role, live access and sites; invitations
// (admins only). Every change goes to core with the signed-in account's grant;
// core decides, this screen only hides what the role cannot do.
import { useCallback, useEffect, useState } from 'react';

import { ApiError } from '../api/client';
import { type CoreClient, type Invitation, type InvitationSent, type Member, type MembershipValue, type Organization, valueOf } from '../api/core';
import { InviteForm, Invitations } from './Invitations';
import { MembershipFields, describeSites } from './MembershipFields';

import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { dataTableClass, noticeBlockClass, panelClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const message = (error: unknown) => (error instanceof Error ? error.message : 'The request failed.');
const date = (ms: number) => new Date(ms).toLocaleDateString();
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
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div className="grid gap-1">
          <h1 className="text-2xl font-semibold tracking-tight md:text-3xl">Members</h1>
          <p className="text-muted-foreground text-sm">
            People of the organisation {org.name} and what they may do. A changed role counts at once, also for signed-in computers.
          </p>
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
          {manage ? (
            <button
              type="button"
              className={buttonVariants()}
              data-testid="invite-open"
              onClick={() => {
                setInviting(true);
                setSent(null);
              }}
            >
              Invite someone
            </button>
          ) : null}
        </div>
      </div>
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
              <th />
            </tr>
          </thead>
          <tbody>
            {(members ?? []).map((member) => (
              <tr key={member.account} data-email={member.email}>
                <td>
                  {member.email}
                  {member.email === me.email ? <> <Badge variant="neutral">you</Badge></> : null}
                  {member.disabled ? <> <Badge variant="warning">disabled</Badge></> : null}
                </td>
                <td data-testid="member-role">
                  {member.role}
                  {member.role === 'developer' && member.live ? ' · live' : ''}
                </td>
                <td>{describeSites(member.sites)}</td>
                <td>{date(member.joinedAt)}</td>
                <td>
                  {manage && removing === member.account ? (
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
                  ) : manage ? (
                    <span className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className={textButtonClass}
                        data-testid="member-change"
                        onClick={() => setEditing({ member, value: valueOf(member) })}
                      >
                        Change
                      </button>
                      <button type="button" className={textButtonClass} data-testid="member-remove" onClick={() => setRemoving(member.account)}>
                        Remove
                      </button>
                    </span>
                  ) : null}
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
            void act(() => core.updateMember(org.id, editing.member.account, editing.value, valueOf(editing.member)), `${editing.member.email} is now ${editing.value.role}.`, true);
          }}
        >
          <h2>Change {editing.member.email}</h2>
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

function SentNotice({ sent }: { sent: InvitationSent }) {
  return (
    <div className={noticeBlockClass} role="status" data-testid="invite-sent">
      <p>
        Invited {sent.invitation.email} as {sent.invitation.role} until {new Date(sent.invitation.expiresAt).toLocaleString()}.
      </p>
      {sent.mailed ? (
        <p className="text-muted-foreground">An invitation mail is on its way.</p>
      ) : (
        <p>
          No mail was sent from this server. Pass this on: sign in with that address at <code data-testid="invite-link">{sent.signIn}</code>
        </p>
      )}
    </div>
  );
}
