<?php

declare(strict_types=1);

namespace Drupal\foliwake\Controller;

use Drupal\foliwake\FreshnessCalculator;
use Drupal\foliwake\Settings;
use Psr\Log\LoggerInterface;
use Symfony\Component\DependencyInjection\ContainerInterface;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Drupal\Core\DependencyInjection\ContainerInjectionInterface;

/**
 * GET /foliwake/v1/freshness/{uuid}/{langcode} (contract §3).
 *
 * Server-to-server: authenticated only by the bearer token from
 * $settings['foliwake_freshness_token'] (compared with hash_equals), no
 * session, never cached (Cache-Control: no-store, a plain non-cacheable
 * response and the route's no_cache option).
 */
final class FreshnessController implements ContainerInjectionInterface {

  public function __construct(
    private readonly FreshnessCalculator $calculator,
    private readonly Settings $settings,
    private readonly LoggerInterface $logger,
  ) {}

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container): self {
    return new self(
      $container->get(FreshnessCalculator::class),
      $container->get(Settings::class),
      $container->get('logger.channel.foliwake'),
    );
  }

  /**
   * The freshness proof of one article translation.
   */
  public function get(Request $request, string $uuid, string $langcode): JsonResponse {
    $denied = $this->authenticate($request);
    if ($denied !== NULL) {
      return $denied;
    }
    if (!FreshnessCalculator::isValidInput($uuid, $langcode)) {
      return self::json(['error' => ['code' => 'BAD_REQUEST', 'message' => 'The node UUID (lower case) or the language code is malformed.']], 400);
    }
    try {
      return self::json($this->calculator->compute($uuid, $langcode), 200);
    }
    catch (\Throwable $e) {
      // Any other failure is "Cannot verify" for Foliwake (fails closed).
      $this->logger->error('Freshness computation failed for @uuid/@lang: @class', ['@uuid' => $uuid, '@lang' => $langcode, '@class' => $e::class]);
      return self::json(['error' => ['code' => 'INTERNAL', 'message' => 'The freshness proof could not be computed.']], 500);
    }
  }

  /**
   * GET /foliwake/v1/freshness/list/{langcode}: the article list proof.
   */
  public function list(Request $request, string $langcode): JsonResponse {
    $denied = $this->authenticate($request);
    if ($denied !== NULL) {
      return $denied;
    }
    if (preg_match('/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/', $langcode) !== 1) {
      return self::json(['error' => ['code' => 'BAD_REQUEST', 'message' => 'The language code is malformed.']], 400);
    }
    try {
      return self::json($this->calculator->computeList($langcode), 200);
    }
    catch (\Throwable $e) {
      $this->logger->error('List freshness computation failed for @lang: @class', ['@lang' => $langcode, '@class' => $e::class]);
      return self::json(['error' => ['code' => 'INTERNAL', 'message' => 'The freshness proof could not be computed.']], 500);
    }
  }

  /**
   * NULL when the bearer token is valid, else the error response.
   */
  private function authenticate(Request $request): ?JsonResponse {
    $expected = $this->settings->freshnessToken();
    if ($expected === NULL) {
      // Misconfiguration is not an authentication failure: Foliwake treats
      // it as "Cannot verify" and fails closed.
      return self::json(['error' => ['code' => 'NOT_CONFIGURED', 'message' => 'The freshness token is not configured in settings.php ($settings[\'foliwake_freshness_token\']).']], 503);
    }
    $header = (string) $request->headers->get('Authorization', '');
    $given = preg_match('/^Bearer ([\x21-\x7e]{1,512})$/', $header, $m) === 1 ? $m[1] : '';
    // hash_equals on equal-length digests: no early exit on the token length.
    if ($given === '' || !hash_equals(hash('sha256', $expected), hash('sha256', $given))) {
      $response = self::json(['error' => ['code' => 'UNAUTHORIZED', 'message' => 'A valid bearer token is required.']], 401);
      $response->headers->set('WWW-Authenticate', 'Bearer realm="foliwake-freshness"');
      return $response;
    }
    return NULL;
  }

  /**
   * A JSON response that no cache may store.
   *
   * @param array<string, mixed> $data
   */
  private static function json(array $data, int $status): JsonResponse {
    $response = new JsonResponse($data, $status);
    $response->setEncodingOptions(JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    $response->headers->set('Cache-Control', 'no-store');
    $response->headers->set('X-Content-Type-Options', 'nosniff');
    return $response;
  }

}
