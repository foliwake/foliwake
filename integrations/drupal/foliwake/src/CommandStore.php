<?php

declare(strict_types=1);

namespace Drupal\foliwake;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\Database\Connection;
use Drupal\Core\Database\IntegrityConstraintViolationException;
use Drupal\Core\PrivateKey;

/**
 * The local foliwake_command table.
 *
 * Write order (plan §8): a row with the idempotency key and the exact request
 * body is inserted BEFORE the request is dispatched. After a timeout or an
 * unknown outcome the same body is resent with the same key, so Foliwake
 * returns the same command instead of creating a second one.
 *
 * Local states: "pending-dispatch" (stored, not yet sent), "dispatch-unknown"
 * (sent, outcome unknown), "rejected" (Foliwake refused it; see message),
 * "abandoned" (could not be reconciled; the author must start again), or
 * the last Foliwake state of the command.
 */
final class CommandStore {

  public const TABLE = 'foliwake_command';

  public const PENDING = 'pending-dispatch';
  public const UNKNOWN = 'dispatch-unknown';
  public const REJECTED = 'rejected';
  public const ABANDONED = 'abandoned';

  /**
   * Foliwake states after which a command changes no more.
   */
  public const TERMINAL = ['preview-ready', 'succeeded', 'failed', 'precommit-rejected', 'cancelled', 'confirmed', self::REJECTED, self::ABANDONED];

  public function __construct(
    private readonly Connection $database,
    private readonly TimeInterface $time,
    private readonly PrivateKey $privateKey,
  ) {}

  /**
   * A new random idempotency key.
   */
  public static function newKey(): string {
    return 'dk_' . bin2hex(random_bytes(16));
  }

  /**
   * The seed of a form submission: the build ID of the rendered form that
   * was posted (Drupal gives the rebuilt form a NEW build ID, so the posted
   * one is read from the input) and the user.
   *
   * @param array<string, mixed> $input
   *   FormStateInterface::getUserInput().
   */
  public static function seedOf(array $input, int $uid): ?string {
    $build = $input['form_build_id'] ?? NULL;
    return is_string($build) && preg_match('/^form-[A-Za-z0-9_-]{20,128}$/', $build) === 1 ? $uid . '|' . $build : NULL;
  }

  /**
   * The idempotency key of one action of one form submission.
   *
   * Derived from the form build ID (one per rendered form) and the action,
   * keyed with the site's private key: a double submission of the same
   * rendered form yields the same key, hence the same local row and the
   * same Foliwake command; two tabs or two authors get different keys.
   * Without a seed the key is random.
   */
  public function keyFor(?string $seed, string $action): string {
    if ($seed === NULL || $seed === '') {
      return self::newKey();
    }
    return 'dk_' . substr(hash_hmac('sha256', 'foliwake-command|' . $action . '|' . $seed, $this->privateKey->get()), 0, 32);
  }

  /**
   * Stores a command before dispatch.
   *
   * Returns TRUE when the row was inserted, FALSE when a row with this key
   * already exists (it is then reused, never duplicated).
   *
   * @param list<array{nid: int, langcode: string}> $pages
   *   The Drupal pages of the command (at least one).
   * @param array<string, mixed> $request
   *   The exact JSON body that will be sent (must not contain secrets).
   */
  public function reserve(string $key, string $kind, array $pages, int $uid, array $request, ?string $targetId = NULL, ?string $parentKey = NULL): bool {
    $now = $this->time->getCurrentTime();
    $first = $pages[0] ?? ['nid' => 0, 'langcode' => ''];
    try {
      $this->insert($key, $kind, $pages, $first, $uid, $request, $targetId, $parentKey, $now);
      return TRUE;
    }
    catch (IntegrityConstraintViolationException) {
      // The same submission was already stored (double submit, or a
      // concurrent request of the same form): reuse that row.
      return FALSE;
    }
  }

