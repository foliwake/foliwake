<?php

declare(strict_types=1);

namespace Drupal\foliwake;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\StringTranslation\StringTranslationTrait;
use Drupal\foliwake\Exception\FoliwakeException;
use Drupal\node\NodeInterface;

/**
 * The status of one article translation: local freshness, Foliwake page
 * state and the local command record, refreshed from Foliwake by GET only.
 */
final class StatusBuilder {

  use StringTranslationTrait;

  /**
   * Per-request cache of the capabilities answer.
   *
   * @var array<string, mixed>|null
   */
  private ?array $capabilities = NULL;

  public function __construct(
    private readonly FreshnessCalculator $freshness,
    private readonly FoliwakeClient $client,
    private readonly CommandStore $store,
    private readonly Publisher $publisher,
    private readonly Settings $settings,
    private readonly Messages $messages,
    private readonly TimeInterface $time,
  ) {}

  /**
   * The normalized status.
   *
   * Read-only towards Foliwake (GET requests only, never a resend). It
   * refreshes the local copies of non-final command states, which is local
   * bookkeeping.
   *
   * @return array<string, mixed>
   */
  public function build(NodeInterface $translation): array {
    $uuid = $translation->uuid();
    $lang = $translation->language()->getId();
    $proof = $this->freshness->compute($uuid, $lang);
    $status = [
      'uuid' => $uuid,
      'langcode' => $lang,
      'freshness' => $proof,
      'configured' => $this->client->isConfigured(),
      'remote' => NULL,
      'remote_error' => NULL,
      'review_url' => NULL,
      'target_id' => NULL,
      'target_digest' => NULL,
      'newer_saved_changes' => FALSE,
      'update' => NULL,
      'publish' => NULL,
      'active' => FALSE,
      // Local rows whose dispatch is unconfirmed (offered as "Retry now").
      'retry' => [],
    ];
    $nid = (int) $translation->id();
    foreach (['update' => 'update-preview', 'publish' => 'publish-reviewed'] as $slot => $kind) {
      $row = $this->store->latest($nid, $lang, $kind);
      if ($row !== NULL && !in_array($row['state'], CommandStore::TERMINAL, TRUE) && $status['configured']) {
        // GET: read-only refresh (GET /commands/{id}); a request whose
        // dispatch is unconfirmed is NOT resent here (cron or Retry now).
        $parent = is_string($row['parent_key'] ?? NULL) ? $this->store->get($row['parent_key']) : NULL;
        if ($parent !== NULL && !in_array($parent['state'], CommandStore::TERMINAL, TRUE)) {
          $this->publisher->refresh($parent);
          if (Publisher::awaitsDispatch($parent)) {
            $status['retry'][] = (int) $parent['id'];
          }
        }
        $this->publisher->refresh($row);
        $row = $this->store->get((string) $row['idempotency_key']);
        if (Publisher::awaitsDispatch($row)) {
          $status['retry'][] = (int) $row['id'];
        }
      }
      if ($row !== NULL) {
        $status[$slot] = [
          'state' => (string) $row['state'],
          'text' => (string) $this->messages->state($kind, (string) $row['state'], '', $row['message'] !== NULL ? (string) $row['message'] : NULL),
          'message' => $row['message'] !== NULL ? (string) $row['message'] : NULL,
          'command_id' => $row['command_id'],
          'target_id' => $row['target_id'],
          'changed' => (int) $row['changed'],
        ];
        // Not final yet (committed-refresh-pending included): keep polling.
        if (!in_array($row['state'], CommandStore::TERMINAL, TRUE)) {
          $status['active'] = TRUE;
        }
      }
    }
    if (!$status['configured']) {
      return $status;
    }
    try {
      $remote = $this->client->pageState($uuid, $lang);
      $status['remote'] = self::normalizeState($remote, $uuid, $lang);
      $target = $status['remote']['target'];
      if (is_array($target)) {
        $status['target_id'] = $target['id'];
        $status['target_digest'] = $target['digest'];
        $status['newer_saved_changes'] = Remote::newerSavedChanges($proof, $target['proof']);
        $status['review_url'] = $this->reviewUrl($target, $status['remote']['path']);
      }
      if (is_array($status['remote']['active'])) {
        $status['active'] = TRUE;
      }
    }
    catch (FoliwakeException $e) {
      $status['remote_error'] = ['code' => $e->errorCode(), 'message' => $e->getMessage()];
    }
    return $status;
  }

