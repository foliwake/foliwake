# Foliwake Drupal module (`foliwake`)

**WIP, first iteration. Not accepted, not deployed.** Guide: [website/guide/drupal-publishing.md](../../../website/guide/drupal-publishing.md).

Authors update the Foliwake preview, review exactly that version and publish it to the website without leaving Drupal. The module also serves the **freshness endpoint** that Foliwake reads to refuse publishing when the article changed after review.

Requirements: Drupal 11 (tested on 11.4.10), PHP ≥ 8.3 (tested on 8.5), core `node`, `media`, `file`, `path_alias`. Articles (`article` bundle) only, body field `field_body`, lead image `field_media_image` (the fields the Foliwake Drupal connector reads).

## Install

1. Copy or mount this directory to `web/modules/custom/foliwake`.
2. Configure `settings.php` (below). Nothing goes into exportable configuration.
3. `drush en foliwake`.
4. Grant permissions: `view foliwake preview`, `update foliwake preview`, `publish foliwake website`, `administer foliwake`. Publish and update also require **update access to the node translation**.
5. Check `/admin/config/services/foliwake` (presence of settings, pairing check `GET /capabilities`, local command log). Run cron regularly: it reconciles commands whose outcome was unknown.

## settings.php

Secrets come from the environment; only the variable **names** appear here.

```php
$settings['foliwake_freshness_token'] = getenv('FOLIWAKE_FRESHNESS_TOKEN') ?: NULL;
$settings['foliwake'] = [
  // Trusted Foliwake integration origin: https only, no path.
  'origin' => getenv('FOLIWAKE_ORIGIN') ?: NULL,
  'connection' => getenv('FOLIWAKE_CONNECTION') ?: NULL,
  'service_token' => getenv('FOLIWAKE_SERVICE_TOKEN') ?: NULL,
  // Test/dev only: allow http:// and private-network/loopback origins.
  'allow_dev_origin' => FALSE,
];
```

Both tokens must be at least 32 characters. The freshness token is what Foliwake sends to Drupal; the service token is what Drupal sends to Foliwake and the key of the actor assertion. They must be different.

## What it provides

| Where | What |
|---|---|
| `GET /foliwake/v1/freshness/{uuid}/{langcode}` | Freshness proof of an article translation (contract §3): eligibility, default/latest revision, `pending_draft`, `digest` hashed **on read** (current file bytes), and structured `inputs` (node, links, media). Bearer token, `Cache-Control: no-store`, no session. |
| `GET /foliwake/v1/freshness/list/{langcode}` | Proof of the generated article list: ordered published members and a digest. |
| Article edit form | **Save and update preview**: saves, then starts `update-preview` for this node and language. |
| Node tab `/node/{nid}/foliwake` | Status (polled), **Update preview** (saved content), **Open preview** (the review URL, new tab), and a link to the confirmation page. |
| `/admin/content/website` | Website publication: articles × languages with Saved / Preview / Live, **Update selected previews** (one command) and **Publish selected** (only within one current review version without newer saved changes). |
| `/admin/content/website/publish/{targetId}` | Confirmation page bound to one review version: its pages and their freshness, related pages (unticked; only selectable ones with a valid proof), acknowledgement, then the confirm and `publish-reviewed` commands with exactly the ticked pages. GET never changes anything. |
| `/admin/content/website/command/{id}` | Status of one publish submission (confirmation, then publication), polled. |

Every mutation is a Form API POST (CSRF token); the permission, node update access and the local freshness are re-checked at submission. The browser never talks to Foliwake, and no Drupal request waits for Foliwake's background work: every call is a short request (connect 2 s, total 5 s) that stores a command, and the status pages poll. Publishing submits the confirmation and the publication as two commands back to back. Each request is stored in the `foliwake_command` table with its idempotency key (derived from the submitted form, so a double submit never duplicates) **before** it is sent; an unknown outcome is resent with the same key by cron or the "Retry now" button (a Form API POST; a status view, which is a GET, never resends), re-signed with a fresh `iat` only after re-checking the user's permission and node access.

## Known limits

- Internal `href` links are recognised as root-relative or on the host Foliwake uses to read Drupal (the freshness request's host).
- The list proof hashes the body (value + format) for the summary, a superset of what the list displays.
- Uninstalling drops only the local command table; it never unpublishes anything.
