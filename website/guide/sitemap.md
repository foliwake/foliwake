# Sitemap

A sitemap tells search engines which pages your site has. One line in the site's code turns it on. Foliwake then lists
the pages that anybody may read, and keeps the list right with each publication.

## Turn it on

1. Set the site's public address, `liveUrl`, such as `https://www.example.com`: in the dashboard under Settings, Addresses,
   or in the site's entry of `foliwake.config.json`. Every address in the sitemap starts with it. On the Cloudflare Worker, set the
   variable `LIVE_URL` to the same address.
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

**After you change `liveUrl`**, publish any page again. Until then the sitemap answers 404, because its addresses are the
old ones.

## There is no sitemap: why?

The dashboard says it on the page Code, under Live. `site status` has it in `live.sitemap.none`, and each
release in the `sitemap` field of its result.

| Reason | What it means | What to do |
|---|---|---|
| `no-address` | The site has no `liveUrl`. | Set it and publish any page. |
| `closed` | A `deny` matches the sitemap, or the code has no `access.yaml` and a Worker delivers the site. | Change `access.yaml` and release the code. |
| `no-pages` | No page may be listed. | Open pages in `access.yaml`, or publish some. |
| `address-changed` | `liveUrl` changed after the last release. | Publish any page again. |
| `off` | A rollback from damaged code left it out. | Publish any page again. |

If the result is fine and the address still answers 404, compare `liveUrl` with the Worker's `LIVE_URL`: they must be
the same. The log of the delivery says why it does not show a sitemap. While an
[emergency deny](/guide/deploy-cloudflare-worker#emergency-deny) is in force, the sitemap answers 403.

## Go back to an earlier version

An earlier version may list pages that you have closed or taken out since. The confirmation in the dashboard then names
them, and its button also agrees to that. Without the dashboard:

1. Ask for the rollback. It is refused with `SITEMAP_WIDER`, and nothing changes. `widerSitemap` in the result has the
   number of pages, the first 20, and `accept`.
2. Look at the pages. To go on, ask again with `acceptWiderSitemap` set to that `accept`. It counts for exactly this
   result: if anything else went live meanwhile, you are asked again.

If the code that is live is damaged, a rollback of the whole version does not ask. It goes live without a sitemap and
says so. The next publication builds the sitemap again.

## Move from the sitemap of `query.yaml`

Until now a sitemap came from an index in `query.yaml` and the site setting `sitemap.origin`. Both are gone:

1. Set `liveUrl`, if it is not set.
2. In the site's code, remove `sitemap` from `query.yaml` and add the line to `site.yaml`. If you had a `target`, keep it.
   Close pages that the index left out, if nobody should find them.
3. Remove `sitemap` from the site's entry of `foliwake.config.json`.
4. Update the server first, then release the code right after it. **In between there is no sitemap.** An older server
   refuses the new line, so the code cannot go first. With the Cloudflare Worker, deploy both Workers before the server.

Code with the old setting is refused when you release it, with what to write instead. Code that is live already goes on
working, without a sitemap.
