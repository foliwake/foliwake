# Foliwake

Foliwake publishes websites from where your authors already write — Drupal, Google Docs, Google Drive or Git — as
fast, finished pages that keep running without the CMS.

[Website](https://foliwake.org) · [Documentation](https://docs.foliwake.org) ·
[Showroom](https://showroom.foliwake.org) · [SDK](https://sdk.foliwake.org)

**Why:** every publication is an immutable release: the pages, their images and the site's code, stored as they
were reviewed. A rollback (`foliwake release rollback`) makes a new release from an earlier one's pages and
code: nothing is rebuilt, and every release stays in the site's history.

## Try it in 5 minutes

You need Docker 23 or newer (running) with Compose 2.24 or newer, Node.js 22.22 or newer, and Git with your name
and e-mail set (`git config --global user.name "Your Name"` and `git config --global user.email you@example.com`).

```sh
npm install -g foliwake    # the command line
foliwake docker install    # a Foliwake server in Docker; prints a sign-in link for http://localhost:8080
foliwake create mytest     # a sample site; choose "Another server…" and take http://localhost:8080
```

Then `cd mytest && foliwake dev --watch` shows the site while you edit it. The
**[quickstart](https://docs.foliwake.org/guide/quickstart)** (about 20 minutes) goes on from there: preview,
publish, roll back.

## What it does

It reads the content, checks it against your site's blocks, shows a preview, and publishes the pages you choose as
immutable releases in your own S3-compatible storage. A small delivery service serves those releases through your
CDN. Content and frontend code are released independently: authors publish a page without a deploy, and developers
ship CSS and JavaScript without touching content. Every release can be rolled back.

It is not a CMS and not a static site generator: you keep your CMS, and there is no site-wide rebuild.

> [!WARNING]
> **Early beta.** We run our own sites on Foliwake, and it still changes often: commands, settings and storage formats
> may change between versions, sometimes without a migration, and the server has no versioned releases yet. Try it and
> report what breaks; do not run a production site on it yet. If you do anyway, pin the server's image and back up before
> each update. See
> [feature status](https://docs.foliwake.org/reference/status) and
> [current limitations](https://docs.foliwake.org/reference/limitations).

- **Your site does not depend on your CMS.** Delivery reads only the published releases, never the source.
- **Look before it goes live.** A publication names the preview somebody reviewed and is refused when that changed.
  ([Two exceptions](https://docs.foliwake.org/guide/preview-publish): waiting site code, and pages of a working folder.)
- **Plain HTML, CSS and JavaScript.** Blocks are semantic HTML from the engine plus your own CSS/JS; no framework
  is required, and you can embed pages in a React or Next.js app.
- **Media.** Pictures, recordings, videos and other files by name, with every version and the pages that use them.
- **Collections.** Rows of a CSV file or a Google Sheet that many pages show: change the row once, then publish.
- **Redirects.** A table of old and new addresses, previewed and released with the site. It has no control in the dashboard yet.
- **Self-hosted.** One Docker container (dashboard, API, preview and live), your storage, your CDN.

## Documentation

Guides, concepts, reference and the current limits: **<https://docs.foliwake.org/>** (source in
[`website/`](website/README.md)).

- [Why Foliwake](website/guide/why-foliwake.md) and [how it works](website/guide/how-foliwake-works.md)
- [Quickstart](website/guide/quickstart.md) — run Foliwake locally in Docker and publish a first site
- [Install with Docker](website/guide/docker-installation.md)
- [Feature status](website/reference/status.md) and [known limitations](website/reference/limitations.md)

The app packages (`@foliwake/client`, `@foliwake/react`, `@foliwake/next`, …), `create-foliwake` and
`@foliwake/site-check` live in [foliwake/foliwake-js](https://github.com/foliwake/foliwake-js)
(<https://sdk.foliwake.org/>).

## Working on Foliwake

[docs/development.md](docs/development.md) explains how to run the engine from a checkout, the tests and the
repository layout. Contributions are welcome — read [CONTRIBUTING.md](CONTRIBUTING.md) first. Security issues:
[SECURITY.md](SECURITY.md).

## Documents

| Area | Document | Contents |
|---|---|---|
| Contract | [Content and components](docs/contracts/content-components.md) | Markdown grammar, schemas, expected HTML, diagnostics, loader, local server |
| Contract | [Releases and delivery](docs/contracts/releases-delivery.md) | Release records, commit point, recovery, rollback, HTTP/CDN behaviour |
| Contract | [Content-source plugins](docs/contracts/content-source-plugins.md) | Plugin interface, registry, conformance kit |
| Contract | [Pages API](docs/contracts/pages-api.md) | The Pages screen of a large site: tree, list, search, publishing folders |
| Contract | [Release detail](docs/contracts/release-diff.md) | How the preview differs from live before a publication: pages, pictures, files, code |
| Engine | [A site from an engine checkout](docs/quickstart.md) | For engine developers: a site run with `pnpm foliwake` from a checkout (layout, configuration, publish, code, rollback, backup, cache). To try Foliwake, use the [quickstart](https://docs.foliwake.org/guide/quickstart) instead. |
| Guides | [website/](website/README.md) | Installation, authoring, deployment, CLI reference, feature status and limits |
| Agents | [Foliwake authoring skill](skills/foliwake-authoring/SKILL.md) | For AI coding agents: how to write pages and blocks that pass `foliwake page check` |

## License

[Apache License 2.0](LICENSE). Each `plugins/<connector>/` package carries a copy, matching the `license` field of
every `package.json`.
