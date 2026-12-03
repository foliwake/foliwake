<?php

declare(strict_types=1);

namespace Drupal\foliwake;

use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Session\AccountInterface;
use Drupal\foliwake\Exception\FoliwakeApiException;
use Drupal\foliwake\Exception\FoliwakeException;
use Drupal\foliwake\Exception\FoliwakeTransportException;
use Drupal\node\NodeInterface;
use Drupal\user\UserInterface;
use Psr\Log\LoggerInterface;

/**
 * Orchestrates Update preview, review confirmation and Publish.
 *
 * No Drupal request waits for Foliwake's background work: every call is
 * one short request/response (FoliwakeClient: connect 2 s, total 5 s) that
 * only stores a durable command in Foliwake. Progress is read later by the
 * polling status views.
 *
 * Durable sequence of every mutation (plan §8):
 * 1. the exact body, with an idempotency key derived from the form
 *    submission (CommandStore::keyFor) and a fresh actor assertion;
 * 2. stored in foliwake_command BEFORE dispatch (a second submission of
 *    the same form finds the row and never creates a second one);
 * 3. sent once; an unknown outcome leaves the row "dispatch-unknown" and
 *    cron or an explicit "Retry now" POST resends it with the same key
 *    (re-signed after RESIGN_AFTER seconds, after re-checking access).
 *    Status views (GET) never resend: they only read GET /commands/{id}.
 *
 * Publish = two commands submitted back to back without waiting: the
 * asynchronous confirm-review command, then publish-reviewed naming it
 * (confirmCommand). Both rows are stored before the first dispatch.
 *
 * Access is NOT checked here; callers check permission and entity/
 * translation access first (the forms' validateForm).
 */
final class Publisher {

  /**
   * Local message prefix of a publish that Foliwake answered with outcome
   * "already-published" (the reviewed version was already live; no-op).
   */
  public const ALREADY_PUBLISHED = 'ALREADY_PUBLISHED';

  /**
   * Seconds after which a stored assertion is too old to resend (D13: 60 s).
   */
  public const ASSERTION_MAX_AGE = 60;

  /**
   * A stored assertion older than this is re-signed before a resend.
   */
  public const RESIGN_AFTER = 45;

  /**
   * The permission behind each local command kind.
   */
  private const PERMISSION = [
    'update-preview' => 'update foliwake preview',
    'confirm-review' => 'publish foliwake website',
    'publish-reviewed' => 'publish foliwake website',
  ];

  public function __construct(
    private readonly FoliwakeClient $client,
    private readonly CommandStore $store,
    private readonly LoggerInterface $logger,
    private readonly PageResolver $resolver,
    private readonly EntityTypeManagerInterface $entityTypeManager,
  ) {}

  /**
   * The Foliwake pages of node translations.
   *
   * @param list<\Drupal\node\NodeInterface> $translations
   *
   * @return list<array{uuid: string, lang: string}>
   */
  public static function pagesOf(array $translations): array {
    return array_map(static fn(NodeInterface $t): array => ['uuid' => $t->uuid(), 'lang' => $t->language()->getId()], $translations);
  }

  /**
   * The local (nid, langcode) list of node translations.
   *
   * @param list<\Drupal\node\NodeInterface> $translations
   *
   * @return list<array{nid: int, langcode: string}>
   */
  private static function localPages(array $translations): array {
    return array_map(static fn(NodeInterface $t): array => ['nid' => (int) $t->id(), 'langcode' => $t->language()->getId()], $translations);
  }

