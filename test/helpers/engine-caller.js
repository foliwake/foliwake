// A remote caller as the engine's clients name themselves: @foliwake/cli's caller with this engine's router
// manifest and client name (the open CLI sends its own; the server must accept both).
import { createRemoteCaller } from '@foliwake/cli';

import { procedureManifest } from '../../dist/core/contract.js';
import { engineClientName } from '../../dist/shared/engine-identity.js';

/** `{ origin, token, fetch? }` → a CoreCaller against that server. */
export function engineRemoteCaller(options) {
  return createRemoteCaller({ ...options, manifest: procedureManifest(), client: engineClientName() });
}
