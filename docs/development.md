# Developing Foliwake

How to work on the engine itself: running it from a checkout, the dev server, preview and publishing on a local
store, code releases, several sites, the dashboard and the connectors. To build a site with Foliwake, start with the
[public guides](https://docs.foliwake.org/) instead. How to send changes: [CONTRIBUTING.md](../CONTRIBUTING.md).

## Running Foliwake from a checkout

Setting up your own site (separate Markdown and frontend folders, configuration, publishing): **[docs/quickstart.md](quickstart.md)**. Working on Foliwake itself:

Requires Node.js ≥ 22.22 (Chokidar 6 needs it), pnpm, Google Chrome (browser tests) and Docker (preview, publishing and store tests).

Every command that acts on a site needs a project configuration file: write one as in [step 2 of the quickstart](quickstart.md#2-bind-it-with-a-configuration-file), or start the dashboard with `pnpm foliwake admin --config foliwake.config.json --create`, and name it with `--config <file>` or `FOLIWAKE_CONFIG`.

```bash
pnpm install
export FOLIWAKE_CONFIG=~/my-site/foliwake.config.json
pnpm foliwake dev   # working files on http://127.0.0.1:3000 (loopback only); add --watch to reload the browser after edits
pnpm build          # compile the engine (TypeScript → dist/); `pnpm foliwake …`, `pnpm test` and the other scripts do it when sources changed
pnpm typecheck      # strict type check, no output
pnpm foliwake page check # validate all pages and components/components.json
pnpm foliwake --help
pnpm test         # all tests; store and real-store tests need `pnpm store:up`
pnpm test:acceptance  # the owner demos, automated (real CLI, store and browser)
pnpm test:ci      # the fast set that CI runs: no store, Docker, browser or network
pnpm test:old-engine   # the engine of the last release on today's data; needed before a release (see below)
# R2 portability tests read a git-ignored .env (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET) and skip with a visible gap without it
```

Pull requests in the public repository are checked by GitHub Actions ([tests.yml](../.github/workflows/tests.yml)): build, typecheck, the open-source hygiene scan (`pnpm oss:scan`) and the fast test set, `pnpm test:ci` (in four parallel shards). That set needs no store, Docker, browser or network (store tests skip with `FOLIWAKE_SKIP_STORE=1`); [tools/ci-tests.mjs](../tools/ci-tests.mjs) lists what it leaves out and why. Run `pnpm test:ci` before opening a pull request to see what CI will see. A job of its own starts both Cloudflare Workers in the local Workers runtime and compares their answers with the Node origin's ([test/workers-runtime](../test/workers-runtime/answers.test.js), see [the package's README](../packages/worker-origin/README.md#test-in-the-workers-runtime)). It does not replace the full suite: `pnpm test` with the store, Google Chrome and Docker runs locally before every merge.

**Before every release run `pnpm test:old-engine`.** An engine of the release before has to read, recover and work on
the state and the records that this one writes, also on a database whose old operations lost their lists: that is what
going back to it needs. Build a checkout of the last released commit and name it:

```bash
FOLIWAKE_OLD_ENGINE=<checkout> pnpm test:old-engine
```

The release run does the same before a person approves it ([RELEASING.md](../RELEASING.md)). Without a checkout the
command fails. The other test commands only report the test as skipped, and so does CI on pull requests: a green pull
request says nothing about it.

A change to the content generator, block definitions or the block kit also runs the acceptance harness, which
compiles the same sites with two engine builds and fails on any difference; its allowlist names only changed tests:
`node tools/compat/acceptance.mjs --before <checkout of main> --after <your checkout> --sites <manifest.json>
[--allow <allowlist.json>]`. Both checkouts need a built `dist/`, and Google Chrome reads the block fields. The
manifest lists your local copies of the sites; the engine's own fixtures are added unless it sets
`"engineFixtures": false`. A full run is the acceptance: it also fails when fewer than four sites are listed, the
fixtures are left out, a block shape it must cover is missing, or a site marked `"release": true` builds no code
release. `--partial` compares what is listed and reports that it is not the acceptance. The header of
[tools/compat/acceptance.mjs](../tools/compat/acceptance.mjs) says what it compares.

Edit any file in the site's content folder or under its `components/`, `scripts/` or `styles/` and refresh the browser. There is no build step. Invalid content returns a diagnostics page (file, line, column, code and a suggested fix); all diagnostics are listed at `/_dev/diagnostics`.

With `pnpm foliwake dev --watch` open pages reload by themselves (a full page reload, no hot module replacement): the server watches the local `components/`, `scripts/` and `styles/` (`.js`, `.css`, `.json`, no dotfiles) and the local Markdown content, and several saves within 200 ms cause one reload. Problems after a change — an invalid `components/components.json`, a JavaScript syntax error in a module under `components/` or `scripts/`, content errors, and in the browser failed script/stylesheet loads, uncaught errors and components the loader marked as failed — are printed in the terminal and shown in an overlay at the bottom of the page (file, line, problem, fix). Save the corrected file and the page reloads and recovers; no restart. Only local files are watched; nothing polls a store, preview or live. Code changes are detected with Chokidar: by polling file stats every second on macOS (where native directory events proved unreliable) and by native file-system events on Linux and other platforms; the terminal shows the mode at start. Override it with `--watch-polling` / `--no-watch-polling` or `FOLIWAKE_WATCH_POLLING=1|0` (polling helps on network folders, bind mounts or any host where saves are not picked up). Precedence: the flag, then `FOLIWAKE_WATCH_POLLING`, then Chokidar's own `CHOKIDAR_USEPOLLING`, then the platform default; the start-up line names the setting that decided and any variable it overrode. Polling runs every 1000 ms (`CHOKIDAR_INTERVAL` is ignored). The Markdown content is watched with fs.watch plus a rescan at most every second. Without `--watch`, nothing is injected into pages and you refresh by hand.

The dev server listens on 127.0.0.1. `FOLIWAKE_DEV_LISTEN_HOST` (an IP address) changes that: `foliwake dev` of the npm CLI (`@foliwake/cli`, without the engine on the computer) runs this server in a throwaway container of the image with `FOLIWAKE_DEV_LISTEN_HOST=0.0.0.0` and publishes the port on the host's 127.0.0.1 only. Pages still answer loopback host names only.

### Remote content (`dev --remote`)

To work on a frontend against the content of a deployed site instead of local Markdown, run in the frontend checkout:

```bash
foliwake dev --remote --watch          # preview content (the default), local components/, scripts/, styles/
foliwake dev --remote live --port 3001 # live content; live is used only when named, never as a fallback
```

Endpoints come from a committed, secret-free `foliwake.remote.json` (version 2: `{"version": 2, "site": "<site>",
"preview": {"url": "https://…", "auth": {"type": "basic", "username": "…", "passwordEnv": "<ENV NAME>"}}, "live":
{…}}`), another file with `--remote-config <file>` or `FOLIWAKE_REMOTE=<file>`, or `--remote-url <url>
[--remote-auth-user <name> --remote-auth-env <NAME>]`. The password is read from the named environment variable at start
(missing → refused) and stays in the dev server process. The remote page is parsed (parse5) and only the children of
`<main>`, the title, the description, `lang`, `data-html-contract` and `data-template` are kept and wrapped in the local
shell, so deployed JS/CSS never loads (`/code/…` is refused); `/media/<sha256>.<ext>` is fetched from the remote origin.
The local site code is read as a code release reads it: a site without `components/components.json` gets the descriptor
the engine generates from its block folders and `site.yaml` `blocks`, and a page that names a template gets the local
template's attribute, stylesheet and script, as on preview and live. Contract mismatches, unknown templates and
components the local descriptor does not declare are shown in a banner (and the `--watch` overlay) above the readable
content. Besides that site code, remote mode never reads the site configuration, content folders, the state database,
the store or plugins, and never polls the remote site: a refresh or reload fetches the page. Details: [contract
§9](contracts/content-components.md).

## Preview and publishing

Three views of the same site, each on its own port:

| Command | Shows | Port |
|---|---|---|
| `pnpm foliwake dev` | working files, every refresh (`--watch`: reloads by itself) | 3000 |
| `pnpm foliwake serve preview` | drafts saved with `foliwake preview` (protected, never cached) | 8081 |
| `pnpm foliwake serve live` | published content | 8080 |

`pnpm foliwake serve all` starts preview and live together. Publishing writes immutable releases to a local S3-compatible store (SeaweedFS in Docker) and switches the live site with one conditional write.

```bash
pnpm store:up                       # SeaweedFS on 127.0.0.1:8333
pnpm foliwake code prepare            # once on a new site: release 1 (fixed code release, no pages)
pnpm foliwake page changes --changed        # what differs from live (text and images)
pnpm foliwake preview help            # save the draft of page `help` to preview
pnpm foliwake publish help --wait     # publish only `help`
pnpm foliwake site status                  # live, preview, code, pending work (--json for scripts)
pnpm foliwake release rollback <release-id> --latest-live   # earlier release live again, as a new release
pnpm foliwake page unpublish help --latest-live
pnpm foliwake operation recover --wait          # finish interrupted operations and cache refreshes
```

Pages are addressed by their front-matter `id`. Only selected pages change; other drafts stay private. Renaming a Markdown file keeps its URL; a new `path` goes live only when published. Deleting a file never unpublishes. Preview beyond loopback requires HTTPS (`--tls-cert`, `--tls-key`) and a preview password named by `previewTokenEnv` (HTTP Basic user `preview`).

Images are served as generated variants (480/960/1600 px and the original width, metadata stripped); original files are never served. Finished variants are cached in the site's state directory (`cache/media`; kept to about 4 GiB as it grows, least recently used first out; a cache that cannot be read or written only makes runs slower), so a preview or publication encodes only new or changed images; deleting that folder is always safe. SVG is not supported until a separate decision on safe processing and delivery.

Workflow state lives in the site's `stateDir`; the live site is served from the store alone. Details: [releases and delivery contract](contracts/releases-delivery.md) and the [website guides](../website/README.md).

## Code releases and branch previews

JS/CSS is released separately from content, always from a clean Git commit (no push needed). Preparing code never changes the live site; releasing it is a separate, explicit step that keeps the live content. Every write names what it expects: the live release (`--expect sr_…` or `--latest-live`), or a branch's selection (`--expect sel_…`, `none` for a new branch, or `--latest-selection`).

```bash
pnpm foliwake branch bootstrap                                # once: default branch preview = live code
pnpm foliwake branch update feature/hero --rev feature/hero --expect none   # prepare that commit, show it in its branch preview
pnpm foliwake branch list                                     # code per branch, preview URLs (--json: each selection)
pnpm foliwake branch delete feature/hero --latest-selection   # stop serving that branch preview (code stays)
pnpm foliwake code release <code-id> --latest-live            # make that code live (content unchanged)
pnpm foliwake code rollback <earlier-code-id> --latest-live   # earlier live code again (content unchanged)
```

Branch previews share the same draft content and differ only in code: `http://<previewBaseHost>:8081/` is the author review view (draft content with the code it was prepared against — exactly what `publish` puts live), `http://<branch-label>.<previewBaseHost>:8081/` (printed by the commands) shows a branch's code, the default branch included. A site's optional `previewUrl` (the public author preview address used by the dashboard's review links) must reach the plain preview host: a branch preview host (`<label>.<previewBaseHost>`, `<label>.localhost`) is refused, and a CDN or alias must forward to `previewBaseHost` — Foliwake cannot verify what an external alias forwards to. Pages already open keep loading their own code version. Uncommitted changes under `components/`, `scripts/` or `styles/` block code preparation; `pnpm foliwake dev` keeps serving uncommitted files.

### Local cache

`pnpm cache:up -- --config <file>` starts Varnish on `http://127.0.0.1:8090` in front of the live origin (port 8080). Publishing then purges the changed pages; code promotion and rollback purge all HTML. `pnpm cache:down` stops it.

## Several sites (project configuration)

One `foliwake.config.json` binds each site to its frontend Git repository, content directory, bucket, state directory and host names. One `serve` process then serves every site on the shared listeners: the Host name selects the site, the port selects live (8080) or preview (8081).

```json
{
  "version": 1,
  "sites": [
    {
      "id": "a",
      "code": { "root": "../a-frontend", "repository": "https://github.com/example/a.git" },
      "sources": [{ "id": "content", "plugin": "local-markdown", "owns": ["/"], "settings": { "root": "../a-content" } }],
      "storage": { "endpoint": "http://127.0.0.1:8333", "bucket": "foliwake-a" },
      "stateDir": "./.foliwake/a",
      "liveHosts": ["a.localhost"],
      "previewBaseHost": "preview.a.localhost"
    }
  ]
}
```

```bash
pnpm foliwake site list --config foliwake.config.json            # sites, hosts, repositories, bindings
pnpm foliwake code prepare --config foliwake.config.json --site a         # with several sites, --site is required
pnpm foliwake publish help --config foliwake.config.json --site a --wait
pnpm foliwake serve all --config foliwake.config.json             # http://a.localhost:8080/, http://preview.a.localhost:8081/
pnpm foliwake site adopt --config foliwake.config.json --site a   # bind an existing bucket and its state (publishes nothing)
```

Every site needs its own bucket and state directory; the whole file is validated before anything is written. Code is prepared only from the configured checkout, whose `origin` must match `code.repository` (`null` binds a local-only checkout by path). Branch previews use `http://<branch-label>.preview.<site>.localhost:8081/`. Secrets stay in environment variables named in the file (`accessKeyEnv`, `secretKeyEnv`, `previewTokenEnv`). The file is the only way to name a site: without it these commands stop and say how to create one. `FOLIWAKE_CONFIG` can replace `--config`.

### Configuration dashboard

```bash
pnpm foliwake admin --config foliwake.config.json          # 127.0.0.1:8099 only; prints a one-time login link
pnpm foliwake admin --config new.config.json --create --port 0
```

Sign in with your account: the first time, `foliwake account bootstrap --email you@example.com --public-origin http://127.0.0.1:<port>` creates the owner account and prints a one-time link; later, the dashboard's "Sign in by e-mail" (with mail) or `foliwake account link --email …` (without). The dashboard edits the same file as the CLI (revision-checked, atomic writes, bound fields fixed), runs read-only repository/storage checks and an explicit write-permission probe under `_probe/admin-<random>/`. It never creates buckets or initializes sites, and it changes nothing on its own: content-source checks, syncs, previews and publications run only when you start them, and a publication needs the reviewed preview (unpublish and rollback stay CLI-only). Git sources use the shipped Git Markdown connector (the engine-owned Git acquisition works on Linux and macOS); legacy `contentRoot` sites are fully supported.

### Content-source connectors

`pnpm install` in a checkout (and the Docker image) installs the three connectors shipped with the engine as pnpm workspace packages under `plugins/`: Drupal (`@foliwake/drupal`), Google Docs (`@foliwake/google-docs`) and Git Markdown (`@foliwake/git-markdown`). The engine's default registry `foliwake.plugins.json` selects all three next to the bundled local Markdown, so `pnpm foliwake source plugins` lists four installed plugins. Nothing is fetched from a package registry for them (`pnpm install --frozen-lockfile --offline` works from a warm store), and nothing is published to npm.

All four shipped connectors (Google Docs, Git Markdown, Drupal and Google Drive Markdown) are written in TypeScript (`plugins/<name>/src/`): `pnpm build` compiles them to their `dist/` after the engine, Google Docs first because Git Markdown and Google Drive Markdown import it (`CONNECTOR_PACKAGES` in `src/bootstrap/stamp.js`), and the scripts that build when sources changed rebuild them too. The launchers do not check them: a connector that is not built is a plugin registry problem, never a reason to refuse the engine.

An explicit registry (`FOLIWAKE_PLUGINS=/path/foliwake.plugins.json`) **replaces** the default list. `{"shipped": "drupal"}` selects a shipped connector from the engine's installation, wherever the file lives; `{"package": "<name>"}` loads a package installed next to that file (custom plugins such as a source of your own, or a pinned connector version) and never falls back to the shipped copy. `{"version": 1, "plugins": []}` disables all three: `foliwake source plugins` and the dashboard then show them as "Disabled by configuration" (a shipped connector that fails to load shows its loading error and remedy instead). Format, precedence and failure messages: [plugin contract §2.1](contracts/content-source-plugins.md#21-deployment-registry-foliwakepluginsjson). Status of each connector: [website/reference/status.md](../website/reference/status.md).

## Writing content

A page is a Markdown file with front matter. Components are fenced blocks with the info string `component` containing YAML with named fields:

````markdown
---
id: home
path: /
title: Welcome
---

# Welcome

This is an ordinary paragraph with [a link](/questions).

```component
name: hero
title: Learn at your own pace
description: Short lessons and clear explanations.
image:
  src: ./images/road.jpg
  alt: A road through the countryside
```
````

Field order does not matter; unknown, duplicate, missing or wrongly typed fields are errors. Supported components in HTML contract version 1: `hero` (CSS only) and `accordion` (CSS + JS; native `<details>` without JavaScript). Full rules: [content and components contract](contracts/content-components.md).

## Large sites

`tools/large-site` makes a site of any size (pages in several languages with fields and pictures, the same bytes for
the same options), as a folder of Markdown and as a live release, and works on it in one process with a store in
memory. No Docker is needed:

```bash
pnpm build
node tools/large-site/measure.mjs --pages 5000            # milliseconds of a preview and a publication of one page
node tools/large-site/measure.mjs --pages 5000 --count    # what they looked at: list entries, rows, JSON, requests
node tools/large-site/measure.mjs --pages 18800 --files 2 # the work on the releases alone, without the folder
node tools/large-site/measure.mjs --pages 1250 --flat     # all pages of a language in one folder; previews all too
```

The tests in `test/large-site` compare the counts of the operations and lookups they name at two small sizes, and fail
in CI when one grows faster than the site. They see walks through arrays, Maps, Sets and `Object.entries`, not a loop by
index, and only the operations they run: a new operation or lookup over all pages needs a test of its own there.
`FOLIWAKE_LARGE_SITE_PAGES=6000` runs the same tests at a real size. To find a page of a release by its
ID use `findEntry` or `pagesById`: they walk the release once.

The counts of files (folders listed, the names they gave, files copied or linked) see only `node:fs/promises`. Whoever
asks for the exact letter case of a file passes on the `FolderNames` of its build or scan
(`src/shared/folder-names.ts`), so a folder is listed once for all its files, and once more when a file is not among
them. One is never kept for a later build or scan.

## Repository layout

```text
content/              demo pages and images (the author's working directory)
components/           components.json descriptor + <name>/<name>.{css,js}
scripts/components.js browser loader (native ES modules, no bundler)
styles/styles.css     global styles
src/                  the engine, strict TypeScript compiled to dist/ (ignored); src/cli/foliwake.js and
                      src/cdn/setup.js are small JS launchers that refuse to run a stale build
src/content/          Markdown → validated semantic HTML (unified/remark/rehype, yaml)
src/server/           local development server
src/media/            image variants (sharp) for local, preview and publication
src/source/           file watcher with rescans: page index, renames, collisions
src/store/            re-exports of the storage package (S3 adapter, capability probe, memory store)
packages/versioned-repository/  the storage library (R3): store port and adapters, canonical hashing
packages/plugin-api/  the plugin interface (`@foliwake/plugin-api`, types only), re-exported as
                      `foliwake/plugin-api`
src/publish/          publisher: releases, conditional commit, recovery, rollback (SQLite state)
src/origin/           live and preview origin listeners reading only the store
src/shared/           naming, configuration, canonical JSON, digests, descriptor rules
src/cli/              command-line interface (`pnpm foliwake --help`; compiled entry dist/cli/main.js)
src/branches/         branch selections for branch previews
src/cdn/              Varnish configuration and purger
config/varnish/       VCL template
docker-compose.yml    local SeaweedFS
tools/                engine build (tools/build.mjs) and the compatibility-fixture generator
test/                 content, media, source, browser (headless Chrome), store, publish, integration;
                      JavaScript tests run against dist/; test/types holds negative type checks
docs/                 contracts and the quickstart
plugins/              shipped content-source connectors (pnpm workspace packages @foliwake/drupal,
                      @foliwake/git-markdown, @foliwake/google-docs), each with its own LICENSE
foliwake.plugins.json the engine's default plugin registry ({"shipped": …} entries)
```
