# Public Foliwake documentation

This standalone VitePress project publishes only Markdown in `website/` (excluding this maintainer README). The internal `docs/` tree is not included in the site build.

Requires Node.js 22.22 or newer and pnpm 10.33.0. From the repository root:

```bash
pnpm --dir website install --frozen-lockfile
pnpm --dir website dev
pnpm --dir website build
pnpm --dir website preview
```

## Where the site is served

The site is served at the root of `docs.foliwake.org`, so it is built with base `/` (the default). To build for a sub-path, set `DOCS_BASE`, for example `DOCS_BASE=/docs/ pnpm --dir website build`, or pass `--base /docs/` to `vitepress build`.

## Publishing

Every merge to `main` that touches `website/**` (and a manual run of the workflow) builds the site and publishes it to `docs.foliwake.org`, once publishing is enabled (see below). Until then the workflow only checks that the site builds. Do not publish an unprotected copy, for example on GitHub Pages.

How it works:

- `.github/workflows/docs.yml`, job `publish`: runs after `build`, only in `foliwake/foliwake`, only on `main`, never for pull requests or forks, and only when the repository variable `DOCS_PUBLISH_ENABLED` is `true`. It builds with `vitepress build --base /`, packs `website/.vitepress/dist` as a deterministic `tar.gz` and sends it over SSH on stdin. Its permissions are `contents: read`; the SSH key lives only in the GitHub environment `docs`.
- `deploy/docs/docs-deploy.py` on the server: the only command that key can run. It checks the archive before anything changes: at most 50 MB compressed and 200 MB expanded, at most 20,000 entries, only regular files and directories with safe relative names (sparse files are refused too), and `index.html` and `assets/` must be present. It extracts the archive next to the served directory and takes a hard-link snapshot of the live version, which becomes the rollback copy. Then it installs each changed file into `/opt/foliwake/docs` with an atomic rename, assets first and `index.html` last, so a reader always gets either the old file or the new one. The directory itself stays the same, so the read-only bind mount into the gateway keeps working and Caddy needs no change or restart. The hashed assets of the version that was live before are kept, so pages already open in a browser still load; assets of older versions are removed. Every extracted file is fsynced as it is written; the live files are fsynced before they are linked into the snapshot (the live site may have been deployed by hand), and the snapshot and its entry in the state directory are fsynced before the state records the replacement as begun. One atomic, fsynced write of its state ends the replacement. No test hook is read from the environment (the tests inject faults by loading the script as a module). The answer is JSON and appears in the workflow run summary.
- If a replacement is interrupted, for example by a killed process or a reboot, the site may mix two versions. In that case rollback is refused, the snapshot is kept, and the next deploy installs the complete new version. The rollback copy is then that snapshot, which is complete, never the mixed state.
- The deploy account is trusted. The lock and the symlink checks only prevent accidents; they do not stop another process running as the same user.

### Rollback and status

With the docs deploy key (the request goes on stdin):

```bash
echo '{"action":"status"}' | ssh -i <docs key> foliwake-deploy@<server> docs-deploy
echo '{"action":"rollback","expect":"<id of the live version from status>"}' | ssh -i <docs key> foliwake-deploy@<server> docs-deploy
```

Rollback puts the previous version back and keeps the replaced one as the new previous, so a second rollback goes forward again. With `expect`, a retried rollback changes nothing once the live version has changed. The next merge to `main` publishes over a rollback. Manual publishing still works as before (see the server README); the next automated deploy then keeps the manually copied version as its previous one. It notices the manual copy by comparing the live files with the file list and content digest it recorded: the whole live tree (with the manual version's own assets) becomes the rollback copy, and an archive identical to the last automated one is installed again rather than skipped.

### Enabling it (owner steps, once)

On your machine:

1. Generate a new key used only for this: `ssh-keygen -t ed25519 -N '' -C docs-publish -f ./docs_publish_ed25519`.
2. Record the server's host key: `ssh-keyscan -t ed25519 <server> > docs_known_hosts`, and compare its fingerprint (`ssh-keygen -lf docs_known_hosts`) with the one on the server (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`).

On the server, as root:

3. Install the forced command (Python 3 only, no packages):
   `install -o root -g root -m 0755 deploy/docs/docs-deploy.py /usr/local/bin/foliwake-docs-deploy`
4. Let the deploy user replace the documentation (no sudo rule is needed: it owns the served directory's entries and a state directory on the same filesystem; the gateway only reads them):

   ```bash
   install -d -o foliwake-deploy -g foliwake-deploy -m 0755 /opt/foliwake/docs-state
   chown -R foliwake-deploy:foliwake-deploy /opt/foliwake/docs
   chmod 0755 /opt/foliwake/docs
   ```

   `/opt/foliwake/docs-state` must be on the same filesystem as `/opt/foliwake/docs` (the command refuses otherwise). It holds `previous/` (the rollback copy), `state.json` and a lock file. Do not recreate `/opt/foliwake/docs` itself: it is the bind-mount source.
5. Add one line to `~foliwake-deploy/.ssh/authorized_keys` with the new public key:

   ```text
   command="/usr/local/bin/foliwake-docs-deploy",restrict ssh-ed25519 AAAA… docs-publish
   ```

6. Check it from your machine: `echo '{"action":"status"}' | ssh -i ./docs_publish_ed25519 foliwake-deploy@<server> docs-deploy` answers `"result": "ok"`.

On GitHub (repository settings of `foliwake/foliwake`):

7. Create the environment `docs`, with deployment branches limited to `main`.
8. Add the environment secrets: `DOCS_SSH_KEY` (the private key file), `DOCS_KNOWN_HOSTS` (the `docs_known_hosts` file), `DOCS_SSH_TARGET` (`foliwake-deploy@<server>`). Then delete the local private key copy.
9. Add the repository variable `DOCS_PUBLISH_ENABLED` = `true`. Run the workflow once from the Actions tab (`workflow_dispatch` on `main`) and check the summary.

To switch it off, set `DOCS_PUBLISH_ENABLED` to anything else, or remove the `authorized_keys` line (the key stops working).

## Writing rules

- Describe what `main` does. Check commands and feature claims against the code before publishing. Describe unmerged work as planned, without PR numbers.
- Do not link to the source repository: it is private, so readers cannot open those links. Link to pages of this site instead.
- Keep secrets, server names and private infrastructure details out of the pages.
- The command sections of `reference/cli.md` are generated (`pnpm cli:reference`); edit only the text outside the markers.
- Writing blocks, `@foliwake/site-check`, embedding pages and the package reference live on the SDK docs site,
  https://sdk.foliwake.org (source: `docs/` of foliwake-js).
  Here they are short pages that link there; do not copy SDK content back.
