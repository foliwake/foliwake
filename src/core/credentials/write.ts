// `credentials.set` and `credentials.remove`: the installation's owner stores or removes a value.
// Both are idempotent: the same value stored again is the same state; removing what is not
// stored answers `removed: false`. A value is never repeated in an answer, an error or a log.
import { CredentialStoreError } from '../../credentials/provider.js';
import { checkServiceAccountKey, looksLikeServiceAccountKey } from '../../credentials/service-account.js';
import { credentialEnvProblem } from '../../sites/credential-env.js';
import { refusal } from '../errors.js';
import { requireGrant } from '../grants.js';
import type { CoreContext } from '../trpc.js';
import type { CredentialRemoveResult, CredentialSetResult } from './schemas.js';
import { credentialUses, credentialsOfRuntime } from './uses.js';

/** Credentials serve every site of the installation: only its owner changes them. */
function requireInstallation(ctx: CoreContext): string {
  const grant = requireGrant(ctx.grant);
  if (!grant.installation)
    throw refusal('INSTALLATION_REQUIRED', 'forbidden', "Only the installation's owner may change credentials.");
  return grant.principal;
}

/** The name rule of the configuration (src/sites/credential-env.ts): a name a source may reference. */
function requireUsableName(name: string): void {
  if (credentialEnvProblem(name, 'the credential name') === null) return;
  const message = 'This name cannot hold a credential: it is a system variable or one of Foliwake’s own settings.';
  throw refusal('CREDENTIAL_NAME_INVALID', 'invalid', message);
}

function serviceAccountOrRefusal(value: string) {
  if (!looksLikeServiceAccountKey(value)) return null;
  const checked = checkServiceAccountKey(value);
  if (!checked.ok) throw refusal('CREDENTIAL_KEY_INVALID', 'invalid', checked.problem);
  return checked.facts;
}

function storeRefusal(error: unknown): never {
  if (error instanceof CredentialStoreError) throw refusal(error.code, 'unavailable', error.message);
  throw error;
}

export async function setCredential(
  ctx: CoreContext,
  input: { name: string; value: string },
): Promise<CredentialSetResult> {
  const by = requireInstallation(ctx);
  requireUsableName(input.name);
  const serviceAccount = serviceAccountOrRefusal(input.value);
  const provider = credentialsOfRuntime(ctx.runtime);
  const { updatedAt } = await provider.set(input.name, input.value, { by }).catch(storeRefusal);
  const facts = await provider.describe(input.name);
  return { name: input.name, updatedAt, shadowedByEnv: facts.source === 'env', serviceAccount };
}

async function requireUnused(ctx: CoreContext, name: string): Promise<void> {
  const uses = await credentialUses(ctx.runtime, await ctx.runtime.sites());
  if (!uses.some((use) => use.name === name)) return;
  const message =
    'A content source uses this credential; change or remove that source first (`credential list` shows which).';
  throw refusal('CREDENTIAL_IN_USE', 'conflict', message);
}

export async function removeCredential(ctx: CoreContext, input: { name: string }): Promise<CredentialRemoveResult> {
  requireInstallation(ctx);
  await requireUnused(ctx, input.name);
  const provider = credentialsOfRuntime(ctx.runtime);
  const removed = await provider.remove(input.name);
  const facts = await provider.describe(input.name).catch(() => ({ source: null }));
  return { name: input.name, removed, stillSetByEnv: facts.source === 'env' };
}
