// Inviting by e-mail, and the open invitations of an organisation with revoke
// and resend. An invitation is accepted when that address signs in within 7 days.
import { useState } from 'react';

import type { Invitation, MembershipValue } from '../api/core';
import { MembershipFields, describeSites } from './MembershipFields';

import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { dataTableClass, panelClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export function InviteForm({ sites, onInvite, onCancel }: { sites: string[]; onInvite: (email: string, value: MembershipValue) => Promise<void>; onCancel: () => void }) {
  const [email, setEmail] = useState('');
  const [value, setValue] = useState<MembershipValue>({ role: 'author', live: false, sites: null });
  const [busy, setBusy] = useState(false);
  return (
    <form
      className={cn(panelClass, 'mb-4 max-w-2xl')}
      data-testid="invite-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await onInvite(email.trim(), value);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>Invite someone</h2>
      <label className="text-sm font-medium" htmlFor="invite-email">
        E-mail
      </label>
      <Input id="invite-email" data-testid="invite-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
      <MembershipFields idPrefix="invite" value={value} sites={sites} onChange={setValue} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={buttonVariants()} data-testid="invite-send" disabled={busy || value.sites?.length === 0}>
          Invite
        </button>
        <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function Invitations({ invitations, onRevoke, onResend }: { invitations: Invitation[]; onRevoke: (invitation: Invitation) => void; onResend: (invitation: Invitation) => Promise<void> }) {
  return (
    <div className={cn(panelClass, 'mt-4')}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2>Invitations</h2>
        <span>Accepted when the address signs in; 7 days</span>
      </div>
      {invitations.length === 0 ? (
        <p className="text-muted-foreground p-4 text-sm" data-testid="no-invitations">
          No open invitations.
        </p>
      ) : (
        <table className={dataTableClass} data-testid="invitations">
          <thead>
            <tr>
              <th>E-mail</th>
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
                  {invitation.role}
                  {invitation.role === 'developer' && invitation.live ? ' · live' : ''}
                </td>
                <td>{describeSites(invitation.sites)}</td>
                <td>{invitation.invitedBy ?? 'the server'}</td>
                <td>{invitation.expired ? <Badge variant="warning">expired</Badge> : new Date(invitation.expiresAt).toLocaleDateString()}</td>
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
      )}
    </div>
  );
}
