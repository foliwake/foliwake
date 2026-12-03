<?php

declare(strict_types=1);

namespace Drupal\foliwake\Exception;

/**
 * Foliwake answered with an error: the request was received and refused.
 */
final class FoliwakeApiException extends FoliwakeException {

  public function __construct(
    private readonly string $apiCode,
    string $message,
    private readonly int $httpStatus,
  ) {
    parent::__construct($message);
  }

  /**
   * {@inheritdoc}
   */
  public function errorCode(): string {
    return $this->apiCode;
  }

  /**
   * The HTTP status Foliwake answered with.
   */
  public function httpStatus(): int {
    return $this->httpStatus;
  }

}
