# Create a site frontend

`foliwake create` makes a new frontend project, ready for `foliwake dev` and for a code release: one example block (or three), local sample pages, site styles, the component loader, quick tests, and GitHub workflows for checks, branch previews and production. It works like `npm create vite`: it asks only for what you did not give as flags, and only in a terminal.

```bash
foliwake create my-site
```

```text
┌  Create a Foliwake site
│
◇  Template
│  minimal
│
◇  Add React support? (React vendored in scripts/vendor/, no npm install, and a React example block)
│  No
│
◇  Add Storybook for your blocks? (needs the Foliwake CLI for `npm run stories`)
│  No
│
◇  Create a Git repository and the first commit?
│  Yes

Checked with @foliwake/site-check 0.31.0: no problems.
Created my-site (template minimal, create-foliwake 0.31.0).
Git: new repository (branch main), first commit 3f9c2a1.

Next:
  cd my-site
  npx @foliwake/site-check            re-check after every change; the platform runs the same checks
  npm i -g foliwake                   the Foliwake CLI: local preview, sign-in, sites, keys
  foliwake dev --watch                the local preview at http://127.0.0.1:3000/ (runs the engine in Docker)
  …

◇  Connect to a Foliwake server?
│  http://localhost:8080
│
◇  Site on http://localhost:8080
│  Create a new site "my-site"

Creating site my-site on http://localhost:8080…
Created site my-site in organisation default on http://localhost:8080.
```

