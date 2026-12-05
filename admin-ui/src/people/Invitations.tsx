// Inviting by email (a dialog), and the open invitations of an organisation with revoke
// and resend. An invitation is accepted when that address signs in within 7 days.
import { useState, type FormEvent } from 'react';

import type { Invitation, MembershipValue } from '../api/core';
import { MembershipFields, describeSites, roleName } from './MembershipFields';

import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { dataTableClass, panelClass, textButtonClass } from '@/lib/classes';
import { day } from '@/lib/time';
import { cn } from '@/lib/utils';

export function InviteForm({ sites, onInvite, onCancel }: { sites: string[]; onInvite: (email: string, value: MembershipValue) => Promise<void>; onCancel: () => void }) {
  const [email, setEmail] = useState('');
  const [value, setValue] = useState<MembershipValue>({ role: 'author', live: false, sites: null });
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await onInvite(email.trim(), value);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="sm:max-w-2xl" initialFocus="#invite-email">
        <DialogHeader>
          <DialogTitle>Invite someone</DialogTitle>
        </DialogHeader>
        <form className="grid gap-4" data-testid="invite-form" onSubmit={(e) => void submit(e)}>
          <div className="grid gap-1.5">
            <label className="text-sm font-medium" htmlFor="invite-email">
              Email
            </label>
            <Input id="invite-email" data-testid="invite-email" type="email" autoComplete="off" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <MembershipFields idPrefix="invite" value={value} sites={sites} onChange={setValue} />
          <DialogFooter>
            <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={onCancel}>
              Cancel
            </button>
            <button type="submit" className={buttonVariants()} data-testid="invite-send" disabled={busy || value.sites?.length === 0}>
              Send invitation
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The open invitations; shown only when there is one. */
export function Invitations({ invitations, onRevoke, onResend }: { invitations: Invitation[]; onRevoke: (invitation: Invitation) => void; onResend: (invitation: Invitation) => Promise<void> }) {
  if (invitations.length === 0) return null;
  return (
    <section className={cn(panelClass, 'mt-4')} aria-labelledby="invitations-title">
      <header className="grid gap-1">
        <h2 id="invitations-title">Invitations</h2>
        <p className="text-muted-foreground">Accepted when the address signs in. Invitations expire after 7 days.</p>
      </header>
      <table className={dataTableClass} data-testid="invitations">
          <thead>
            <tr>
              <th>Email</th>
              <th>Role</th>
              <th>Sites</th>
              <th>Invited by</th>
              <th>Expires</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {invitations.map((invitation) => (
              <tr key={invitation.id} data-email={invitation.email}>
                <td>{invitation.email}</td>
                <td>
                  {roleName(invitation.role)}
                  {invitation.role === 'developer' && invitation.live ? ' · live' : ''}
                </td>
                <td>{describeSites(invitation.sites)}</td>
                <td>{invitation.invitedBy ?? 'the server'}</td>
                <td>{invitation.expired ? <Badge variant="warning">expired</Badge> : day(new Date(invitation.expiresAt))}</td>
                <td>
                  <span className="flex flex-wrap items-center gap-2">
                    <button type="button" className={textButtonClass} data-testid="invitation-resend" onClick={() => void onResend(invitation)}>
                      Resend
                    </button>
                    <button type="button" className={textButtonClass} data-testid="invitation-revoke" onClick={() => onRevoke(invitation)}>
                      Revoke
                    </button>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
    </section>
  );
}