  /**
   * Starts ONE update-preview command for all given translations.
   *
   * @param list<\Drupal\node\NodeInterface> $translations
   * @param string|null $seed
   *   The form build ID of the submission (NULL: a random key).
   *
   * @return array{key: string, row: array<string, mixed>|null}
   *   The local row after the dispatch attempt.
   *
   * @throws \Drupal\foliwake\Exception\FoliwakeApiException
   *   Foliwake refused the command (the row is "rejected").
   */
  public function updatePreview(array $translations, AccountInterface $account, ?string $seed = NULL): array {
    $pages = self::pagesOf($translations);
    $key = $this->store->keyFor($seed, 'update-preview');
    $body = [
      'kind' => 'update-preview',
      'idempotencyKey' => $key,
      'actor' => $this->client->actor('update-preview', $account, $pages),
      'pages' => $pages,
    ];
    $this->store->reserve($key, 'update-preview', self::localPages($translations), (int) $account->id(), $body);
    $this->send($key);
    return ['key' => $key, 'row' => $this->store->get($key)];
  }

  /**
   * Submits confirm-review, then publish-reviewed, without waiting.
   *
   * @param list<array{uuid: string, lang: string}> $targetPages
   *   ALL article pages of the target (the confirm assertion covers them).
   * @param list<\Drupal\node\NodeInterface> $translations
   *   The ticked article pages of the target.
   * @param list<string> $relatedPageIds
   *   Related pages the author ticked explicitly (never added implicitly).
   * @param string|null $seed
   *   The form build ID of the submission (NULL: random keys).
   *
   * @return array{confirm: string, publish: string}
   *   The idempotency keys of both local rows (for the status view).
   *
   * @throws \Drupal\foliwake\Exception\FoliwakeApiException
   *   Foliwake refused the confirmation; nothing was published and the
   *   publish row is "abandoned" with the same code.
   */
  public function publishReviewed(string $targetId, array $targetPages, array $translations, array $relatedPageIds, AccountInterface $account, ?string $seed = NULL): array {
    $pages = self::pagesOf($translations);
    foreach ($relatedPageIds as $pageId) {
      $pages[] = ['pageId' => $pageId];
    }
    $local = self::localPages($translations);
    $uid = (int) $account->id();

    $confirmKey = $this->store->keyFor($seed, 'confirm-review|' . $targetId);
    $publishKey = $this->store->keyFor($seed, 'publish-reviewed|' . $targetId);
    // Both rows exist before anything is sent.
    $confirmBody = [
      'idempotencyKey' => $confirmKey,
      // Signed pages: all of the target's pages plus "page:<id>" of every
      // ticked related page (whose freshness the confirmation checks too).
      'actor' => $this->client->actor('confirm', $account, self::withRelated($targetPages, $relatedPageIds)),
    ];
    if ($relatedPageIds !== []) {
      $confirmBody['related'] = array_values($relatedPageIds);
    }
    $this->store->reserve($confirmKey, 'confirm-review', $local, $uid, $confirmBody, $targetId);
    $this->store->reserve($publishKey, 'publish-reviewed', $local, $uid, [
      'kind' => 'publish-reviewed',
      'idempotencyKey' => $publishKey,
      'actor' => $this->client->actor('publish-reviewed', $account, $pages),
      'pages' => $pages,
      // Filled in with the confirm command ID once Foliwake returned it.
      'confirmCommand' => NULL,
    ], $targetId, $confirmKey);

    $this->send($confirmKey);
    $this->send($publishKey);
    $publish = $this->store->get($publishKey);
    if (($publish['state'] ?? NULL) === CommandStore::ABANDONED) {
      $confirm = $this->store->get($confirmKey);
      [$code, $detail] = self::codeOf((string) ($confirm['message'] ?? 'REJECTED: '));
      throw new FoliwakeApiException($code, $detail, 409);
    }
    return ['confirm' => $confirmKey, 'publish' => $publishKey];
  }

  /**
   * The permission behind a local command kind (NULL: unknown kind).
   */
  public static function permissionFor(string $kind): ?string {
    return self::PERMISSION[$kind] ?? NULL;
  }

  /**
   * Whether a row is stored but its dispatch is not confirmed by Foliwake.
   *
   * @param array<string, mixed> $row
   */
  public static function awaitsDispatch(array $row): bool {
    return in_array($row['state'] ?? NULL, [CommandStore::PENDING, CommandStore::UNKNOWN], TRUE);
  }