  /**
   * Normalizes the page state answer (tolerant of field naming).
   *
   * @param array<string, mixed> $s
   *
   * @return array<string, mixed>
   */
  public static function normalizeState(array $s, ?string $uuid = NULL, ?string $lang = NULL): array {
    $release = static function (mixed $v): ?string {
      if (is_string($v)) {
        return $v;
      }
      if (is_array($v)) {
        foreach (['siteRelease', 'release', 'releaseId', 'id'] as $k) {
          if (is_string($v[$k] ?? NULL)) {
            return $v[$k];
          }
        }
      }
      return NULL;
    };
    $t = Remote::target($s['reviewTarget'] ?? $s['latestReviewTarget'] ?? NULL);
    $target = NULL;
    if ($t !== NULL) {
      $page = NULL;
      foreach ($t['pages'] as $p) {
        if ($p['uuid'] === $uuid && $p['lang'] === $lang) {
          $page = $p;
        }
      }
      $proof = $t['proof'] ?? ($page['proof'] ?? NULL);
      $target = [
        'id' => $t['id'],
        'created' => $t['created'],
        'review_url' => $t['review_url'],
        'path' => $page['path'] ?? (is_string($s['path'] ?? NULL) ? $s['path'] : NULL),
        'proof' => $proof,
        'digest' => is_string($proof['digest'] ?? NULL) ? $proof['digest'] : NULL,
        'stale' => $t['stale'],
      ];
    }
    $a = $s['activeCommand'] ?? NULL;
    $active = is_array($a) && is_string($a['commandId'] ?? NULL) ? [
      'id' => $a['commandId'],
      'kind' => is_string($a['kind'] ?? NULL) ? $a['kind'] : '',
      'state' => is_string($a['state'] ?? NULL) ? $a['state'] : '',
      'stage' => is_string($a['stage'] ?? NULL) ? $a['stage'] : '',
    ] : NULL;
    return [
      'page_id' => is_string($s['pageId'] ?? NULL) ? $s['pageId'] : NULL,
      'path' => is_string($s['path'] ?? NULL) ? $s['path'] : NULL,
      'live' => $release($s['live'] ?? $s['liveRelease'] ?? NULL),
      'live_state' => Remote::live($s['live'] ?? NULL, $t['body_sha256'] ?? NULL)['state'],
      'preview' => $release($s['preview'] ?? $s['previewRelease'] ?? NULL),
      'target' => $target,
      'active' => $active,
    ];
  }

  /**
   * The review URL of a target, only on a trusted origin.
   *
   * @param array<string, mixed> $target
   */
  public function reviewUrl(array $target, ?string $path): ?string {
    $allowed = [];
    if ($this->settings->origin() !== NULL) {
      $allowed[] = $this->settings->origin();
    }
    $base = NULL;
    try {
      $this->capabilities ??= $this->client->capabilities();
      $b = $this->capabilities['reviewBaseUrl'] ?? ($this->capabilities['review']['baseUrl'] ?? NULL);
      // The engine's reviewBaseUrl already ends in "/review".
      $base = is_string($b) && self::originOf($b) !== NULL ? rtrim($b, '/') : NULL;
    }
    catch (FoliwakeException) {
      // Fall back to the trusted origin.
    }
    if ($base !== NULL) {
      $allowed[] = self::originOf($base);
    }
    $url = $target['review_url'] ?? NULL;
    if (!is_string($url)) {
      $p = $target['path'] ?? $path;
      if (!is_string($p) || !str_starts_with($p, '/')) {
        return NULL;
      }
      $url = ($base ?? $this->settings->origin() . '/review') . '/' . $target['id'] . $p;
    }
    $origin = self::originOf($url);
    return $origin !== NULL && in_array($origin, $allowed, TRUE) ? $url : NULL;
  }

