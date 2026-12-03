# FAQ: why use Foliwake?

**Keep your CMS. Simplify how you build and deliver your website.**

Keep content in the tools your teams use. Foliwake brings it into one publishing workflow and serves the published website independently of those sources. It connects content to a separate frontend, prepares versioned website releases, and delivers them from your storage through an origin and cache. The intended benefit is less integration work for teams that want an independently delivered, content-driven website.

This FAQ explains the direction and trade-offs. It is not a claim of production maturity or feature parity with established products. Check [current limitations](/reference/limitations) for availability, and [the architecture guide](/guide/how-foliwake-works) for implementation details.

## Is this only for Drupal?

No. Drupal is one authoring source. A site could use Drupal for articles, GitHub Markdown for documentation and Google Docs for editorial pages, with each page assigned to one owning source. A future Notion connector could extend the same approach.

The Git Markdown, Google Docs and Drupal connectors are available, plus Markdown from a Google Drive folder (off by default). Each covers a defined part of its source. Notion is a possible future integration, not an implemented connector. See [current limitations](/reference/limitations) before planning around a source.

Once content and its supported media are published, serving those pages does not require contacting their original authoring systems. Syncing new changes does. A separately integrated dynamic feature can still depend on its own API.

## We already use Drupal. Why add Foliwake?

Keep Drupal for structured content, editorial workflows, translations and integrations. Foliwake provides a separate way to prepare and deliver the public website.

The proposal is to let frontend developers work with lightweight components, CSS and JavaScript in Git, while the published site is served independently of Drupal. It is not a transparent export of a Drupal theme: supported content needs mapping, and the frontend needs implementation.

Whether that is worthwhile depends on your site. If your current Drupal delivery works well and your team ships changes easily, another layer may not help. A pilot should demonstrate a practical benefit before a migration.

## Drupal already has drafts, approvals and selective publishing. What is new?