  /**
   * Refreshes one dispatched, non-final local row. READ-ONLY towards Foliwake.
   *
   * Used by every GET view (status pages, the polled JSON). It only reads
   * GET /commands/{id}; a row whose dispatch is not confirmed is left alone:
   * a GET request never causes a backend mutation, not even the idempotent
   * same-key resend. That resend happens on cron or on an explicit,
   * CSRF-protected "Retry now" POST (::reconcile(), ::retry()).
   *
   * @param array<string, mixed> $row
   */
  public function refresh(array $row): void {
    if (self::awaitsDispatch($row) || !is_string($row['command_id']) || $row['command_id'] === '') {
      return;
    }
    $key = (string) $row['idempotency_key'];
    try {
      $this->recordAnswer($key, (string) $row['kind'], $this->client->command($row['command_id']));
    }
    catch (FoliwakeApiException $e) {
      if ($e->httpStatus() === 404) {
        // Foliwake does not know the command (any more): never block the
        // article forever on it.
        $this->store->update($key, ['state' => CommandStore::ABANDONED, 'message' => 'COMMAND_UNKNOWN: Foliwake does not know this command any more; start again.']);
      }
    }
    catch (FoliwakeException $e) {
      // Still unknown: keep the row for the next view or cron run.
      $this->logger->notice('Foliwake status of @key not read: @code.', ['@key' => $key, '@code' => $e->errorCode()]);
    }
  }

  /**
   * Reconciles one unresolved local row: cron and "Retry now" (POST) only.
   *
   * Not yet dispatched or unknown outcome: send the stored body again with
   * the same key (re-signed when old, after re-checking access). Dispatched
   * and not final: GET /commands/{id} (::refresh()). Never call this from a
   * GET request.
   *
   * @param array<string, mixed> $row
   */
  public function reconcile(array $row, int $now): void {
    if (self::awaitsDispatch($row)) {
      try {
        $this->send((string) $row['idempotency_key'], $now);
      }
      catch (FoliwakeApiException) {
        // Refused: the row (and a dependent publish row) now says why.
      }
      return;
    }
    $this->refresh($row);
  }

  /**
   * "Retry now": resends a row whose dispatch is unconfirmed, parent first.
   *
   * The caller (a Form API POST with its CSRF token) has checked the
   * permission and node access of the current user. The resend keeps the
   * original idempotency key and user, so Foliwake answers with the same
   * command (replayed) instead of creating a second one.
   *
   * @param array<string, mixed> $row
   */
  public function retry(array $row, int $now): void {
    $parent = is_string($row['parent_key'] ?? NULL) ? $this->store->get($row['parent_key']) : NULL;
    if ($parent !== NULL && !in_array($parent['state'], CommandStore::TERMINAL, TRUE)) {
      $this->reconcile($parent, $now);
    }
    $current = $this->store->get((string) $row['idempotency_key']);
    if ($current !== NULL && !in_array($current['state'], CommandStore::TERMINAL, TRUE)) {
      $this->reconcile($current, $now);
    }
  }

