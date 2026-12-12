# Contributing to Foliwake

Thank you for helping. Bug reports, documentation fixes, new content-source plugins and engine changes are all
welcome. For anything larger than a fix, open an issue first so we can agree on the approach before you write code.

## Before your first pull request

- **Developer Certificate of Origin.** Sign off every commit with `git commit -s`: the `Signed-off-by:` line
  certifies the [Developer Certificate of Origin](https://developercertificate.org/), that you wrote the change or
  have the right to submit it under this project's license. Nothing else is needed before your first pull request.
- **Security issues** never go in a public issue or pull request: see [SECURITY.md](SECURITY.md).
- Be kind: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) applies to every issue, pull request and discussion.

## Working on the engine

[docs/development.md](docs/development.md) explains how to run Foliwake from a checkout, the dev server, the local
store and the tests. You need Node.js 22.22 or newer, pnpm, Docker (store and publishing tests) and Google Chrome
(browser tests).

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm store:up                      # the local S3-compatible store some tests need
pnpm test                          # everything; or one area: node tools/test-run.mjs "test/publish/**/*.test.js"
```

### The `foliwake` command from your checkout

Users install the command from npm (`npm install -g foliwake`). To run your checkout's command instead (the
engine's own commands plus the npm package's):

```bash
pnpm build
npm link                           # `foliwake` in every terminal now runs this checkout
foliwake --version
```

Run `pnpm build` again after pulling or changing code. With nvm, `npm link` belongs to the current Node version.
If you installed the npm package too, remove it (`npm uninstall -g foliwake`) so it does not shadow the link.

## Pull requests

- Branch from `main` and open a pull request into `main`. One concern per pull request; split large work into a
  series that each builds and passes on its own.
- CI must pass. Never put `[skip ci]` or another skip marker on a commit that lands on `main`: releases and the
  documentation site are built from `main`.
- **Tests.** A fix comes with a test that fails without it; a feature comes with tests of its behaviour and its
  errors. Do not weaken, skip or delete a test to make a change pass.
- **Contracts.** The HTML of blocks, release records, the delivery behaviour and the plugin interface are specified
  in [docs/contracts/](docs/contracts/). A change to any of them updates the contract in the same pull request.
- **Documentation.** A change users see updates the guides or reference in [website/](website/README.md). Something
  that is knowingly left out goes into [website/reference/limitations.md](website/reference/limitations.md).
- **Generated files.** When you change CLI help, run `pnpm cli:reference`; when you change block schemas,
  `pnpm blocks:schema`. Commit the regenerated files.

## Code style

- Prettier with the repository settings (120 columns). New files must be formatted; an old file is formatted, in its
  own commit, when you first change it. `node tools/format-changed.mjs origin/main` checks your branch the way CI
  does; add `--write` to fix it.
- Small files and functions: `test/core/boundary.test.js` sets the ceilings (400 lines per file, 80 per function)
  and only lets them go down.
- Readable over clever: one thought per line, small named functions, comments that explain why rather than what.
  Comments describe the code as it is; history belongs in commit messages.
- No secrets, `.env` files, local paths or internal host names in commits. Test fixtures use obviously fake
  credentials and `example.com` / `example.net` hosts.

## Commit messages

Say what changed and why, in the present tense, and sign the commit off (`git commit -s`, see above). If the pull
request is not finished, mark it as a draft.

## License

By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), as certified
by your sign-off.
