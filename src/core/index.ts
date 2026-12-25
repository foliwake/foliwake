// foliwake-core: the one entrance to operations on sites, as a tRPC router.
// Clients ask, core checks the rules, does the work and answers in plain data.
//
// It lives in `src/core/`, not `packages/core`: packages cannot import `src/`,
// and files are not being moved during the launch.
export { type CoreCaller, createCaller, createOperatorCaller, createServiceCaller } from './caller.js';
export { type CoreError, CoreFailure, refusal, toCoreFailure } from './errors.js';
export { type CoreRouter, coreRouter } from './router.js';
export { type CoreContext, requireBatchable } from './trpc.js';
export type { Grant, Membership } from './grants.js';
export { closeCore } from './operations/executor-of.js';
export type { Operation } from './operations/schemas.js';
export { reached as waitReached } from './operations/wait.js';
export type { Recovery } from './operations/router.js';
export type { SyncResultCore } from './sources/sync-schema.js';
export { type OperationResult, finishedResult } from './operation-result.js';
export { type Actor, type CliKeyView, type InvitationSent, type Member, type MembershipValue, type PendingInvitation, type People, PeopleError } from './people/port.js';
export type { CoreRuntime, CoreSite, SiteEntryFile, SiteRegistry } from './runtime.js';
export type { SiteCreateResult } from './sites/create-schema.js';
export type { BranchHistory, BranchList } from './branches/schemas.js';
export type { Changes, Validation } from './content/schemas.js';
export type { SiteList } from './sites/list-schema.js';
export type { SiteStatus } from './sites/status-schema.js';
export type { PluginList, SourceList } from './sources/schemas.js';
export type { CredentialList, CredentialRemoveResult, CredentialSetResult } from './credentials/schemas.js';