  /**
   * "scheme://host[:port]" of an http(s) URL without user info, else NULL.
   */
  private static function originOf(string $url): ?string {
    $p = parse_url($url);
    if ($p === FALSE || !isset($p['scheme'], $p['host']) || isset($p['user']) || isset($p['pass'])) {
      return NULL;
    }
    $scheme = strtolower($p['scheme']);
    if ($scheme !== 'https' && $scheme !== 'http') {
      return NULL;
    }
    return $scheme . '://' . strtolower($p['host']) . (isset($p['port']) ? ':' . $p['port'] : '');
  }

  /**
   * A render array of the status (also returned as HTML for polling).
   *
   * @param array<string, mixed> $status
   *
   * @return array<string, mixed>
   */
  public function render(array $status): array {
    $f = $status['freshness'];
    $items = [];
    if (!$f['eligible']) {
      $items[] = ['#markup' => '<strong>' . $this->messages->error('NOT_ELIGIBLE') . '</strong>'];
    }
    if ($f['pending_draft']) {
      $items[] = ['#markup' => '<strong>' . $this->messages->error('PENDING_DRAFT') . '</strong>'];
    }
    $items[] = ['#markup' => $this->t('Drupal: published revision @default, latest revision @latest.', ['@default' => $f['default_revision'] ?? '-', '@latest' => $f['latest_revision'] ?? '-'])];
    if (!$status['configured']) {
      $items[] = ['#markup' => $this->messages->error('NOT_CONFIGURED')];
    }
    elseif ($status['remote_error'] !== NULL) {
      $items[] = ['#markup' => $this->t('Foliwake status unavailable: @m', ['@m' => $this->messages->error($status['remote_error']['code'], $status['remote_error']['message'])])];
    }
    elseif (is_array($status['remote'])) {
      $r = $status['remote'];
      $items[] = ['#markup' => $this->t('Website page: @path', ['@path' => $r['path'] ?? $this->t('not created yet')])];
      $items[] = ['#markup' => $this->t('Live: @state', ['@state' => match ($r['live_state']) {
        'not-published' => $this->t('not published'),
        'same' => $this->t('same as the review version'),
        'older' => $this->t('an older version'),
        default => $r['live'] ?? $this->t('unknown'),
      }])];
      $items[] = ['#markup' => $this->t('Preview release: @p', ['@p' => $r['preview'] ?? $this->t('none')])];
      if (is_array($r['target'])) {
        $items[] = ['#markup' => $this->t('Review version: @id (made @at)', ['@id' => $r['target']['id'], '@at' => $r['target']['created'] ?? '-'])];
        if ($r['target']['stale']) {
          $items[] = ['#markup' => '<strong>' . $this->messages->error('PREVIEW_CHANGED') . '</strong>'];
        }
        if (Remote::newerSavedChanges($f, $r['target']['proof'])) {
          $items[] = ['#markup' => '<strong>' . $this->messages->error('NEWER_SAVED_CHANGES') . '</strong>'];
        }
      }
      else {
        $items[] = ['#markup' => $this->t('Review version: none yet. Update preview first.')];
      }
      if (is_array($r['active'])) {
        $items[] = ['#markup' => $this->t('Running in Foliwake: @text', ['@text' => $this->messages->state($r['active']['kind'], $r['active']['state'], $r['active']['stage'])])];
      }
    }
    foreach (['update' => $this->t('Last Update preview'), 'publish' => $this->t('Last Publish')] as $slot => $label) {
      $row = $status[$slot];
      if (is_array($row)) {
        $line = $label . ': ' . $row['text'];
        if ($row['message'] !== NULL && in_array($row['state'], [CommandStore::REJECTED, CommandStore::UNKNOWN, CommandStore::ABANDONED, 'failed', 'precommit-rejected'], TRUE)) {
          [$code, $detail] = array_pad(explode(': ', $row['message'], 2), 2, '');
          $line .= ' — ' . $this->messages->error($code, $detail);
        }
        $items[] = ['#plain_text' => $line];
      }
    }
    return [
      '#theme' => 'item_list',
      '#items' => $items,
      '#attributes' => ['class' => ['foliwake-status-list']],
    ];
  }

}
