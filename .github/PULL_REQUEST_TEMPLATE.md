## What and why

<!-- What changes for users or developers, and why. Link the issue it closes: "Closes #123". -->

## How it was checked

<!-- Commands you ran and their result, e.g. `pnpm typecheck`, `node tools/test-run.mjs "test/publish/**/*.test.js"`. -->

## Checklist

- [ ] Tests cover the change (a fix has a test that fails without it)
- [ ] Contracts in `docs/contracts/` and the guides in `website/` are updated where behaviour changed
- [ ] Known gaps are listed in `website/reference/limitations.md`, their internals in `docs/engine-limits.md`
- [ ] `node tools/format-changed.mjs origin/main` is clean
