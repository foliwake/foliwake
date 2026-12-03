<?php

declare(strict_types=1);

namespace Drupal\foliwake;

use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Session\AccountInterface;
use Drupal\node\NodeInterface;

/**
 * Loads article translations freshly and checks mutation access.
 */
final class PageResolver {

  public function __construct(
    private readonly EntityTypeManagerInterface $entityTypeManager,
  ) {}

  /**
   * The default revision translation of an article, freshly loaded.
   */
  public function byNid(int $nid, string $langcode): ?NodeInterface {
    $node = $this->entityTypeManager->getStorage('node')->loadUnchanged($nid);
    return $this->translation($node, $langcode);
  }

  /**
   * The default revision translation of an article by UUID.
   */
  public function byUuid(string $uuid, string $langcode): ?NodeInterface {
    if (!FreshnessCalculator::isValidInput($uuid, $langcode)) {
      return NULL;
    }
    $storage = $this->entityTypeManager->getStorage('node');
    $ids = $storage->getQuery()->accessCheck(FALSE)->condition('uuid', $uuid)->range(0, 1)->execute();
    if ($ids === []) {
      return NULL;
    }
    return $this->translation($storage->loadUnchanged((int) reset($ids)), $langcode);
  }

  /**
   * Whether an account may run a Foliwake operation for a translation.
   *
   * Checked at submission (and again by the caller before every dispatch):
   * the operation permission plus update access to the node translation.
   */
  public static function mayMutate(NodeInterface $translation, AccountInterface $account, string $permission): bool {
    return $account->hasPermission($permission) && $translation->access('update', $account);
  }

  /**
   * An article translation or NULL.
   */
  private function translation(mixed $node, string $langcode): ?NodeInterface {
    if (!$node instanceof NodeInterface || $node->bundle() !== FreshnessCalculator::BUNDLE || !$node->hasTranslation($langcode)) {
      return NULL;
    }
    return $node->getTranslation($langcode);
  }

}
