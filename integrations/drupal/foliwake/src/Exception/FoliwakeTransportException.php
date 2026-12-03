<?php

declare(strict_types=1);

namespace Drupal\foliwake\Exception;

/**
 * No usable answer (network failure, timeout, redirect, malformed body).
 *
 * For a mutation the outcome is UNKNOWN: the command may or may not have
 * been accepted. Reconcile by resending the same body with the same key.
 */
final class FoliwakeTransportException extends FoliwakeException {

  /**
   * {@inheritdoc}
   */
  public function errorCode(): string {
    return 'FOLIWAKE_UNREACHABLE';
  }

}
