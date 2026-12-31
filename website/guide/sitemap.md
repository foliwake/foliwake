# Sitemap

A sitemap tells search engines which pages your site has. One line in the site's code turns it on. Foliwake then lists
the pages that anybody may read, and keeps the list right with each publication.

## Turn it on

1. Set the site's public address, `liveUrl`, such as `https://www.example.com`: in the dashboard under Settings,
   Addresses, or in the site's entry of `foliwake.config.json`. Every address in the sitemap starts with it. On the
   Cloudflare Worker, set the variable `LIVE_URL` to the same address.
2. Add the line to `site.yaml` in the site's code:

   ```yaml
   version: 1
   sitemap: true
   ```

3. Release the code. The result says how many addresses the sitemap has, or why there is none.
4. Open `https://www.example.com/sitemap.xml`. It names one or more parts, such as `/sitemap-1.xml`, and the parts name
   your pages.
5. Tell the search engines once: add the address in their webmaster tools, or write
   `Sitemap: https://www.example.com/sitemap.xml` into the `robots.txt` that your domain serves. Foliwake serves no
   `robots.txt`.

A section of a larger site has its sitemap under its own path. It then lists only the pages below that folder:

```yaml
sitemap:
  target: /news/sitemap.xml
```

## Which pages are in it

Every page that is live, except:

- pages that `access.yaml` does not open to everybody. Without that file all pages are listed. On the Cloudflare Worker
  all pages are closed without it, and so is the sitemap;
- the pages used as [header and footer](/guide/header-and-footer);
- pages with `robots: noindex` in their front matter. This only keeps them out of the sitemap: the page itself does not
  tell search engines to stay away yet;
- with a target in a folder, pages outside that folder. The page `/news` is not below `/news/`.

**If only your app or your proxy protects some pages, close them in `access.yaml` before you add the line.** Foliwake
cannot know of a protection in front of it, and would list them.

The sitemap needs no `allow` in `access.yaml`. A `deny` that matches its address, or the address of one of its parts,
turns the whole sitemap off. `code prepare` warns about that.

## When it changes

A page that comes, goes, moves or closes changes the sitemap with the same publication or release. New text does not.
There are no dates in it. No cache keeps it, so what search engines get is always what is live.

A preview says what would come and go, in the `sitemap` field of its result. The preview host itself answers 404 at the
address: a preview may run without a password.

**After you change `liveUrl`**, publish any page again. Until then the sitemap answers 404, because its addresses are
the old ones.

## There is no sitemap: why?

The dashboard says it on the page Code, under Live. `site status` has it in `live.sitemap.none`, and each
release in the `sitemap` field of its result.

| Reason | What it means | What to do |
|---|---|---|
| `no-address` | The site has no `liveUrl`. | Set it and publish any page. |
| `closed` | A `deny` matches the sitemap, or the code has no `access.yaml` and a Worker delivers the site. | Change `access.yaml` and release the code. |
| `no-pages` | No page may be listed. | Open pages in `access.yaml`, or publish some. |
| `address-changed` | `liveUrl` changed after the last release. | Publish any page again. |
| `off` | The last rollback went on without it: its result says why. | Publish any page again. |

If the result is fine and the address still answers 404, compare `liveUrl` with the Worker's `LIVE_URL`: they must be
the same. The log of the delivery says why it does not show a sitemap. While an
[emergency deny](/guide/deploy-cloudflare-worker#emergency-deny) is in force, the sitemap answers 403.

## Go back to an earlier version

The sitemap comes back with the version: it lists the pages that anybody may read by the rules of that version. So a
page you closed since then is open again, and in the sitemap again. If one must stay closed, publish or release that change
right after the rollback, or set an [emergency deny](/guide/deploy-cloudflare-worker#emergency-deny) first.

A problem with the sitemap never holds a rollback up. The version then goes live without one, the result says why, and
the next publication builds it.

## Move from the sitemap of `query.yaml` {#move}

Until this version a sitemap came from an index in `query.yaml` and the site setting `sitemap.origin`. Both are gone. If
your site has them, this happens when you update the server:

- `/sitemap.xml`, or your old `target`, answers `404` from then on. The server clears it from your caches within a
  minute after its first start, and tries again until they confirm. The site itself stays as it is, and you can publish
  pages, preview and roll back.
- New site code that still has `sitemap` in `query.yaml` is refused (`CODE_RELEASE_INVALID`), whatever else changed in
  it. The message says what to write.
- `site status` and the page Code of the dashboard say that the site setting is not used any more.

So have the new code ready before you update:

1. Look at the pages your index left out, with `exclude` or because `include` does not name them. The new sitemap lists
   every open page. Close such a page in `access.yaml`, or give it `robots: noindex`.
2. Set the site's `liveUrl` to the origin that `sitemap.origin` has. With the Cloudflare Worker, set `LIVE_URL` too, and
   see that the code has an `access.yaml`: without one the Worker shows no sitemap.
3. Prepare the change of the site code, and do not release it yet: remove `sitemap` from `query.yaml`, and the index too
   if only the sitemap used it. Write `sitemap: true` in `site.yaml`, or `sitemap: { target: /news/sitemap.xml }` with
   the target you had. An older server refuses that line, so it cannot go first.
4. With the Cloudflare Worker, deploy the broker and then the delivery Worker. An older one can answer `503` for the
   whole site when the code has the new line.
5. Update the server, and release the code right after it. Between the two the site has no sitemap. Search engines ask
   for it again later.
6. Open the sitemap. It is an index now, and names its parts. Nothing has to change in the webmaster tools when the
   address is the same.
7. Remove `sitemap` from the site's entry of `foliwake.config.json`.

**If you go back to the older server**, first roll the code back to the version with the old lines, and keep
`sitemap.origin` until you are sure.