  /**
   * Inserts a row.
   *
   * @param list<array{nid: int, langcode: string}> $pages
   * @param array{nid: int, langcode: string} $first
   * @param array<string, mixed> $request
   */
  private function insert(string $key, string $kind, array $pages, array $first, int $uid, array $request, ?string $targetId, ?string $parentKey, int $now): void {
    $this->database->insert(self::TABLE)->fields([
      'idempotency_key' => $key,
      'kind' => $kind,
      'nid' => $first['nid'],
      'langcode' => $first['langcode'],
      'pages' => json_encode(array_map(static fn(array $p): string => $p['nid'] . ':' . $p['langcode'], $pages), JSON_THROW_ON_ERROR),
      'uid' => $uid,
      'state' => self::PENDING,
      'target_id' => $targetId,
      'parent_key' => $parentKey,
      'request' => json_encode($request, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR),
      'created' => $now,
      'changed' => $now,
    ])->execute();
  }

  /**
   * The rows that depend on a row (publish rows of a confirmation).
   *
   * @return list<array<string, mixed>>
   */
  public function children(string $parentKey): array {
    return array_values($this->database->select(self::TABLE, 'c')->fields('c')
      ->condition('parent_key', $parentKey)->orderBy('id')->execute()->fetchAll(\PDO::FETCH_ASSOC));
  }

  /**
   * One row by its local ID.
   *
   * @return array<string, mixed>|null
   */
  public function byId(int $id): ?array {
    $row = $this->database->select(self::TABLE, 'c')->fields('c')->condition('id', $id)->execute()->fetchAssoc();
    return $row === FALSE ? NULL : $row;
  }

  /**
   * Updates a row by idempotency key.
   *
   * @param array<string, mixed> $fields
   */
  public function update(string $key, array $fields): void {
    $fields['changed'] = $this->time->getCurrentTime();
    if (isset($fields['message']) && is_string($fields['message'])) {
      $fields['message'] = mb_substr($fields['message'], 0, 500);
    }
    $this->database->update(self::TABLE)->fields($fields)->condition('idempotency_key', $key)->execute();
  }

  /**
   * Counts one more dispatch attempt.
   */
  public function countAttempt(string $key): void {
    $this->database->update(self::TABLE)
      ->expression('attempts', 'attempts + 1')
      ->fields(['changed' => $this->time->getCurrentTime()])
      ->condition('idempotency_key', $key)
      ->execute();
  }

  /**
   * One row by idempotency key.
   *
   * @return array<string, mixed>|null
   */
  public function get(string $key): ?array {
    $row = $this->database->select(self::TABLE, 'c')->fields('c')->condition('idempotency_key', $key)->execute()->fetchAssoc();
    return $row === FALSE ? NULL : $row;
  }

  /**
   * The newest row of a kind that includes a node translation.
   *
   * @return array<string, mixed>|null
   */
  public function latest(int $nid, string $langcode, string $kind): ?array {
    $needle = '%' . $this->database->escapeLike('"' . $nid . ':' . $langcode . '"') . '%';
    $row = $this->database->select(self::TABLE, 'c')->fields('c')
      ->condition('pages', $needle, 'LIKE')->condition('kind', $kind)
      ->orderBy('id', 'DESC')->range(0, 1)->execute()->fetchAssoc();
    return $row === FALSE ? NULL : $row;
  }

  /**
   * Rows whose outcome is not final yet (for cron reconciliation).
   *
   * @return list<array<string, mixed>>
   */
  public function unresolved(int $limit = 50): array {
    return array_values($this->database->select(self::TABLE, 'c')->fields('c')
      ->condition('state', self::TERMINAL, 'NOT IN')
      ->orderBy('id')->range(0, $limit)->execute()->fetchAll(\PDO::FETCH_ASSOC));
  }

  /**
   * The most recent rows (admin overview).
   *
   * @return list<array<string, mixed>>
   */
  public function recent(int $limit = 50): array {
    return array_values($this->database->select(self::TABLE, 'c')
      ->fields('c', ['id', 'idempotency_key', 'command_id', 'nid', 'langcode', 'kind', 'state', 'target_id', 'message', 'attempts', 'created', 'changed'])
      ->orderBy('id', 'DESC')->range(0, $limit)->execute()->fetchAll(\PDO::FETCH_ASSOC));
  }

}
