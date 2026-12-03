<?php

declare(strict_types=1);

namespace Drupal\foliwake;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\Http\ClientFactory;
use Drupal\Core\Session\AccountInterface;
use Drupal\foliwake\Exception\FoliwakeApiException;
use Drupal\foliwake\Exception\FoliwakeNotConfiguredException;
use Drupal\foliwake\Exception\FoliwakeTransportException;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Psr\Log\LoggerInterface;

/**
 * Client of the Foliwake integration API (contract §4).
 *
 * - Base: <trusted origin>/integration/v1/connections/<connection>, both
 *   from settings.php only; the browser never chooses a URL.
 * - Authentication: Authorization: Bearer <service token>.
 * - Redirects are refused (allow_redirects = FALSE; a 3xx is an error).
 * - Bounded: connect 2 s, total 5 s per call.
 * - The actor assertion is HMAC-SHA256, keyed with the service token, over
 *   "connectionId|kind|uid|sorted pages|iat" (see ::actor()).
 * - Errors never contain the token.
 */
final class FoliwakeClient {

  public const PROTOCOL = 'foliwake-integration/1';

  /**
   * Every call is a short request/response: Foliwake only stores a command
   * (202) or reads state; nothing waits for its background work.
   */
  private const TIMEOUT = 5.0;
  private const CONNECT_TIMEOUT = 2.0;

  private ?ClientInterface $http = NULL;

  public function __construct(
    private readonly ClientFactory $clientFactory,
    private readonly Settings $settings,
    private readonly TimeInterface $time,
    private readonly LoggerInterface $logger,
  ) {}

  /**
   * Whether the client can be used.
   */
  public function isConfigured(): bool {
    return $this->settings->isClientConfigured();
  }

  /**
   * The canonical page list of an assertion.
   *
   * Each page is "uuid:lang" for an article page or "page:<pageId>" for an
   * explicitly selected related page; the entries are sorted (byte order)
   * and joined by ",".
   *
   * @param list<array{uuid?: string, lang?: string, pageId?: string}> $pages
   */
  public static function canonicalPages(array $pages): string {
    $list = array_map(static fn(array $p): string => isset($p['pageId']) ? 'page:' . $p['pageId'] : $p['uuid'] . ':' . $p['lang'], $pages);
    sort($list, SORT_STRING);
    return implode(',', $list);
  }

  /**
   * The signed actor of a request.
   *
   * assertion = lowercase hex HMAC-SHA256(key = service token,
   *   message = "<connectionId>|<kind>|<uid>|<canonicalPages>|<iat>")
   * with iat in integer Unix seconds (PROVISIONAL D13: max age 60 s).
   *
   * @param string $kind
   *   "update-preview", "publish-reviewed" or "confirm" (for
   *   POST /reviews/{targetId}/confirm; pages = ALL pages of the target).
   * @param list<array{uuid: string, lang: string}> $pages
   *
   * @return array{uid: int, name: string, iat: int, assertion: string}
   */
  public function actor(string $kind, AccountInterface $account, array $pages): array {
    $token = $this->settings->serviceToken();
    $connection = $this->settings->connection();
    if ($token === NULL || $connection === NULL) {
      throw new FoliwakeNotConfiguredException('Foliwake is not configured in settings.php.');
    }
    $iat = $this->time->getCurrentTime();
    $uid = (int) $account->id();
    $message = implode('|', [$connection, $kind, (string) $uid, self::canonicalPages($pages), (string) $iat]);
    return [
      'uid' => $uid,
      'name' => mb_substr((string) $account->getAccountName(), 0, 60),
      'iat' => $iat,
      'assertion' => hash_hmac('sha256', $message, $token),
    ];
  }

  /**
   * GET /capabilities.
   *
   * @return array<string, mixed>
   */
  public function capabilities(): array {
    return $this->request('GET', '/capabilities', NULL, FALSE);
  }

  /**
   * GET /pages/{uuid}/{lang}/state (no side effects).
   *
   * @return array<string, mixed>
   */
  public function pageState(string $uuid, string $lang): array {
    return $this->request('GET', '/pages/' . rawurlencode($uuid) . '/' . rawurlencode($lang) . '/state', NULL, FALSE);
  }

  /**
   * POST /pages/states (read-only; no side effects).
   *
   * @param list<array{uuid: string, lang: string}> $pages
   *
   * @return array<string, mixed>
   */
  public function pageStates(array $pages): array {
    return $this->request('POST', '/pages/states', ['pages' => $pages], FALSE);
  }

  /**
   * GET /reviews/{targetId}: the target, its pages, related pages, proofs.
   *
   * @return array<string, mixed>
   */
  public function review(string $targetId): array {
    return $this->request('GET', '/reviews/' . rawurlencode($targetId), NULL, FALSE);
  }

