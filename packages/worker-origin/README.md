# @foliwake/worker-origin

The Foliwake origin as two Cloudflare Workers.

To deploy and operate them (Cloudflare credentials, access rules, the engine's purges, checks, rollback), follow the guide [Deploy the Cloudflare Worker origin](../../website/guide/deploy-cloudflare-worker.md). This README is the package's reference.

| Worker | Entry | Holds | Reached by |
|---|---|---|---|
| delivery | `src/index.js` | the public keys of service tokens | its route |
| read broker | `src/broker.js` | the read-only store key | the delivery Worker, by service binding |

## Build

```sh
node packages/worker-origin/scripts/build.mjs
```

This builds the engine packages if they are stale, then bundles both Workers into
`packages/worker-origin/dist/<worker>`. Nothing is deployed. It needs no account.

The script runs a pinned Wrangler through `npx`. To use an installed one, set `WRANGLER` to its path.

## Test in the Workers runtime

```sh
node tools/test-run.mjs test/workers-runtime/answers.test.js
```

This bundles both Workers as the build does and starts them in the local Workers runtime (`workerd`, through
`wrangler dev`), over a store that lives in the test. It then asks the delivery Worker and a Node origin over the
same store for a page, a plain body, code, media with a range, a redirect, the sitemap, a closed page, an unknown
address and a broken store, and the answers must be the same. It needs the pinned Wrangler, as the build does
(`npx` fetches it once; `WRANGLER` names an installed one), and no account. Pull requests run it as a job of its
own ([tests.yml](../../.github/workflows/tests.yml)).

The other Worker tests run the Workers' code in Node, which allows what the runtime refuses. The local runtime
is not Cloudflare's network: its cache has no purge by tag, and it shows neither the limits of a plan nor what
the edge does to an answer on the way out.

## Configure

Copy each example and replace every example name and `<...>`:

```sh
cd packages/worker-origin
cp wrangler.delivery.example.jsonc wrangler.delivery.jsonc
cp wrangler.broker.example.jsonc wrangler.broker.jsonc
```

Both copies are ignored by git, because they name a real account and route. There is no
`wrangler.jsonc` in this package, so every Wrangler command names its configuration.

| Variable | Worker | Meaning |
|---|---|---|
| `SITE` | both | The site id. Part of every cache key and purge tag. |
| `TOKEN_ISSUER`, `TOKEN_PUBLIC_JWK` | both | Who signs service tokens, and the public keys that check them: a JWK Set `{"keys": [...]}` as JSON text, each an ES256 public key with its own `kid`. One JWK, the earlier form, is still read. A private key is refused. See [Service tokens](#service-tokens). |
| `CACHE_HOST` | delivery | The hostname cache entries are stored under. It must be in the zone that purges by tag. |
| `EMERGENCY_DENY` | both, identical | Optional. A JSON list of globs answered 403 for everyone, outside any release. |
| `MAX_ASSET_BYTES` | delivery | Optional. The largest code or media file delivered, in bytes. Default 104857600 (100 MiB). See [CPU time and the asset ceiling](#cpu-time-and-the-asset-ceiling). |
| `LIVE_URL` | delivery | Optional. The site's public address, such as `https://www.example.com`. Live pages link their canonical address under it. A value that is not an http(s) address fails the first request. |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION` | broker | The store. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | broker | Secrets. A read-only key scoped to one bucket. |

Set the two store secrets on the broker, never in a configuration file:

```sh
wrangler secret put S3_ACCESS_KEY_ID --config wrangler.broker.jsonc
wrangler secret put S3_SECRET_ACCESS_KEY --config wrangler.broker.jsonc
```

## Service tokens

A closed path opens only with `Authorization: Bearer <JWT>` from the application server, which
`@foliwake/server` signs per request (`live.auth.type: "service-token"`). Both Workers check it the same way,
with `parseServiceTokenKeys` and `createServiceTokenVerifier` from `@foliwake/origin/service-token`: ES256, a
listed `kid`, `iss` = `TOKEN_ISSUER`, `aud` = `site:<SITE>`, `exp - iat` at most 120 s, 5 s of clock skew, and
`path` equal to the request path. The value is parsed when the delivery Worker loads, so a bad one fails the
deploy, not a request.

```json
{"keys": [{"kty": "EC", "crv": "P-256", "x": "…", "y": "…", "kid": "app-2026-11", "alg": "ES256", "use": "sig"}]}
```

To rotate: add the new public key to the set on both Workers and deploy; switch the application server to
the new `kid` and private key; then remove the old key from the set and deploy again. With both keys listed,
no request is refused in between.

## What it does

Contract: `docs/contracts/releases-delivery.md` §8.6, for streaming, HEAD and Range, the 5-minute bound, purges and the limits on memory. A site larger than about 18,800 pages cannot be served this way yet.

## CPU time and the asset ceiling

**These Workers need the Workers Paid plan.** Delivery hashes every byte of a file it sends, and more for a copy it caches. On one 4.7 MiB trial on a test Worker that cost about 18 ms of CPU per MiB read. That is one measurement, not a rate to rely on. By [Cloudflare's limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time), a request on Workers Free gets 10 ms of CPU. On Workers Paid it gets 30 seconds by default and can be raised to 5 minutes (300,000 ms). Over the limit, Cloudflare answers Error 1102. Waiting on the store does not count.

Both example configurations set the limit explicitly, in `limits.cpu_ms`:

```jsonc
"limits": { "cpu_ms": 30000 }
```

Code and media larger than `MAX_ASSET_BYTES`, 100 MiB by default, are refused with `503 no-store` and logged with the key, before any of their bytes are read. GET, HEAD and Range are all refused. A file at the limit is served.

To change the ceiling, set `MAX_ASSET_BYTES` in the delivery configuration, in bytes, and deploy it. A value that is not a whole number over 0 fails the deploy. If you raise it, keep `limits.cpu_ms` above what one read of the largest file costs: at the rate above, 100 MiB is about 1.8 s, and 1 GiB about 18 s.

The contract is §8.6.6 of `docs/contracts/releases-delivery.md`.

## Deploy

The broker goes first, because the delivery Worker binds to it:

```sh
wrangler deploy --config wrangler.broker.jsonc
wrangler deploy --config wrangler.delivery.jsonc
```

For local development, Wrangler reads `.dev.vars`, which is ignored by git.
