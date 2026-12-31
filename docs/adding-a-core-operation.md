# Adding a core operation and its command

Core (`src/core/`) is a tRPC router; the CLI command is a thin wrapper over one operation. Use `sites.status` and `foliwake site status` as the worked example; `content.validate` and `foliwake page check` for an operation on the working files (`input: { kind: 'workspace' }`: the files stay with the runtime and never travel in a request).

## The operation

1. **Schemas first.** In `src/core/<resource>/`, write the Zod input as `z.strictObject` and the output schema. The output schema is a privacy boundary: keys it does not list do not leave core. Derive the types with `z.output`; do not declare them twice.
2. **Router: input, permissions, call.** Add a short procedure to `src/core/<resource>/router.ts`. The order is always the input schema, then the permission check (`requireSiteAccess(ctx, site, action)` with the operation's action from `src/core/permissions.ts`, the one table of what each role may do; or `requireGrant`), then a helper beside the router that does the work. Helpers check no permissions and are not exported from `src/core/index.ts`.
3. **Safe answers.** No absolute paths, bucket names or secrets. Say for each output field what it can hold: written by the engine, stored as submitted (check its form), or free text (scrub it, `src/core/scrub.ts`). Scrubbing removes what the site's settings name and any absolute path, so it does not make a foreign exception's text safe: answer with a fixed text by what failed and pass the original to `runtime.logDetail`, which the CLI prints with `--debug`. A page path in free text reads `<path>`: carry a page's identity in its own fields.
4. **Errors.** Throw engine errors as they are; `toCoreFailure` in `src/core/errors.ts` turns each kind into a `CoreError` with a fixed text. Add a line there for a new kind. Refusals use `refusal()`, and never repeat what the caller asked for.
5. **Tests.** Every operation has a test that a grant of another organisation gets `FORBIDDEN`, that no grant gets `UNAUTHORIZED`, and, unless every role may do it, that a role without its action gets `ROLE_FORBIDS`. An operation that names no site cannot say `FORBIDDEN`: a list leaves out what the grant does not cover, and what belongs to no organisation needs only a grant (`sites.list`, `sources.plugins`).

## The command

Commands that call one core operation live in the open CLI, `@foliwake/cli` (`foliwake-js/packages/cli/src/commands/`), which this engine includes as an oclif plugin (`package.json` `oclif.plugins`) and gives its local runtime (`src/cli/engine-runtime.ts`): the same class runs against a server and, with `--config` or a local project, on this computer. Add the command there, in its own pull request: the directory is the resource, the file is the verb (`commands/site/status.ts` is `foliwake site status`). It extends that package's `CoreCommand` and holds no logic: flags to input (with `--input` as the escape hatch), call `this.core.<resource>.<operation>(input)`, text for people with `this.log`, `return` the raw answer that `--json` prints. Then pin the new `@foliwake/cli` version here. `src/cli/commands/` keeps only what needs the engine (servers, Docker, blocks, accounts, legacy `preview`/`publish`); `test/build/cli-plugin.test.js` fails when a command id is in both.

Then run `pnpm core:contract` (the procedure's kind and types for clients outside this repository, `core-contract/`; a test fails when it is out of date; changes stay additive: a renamed procedure or input field is a new API version) and `pnpm cli:reference`: [the CLI reference](../website/reference/cli.md) is generated from the commands, and a test fails when it is out of date.

A core failure exits 1 and a flag parse error exits 2. `--debug` prints the underlying error on stderr. Input schemas are strict objects; a `z.record` would put caller-chosen keys in error paths, so decide that in `src/core/errors.ts` first.

## Over HTTP

Every procedure is also served on `/api/rpc/<procedure>` by `foliwake api serve` (`src/http/`), with the grant of the caller's sign-in token, and every command gets `--server`: the command calls the same `this.core`, which is then @foliwake/cli's remote caller. So an operation needs nothing extra for HTTP, but what it reads from the runtime is the server's: the working files of `input: { kind: 'workspace' }` are the server's sources, never the caller's folder.

## File size

Files in `src/core` and `src/cli/commands` aim at 300 lines at most; `test/core/boundary.test.js` fails above 400 and holds the listed large files to their exact recorded size: a change that shortens one lowers its record.

## Long operations

A long mutation (sync, publish, unpublish, rollback, …) does not answer with its result: it answers with an operation, a row of `core_operations` in the site's state database (`src/core/operations/`). The row says the state (`queued`, `running`, `succeeded`, `failed`, `cancelled`, `unknown`), the stage and steps, whether it can be cancelled now, the cache refresh after a commit (`delivery`), and the result of its kind, checked against the kind's schema before it is stored. Clients read it with `operations.get`, `list` and `wait` (`until: 'commit' | 'delivery'`, a required `timeoutMs`; at the limit it answers the row as it is and stops nothing), and ask for a stop with `operations.cancel`.

- **Accept, then run.** The procedure checks the input and the grant, then the executor accepts a row: with an `idempotencyKey`, the same key and request give the same operation and another request with that key is `IDEMPOTENCY_CONFLICT`. The executor claims the row (owner, lease, a new `claim_generation`), checks the grant again, runs the kind's handler, and writes progress and the outcome only while it holds the claim. After a commit it owns the bounded cache refresh; what it leaves goes to recovery.
- **Checks of a new request** that read the site's state belong in the submission's `check`: a retry of an accepted
  request is answered without them.
- **Lists of old operations.** An old operation may have lost its long lists: `detailsRemovedAt` says when, and its row
  is never written again with a result. A long list in the result of a sync is named a fact or a list in
  `src/operations/detail-removal/removable-lists.ts`, a field of a publisher intent in `src/publish/intent-facts.ts`.
- **Links.** A handler passes `work.linkIntent` to the publisher (`linkIntent`) and `work.linkAttempt` to the sync coordinator: the link to the engine's intent or source attempt is written in the transaction that creates it, and a worker that lost its claim cannot create one. A sync passes `work.commitBoundary` to the coordinator, and a branch deletion calls it in the branch manager's `begin`: under the state lock, before the first write that cannot be undone, it checks the claim and any cancel request and makes the operation non-cancellable; a deletion links its evidence (`work.linkBranchDelete`) in the same transaction.
- **Recovery.** `operations.recover` works under the site's state lock: while a worker holds it, the call is refused
  (`STATE_LOCKED`) and nothing is touched. It looks only at rows whose lease ran out or whose owner is a process on this
  host that is gone; one whose worker holds its own lock (a deploy, a storage reset) is left alone. It takes the claims,
  renews them while it works, runs the engine's own recovery, and gives each row the verdict of its links: no link is
  `NOT_STARTED`; an intent says what the publisher's recovery found; a source attempt says whether its snapshot was
  selected; a branch deletion succeeded only when the ref carries its own retirement, or a later revival started from
  it. It never runs an operation again. What it did not settle is given back.
  - **What may go live.** An interrupted write of live is resolved, and so may go live. A caller that asked a person
    first passes `liveWrites`, the `operation_id`s of `sites.status` that were confirmed: when another one is open, the
    call is refused (`RECOVERY_NOT_CONFIRMED`) before anything is touched. Without it every open one is resolved.
    One lock covers this check, the claims and the publisher's recovery (`onConfirmed` of `publisher.recover`), so a
    refused or busy call leaves the claims of a slow worker as they were.
  - **`abandoned: true`** in a read is a hint: the lease of an unfinished row ran out by the reader's clock. Its worker
    may be paused, or the clocks may differ. Only recovery decides.
- **Writes need `expect`.** A long write states what it expects to change (the reviewed preview, the live release it saw) and is refused when that changed.
