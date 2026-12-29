---
layout: home

hero:
  name: Foliwake
  text: Publish a fast website from the tools you already write in
  tagline: >-
    Foliwake takes content from where you write it, shows you a preview and publishes a fast website
    that keeps running without your CMS. Nothing goes live without a preview.
    It is not a CMS: keep yours. Foliwake reads Drupal, Google Docs, Google Drive and Git today, and any other source through a connector plugin.
  image:
    src: /brand/foliwake-logo.png
    alt: Foliwake plant and wordmark
  actions:
    - theme: brand
      text: Start the quickstart
      link: /guide/quickstart
    - theme: alt
      text: Why Foliwake?
      link: /guide/why-foliwake

features:
  - title: Your site does not depend on your CMS
    details: >-
      Pages and site code are published as finished, unchangeable versions into your own storage.
      Update, move or switch off your CMS for a day: the site keeps working.
  - title: A small delivery service that scales and is hard to bring down
    details: >-
      A visitor's request never reaches a database, your CMS or a page renderer: the delivery service only reads
      finished files. Traffic peaks land on your CDN and storage, not on your CMS.
  - title: Move one section at a time
    details: >-
      Your CDN sends /news/* to Foliwake and everything else to your current CMS. Move section by section,
      with no big switch-over; each step is undone by changing one CDN rule.
---

## How it works

1. **Write where you already write.** Drupal, Google Docs, Markdown in a Google Drive folder or in Git.
   Developers keep the site's blocks, styles and templates in Git.
2. **See the preview.** Foliwake collects the content, checks it, and builds the pages with the site's code
   at a protected preview address: `https://<site>.<preview domain>/`.
3. **Publish.** Choose the pages that are ready. They go live at `https://<site>--<org>.<live domain>/`
   or at your own domain; unfinished pages stay drafts.

<Diagram name="publishing" alt="Content sources (local Markdown, Git on GitHub or GitLab, Google Drive Markdown, Google Docs, Drupal; several per site) and the site's blocks, styles and templates in Git go into the Foliwake server. It syncs, prepares a preview, publishes the pages you select and releases new code into your S3 or R2 bucket: published versions of the site and code, and pictures. The delivery service, in Docker or as a Cloudflare Worker, reads only that bucket. A CDN or cache (Cloudflare, Varnish or your CDN), cleared for the changed pages after each publication, serves browsers and your app, which shows the pages inside its own interface." />

New site code goes the same way: a push to `main` rebuilds every page in preview, and nothing changes on the live
site until someone releases it. One command rolls the whole site back a step.
Details: [preview and publish](/guide/preview-publish) and [roll out frontend code](/guide/code-rollout).

## What Foliwake is not

- **Not an editor or a CMS.** Authors keep their editor; Foliwake does not ask you to leave Drupal or Google Docs.
- **Not a CDN.** It works behind the CDN or cache you have: Cloudflare or Varnish today.
- **Not a static site generator.** Publishing is per page, after a preview, and the site's code is released
  separately from its content.

## Works with the tools you use

| What | Today |
| --- | --- |
| Where content is written | Drupal articles, Google Docs, Markdown in Git (GitHub, GitLab), in a Google Drive folder or in a local folder. Several sources can feed one site. |
| Where the site's code lives | A Git repository with plain JavaScript and CSS blocks; React blocks are possible. |
| Where published versions are kept | Your S3-compatible storage, for example Amazon S3, Cloudflare R2 or MinIO. |
| What serves visitors | The delivery service in Docker or as a Cloudflare Worker, behind Cloudflare, Varnish or your CDN. |
| Where the pages are shown | In a browser, or inside your React or Next.js app through the [SDK](https://sdk.foliwake.org). |

The [content sources](/guide/sources) page lists what each connector reads.

## Early beta

Foliwake is an early beta. It is open source and runs real sites. Commands, settings and storage formats may still
change between versions, sometimes without a migration, and the server has no versioned releases yet. If you run a site
on it, pin the server's image, back up before each update, and read [feature status](/reference/status) and
[current limitations](/reference/limitations) first. If you need stable versions, wait.

## Where to start

- **New to Foliwake:** the [quickstart](/guide/quickstart), then [architecture and concepts](/guide/concepts).
- **You write content:** [writing content](/guide/writing-content) and [preview and publish](/guide/preview-publish).
- **You write blocks or embed pages in an app:** the [SDK docs](https://sdk.foliwake.org).
- **You run the server:** [install with Docker](/guide/docker-installation).
