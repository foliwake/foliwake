<?php

declare(strict_types=1);

namespace Drupal\foliwake\Exception;

/**
 * Base class of Foliwake client failures. Messages never contain secrets.
 */
abstract class FoliwakeException extends \RuntimeException {

  /**
   * A stable error code (Foliwake's, or a local one).
   */
  abstract public function errorCode(): string;

}
