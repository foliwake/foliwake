# @foliwake/drupal

Foliwake content-source plugin (API v1). It reads the **published `article` nodes** of a Drupal site read-only through core JSON:API, in the configured languages, and produces one page per article and language plus one generated article list page per language.

Guide: [website/guide/drupal-integration.md](../../website/guide/drupal-integration.md).

Shipped with the engine: a checkout (`pnpm install`) and the Docker image install it as a workspace package and the engine's default `foliwake.plugins.json` registers it. In an explicit registry file select it with `{"shipped": "drupal"}`; `{"package": "@foliwake/drupal"}` instead loads a copy installed next to that file (a pinned or forked version) and never falls back to the shipped one. See [plugin contract §2.1](../../docs/contracts/content-source-plugins.md#21-deployment-registry-foliwakepluginsjson). License: Apache-2.0 ([LICENSE](LICENSE)).

## Configuration

```json
{
  "id": "demo", "plugin": "drupal", "owns": ["/articles", "/es"],
  "settings": { "baseUrl": "https://cms.example.org", "languages": [{ "langcode": "en" }, { "langcode": "es", "listTitle": "Artículos" }] },
  "credentials": { "username": "DRUPAL_READER_USER", "password": "DRUPAL_READER_PASSWORD" }
}
```

- `languages[]`: `langcode`, `drupalPrefix` (default: the langcode), `pathPrefix` (default: none for the first language, the langcode for the others), `listTitle` (default "Articles").
- `list` (default `true`), `listPath` (default `/articles`).
- Credentials are optional (HTTP Basic, by environment-variable name; both or neither). A Drupal on a private address needs the operator setting `operator.allowPrivateHosts`.

## Supported

- Published article nodes (default revision); a node without a translation in a language creates **no** page there.
- Title, URL alias with the language prefix (or `/node/<id>`), the article image (`field_media_image` → image media → file).
- Body in **Basic HTML** only: paragraphs, Heading 2–4, bold, italic, links, nested lists (`start`), quotations, line breaks, `<drupal-media>` and uploaded `<img data-entity-type="file">` images.
- Links to published articles and to the list are rewritten to page paths; external `http(s)`, `mailto`, `tel` kept.
- A generated list page per language (title, image, summary, link; newest first), published only when selected explicitly.

## Not supported (the page is NOT accepted; the error names the element and reason)

Tables, iframes/embeds, Heading 1/5/6, horizontal lines, code, underline/strikethrough, inline styles, classes, captions, remote or SVG images, links to Drupal content outside this source, relative links, links with a query string, and any markup the HTML parser would have to repair (unclosed or misnested tags, stray end tags, invalid character references, …).

## Known limitations

- **Tags are not published.** The page format has no field for them; they are not read into pages. This stays so until the planned document model.
- Only `article`; no `page`/`recipe`, menus, views other than the list, drafts, comments, forms or search.
- **Images are downloaded on every sync** (API v1 has no "unchanged" result). Their bytes are hashed by the engine, so a replaced file is detected even when no Drupal revision or entity field changed. A media or file save **during** a download is caught by re-checking the media and file entities after the bytes are read (retryable `SOURCE_CHANGED`).
- The HTML → Markdown conversion (`src/lib/convert-temporary.ts`, `src/lib/temporary-markdown/`) is **temporary and isolated** until the planned document model API; it is not a shared converter.

## Source layout

The connector is written in TypeScript against the plugin API types (`foliwake/plugin-api`, which re-exports
`@foliwake/plugin-api`): `src/index.ts` (the package entry) and `src/lib/*.ts`, one concern per file: the
settings (`settings.ts`, `config-schema.ts`, `rules.ts`), the descriptor, the session (`session.ts`) and its
parts (`members.ts`, `listing.ts`, `list-items.ts`, `identity.ts`, `links.ts`, `read-article.ts`,
`article-embeds.ts`, `read-list.ts`, `read-media.ts`, `observed.ts`, the HTTP and diagnostics files), and the
temporary conversion behind `convert-temporary.ts` (`temporary-markdown/`). The engine build (`pnpm build`,
`CONNECTOR_PACKAGES` in `src/bootstrap/stamp.js`) compiles it to `dist/` after the engine; the package exports
`dist/index.js`.

## Runtime dependency

`parse5` 7.3.0 (exact), the WHATWG HTML parser. Every repair it would make silently is refused.
