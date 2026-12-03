<?php

declare(strict_types=1);

namespace Drupal\foliwake\Exception;

/**
 * The module is not configured in settings.php; nothing was sent.
 */
final class FoliwakeNotConfiguredException extends FoliwakeException {

  /**
   * {@inheritdoc}
   */
  public function errorCode(): string {
    return 'NOT_CONFIGURED';
  }

}
