# Publish a Drupal article to your website

Drupal is where you write and save an article. Foliwake is where you review how it will appear on the website and choose when that version goes live. Saving in Drupal and publishing to the Foliwake website are two separate actions.

This workflow requires the Drupal module and Foliwake integration service. See [installation](/guide/drupal-integration).

## Save, review, publish

Imagine that you change the title of an article about mocktails. You want to check the new title on the website before visitors see it.

<Diagram name="drupal-editor-flow" alt="Save and update preview in Drupal; open the preview prepared for this review; confirm the reviewed pages in Drupal and choose Publish to website; Foliwake checks the content and pictures in Drupal, your review and live; a new live version changes only the selected pages; the cache is refreshed. Newer saved changes or a failed check stop publication: update the preview and review again." />

1. **Edit the article in Drupal.** Choose **Save and update preview**. This saves the form and requests a website preview. It does not publish to the Foliwake live site.
2. **Wait for Preview ready.** The request runs in the background. You can follow its status in Drupal.
3. **Choose Open preview.** Check the title, body, images and links. This link opens the version prepared for your review, with the website's frontend styling.
4. **Choose Publish to live in the preview toolbar.** This takes you back to a confirmation page in Drupal. Opening that link does not publish anything.
5. **Check the selected pages and confirm your review.** Choose **Publish to website**. Foliwake checks that the reviewed content is still current and publishes the selected version.
6. **Wait for Published, then open the live website.** If the status says **Published; cache refresh pending**, the release has been committed, but cached responses may still show the previous version.

The preview toolbar also has **Edit in Drupal**. Use it to return to the article, make another change, and update the preview again.

### Which saved version is used?

This first version supports published Drupal article translations. It does not preview a pending moderation draft. If Drupal has a newer draft, follow your normal Drupal approval process before updating the Foliwake preview. Foliwake does not bypass that workflow.

The article's **Foliwake** tab has a separate **Update preview** button. That button reads saved content; it cannot see text you have typed but not saved in another edit tab. Use **Save and update preview** from the edit form when you want both actions.

## Three places to start

| Where you are | What to do |
|---|---|
| Editing one article | Use **Save and update preview**, then open its preview. |
| Viewing the article's Foliwake tab | Check its status, update from saved content, or open the prepared preview. |
| Managing several articles | Open **Website publication** at `/admin/content/website`. Select articles and languages, then **Update selected previews**. Review them before using **Publish selected**. |

For a batch, prepare the selected articles together. Batch publication requires them to belong to the same current review version. It does not combine unrelated approvals from several old preview tabs.

## The preview you reviewed stays identifiable

Use **Open preview** from Drupal for this workflow. Its address contains a review identifier, for example:

```text
https://review.example.org/review/rt_…/articles/mocktails
```

That address refers to a particular content and frontend-code version. It is different from the site's ordinary preview address, which follows the current preview release. Another preview update does not silently replace the article in your existing review tab.

However, being able to read an old review page does not mean it is still eligible for publication. If the review is stale, its confirmation has expired, or content or code no longer passes the checks, return to Drupal and prepare/review the current version. Simply opening the preview is not approval; the Drupal confirmation is required.

## What if something changed after review?

Foliwake checks Drupal while preparing the preview, when confirming the review, and again before committing a real publication. These checks include the article's content and the current image bytes, not just its saved timestamp.

| Message | Meaning and next action |
|---|---|
| **Newer saved changes** / `SOURCE_CHANGED` | Drupal no longer matches the prepared version. Update preview, inspect the changes and confirm again. |
| `SOURCE_CHANGED_DURING_UPDATE` | Content kept changing while Foliwake tried to prepare it. Let the edits finish, then retry Update preview. |
| **Cannot verify** / `CANNOT_VERIFY` | Foliwake could not establish freshness. Publication is blocked; restore access to Drupal and retry. |
| **Live changed** / `LIVE_CHANGED` | Another publication or rollback changed the page after confirmation. Foliwake will not silently undo it. Inspect live, update preview and review again. |
| **Already published** | That exact reviewed version is already live. The repeated request creates no new release or purge. It does not publish newer edits from Drupal. |
| **Published; cache refresh pending** | The live release changed, but cache refresh is unfinished. Follow the request status; an operator can [recover pending refresh work](/guide/preview-publish#when-does-a-visitor-see-the-new-version). Do not assume the publication failed. |

If a connection fails just after you click a button, Drupal retains the request. **Retry now** resends that same request rather than creating another publication. Scheduled Drupal cron also reconciles uncertain requests. Refreshing a status page only reads status; it does not resubmit a command.

## Articles and lists are separate pages

An article and `/articles` are separate published pages. Changing the article title may also change how it should appear in the list, but publishing the article alone does not silently publish the list.

The confirmation page shows related pages separately. They start unchecked. Open and review a related list before selecting it. If selected, it is published with the article in the same publication. A related page without a valid freshness check cannot be selected; Foliwake explains the problem instead of assuming it is safe.

For example, select only the mocktail article to release its new text. Select the reviewed article list as well if you want its new title or summary to appear there at the same time. Other edited articles stay out of this publication.

## What this first version does not do

- It does not replace Drupal moderation or make unpublished drafts available for review.
- Updating one preview still reads the whole configured Drupal source. Selecting one article limits the requested preview/publication; it is not yet a promise of one-article acquisition or faster media downloads.
- It does not add Drupal buttons for unpublish or rollback. Those remain operator actions in Foliwake.
- It does not give each editor an independent preview channel or provide single sign-on. The review page may ask for its own login.
- It does not change frontend deployment. Headers, footers, styles and interactions still come from the site's [frontend code release](/guide/frontend-development).

For the services and credentials behind these buttons, see [Connect the Drupal editor](/guide/drupal-integration). For the storage and delivery path, see [How Foliwake works](/guide/how-foliwake-works).
