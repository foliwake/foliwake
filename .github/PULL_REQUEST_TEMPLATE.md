## What and why

<!-- What changes for users or developers, and why. Link the issue it closes: "Closes #123". -->

## How it was checked

<!-- Commands you ran and their result, e.g. `pnpm typecheck`, `node tools/test-run.mjs "test/publish/**/*.test.js"`. -->

## Checklist

- [ ] Tests cover the change (a fix has a test that fails without it)
- [ ] Contracts in `docs/contracts/` and the guides in `website/` are updated where behaviour changed
- [ ] Known gaps are listed in `website/reference/limitations.md`, their internals in `docs/engine-limits.md`
- [ ] `node tools/format-changed.mjs origin/main` is clean

<!-- Only for a pull request that adds a section with a number to CHANGELOG.md; delete it otherwise. -->

## Release checklist (RELEASING.md)

- [ ] The number is right: a patch has fixes only, needs nothing by hand and upgrades no stored state
- [ ] Every breaking change and every upgrade of stored state is named under **Breaking**
- [ ] **Update order** says whether servers, preview services or Workers must be updated first, or nothing needs it
- [ ] Every security fix since the last release is under **Security**
- [ ] The full test suite ran on this commit (`pnpm test`); date and result:
- [ ] With the published command line: `foliwake docker install`, `update` from the last release and back, and
      `foliwake dev`
- [ ] The templates and the showroom demos were tried with this engine
- [ ] The environment `engine-release` and the rules for tags are set up as RELEASING.md says
