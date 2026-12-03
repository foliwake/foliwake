<?php

declare(strict_types=1);

namespace Drupal\foliwake\Access;

use Drupal\Core\Access\AccessResult;
use Drupal\Core\Access\AccessResultInterface;
use Drupal\Core\Session\AccountInterface;
use Drupal\foliwake\FreshnessCalculator;
use Drupal\node\NodeInterface;

/**
 * Access to the Foliwake tab: articles only, and the node must be viewable.
 *
 * The route also requires "view foliwake preview". Mutations re-check their
 * own permission and update access at submission (NodeTabForm).
 */
final class NodeTabAccess {

  /**
   * Route access callback.
   */
  public static function access(NodeInterface $node, AccountInterface $account): AccessResultInterface {
    return AccessResult::allowedIf($node->bundle() === FreshnessCalculator::BUNDLE)
      ->addCacheableDependency($node)
      ->andIf($node->access('view', $account, TRUE));
  }

}
