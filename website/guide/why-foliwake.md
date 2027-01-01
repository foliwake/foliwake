# Why Foliwake?

Foliwake takes content from where you write it, shows you a preview and publishes a fast website that keeps running
without your CMS. It is not a CMS: you keep yours. Foliwake reads Drupal, Google Docs, Google Drive and Git today, and any other source
through a [connector plugin](https://github.com/foliwake/foliwake/blob/main/docs/contracts/content-source-plugins.md).

Already using Drupal, React or a CDN and wondering what changes? The [FAQ](/guide/faq) answers that case by case.

## The problem

In most content sites the CMS is also the website. Every visitor's request, or every cache miss, reaches the CMS:
its database, its templates, its plugins. That has three costs.

- **The site goes down with the CMS.** An upgrade, a migration or a bad plugin takes the public site with it.
- **Traffic peaks hit the CMS.** A popular article or an expired cache sends the load to the most complex part
  of your stack.
- **Leaving the CMS is all or nothing.** The site, its templates and its URLs belong to one system, so a move
  becomes a big project with one risky switch-over day.

## The usual answers

- **A bigger CMS setup and a CDN in front.** It helps with load, but the CMS is still the origin of every page.
- **A headless CMS with a JavaScript frontend.** The frontend is free, but the browser or a server now fetches
  content from the CMS at request time, and you build and run the publishing workflow yourself.
- **A static site generator.** Fast and robust, but every change rebuilds and redeploys the whole site,
  there is no per-page preview and publication, and authors have to work in Git.

## What Foliwake does

Authors keep writing where they write. Foliwake reads the content, checks it against the site's blocks,
shows a preview, and publishes the pages you choose as finished files. A small delivery service serves those files.

### Your site does not depend on your CMS

Each publication writes finished, unchangeable versions of the pages and the site's code into your own
S3-compatible storage. The delivery service reads only that storage. It never calls Drupal, Google Docs or Git.

So you can update the CMS, move it or switch it off for a day, and the published site keeps working. Syncing new
edits needs the source again; serving what is published does not. Before anything goes live, a person has looked
at it in the preview: publication is bound to the preview you reviewed.

### A small delivery service that scales and is hard to bring down

A visitor's request passes your CDN or cache and, on a miss, reaches the delivery service. There is no database,
no CMS and no page rendering on that path: the delivery service puts a stored page into the site's frame and returns
it. It runs in Docker or as a Cloudflare Worker.

A traffic peak lands on the CDN and the storage, which are built for it, not on your CMS. Code, pictures and
published versions never change once written, so they can be cached for a long time; after a publication only the
changed pages are cleared from the cache.

<Diagram name="delivery" alt="A browser or your app asks the CDN or cache; on a miss it asks the delivery service (Docker or a Cloudflare Worker), which reads one published version from your bucket and puts the stored page into the site's frame with that version's code. The live site serves whole pages, pages for your app to show in its own interface, code and pictures. After a publication the changed pages are cleared from the cache; code and pictures never change. Sources, Git and the Foliwake server are not on this path." />

### Move one section at a time

You do not have to move a whole site at once. Your CDN decides by path: `/news/*` goes to Foliwake and everything
else still goes to your current CMS, for example a Drupal site or an AEM publish tier. Move the next section when
the first one works. Each step is one CDN rule, and undoing it is changing that rule back.

Inside Foliwake the same idea applies to sources: one site can take `/help` from Markdown in Git and `/news` from
Drupal, with one set of blocks for both. Each page has one owning source.

[Migrate step by step](/guide/migrate-step-by-step) walks through it: CDN rules, shared header and footer,
redirects, sitemaps.

## What you can do today

- **Publish one page while another stays a draft.** Preview both, publish the finished one.
  The other does not go live just because it exists in the source. See [preview and publish](/guide/preview-publish).
- **Release new site code through the preview.** A push to `main` rebuilds every page in preview with the new code.
  Someone reviews it and releases code and pages together; one command rolls the site back a step.
  [Branch previews](/guide/branch-previews) show a branch's code before it is merged.
  See [roll out frontend code](/guide/code-rollout).
- **Let editors stay in Drupal.** The [Drupal editor integration](/guide/drupal-publishing) adds preview, review
  and publication to Drupal.
- **Show the pages inside your app.** The [SDK](https://sdk.foliwake.org) puts published pages and their blocks into
  a React or Next.js app.
- **Run several independent sites** with their own storage, addresses and people.
  See [accounts, roles and sign-in](/guide/accounts).

Content and code stay apart: an author can rewrite a page while a developer improves a block used across the site,
and each change is reviewed and released on its own. The same split helps AI agents: a content task touches
content, a code task touches blocks, and both go through the same checks and preview.

| Source | Status |
| --- | --- |
| Local Markdown | Available |
| Markdown in Git (GitHub, GitLab) | Available |
| Google Docs | Available, for mapped documents |
| Markdown and documents in a Google Drive folder | Available |
| Drupal | Available, for published articles |

Each connector covers a defined part of its source; see [content sources](/guide/sources) and
[current limitations](/reference/limitations).

## Compared with Adobe Edge Delivery Services

If you know Adobe Edge Delivery Services (EDS), the model will look familiar: documents become pages made of blocks,
there is a preview and a live site, and pages are delivered from the edge.

The differences: Foliwake is open source and self-hosted, and it keeps everything in your own storage.
It reads more kinds of sources, including Drupal and Git. Site code is released as an unchangeable version through
the preview instead of going live straight from a branch. And the SDK embeds the pages in your own apps.

Where EDS is ahead today: it supports Word and SharePoint, and it has built-in real-user monitoring and experiments.
Foliwake has none of these. Two things work in both: spreadsheets as data (in Foliwake, Google Sheets and CSV files feed
[collections](/guide/structured-content) and [redirects](/guide/redirects)), and publishing from beside a Google Docs
document (in Foliwake, through the [author extension](/guide/author-extension)).

## Compared with a Next.js frontend for a headless CMS

A common alternative is Drupal (or another headless CMS) behind a Next.js app. Both read the same JSON from the CMS
and both sit behind a CDN. The difference is when the page is rendered and what has to run to serve it.

With Next.js, the app is a running server (Node or serverless functions with an ISR cache). On a cache miss or a
revalidation it asks the CMS again and renders the page. The CMS stays in the request path, behind the cache.

With Foliwake, the page is rendered once, when you publish it. The result is a set of unchangeable files in your
storage, and the delivery service only reads those files. The CMS is not in the request path at all.

| | Next.js + headless CMS | Foliwake + the same CMS |
| --- | --- | --- |
| When pages are rendered | on request or on revalidation (SSR/ISR), or a full rebuild (SSG) | once, when you publish |
| If the CMS is down | ISR serves stale pages, SSR fails, new pages cannot be built | the site keeps running; only publishing waits |
| What runs in production | a Node or serverless app and its cache | files in S3 or R2 and a small delivery service |
| Publishing | content appears when the cache revalidates; draft mode for previews | preview, then publish selected pages together, exactly the version you reviewed; site versions, one-step rollback, history |
| Content checks | any JSON is rendered; problems show on the live site | content is checked before publication; broken content does not go live |
| Frontend code | a React app; every design change is an app deploy, templates follow the CMS JSON | plain JS and CSS blocks on top of finished HTML, released through the preview; the HTML does not depend on a framework |
| JavaScript in the browser | React and hydration (less with server components) | HTML plus the code of the blocks on the page |
| Several sources | you write each integration | Drupal, Google Docs, Drive and Git in one site |
| App features | a full framework: sign-in, personalisation, APIs, rich interaction | none: Foliwake publishes and delivers content |

Choose Next.js when the site is an application: accounts, personalisation, heavy interaction, a React team.
Choose Foliwake for a content site with many authors, where review before publication matters and the site must not
depend on the CMS.

You can also use both. Foliwake prepares and checks the content pages, and a Next.js app shows them inside its own
interface through the SDK ([embed in Next.js](https://sdk.foliwake.org/embed/next)). The app handles sign-in and
everything interactive; Foliwake handles the content, and neither carries the other.

## Performance

Pages arrive as complete HTML. The browser chooses a picture size and can defer pictures farther down the page. Code
and pictures are cached for good. That is a good basis for fast pages, but the result depends on the site's own
blocks, fonts and scripts.

Foliwake has no published, repeatable Lighthouse benchmark yet, so this page claims no score.
See [the performance FAQ](/guide/faq#can-foliwake-achieve-green-lighthouse-scores).

## When it is a good fit

Try Foliwake when the public site must not depend on the CMS, when you want to move a site away from its CMS
section by section, or when per-page publication and separately released site code matter to your team.
A documentation or help section is a good pilot.

For a small site where every Git push should simply deploy everything, a static site generator and a hosting
service are simpler. Foliwake does not have a visual editor or sign-in for site visitors.

Foliwake is an early beta: open source, but commands, settings and formats still change between versions. Read [feature status](/reference/status) and
[current limitations](/reference/limitations), then start with the [quickstart](/guide/quickstart).
