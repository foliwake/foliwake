<?php

/**
 * @file
 * Regression check: a GET status view never resends a stored request.
 *
 * Run inside a test site with the module enabled (no PHPUnit needed):
 *   drush php:script modules/custom/foliwake/tests/scripts/get-is-read-only.php
 *
 * It inserts local rows whose dispatch is unconfirmed ("dispatch-unknown"),
 * renders every GET status path (node tab status JSON and the publishing
 * status page/JSON) and checks that no dispatch was attempted (the
 * `attempts` counter and the state are unchanged). Then it runs the explicit
 * "Retry now" path and checks that exactly that path dispatches. The rows
 * are removed afterwards. Exit code 0 = pass (a failure throws). Prints no
 * secret.
 */

declare(strict_types=1);

use Drupal\foliwake\CommandStore;
use Drupal\foliwake\Controller\CommandStatusController;
use Drupal\foliwake\Controller\StatusController;
use Drupal\foliwake\Publisher;

$failures = 0;
$check = static function (bool $ok, string $what) use (&$failures): void {
  echo ($ok ? 'PASS ' : 'FAIL ') . $what . "\n";
  if (!$ok) {
    $failures++;
  }
};

$account = \Drupal::entityTypeManager()->getStorage('user')->load(1);
\Drupal::service('account_switcher')->switchTo($account);
$store = \Drupal::service(CommandStore::class);
$db = \Drupal::database();
$nodes = \Drupal::entityTypeManager()->getStorage('node')->loadByProperties(['type' => 'article']);
$node = reset($nodes);
$nid = (int) $node->id();
$lang = $node->language()->getId();
$now = \Drupal::time()->getCurrentTime();
$tag = 'dk_readonlycheck' . bin2hex(random_bytes(4));
$page = ['uuid' => $node->uuid(), 'lang' => $lang];
$actor = ['uid' => 1, 'name' => 'admin', 'iat' => $now, 'assertion' => str_repeat('0', 64)];

// Update row (node tab) and a confirm + publish pair (publishing status page).
$store->reserve($tag . 'u', 'update-preview', [['nid' => $nid, 'langcode' => $lang]], 1, ['kind' => 'update-preview', 'idempotencyKey' => $tag . 'u', 'actor' => $actor, 'pages' => [$page]]);
$store->reserve($tag . 'c', 'confirm-review', [['nid' => $nid, 'langcode' => $lang]], 1, ['idempotencyKey' => $tag . 'c', 'actor' => $actor], 'rt_' . str_repeat('a', 32));
$store->reserve($tag . 'p', 'publish-reviewed', [['nid' => $nid, 'langcode' => $lang]], 1, ['kind' => 'publish-reviewed', 'idempotencyKey' => $tag . 'p', 'actor' => $actor, 'pages' => [$page], 'confirmCommand' => NULL], 'rt_' . str_repeat('a', 32), $tag . 'c');
foreach (['u', 'c', 'p'] as $s) {
  $store->update($tag . $s, ['state' => CommandStore::UNKNOWN, 'message' => 'FOLIWAKE_UNREACHABLE: test row']);
}
$snapshot = static fn(): array => array_map(static fn(string $s): array => array_intersect_key($store->get($tag . $s), ['state' => 1, 'attempts' => 1, 'command_id' => 1]), ['u' => 'u', 'c' => 'c', 'p' => 'p']);
$before = $snapshot();

try {
  // GET paths, several times (as the polling JavaScript does).
  $status = StatusController::create(\Drupal::getContainer());
  $commands = CommandStatusController::create(\Drupal::getContainer());
  $publishId = (int) $store->get($tag . 'p')['id'];
  for ($i = 0; $i < 3; $i++) {
    $json = json_decode((string) $status->status($node)->getContent(), TRUE);
    $commands->json($publishId);
    $commands->page($publishId);
  }
  $check($snapshot() === $before, 'GET status views (node status JSON, publishing status page and JSON) dispatched nothing (attempts and state unchanged)');
  $check(is_array($json) && $json['active'] === TRUE, 'the node status still reports the unconfirmed request as active');
  $page = $commands->page($publishId);
  $check(!empty($page['retry']), 'the publishing status page offers "Retry now" (a POST form) for the unconfirmed request');

  // The explicit retry (what the "Retry now" POST and cron run) does dispatch.
  \Drupal::service(Publisher::class)->retry($store->get($tag . 'p'), \Drupal::time()->getCurrentTime());
  $after = $snapshot();
  $check((int) $after['c']['attempts'] === (int) $before['c']['attempts'] + 1, 'Retry now resends the confirmation once (attempts +1)');
}
finally {
  $db->delete(CommandStore::TABLE)->condition('idempotency_key', $db->escapeLike($tag) . '%', 'LIKE')->execute();
  \Drupal::service('account_switcher')->switchBack();
}

if ($failures !== 0) {
  throw new \RuntimeException("FAILED: $failures check(s)");
}
echo "OK\n";