  /**
   * Sends (or resends) the stored body of a row once.
   *
   * Never throws for transport problems (the row stays "dispatch-unknown");
   * throws FoliwakeApiException when Foliwake refused it.
   */
  private function send(string $key, ?int $now = NULL): void {
    $row = $this->store->get($key);
    if ($row === NULL || !in_array($row['state'], [CommandStore::PENDING, CommandStore::UNKNOWN], TRUE)) {
      // Already dispatched (e.g. a double submission): nothing to send.
      if ($row !== NULL && $row['state'] === CommandStore::REJECTED) {
        [$code, $detail] = self::codeOf((string) $row['message']);
        throw new FoliwakeApiException($code, $detail, 409);
      }
      return;
    }
    $kind = (string) $row['kind'];
    $body = json_decode((string) $row['request'], TRUE);
    if (!is_array($body)) {
      $this->store->update($key, ['state' => CommandStore::ABANDONED, 'message' => 'INTERNAL: the stored request is unreadable; start again.']);
      return;
    }
    if ($kind === 'publish-reviewed' && empty($body['confirmCommand'])) {
      $body = $this->withConfirmCommand($row, $body);
      if ($body === NULL) {
        // The confirmation is not known yet, or failed (row updated).
        return;
      }
    }
    $now ??= time();
    if ($now - (int) ($body['actor']['iat'] ?? 0) > self::RESIGN_AFTER) {
      // Foliwake's idempotency hash excludes iat/assertion/name: the same
      // request may be re-signed — only after re-checking access now.
      $body = $this->resign($row, $body);
      if ($body === NULL) {
        $this->store->update($key, ['state' => CommandStore::ABANDONED, 'message' => 'ACCESS_DENIED: the request could not be re-authorized; start again.']);
        return;
      }
    }
    $this->store->countAttempt($key);
    try {
      $answer = $kind === 'confirm-review'
        ? $this->client->confirmReview((string) $row['target_id'], $body)
        : $this->client->postCommand($body);
      if (self::id($answer['commandId'] ?? NULL) === NULL) {
        throw new FoliwakeTransportException('Foliwake accepted the request without a command ID.');
      }
      $this->recordAnswer($key, $kind, $answer);
    }
    catch (FoliwakeApiException $e) {
      $this->store->update($key, ['state' => CommandStore::REJECTED, 'message' => $e->errorCode() . ': ' . $e->getMessage()]);
      if ($kind === 'confirm-review') {
        $this->abandonChildren($key, $e->errorCode(), $e->getMessage());
      }
      throw $e;
    }
    catch (FoliwakeTransportException $e) {
      $this->store->update($key, ['state' => CommandStore::UNKNOWN, 'message' => $e->errorCode() . ': ' . $e->getMessage()]);
    }
  }

