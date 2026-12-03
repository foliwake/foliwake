// Credentials of the installation: names a source's `credentials` refers to, and their values,
// kept by the credential resolver (src/credentials/provider.ts). Values go in, never out.
import { procedure, router } from '../trpc.js';
import { listCredentials } from './list.js';
import {
  credentialListInput,
  credentialListSchema,
  credentialRemoveInput,
  credentialRemoveSchema,
  credentialSetInput,
  credentialSetSchema,
} from './schemas.js';
import { removeCredential, setCredential } from './write.js';

export const credentialsRouter = router({
  /** Whether each credential is set, where from, and which sources use it (installation; site admins: their sites). */
  list: procedure
    .input(credentialListInput)
    .output(credentialListSchema)
    .query(({ ctx, input }) => listCredentials(ctx, input.site)),
  /** Stores a value under a name (the installation's owner); the environment still wins. */
  set: procedure
    .input(credentialSetInput)
    .output(credentialSetSchema)
    .mutation(({ ctx, input }) => setCredential(ctx, input)),
  /** Removes a stored value (the installation's owner); refused while a source uses the name. */
  remove: procedure
    .input(credentialRemoveInput)
    .output(credentialRemoveSchema)
    .mutation(({ ctx, input }) => removeCredential(ctx, input)),
});
