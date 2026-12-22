# Workflow: check, see, preview, publish

Sources of truth in the engine repository: `website/reference/cli.md` (every command and flag),
`website/guide/preview-publish.md`, `website/guide/branch-previews.md`, `website/guide/frontend-development.md` and
`website/guide/block-examples.md`.

## The loop

1. Edit a page in `content/` or a block in `components/<name>/`.
2. `foliwake page check`: every page and every block example. Repeat until `0 error(s)`.
3. `foliwake dev --watch`: look at the result.
4. Hand over: say what you changed, what `page check` printed, and what you could not check.

Run commands in the project folder: they read `foliwake.config.json` there. Without one they stop with
`CONFIG_REQUIRED`. A configuration that names storage, credentials or remote addresses must be trusted first by its
owner (`foliwake config trust`); do not trust one on someone's behalf.

## `foliwake page check`

```bash
foliwake page check
foliwake page check --json      # machine-readable
```

It validates every page, `site.yaml`, templates, reference tables, block definitions and block examples, and prints
`N page(s) checked: E error(s), W warning(s).` Exit status 1 means errors. Reading the messages: pages.md,
"Read and fix page check messages".

In a folder linked to a site on a server, the npm CLI checks the site's sources on that server, not only the local
folder; the project's README says which one you have.

## `foliwake dev`

```bash
foliwake dev --watch            # http://127.0.0.1:3000/
foliwake dev --watch --port 3001
```

- Serves the working files with live diagnostics; `--watch` reloads open pages after each save and shows problems
  in the page until they are fixed. Diagnostics also at `/_dev/diagnostics`.
- `/_dev/blocks`: every block with its examples, their HTML and problems, at full, tablet and mobile width, light
  and dark. `/_foliwake/blocks`: what authors will see in the catalog.
- The npm CLI runs the engine in a container, so it needs Docker. It uses only local files; no account.
- `foliwake dev --remote` shows the hosted preview's content with local code; it needs the site's endpoints and
  credentials, which are the owner's.

Stop a `dev` you started when you are done with it.

## Preview, publish, branch previews

These change what reviewers or visitors see. **Run them only when the person you work for asked for that step.**

- `foliwake preview` saves pages to the site's protected preview. In a folder linked to a site it sends the files of
  `content/` as they are, but the code of the **last commit**: commit code changes first.
- `foliwake publish` makes previewed pages live. It lists the pages and asks; `--yes` answers the question and
  `--with-code` releases new code with the pages. Add them only for a publish the person you work for asked for,
  in the way the site's `AGENTS.md` says: some sites tell agents without a terminal to run
  `foliwake publish --yes --with-code` on a local server when the preview has new code. Site rules win. Never add
  them to get past a question about something nobody asked you to publish or release.
- A pushed branch (with the starter workflows connected) becomes a **branch preview** at
  `<branch>--<site>--<org>.<preview domain>`: the site's preview content with that branch's code. A merge into `main`
  rebuilds the site's preview with the new code, and with the site setting `codeRelease: auto` (the default) the
  code then goes live by itself when every page builds; with `manual` it waits for a release in the admin.
- A page that uses a block the live code does not have yet shows a problem box in the preview and cannot be
  published until that code is released.

## Do not

- Publish, unpublish, roll back, release code or delete anything on a server unless asked for that exact step.
- Merge into `main` or push to it unless asked: on a connected site a merge prepares a code release and may take it
  live.
- Edit generated files:
  - `.foliwake/` (schemas, types, stories, connection, last preview). Never commit it.
  - `components/components.json` when the site has none in Git: the engine generates it.
  - `scripts/components.js`, the block loader as `foliwake create` wrote it, unless the site says otherwise.
  - Files a site marks as generated (for example a page made from another file by a script); edit the source and
    run the script.
- Commit large data files. A file over 64 MiB, and any file the site keeps in its store, goes behind a pointer:
  `foliwake asset add <file>` uploads it, writes `<file>.ptr` and ignores the file in Git; commit only the pointer.
  It needs the owner's sign-in, so ask. A release holds at most 50 MB of data files by default.
- Commit keys, tokens, `.env` files or preview passwords. Pass secrets by the name of an environment variable
  (`--remote-auth-env NAME`), never as a value.
- Download photos or other media the site's rules do not allow.
- Weaken a check, a test or a definition to make an error go away.
