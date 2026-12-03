# Site discovery: `/.well-known/foliwake.json`

Status: added 2026-11-19 (zero-config Next embed: address `/.well-known/foliwake.json`).
Implementation: `packages/release-formats/src/discovery.ts` (the document), `packages/origin/src/discovery.ts`
(the route), `src/server/origin-sites.ts` (the site facts). Tests: `test/integration/discovery.test.js`.

## Why

An app that embeds a site (`@foliwake/next`) needs a few public facts of the site besides its live address:
where its preview is, which image CDN its pages use, and which contract versions the delivery speaks. With
this document the live address is the app's only setting; the SDK reads it when the app is built.

## Request and response

`GET` or `HEAD /.well-known/foliwake.json` on every live and preview host of a site. Page paths never contain a
dot and indexes have no leading dot, so the path never names content.

```json
{
  "foliwake": { "discovery": 1 },
  "site": "my-site",
  "live": { "url": "https://my-site.example.org" },
  "preview": { "url": "https://my-site.preview.example.org", "auth": { "type": "basic", "username": "preview" } },
  "media": { "cdn": "https://media.example.org" },
  "contracts": { "plain": 2, "html": 2, "blocks": 2, "hook": 1 },
  "hooks": { "events": ["delivery.settled", "ping"], "signature": "v1" }
}
```

- `foliwake.discovery`: the major of this document's format. A consumer refuses a major it does not know.
- `live.url`: on a live host, the origin the document is served from: the site's `liveUrl` when the request is
  for its host, otherwise the request host with the scheme of `liveUrl` (https without one; http on loopback).
  A consumer requires it to equal the origin it fetched. On a preview host: the site's `liveUrl`, or null.
- `preview`: the site's preview address (`previewUrl`) and how to sign in there (HTTP Basic, user `preview`,
  password the site's preview token); null when the site has no preview address.
- `media.cdn`: the image CDN origin when the site's images are resized by a CDN (`media.resize: "cdn"`,
  `media.cdnBase`); otherwise null.
- `contracts`: `plain` the `.plain.html` major (plain/2), `html` the HTML contract the engine generates, `blocks`
  the block ↔ app contract major (`foliwake-blocks/2`), `hook` the app hook body `version` (contract §8.7).
- `hooks`: the events an app hook receives and its signature scheme (`t=…,v1=<HMAC-SHA256>`).
- Every address is an origin (scheme, host, port); a value that is not an http(s) origin is left out (null).

Not in the document, ever: tokens, secrets, hook addresses (`cache.providers`), the engine version, the
organisation, pages, generations or release IDs. The facts of a code release (its blocks entry) are on each
`.plain.html` response instead (`X-Foliwake-Blocks`, releases-delivery.md), so they follow the release.

Headers: `Content-Type: application/json; charset=utf-8`, `Cache-Control: public, max-age=300` (preview:
`no-store, private`, as every preview response), `Cache-Tag` (the site's mutable tag and the path tag),
`ETag: "d1-<sha256 of the body>"` (`If-None-Match` answers 304), `X-Content-Type-Options: nosniff`,
`Access-Control-Allow-Origin: *`.

## Access

- Live: public. It is answered before the release pin, so a site whose `access.yaml` closes every path still
  serves it; an emergency restriction that covers the path does answer 403.
- Preview: behind the preview credentials, as every preview path; the content is the same.
- No store read: the facts come from the site's settings, given to the origin when its listener starts or
  the site list changes. The Worker origin knows only its live address (`preview: null`, `media.cdn: null`).
