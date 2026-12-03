<?php

declare(strict_types=1);

namespace Drupal\foliwake;

use Drupal\Core\StringTranslation\StringTranslationTrait;
use Drupal\Core\StringTranslation\TranslatableMarkup;

/**
 * The editor-facing texts: states and the recovery path of every block.
 *
 * Rule (plan §1): never offer "publish old version". Every blocked state
 * names what the author does next, in Drupal words.
 */
final class Messages {

  use StringTranslationTrait;

  /**
   * Guidance shown next to Update preview.
   */
  public function saveFirst(): TranslatableMarkup {
    return $this->t('Update preview uses the last <em>saved</em> version of this article. If you have unsaved changes in the edit form, Save first.');
  }

  /**
   * The text of an error code (Foliwake's or local), with its recovery.
   */
  public function error(string $code, string $detail = ''): TranslatableMarkup {
    // A changed list page gets the list wording (Foliwake: "… article list … changed …").
    $text = $code === 'SOURCE_CHANGED' && str_contains($detail, 'article list') ? $this->errorText('LIST_CHANGED', $detail) : $this->errorText($code, $detail);
    // A refused related page is named (Foliwake's message starts with
    // "Related page <path>: …"), so the author knows which page changed.
    if (in_array($code, ['SOURCE_CHANGED', 'PENDING_DRAFT', 'CANNOT_VERIFY', 'RELATED_NOT_VERIFIABLE'], TRUE) && preg_match('~^Related page (/[^\s:]{0,300})[: ]~', $detail, $m) === 1) {
      return $this->t('Related page @page: @text', ['@page' => $m[1], '@text' => $text]);
    }
    // LIVE_CHANGED names the page whose live version changed ("Page <path>: …").
    if ($code === 'LIVE_CHANGED' && preg_match('~^Page (/[^\s:]{0,300}):~', $detail, $m) === 1) {
      return $this->t('Page @page: @text', ['@page' => $m[1], '@text' => $text]);
    }
    return $text;
  }

  /**
   * A re-publish of a version that is already live (Foliwake outcome
   * "already-published"): a safe no-op, nothing changed on the website.
   */
  public function alreadyPublished(): TranslatableMarkup {
    return $this->t('Already published — this exact version is live; nothing changed.');
  }

  /**
   * The text of an error code without the page name.
   */
  private function errorText(string $code, string $detail): TranslatableMarkup {
    return match ($code) {
      'PENDING_DRAFT' => $this->t('This article has a newer revision that is not published (a pending draft). Publish or promote the revision in Drupal, then Update preview and review.'),
      'SOURCE_CHANGED' => $this->t('The article, or one of its images or linked articles, changed in Drupal after this preview was made. Update preview again, then review.'),
      'NEWER_SAVED_CHANGES' => $this->t('Newer saved changes: the article, or one of its images or linked articles, changed in Drupal after this preview was made. Update preview again, then review.'),
      'NOT_SAME_TARGET', 'PAGE_NOT_IN_TARGET' => $this->t('Update the selected previews together, then review.'),
      'SOURCE_SYNC_FAILED' => $this->t('Foliwake could not read the content from Drupal: @detail Fix the reported problem in Drupal, then Update preview again.', ['@detail' => $detail]),
      'CONNECTION_INACTIVE' => $this->t('The Foliwake connection for this site is switched off. Ask an administrator.'),
      'ASSERTION_EXPIRED', 'ASSERTION_INVALID' => $this->t('The request could not be authorized in time. Please try again.'),
      'REVIEW_NOT_FOUND' => $this->t('The review confirmation is unknown to Foliwake. Open the confirmation page again and confirm.'),
      'IDEMPOTENCY_CONFLICT' => $this->t('This request conflicts with an earlier one. Reload the page and try again.'),
      'COMMAND_UNKNOWN' => $this->t('Foliwake no longer knows this request (for example after a reset). Nothing more will happen; start again.'),
      'COMMAND_DEADLINE_EXCEEDED' => $this->t('Foliwake could not finish this in time; nothing was published. Update preview again, then review.'),
      'LIST_CHANGED' => $this->t('The article list changed in Drupal (an article was published, unpublished or edited) after this preview was made. Update preview again, then review.'),
      'RELATED_NOT_VERIFIABLE' => $this->t('This related page cannot be published from here: Foliwake has no freshness proof for it.'),
      'PAGE_NOT_IN_SOURCE' => $this->t('This article is not part of the website source configured in Foliwake.'),
      'SOURCE_CHANGED_DURING_UPDATE' => $this->t('The article changed in Drupal while the preview was being updated. Update preview again.'),
      'CANNOT_VERIFY' => $this->t('Foliwake cannot verify the current state of the article in Drupal right now. Nothing was published and the reviewed version is kept. Try again in a moment.'),
      'NOT_ELIGIBLE' => $this->t('Only a published article (its current revision published in this language) can be previewed and published to the website. Publish the article in Drupal first, then Update preview.'),
      'REVIEW_EXPIRED', 'REVIEW_RECORD_EXPIRED' => $this->t('Your review has expired. Open the preview, review it again and confirm.'),
      'REVIEW_TARGET_STALE', 'TARGET_SUPERSEDED', 'PREVIEW_CHANGED', 'TARGET_MISMATCH', 'SOURCE_SELECTION_CHANGED', 'CODE_CHANGED', 'PUBLISH_PREVIEW_CHANGED', 'PUBLISH_CODE_CHANGED' => $this->t('The preview changed since the version you reviewed. Open the preview, review it again and confirm.'),
      'NO_REVIEW_TARGET' => $this->t('There is no preview to review yet. Update preview first.'),
      'NOT_REVIEWED' => $this->t('Confirm that you reviewed this version (the checkbox above the button), then Publish.'),
      'ACCESS_DENIED' => $this->t('You do not have permission to do this for this article.'),
      'FOLIWAKE_UNREACHABLE' => $this->t('Foliwake could not be reached. If you just submitted, your request is kept and sent again automatically with the same key (never twice); use "Retry now" on the status page to send it at once.'),
      'NOT_CONFIGURED' => $this->t('Foliwake is not configured for this site. Ask an administrator to set it up in settings.php.'),
      'LIVE_CHANGED' => $this->t('The live website changed since you confirmed the review: this page was published or rolled back by another way (another editor, an administrator or the command line). Nothing was published, so that change was not undone. Check the website, then Update preview and review again.'),
      'PUBLISH_PRECOMMIT_REJECTED' => $this->t('Publishing was stopped just before the website changed: @detail Nothing was published.', ['@detail' => $detail !== '' ? $detail : $this->t('the final check failed.')]),
      default => $this->t('Foliwake refused the request (@code): @detail', ['@code' => $code, '@detail' => $detail !== '' ? $detail : $this->t('no details')]),
    };
  }