Those are not Foliwake inventions. Drupal can keep a published revision live while a newer draft goes through moderation. [Drupal’s Content Moderation documentation](https://www.drupal.org/docs/8/core/modules/content-moderation/overview) describes that workflow.

Foliwake's distinction is the deliverable it retains: prepared page HTML, copied image variants and a selected frontend code release. A site release identifies the content/code pair used for delivery and rollback.

Keep Drupal's editorial control. Evaluate Foliwake as the publication and delivery layer beyond it, not as a replacement for moderation.

## We expose JSON:API and put a React SPA in front. Isn't that the same?

You already have a separate frontend. The next question is when and where content becomes a page.

In a browser-rendered SPA that fetches article data at runtime, the browser loads the application, requests Drupal JSON and constructs the article. In Foliwake, the content is rendered before publication. The origin adds the document shell and serves HTML; CSS styles it and JavaScript adds interaction.

```text
Runtime API-driven page:
Visitor → React application → Drupal JSON:API or API cache → rendered article

Foliwake publication:
Drupal → prepare HTML and media → preview → selected release in storage

Foliwake visit:
Visitor → cache → delivery service → stored release
```

This comparison is about delivery architecture, not a limitation of React. React frameworks also support server rendering and static generation. If your stack already pre-renders content, retains releases and coordinates rollback, the difference is smaller. Compare the integration and operating effort rather than the framework label. [React’s rendering options](https://react.dev/learn/creating-a-react-app)

The potential performance benefit is less work before the browser can show useful content. Displaying Foliwake's published article does not require a client application to fetch Drupal JSON and render that content. Pre-rendered React sites can achieve similar benefits. See [Lighthouse and performance](#can-foliwake-achieve-green-lighthouse-scores).

## Why not just put a CDN in front of Drupal?

You can, and it may meet your needs. A CDN can greatly reduce requests reaching Drupal by reusing responses.

Caching and publication solve different problems. A cache decides whether it can reuse a response. Foliwake selects a recorded website release and serves its prepared content. On a cache miss, its delivery service reads stored publication objects rather than asking Drupal to generate the article or supply its JSON.

A CDN does not inherently decide which content revision, image bytes and frontend code were approved together. Your application can implement that coordination; Foliwake supplies a mechanism for it. A CDN still belongs in front of Foliwake when the deployment calls for one.

## Could we build all this ourselves?

Yes. Static generation, versioned assets, object storage, preview environments and cache invalidation are established techniques.

Foliwake aims to package their connections: acquiring content, validating it, preparing media, selecting pages, retaining content/code releases, serving them and recovering incomplete cache work. The question is whether using that machinery costs your team less effort than building and maintaining its own.

If you already have a reliable equivalent, adopting Foliwake needs another concrete reason. Architectural novelty alone is not one.

## Is this the same direction as Adobe Edge Delivery Services?

There is a similar ambition: retain useful authoring systems while simplifying frontend development and modernising delivery.

Adobe describes EDS in terms of a new developer experience, a new publish tier and additional authoring options. Its pitch emphasises developer velocity and site performance, not the invention of CMS publishing. [Adobe’s explanation](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/sites/sites-and-edge)

Foliwake's proposed fit is teams that want that kind of lightweight frontend and independent delivery while controlling their infrastructure and keeping sources such as Drupal or Git Markdown. It is not an EDS-compatible implementation, and it does not currently offer Adobe's operated service, ecosystem or production track record.

## Are you promising faster sites and lower costs?

No numerical improvement is guaranteed. Pre-rendered content, versioned assets and caching provide a useful foundation, but image choices, scripts, fonts, third-party services and hosting still affect performance.

A fair pilot measures visitor performance, time to implement a frontend change, editorial effort, request volume and total operating cost. Include the cost of running Foliwake and maintaining the integration. A well-configured existing site may already perform very well.

Faster development and efficient delivery are goals to prove, not automatic consequences of installing the software.

## Can Foliwake achieve green Lighthouse scores?

Foliwake provides a foundation for fast content pages: prepared HTML, generated image variants, plain JavaScript/CSS components and cacheable delivery. The aim is to make good performance straightforward to achieve and maintain. These architectural properties are not a measured score.

Adobe makes Lighthouse performance a prominent part of its EDS pitch. Its overview says developers can achieve a score of 100; its engineering guide pairs that ambition with a boilerplate baseline, pull-request checks and careful resource loading. That is a performance practice as well as a delivery architecture. [Adobe’s EDS overview](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/edge-delivery/overview), [Keeping your Lighthouse Score 100](https://www.aem.live/developer/keeping-it-100).

Our performance direction is to provide a starter and common components that consistently achieve green Lighthouse Performance scores, aiming for 100, and automated checks that catch regressions as sites evolve. This is a product goal, not an implemented performance guarantee. Hosted benchmarks, the broader shared component library and automated performance gates remain planned.

**Foliwake does not yet have a published, repeatable Lighthouse benchmark.** Images, fonts, component loading, third-party scripts and hosting can change the result. A CDN cannot remove JavaScript execution cost or compensate for every frontend choice.

For Lighthouse Performance, green means 90–100. It does not mean every audit category passed, and a single lab run is not a real-user Core Web Vitals assessment. Measure real-user loading, responsiveness and visual stability separately when enough traffic is available. [Lighthouse scoring](https://developer.chrome.com/docs/lighthouse/performance/performance-scoring), [Core Web Vitals](https://web.dev/articles/vitals).

A useful pilot benchmark should cover representative article, image-heavy and interactive pages, not just an empty starter. Record the tested release, tool version, mobile/desktop settings, cache conditions and repeated-run results. Compare equivalent content and functionality against the existing site. Report the range as well as a typical result; don't select only the best run. Include real third-party integrations and test interactions beyond initial loading.

The documentation site is a separate VitePress application: its score would not establish the performance of Foliwake-delivered pages. A password-protected demo also needs an authenticated test setup that measures the actual page, not its login response.

## Can editors keep working entirely in Drupal?

Yes, for supported articles. The Drupal editor integration adds **Save and update preview**, a review page and a confirmation form for publication to Drupal. It talks to an integration service through a protected API and keeps the reviewed-version check. See [publish from Drupal](/guide/drupal-publishing) and [connect the Drupal editor](/guide/drupal-integration).

Some steps still happen outside Drupal: unpublishing and rolling back are done in Foliwake's dashboard or CLI. Drupal's “published” status and Foliwake's live release stay separate: a published node becomes available to Foliwake, and it goes live when someone publishes it there.

## What happens if Drupal goes down?

Already-published article content and copied images can still be served, provided Foliwake's origin, storage and frontend assets remain available. New syncs need Drupal to return.

This does not make a Drupal-backed search, form or personalised feature independent of Drupal. It also does not guarantee availability if Foliwake's own delivery infrastructure fails.

To prove source independence in a demo, request an uncached published page while the source is unavailable. A warm CDN response alone does not prove which system would handle the next cache miss.

## What does rollback do to Drupal?

A full Foliwake rollback selects an earlier retained content/code pair for website delivery and refreshes the cache. It does not rewind Drupal's database, remove later revisions or edit the frontend Git repository.

Code-only rollback keeps current published content and selects earlier frontend code. Retention and compatibility matter: older publications need their referenced files to remain available.

## Does publishing update every visitor instantly?

No. The release selection can be committed while a cache still holds an older response. Cache invalidation follows publication, and a failed refresh is reported as pending rather than pretending nothing was published.

Recovery retries the pending work. An already-open browser tab can also keep its earlier page and versioned assets. “Published” and “all caches refreshed” are distinct states.

## Do we need to move our content into Markdown?

Markdown authors can keep writing Markdown. Drupal authors should keep using Drupal fields and rich text; they do not need to maintain Markdown copies manually.

The prototype Drupal connector currently performs a temporary HTML-to-Markdown conversion internally for supported content. The planned shared document model would let adapters supply validated structured content directly. That model is still separate work, not a requirement for authors to learn JSON.

## How do reusable components work across different sources?

The component should receive the same named fields regardless of their origin. A hero might have a title, description and image. A Markdown block, a Google Docs authoring convention and Drupal field mapping can each supply those values.

CSS decides whether the title sits over the image or beside it. JavaScript adds behaviour where needed. This separation requires explicit mappings; an arbitrary Drupal bundle does not become a working component just because its name is “hero”.

A broader shared component library is a proposal. Current component support and readable Markdown prototypes are described in [writing content](/guide/writing-content) and [frontend components](/guide/frontend-components).

## Is this mainly for AI agents?

No. Separating content, component contracts and frontend code helps editors and developers work independently. It can also give an AI agent a clearer task boundary: edit the content without redesigning the frontend, or change presentation without rewriting articles.

That does not remove the need for validation, review or access controls. AI assistance is an optional way to work on the same inputs, not a runtime dependency of the website.

## Does Foliwake replace Drupal forms, Views, menus and personalisation?

Not automatically. The current Drupal pilot supports a specific article mapping and generated article lists. It does not reproduce arbitrary Views, Twig templates or module behaviour. Navigation, forms, search and personalised data need deliberate integration decisions.

Start with a content-driven section of a site. A highly dynamic application may remain better served by its current architecture, or live alongside published pages as a separate feature.

## Does storage mean a public S3 bucket full of HTML pages?

The intended setup is a private S3-compatible bucket behind the delivery service. The bucket contains body blobs, media, frontend files and release records. A pointer such as `refs/live.json` selects the publication.

The service resolves the requested path through those records and adds the page shell. It does not simply expose every bucket object. See [how files relate to each other](/guide/how-foliwake-works#what-actually-lives-in-s3).

## Does Foliwake work with Cloudflare?

The code has three Cloudflare parts: a purge adapter that clears an edge cache by tag after publication, the delivery service packaged as Cloudflare Workers (a first stage), and image resizing through Cloudflare Images. They are available for you to configure; this documentation does not claim that any site runs them in production.

The publication and cache-recovery flow is tested end to end with Varnish. Whatever CDN you use, verify storage credentials, HTTPS, access protection and cache behaviour on your own deployment.

## What should we try first?

Choose one useful section, such as a set of Drupal articles. Keep its authoring workflow, implement the supported mapping and frontend, and demonstrate:

1. Article list, article, images and language navigation.
2. An edit that reaches preview while live stays unchanged.
3. Explicit publication through a warmed cache.
4. Published delivery with the Drupal source temporarily unavailable.
5. Rollback without undoing the editor's source work.
6. Another developer performing those steps without the original team helping.

Then compare the effort and behaviour with your existing site. The purpose of the pilot is to discover whether Foliwake makes your work easier, not to require a full-site migration before you can judge it.
