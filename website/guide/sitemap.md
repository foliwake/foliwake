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

3. Release the code. The result says how many addresses the sitemap has, or why there is none:
   `Sitemap /sitemap.xml: 12 addresses.`, or `No sitemap:` and the reason.
4. Open `https://www.example.com/sitemap.xml`. It names one or more parts, such as `/sitemap-1.xml`, and the parts name
   your pages.
5. Tell the search engines once: add the address in their webmaster tools, or give the site a
   [`robots.txt`](#robots-txt), which names the sitemap by itself.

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
- pages with [`robots: noindex`](#noindex) in their front matter;
- with a target in a folder, pages outside that folder. The page `/news` is not below `/news/`.

**If only your app or your proxy protects some pages, close them in `access.yaml` before you add the line.** Foliwake
cannot know of a protection in front of it, and would list them.

The sitemap needs no `allow` in `access.yaml`. A `deny` that matches its address, or the address of one of its parts,
turns the whole sitemap off. `code prepare` warns when it matches the sitemap or its first part; a deny of a later part
is told by the release.

## Keep one page out of search engines {#noindex}

Write the page field into the front matter of the page, and publish it:

```yaml
---
title: Thank you
robots: noindex
---
```

From then on the live page is sent with the header `X-Robots-Tag: noindex`, and the sitemap leaves it out. Search
engines that follow the header drop the page the next time they fetch it. Remove the line and publish again, and the
page is as before.

- Anybody can still open the page. To close it, use `access.yaml`.
- A search engine has to fetch the page to see the header. Do not block the same page in `robots.txt`.
- Only `noindex` does something, alone or beside other words, and `none` means the same. Other words, such as
  `nofollow`, are not sent, and a misspelt word is not reported.
- A [path mapping rule](/guide/connect-google-drive#map-folders-to-page-paths) of the source can write the field for
  many pages at once: `"metadata": { "robots": "noindex" }`. A Google Docs document and a Drupal article have no front
  matter that you write, so for them a rule is the only way; it is not tried out for these two sources yet.

## `robots.txt` {#robots-txt}

Put a file `robots.txt` at the root of the site's code, beside `site.yaml`, and release the code. Foliwake serves it
at `/robots.txt` of the live site, to everybody, as you wrote it:

```
User-agent: *
Disallow: /search
```

When the site has a sitemap, Foliwake adds the line `Sitemap: https://www.example.com/sitemap.xml` at the end, with
the address the sitemap really has. The line is there only while the sitemap can be read: not while it is closed, has
no pages, or was made for another `liveUrl`. If your file has a `Sitemap:` line of its own, nothing is added. An empty
file is enough to get the line.

- **Without the file nothing changes.** The address answers what it answered before, and a `robots.txt` that your
  proxy or another system serves for the domain stays in charge. Foliwake makes up no file.
- The file must be text of at most 500 KiB. The preview host does not serve it: every answer of a preview says
  `noindex` by itself.
- No cache keeps the file, so a new one holds from the release on.
- If a [redirect](/guide/redirects) starts at `/robots.txt`, the file wins while the code has one.

## When it changes

A page that comes, goes, moves or closes changes the sitemap with the same publication or release. New text does not.
There are no dates in it. No cache keeps it, so what search engines get is always what is live.

`foliwake preview` says what would come and go:

```text
Sitemap /sitemap.xml: 12 addresses. Against live: 1 would come, 2 would go.
```

Every command that changes live prints the first sentence too: `publish`, `page unpublish`, a code release, a
rollback and `migration commit`. A program reads the same in the `sitemap` field of the operation's result. The
preview host itself answers 404 at the address: a preview may run without a password.

**After you change `liveUrl`**, publish any page again. Until then the sitemap answers 404, because its addresses are
the old ones.

## There is no sitemap: why?

`foliwake site status` has a row `Sitemap` for live, with the reason when there is none, and a row `Note` for each
note of the server. The dashboard says it on the page Code, under Live. With `--json` the reason is one of the words
below, in `live.sitemap.none`, and each release has it in the `sitemap` field of its result.

```text
Sitemap    none at /sitemap.xml: the site has no live address (liveUrl); set it and publish any page
```

| Reason | What it means | What to do |
|---|---|---|
| `no-address` | The site has no `liveUrl` now. | Set it and publish any page. |
| `closed` | A `deny` matches the sitemap, or the code has no `access.yaml` and a Worker delivers the site. | Change `access.yaml` and release the code. |
| `no-pages` | No page may be listed. | Open pages in `access.yaml`, or publish some. |
| `address-changed` | `liveUrl` was changed or set after the last release. | Publish any page again. |
| `off` | The last rollback went on without it: its result says why. | Publish any page again. |

If the result is fine and the address still answers 404, compare `liveUrl` with the Worker's `LIVE_URL`: they must be
the same. The log of the delivery says why it does not show a sitemap. While an
[emergency deny](/guide/deploy-cloudflare-worker#emergency-deny) is in force, the sitemap answers 403.

## Go back to an earlier version

The sitemap comes back with the version: it lists the pages that anybody may read by the rules of that version. So a
page you closed since then is open again, and in the sitemap again. If one must stay closed, publish or release that
change right after the rollback, or set an [emergency deny](/guide/deploy-cloudflare-worker#emergency-deny) first.

If the sitemap cannot be built for that version, it goes live without one. The result says why, and the next publication
tries again. As for every release, a rollback fails and live stays as it is when a file it needs is lost from the
storage: the access rules, or a file of the sitemap that was just made. Run it again.

## Move from the sitemap of `query.yaml` {#move}

Until this version a sitemap came from an index in `query.yaml` and the site setting `sitemap.origin`. Both are gone. If
your site has them, this happens when you update the server:

- `/sitemap.xml`, or your old `target`, answers `404` from then on. The site itself stays as it is, and you can publish
  pages, preview and roll back.
- New site code that still has `sitemap` in `query.yaml` is refused (`CODE_RELEASE_INVALID`), whatever else changed in
  it. The message says what to write.
- `site status` and the page Code of the dashboard say that the site setting is not used any more.

So have the new code ready before you update:

1. Look at the pages your index left out, with `exclude` or because `include` does not name them. The new sitemap lists
   every open page. Close such a page in `access.yaml`, or give it `robots: noindex`.
2. Set the site's `liveUrl` to the origin that `sitemap.origin` has. With the Cloudflare Worker, set `LIVE_URL` too, and
   see that the code has an `access.yaml`: without one the Worker shows no sitemap.
3. Prepare the change of the site code, and do not release it yet. Remove `sitemap` from `query.yaml`. Remove the index
   too if only the sitemap used it; if it was the only index, delete `query.yaml`. Write `sitemap: true` in `site.yaml`,
   or `sitemap: { target: /news/sitemap.xml }` with the target you had. A server from before this version refuses
   that line, so the code cannot go first. One from before 31 December 2026 also answers `503` for the whole site when
   such code is live.
4. With the Cloudflare Worker, deploy the broker and then the delivery Worker. An older one can answer `503` for the
   whole site when the code has the new line.
5. Update the server, and release the code right after it. Between the two the site has no sitemap. Search engines ask
   for it again later.
6. If a cache of your own is in front, such as a CDN or your own Varnish, purge the old address of the sitemap there
   once. The Worker and the Varnish of `foliwake docker` need nothing. If you run a Varnish with a configuration that
   `pnpm cache:up` wrote, run that again.
7. Open the sitemap. It is an index now, and names its parts. Nothing has to change in the webmaster tools when the
   address is the same.
8. Remove `sitemap` from the site's entry of `foliwake.config.json`. `foliwake connect --create` and
   `foliwake site create` no longer send it to a new site, and say so.

### Go back to an older server {#go-back}

An engine from before 31 December 2026 refuses a `site.yaml` with `sitemap`. When such code is live, it answers `503`
for every page of the site; when such code only waits in preview, every preview is refused (`CODE_RELEASE_INVALID`).
The engine of 31 December 2026 knows the line and serves the pages, but shows no sitemap for it and refuses new code
that has it. For both, the old sitemap needs code with the old line. So take the new line away first, on the newer
server:

1. Make code without the new line live. `foliwake code rollback <cd_…> --latest-live` to the code from before the
   change does it, also when that code has the old line in `query.yaml`; or release code without the line.
2. See that no code with the new line waits in preview: the page Code of the dashboard shows waiting code. If it does,
   prepare the code that is live now once more, `foliwake migration prepare <cd_…>`. It takes the place of the waiting
   code.
3. Now put the older server back, and its delivery too, and `sitemap.origin` if you removed it.
4. The old sitemap comes back with the next publication that changes something: publish a page whose text changed, or
   release changed code. The older engine does nothing for a page or code that is the same as live
   (`Live already has these page versions`). A rollback on the newer server does not bring the old sitemap back either.
