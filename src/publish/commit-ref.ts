// The reference write of a CAS (contract §3.5, D7), moved from index.ts: whether it creates the
// reference, its precondition, and the write an intent loaded from SQLite recorded.
import { type RefPrecondition, type RefWrite, restoreRefWrite } from '@foliwake/versioned-repository/foliwake-records';

import type { PublishIntent } from './db.js';
import { required } from './facts.js';

// The CAS creates the reference (live init, first preview) or replaces it.
export const createsRef = (intent: PublishIntent): boolean =>
  intent.init || (intent.channel === 'preview' && required(intent.base, 'base', intent).ref_token === null);

// The precondition of the CAS: create-only when it creates the reference; otherwise the base was
// read from an existing ref, so it has its token.
export const refPrecondition = (intent: PublishIntent): RefPrecondition =>
  createsRef(intent)
    ? { kind: 'absent' }
    : { kind: 'token', token: required(required(intent.base, 'base', intent).ref_token, 'base.ref_token', intent) };

// D7 call site 2: the CAS an intent loaded from SQLite recorded (cas_body byte for byte).
export function restoredRefWrite(intent: PublishIntent): RefWrite {
  const body = required(intent.cas_body, 'cas_body', intent);
  refPrecondition(intent); // the same required fields, checked in the same order as before the move
  // P8b: a body that does not agree with its own intent (channel, operation, target release and
  // generation) is refused (RefWriteIntegrityError, nothing is sent); guarded() keeps the intent
  // commit_unknown and answers PUBLISH_COMMIT_UNKNOWN.
  return restoreRefWrite({
    operation_id: intent.operation_id,
    channel: intent.channel,
    init: intent.init,
    base: intent.base,
    target: required(intent.target, 'target', intent),
    cas_body: body,
  });
}