  /**
   * GET /commands/{id}.
   *
   * @return array<string, mixed>
   */
  public function command(string $commandId): array {
    return $this->request('GET', '/commands/' . rawurlencode($commandId), NULL, FALSE);
  }

  /**
   * POST /commands with an exact, previously stored body.
   *
   * @param array<string, mixed> $body
   *
   * @return array<string, mixed>
   *   At least commandId and state.
   */
  public function postCommand(array $body): array {
    return $this->request('POST', '/commands', $body, TRUE);
  }

  /**
   * POST /reviews/{targetId}/confirm with an exact, previously stored body.
   *
   * @param array<string, mixed> $body
   *
   * @return array<string, mixed>
   *   The review record: recordId, targetId, actor, confirmedAt, expiresAt.
   */
  public function confirmReview(string $targetId, array $body): array {
    return $this->request('POST', '/reviews/' . rawurlencode($targetId) . '/confirm', $body, TRUE);
  }

  /**
   * The base URL of this connection's API.
   */
  public function baseUrl(): string {
    $origin = $this->settings->origin();
    $connection = $this->settings->connection();
    if ($origin === NULL || $connection === NULL) {
      throw new FoliwakeNotConfiguredException('Foliwake is not configured in settings.php.');
    }
    return $origin . '/integration/v1/connections/' . rawurlencode($connection);
  }

  /**
   * Sends one request and decodes the JSON answer.
   *
   * @param array<string, mixed>|null $body
   * @param bool $mutation
   *   For a mutation, a missing or 5xx answer is an UNKNOWN outcome
   *   (FoliwakeTransportException); the caller reconciles with the same key.
   *
   * @return array<string, mixed>
   */
  private function request(string $method, string $path, ?array $body, bool $mutation): array {
    $token = $this->settings->serviceToken();
    if ($token === NULL || !$this->settings->isClientConfigured()) {
      throw new FoliwakeNotConfiguredException('Foliwake is not configured in settings.php.');
    }
    $url = $this->baseUrl() . $path;
    $options = [
      'headers' => [
        'Authorization' => 'Bearer ' . $token,
        'Accept' => 'application/json',
        'User-Agent' => 'foliwake-drupal/1',
      ],
    ];
    if ($body !== NULL) {
      $options['body'] = json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
      $options['headers']['Content-Type'] = 'application/json';
    }
    try {
      $response = $this->http()->request($method, $url, $options);
    }
    catch (GuzzleException $e) {
      $this->logger->warning('Foliwake @method @path: no answer (@class).', ['@method' => $method, '@path' => $path, '@class' => $e::class]);
      throw new FoliwakeTransportException('Foliwake did not answer (network failure or timeout).', 0, NULL);
    }
    $status = $response->getStatusCode();
    $raw = (string) $response->getBody();
    if ($status >= 300 && $status < 400) {
      throw new FoliwakeTransportException('Foliwake answered with a redirect, which is refused.');
    }
    $data = json_decode($raw, TRUE);
    if ($status >= 200 && $status < 300) {
      if (!is_array($data) || array_is_list($data) && $data !== []) {
        throw new FoliwakeTransportException('Foliwake answered with a malformed body.');
      }
      return $data;
    }
    if ($mutation && $status >= 500) {
      throw new FoliwakeTransportException(sprintf('Foliwake answered %d; the outcome is unknown and will be reconciled.', $status));
    }
    $code = is_array($data) && is_array($data['error'] ?? NULL) && is_string($data['error']['code'] ?? NULL) ? $data['error']['code'] : 'HTTP_' . $status;
    $message = is_array($data) && is_array($data['error'] ?? NULL) && is_string($data['error']['message'] ?? NULL) ? $data['error']['message'] : sprintf('Foliwake answered %d.', $status);
    throw new FoliwakeApiException(self::clean($code, 64), $this->redact(self::clean($message, 400)), $status);
  }

  /**
   * The Guzzle client: no redirects, bounded timeouts, no HTTP exceptions.
   */
  private function http(): ClientInterface {
    return $this->http ??= $this->clientFactory->fromOptions([
      'allow_redirects' => FALSE,
      'http_errors' => FALSE,
      'timeout' => self::TIMEOUT,
      'connect_timeout' => self::CONNECT_TIMEOUT,
      'verify' => TRUE,
    ]);
  }

  /**
   * Removes control characters and caps the length.
   */
  private static function clean(string $value, int $max): string {
    return mb_substr(trim((string) preg_replace('/[\x00-\x1f\x7f]+/', ' ', $value)), 0, $max);
  }

  /**
   * Never let a configured secret through, even if echoed by the server.
   */
  private function redact(string $value): string {
    foreach ([$this->settings->serviceToken(), $this->settings->freshnessToken()] as $secret) {
      if ($secret !== NULL && $secret !== '') {
        $value = str_replace($secret, '[redacted]', $value);
      }
    }
    return $value;
  }

}