The last question lists each server this computer is signed in to (with the account's e-mail and the one used last), servers you signed out of and Foliwake Cloud (marked "sign in"), "Another server…" (an address; `http://localhost:8080` is offered when you know no server yet) and "Not now". A server you are not signed in to is signed in to at once, as `foliwake login` does it (the browser opens with the code). Then: "Create a new site" (only for an organisation admin), "Link an existing site" or "Not now". "Not now", Ctrl+C in the sign-in or a failed sign-in keep the project and print how to connect it later.

`foliwake create` runs create-foliwake (`npm create foliwake`): the template comes with it, and it checks the project with `@foliwake/site-check` before anything is written. The engine's tests render its starters with the rules of `code prepare` and `page check`.

## Questions and flags

| Question | Flag | Default without a terminal |
| --- | --- | --- |
| Project folder | the argument (`.` for the current folder) | `foliwake-site` |
| The folder is not empty | `--overwrite` (remove its files) or `--keep-existing` (add next to them) | refused |
| Template | `--template minimal` or `--template examples` | `minimal` |
| Site id on your Foliwake server (at most 12 characters, see below) | `--site <id>` (`--site ""`: none) | none |
| React support | `--react` / `--no-react` | no |
| Storybook for the blocks | `--storybook` / `--no-storybook` | no |
| Install Storybook's npm packages now (asked only after Storybook) | `--install` / `--no-install` | no |
| Git repository and first commit | `--git` / `--no-git` | yes |
| Connect to a Foliwake server | `--server <origin>` (or `cloud`; also `FOLIWAKE_SERVER`) skips the server question; `--no-connect` skips it all | not asked |
| Create a new site / Link an existing site | `--create-site` (id: `--site`, else the folder name) or `--link-site <id>` | nothing; with one of them: the server of `--server`, `FOLIWAKE_SERVER`, else the only one you are signed in to (several: refused, name one) |
| Replace the folder's link to another server or site | `--relink` | refused |

`--no-interactive` never asks, even in a terminal; `--interactive` asks even when no terminal is detected. Ctrl+C or Escape in a question cancels the run: nothing is written (exit status 130).

- **The site id** follows the server's rule: at most 12 characters, lowercase letters, digits and single inner hyphens,
  starting with a letter (`docs`, `help-2`, `foli-test1`). Without `--site`, a new site takes the folder name: when
  the folder name does not fit (`foli-test1-site` has 15 characters), give the site its own id with `--site
  foli-test1`. The folder keeps its own name.
- **`.git` is never touched.** A folder that holds only `.git` counts as empty; `--overwrite` removes everything else.
- **Inside an existing Git repository** (for example a monorepo) no repository is created and nothing is committed; review and commit the new files there.
- **The first commit uses your Git identity** (`user.name` and `user.email` from your Git configuration). If none is configured, the project is still created; the command says so and exits 1.
- The templates: `minimal` has one page and the block `note`; `examples` adds the blocks `steps` (CSS only) and `quiz` (JavaScript with [block-kit](https://sdk.foliwake.org/blocks/write-a-block#block-kit): it emits the `answer` and `complete` events of the blocks contract's assessment extension) and a second page.
- **React support** adds React without npm and without a build step: `scripts/vendor/react.js`, React and ReactDOM in one ES module (production build of the exact versions this create-foliwake release was built with, about 220 KB minified, 68 KB gzipped, loaded only on pages with a React block), its MIT license in the file's header comment (kept in code releases) and as `scripts/vendor/react.LICENSE.txt`, the example block `poll`, rendered with block-kit's `ctx.mount`, and `scripts/react-view.js`, the React view `ctx.mount` takes. `create` copies the files from create-foliwake; nothing is downloaded. `foliwake blocks new <name> --react` then writes blocks that use it. [React in blocks](https://sdk.foliwake.org/blocks/write-a-block#react-in-blocks) explains it.

## What you get

```text
my-site/
├── .github/workflows/  frontend-checks.yml, branch-preview.yml, production.yml
├── components/note/  note.json (fields), note.css, note.example.md (examples)
├── content/index.md      local sample page (the welcome page; its logo in content/images/)
├── scripts/components.js the component loader (calls each block's init(root, host))
├── styles/styles.css
├── tests/                site.test.mjs, workflows.test.mjs
├── site.yaml             no authoring default: each page names `authoring: blocks-v3`
├── foliwake.config.json  local configuration (found by commands run in this folder)
├── package.json          scripts: check, test, dev, check:pages (no dependencies)
├── README.md
└── .gitignore
```

With React the project also has `components/poll/` and `scripts/vendor/` (above). With Storybook the project also has `.storybook/`, a `pnpm-workspace.yaml` that lets pnpm run esbuild's install script, and the npm scripts `stories` and `build-stories` with Storybook as development dependencies; run `npm install && npm run stories` ([Block examples and Storybook](/guide/block-examples#storybook)). With Storybook, a terminal also asks "Install its npm packages now with npm?" (default No; the package manager is the one that runs `create`, else npm); `--install` installs them in the new folder, with or without a terminal; `--no-install` never does, and without a terminal nothing is installed unless `--install` is given. Without Storybook nothing is installed.

There is no build step. `content/` holds sample pages. In a folder linked to a site, `foliwake preview` sends the pages of `content/` to the server and `foliwake publish` puts them live. A site can also take its pages from [Git, Google Drive or Drupal](/guide/sources).

## Then

- [Write a block](https://sdk.foliwake.org/blocks/write-a-block) on the SDK docs site:
  fields, styles, block-kit and React.
- [Develop a frontend](/guide/frontend-development): `dev`, automatic reload, remote preview content.
- [Frontend components](/guide/frontend-components): how blocks, fields and the loader work.
- [Block examples, catalog and Storybook](/guide/block-examples): `/_dev/blocks`, the authors' catalog on preview, `foliwake blocks render`.
- **Connected folders**: `.foliwake/connection.json` binds the folder to its server and site (Foliwake Cloud is stored as `"server": "cloud"`, so it survives a move of the cloud to another domain); `preview` and `publish` use it. `foliwake site unlink` removes it (nothing changes on the server).
- **Connect to GitHub**: see [branch previews](/guide/branch-previews#connect-the-repository) and [roll out frontend code](/guide/code-rollout). The project's README lists the GitHub environments, secrets and variables. The workflows stay inert until `FOLIWAKE_SITE_ID` and `BRANCH_PREVIEWS_ENABLED` / `FRONTEND_PRODUCTION_DEPLOY_ENABLED` are set. Then a branch push updates its branch preview, and a merge into `main` prepares the site's preview; you release it in the admin (Code → Release…).