  /**
   * The publish body with the confirm command ID, or NULL to wait.
   *
   * @param array<string, mixed> $row
   * @param array<string, mixed> $body
   *
   * @return array<string, mixed>|null
   */
  private function withConfirmCommand(array $row, array $body): ?array {
    $parent = is_string($row['parent_key'] ?? NULL) ? $this->store->get($row['parent_key']) : NULL;
    if ($parent === NULL) {
      $this->store->update((string) $row['idempotency_key'], ['state' => CommandStore::ABANDONED, 'message' => 'INTERNAL: the confirmation of this publish is missing; start again.']);
      return NULL;
    }
    if (in_array($parent['state'], [CommandStore::REJECTED, CommandStore::ABANDONED], TRUE)) {
      [$code, $detail] = self::codeOf((string) $parent['message']);
      $this->store->update((string) $row['idempotency_key'], ['state' => CommandStore::ABANDONED, 'message' => $code . ': ' . $detail]);
      return NULL;
    }
    if (!is_string($parent['command_id']) || $parent['command_id'] === '') {
      return NULL;
    }
    $body['confirmCommand'] = $parent['command_id'];
    $this->store->update((string) $row['idempotency_key'], ['request' => json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR)]);
    return $body;
  }

  /**
   * Marks the not-yet-sent publish rows of a refused confirmation.
   */
  private function abandonChildren(string $parentKey, string $code, string $detail): void {
    foreach ($this->store->children($parentKey) as $child) {
      if (in_array($child['state'], [CommandStore::PENDING, CommandStore::UNKNOWN], TRUE) && empty(json_decode((string) $child['request'], TRUE)['confirmCommand'])) {
        $this->store->update((string) $child['idempotency_key'], ['state' => CommandStore::ABANDONED, 'message' => $code . ': ' . $detail]);
      }
    }
  }

  /**
   * The stored body with a fresh actor, or NULL when the user may no longer
   * do this.
   *
   * @param array<string, mixed> $row
   * @param array<string, mixed> $body
   *
   * @return array<string, mixed>|null
   */
  private function resign(array $row, array $body): ?array {
    $kind = (string) $row['kind'];
    $permission = self::PERMISSION[$kind] ?? NULL;
    $account = $this->entityTypeManager->getStorage('user')->load((int) $row['uid']);
    if ($permission === NULL || !$account instanceof UserInterface || !$account->isActive()) {
      return NULL;
    }
    foreach ((array) json_decode((string) $row['pages'], TRUE) as $local) {
      [$nid, $lang] = array_pad(explode(':', (string) $local, 2), 2, '');
      $translation = $this->resolver->byNid((int) $nid, $lang);
      if ($translation === NULL || !PageResolver::mayMutate($translation, $account, $permission)) {
        return NULL;
      }
    }
    if ($kind === 'confirm-review') {
      // The confirm assertion covers all pages of the target (quick GET).
      try {
        $target = Remote::target($this->client->review((string) $row['target_id']));
      }
      catch (FoliwakeException) {
        return NULL;
      }
      if ($target === NULL) {
        return NULL;
      }
      $signed = array_map(static fn(array $p): array => ['uuid' => $p['uuid'], 'lang' => $p['lang']], $target['pages']);
      $body['actor'] = $this->client->actor('confirm', $account, self::withRelated($signed, is_array($body['related'] ?? NULL) ? $body['related'] : []));
    }
    else {
      $body['actor'] = $this->client->actor($kind, $account, is_array($body['pages'] ?? NULL) ? $body['pages'] : []);
    }
    $this->store->update((string) $row['idempotency_key'], ['request' => json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR)]);
    return $body;
  }

  /**
   * Stores the state of a command answer (POST 202/200 or GET /commands).
   *
   * @param array<string, mixed> $answer
   */
  public function recordAnswer(string $key, string $kind, array $answer): void {
    $fields = ['state' => self::id($answer['state'] ?? NULL) ?? 'accepted', 'message' => NULL];
    $id = self::id($answer['commandId'] ?? NULL);
    if ($id !== NULL) {
      $fields['command_id'] = $id;
    }
    $target = $answer['reviewTarget']['targetId'] ?? ($answer['reviewTarget'] ?? NULL);
    if (is_string($target) && self::id($target) !== NULL) {
      $fields['target_id'] = $target;
    }
    $error = $answer['error'] ?? NULL;
    if (is_array($error) && is_string($error['code'] ?? NULL)) {
      $fields['message'] = $error['code'] . ': ' . (is_string($error['message'] ?? NULL) ? $error['message'] : '');
    }
    // A re-publish of a version that is already live: a no-op success (§11), kept with its live release.
    if (($answer['outcome'] ?? NULL) === 'already-published') {
      $fields['message'] = self::ALREADY_PUBLISHED . ': ' . (self::id($answer['liveRelease'] ?? NULL) ?? '');
    }
    $this->store->update($key, $fields);
  }

  /**
   * Pages plus {pageId} items of related pages (assertion input).
   *
   * @param list<array{uuid: string, lang: string}> $pages
   * @param list<string> $related
   *
   * @return list<array<string, string>>
   */
  private static function withRelated(array $pages, array $related): array {
    foreach ($related as $id) {
      $pages[] = ['pageId' => (string) $id];
    }
    return $pages;
  }

  /**
   * [code, detail] of a stored "CODE: detail" message.
   *
   * @return array{0: string, 1: string}
   */
  public static function codeOf(string $message): array {
    [$code, $detail] = array_pad(explode(': ', $message, 2), 2, '');
    return [preg_match('/^[A-Z][A-Z0-9_]{1,63}$/', $code) === 1 ? $code : 'REJECTED', $detail];
  }

  /**
   * A safe opaque ID (or NULL).
   */
  private static function id(mixed $value): ?string {
    return is_string($value) && preg_match('/^[A-Za-z0-9_.:-]{1,64}$/', $value) ? $value : NULL;
  }

}