  /**
   * The text of a command state.
   */
  public function state(string $kind, string $state, string $stage = '', ?string $message = NULL): TranslatableMarkup {
    if ($kind === 'publish-reviewed' && $state === 'succeeded' && $message !== NULL && str_starts_with($message, Publisher::ALREADY_PUBLISHED . ':')) {
      return $this->alreadyPublished();
    }
    if ($kind === 'confirm-review') {
      return match ($state) {
        CommandStore::PENDING => $this->t('Review confirmation: sending the request to Foliwake…'),
        CommandStore::UNKNOWN => $this->t('Review confirmation: not confirmed by Foliwake yet; it is sent again automatically, or use Retry now'),
        'accepted', 'queued', 'validating', 'validating-review', 'checking', 'running' => $this->t('Review confirmation: Foliwake is checking the article against Drupal…'),
        'succeeded', 'confirmed' => $this->t('Review confirmed'),
        'failed' => $this->t('Review confirmation failed; nothing was published'),
        CommandStore::REJECTED => $this->t('Review confirmation was refused; nothing was published'),
        CommandStore::ABANDONED => $this->t('Review confirmation could not be sent; please confirm again'),
        default => $this->t('Review confirmation: @state', ['@state' => $stage !== '' ? $stage : $state]),
      };
    }
    if ($kind === 'update-preview') {
      return match ($state) {
        CommandStore::PENDING => $this->t('Update preview: sending the request to Foliwake…'),
        CommandStore::UNKNOWN => $this->t('Update preview: not confirmed by Foliwake yet; it is sent again automatically, or use Retry now'),
        'accepted', 'queued' => $this->t('Update preview: waiting to start…'),
        'validating', 'syncing' => $this->t('Update preview: reading the content from Drupal…'),
        'preparing-preview' => $this->t('Update preview: preparing the preview…'),
        'preview-ready' => $this->t('Preview ready'),
        'failed' => $this->t('Update preview failed'),
        CommandStore::REJECTED => $this->t('Update preview was refused'),
        CommandStore::ABANDONED => $this->t('Update preview could not be confirmed with Foliwake; please Update preview again'),
        default => $this->t('Update preview: @state', ['@state' => $stage !== '' ? $stage : $state]),
      };
    }
    return match ($state) {
      CommandStore::PENDING => $this->t('Publishing: sending the request to Foliwake…'),
      CommandStore::UNKNOWN => $this->t('Publishing: not confirmed by Foliwake yet; it is sent again automatically, or use Retry now'),
      'accepted', 'queued', 'validating-review' => $this->t('Publishing: checking your review…'),
      'preparing' => $this->t('Publishing: preparing…'),
      'commit-pending' => $this->t('Publishing…'),
      'reconciling' => $this->t('Publishing: confirming the outcome…'),
      'committed-refresh-pending' => $this->t('Published; cache refresh pending'),
      'succeeded' => $this->t('Published'),
      'precommit-rejected' => $this->t('Publishing was stopped before the website changed; nothing was published'),
      'failed' => $this->t('Publishing failed; nothing was published'),
      CommandStore::REJECTED => $this->t('Publishing was refused; nothing was published'),
      CommandStore::ABANDONED => $this->t('Publishing could not be confirmed with Foliwake; check the website status'),
      'confirmed' => $this->t('Review confirmed'),
      default => $this->t('Publishing: @state', ['@state' => $stage !== '' ? $stage : $state]),
    };
  }

}
