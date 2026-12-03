<?php

declare(strict_types=1);

namespace Drupal\foliwake;

use Drupal\Core\Site\Settings as CoreSettings;

/**
 * The module's runtime settings, read from settings.php only.
 *
 * Nothing here is exportable configuration: the trusted origin, the
 * connection and both secrets come from $settings (which reads them from the
 * environment). Secret values are never returned to callers that render or
 * log; only presence is reported.
 *
 * @code
 * $settings['foliwake'] = [
 *   'origin' => 'https://foliwake.example.org',
 *   'connection' => 'demo',
 *   'service_token' => getenv('FOLIWAKE_SERVICE_TOKEN'),
 *   // Test/dev only: allow http:// and private-network origins.
 *   'allow_dev_origin' => FALSE,
 * ];
 * $settings['foliwake_freshness_token'] = getenv('FOLIWAKE_FRESHNESS_TOKEN');
 * @endcode
 */
final class Settings {

  /**
   * Minimum length of a secret (bytes of its text form).
   */
  public const MIN_SECRET_LENGTH = 32;

  /**
   * A connection ID as Foliwake accepts it.
   */
  private const CONNECTION = '/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/';

  /**
   * The freshness bearer token, or NULL when it is missing or too short.
   */
  public function freshnessToken(): ?string {
    $token = CoreSettings::get('foliwake_freshness_token');
    return is_string($token) && strlen($token) >= self::MIN_SECRET_LENGTH ? $token : NULL;
  }

  /**
   * The service token, or NULL when it is missing or too short.
   */
  public function serviceToken(): ?string {
    $token = $this->raw()['service_token'] ?? NULL;
    return is_string($token) && strlen($token) >= self::MIN_SECRET_LENGTH ? $token : NULL;
  }

  /**
   * The connection ID, or NULL when it is missing or malformed.
   */
  public function connection(): ?string {
    $value = $this->raw()['connection'] ?? NULL;
    return is_string($value) && preg_match(self::CONNECTION, $value) ? $value : NULL;
  }

  /**
   * Whether http:// and private-network origins are allowed (dev/test only).
   */
  public function allowDevOrigin(): bool {
    return ($this->raw()['allow_dev_origin'] ?? FALSE) === TRUE;
  }

  /**
   * The trusted Foliwake origin ("scheme://host[:port]") or NULL.
   *
   * Refused: other schemes, http without the dev flag, user info, a path,
   * query or fragment, and private-network or loopback IP literals and
   * "localhost" without the dev flag.
   */
  public function origin(): ?string {
    $value = $this->raw()['origin'] ?? NULL;
    if (!is_string($value) || $value === '' || strlen($value) > 300) {
      return NULL;
    }
    $parts = parse_url(rtrim($value, '/'));
    if ($parts === FALSE || !isset($parts['scheme'], $parts['host'])) {
      return NULL;
    }
    $scheme = strtolower($parts['scheme']);
    if (isset($parts['user']) || isset($parts['pass']) || isset($parts['query']) || isset($parts['fragment']) || (($parts['path'] ?? '') !== '')) {
      return NULL;
    }
    $dev = $this->allowDevOrigin();
    if ($scheme !== 'https' && !($scheme === 'http' && $dev)) {
      return NULL;
    }
    $host = strtolower($parts['host']);
    if (!$dev && self::isPrivateHost($host)) {
      return NULL;
    }
    return $scheme . '://' . $host . (isset($parts['port']) ? ':' . $parts['port'] : '');
  }

  /**
   * Whether everything needed to call Foliwake is configured.
   */
  public function isClientConfigured(): bool {
    return $this->origin() !== NULL && $this->connection() !== NULL && $this->serviceToken() !== NULL;
  }

  /**
   * A non-secret summary for the admin page: presence only.
   *
   * @return array<string, string|bool>
   */
  public function summary(): array {
    return [
      'origin' => $this->origin() ?? '',
      'connection' => $this->connection() ?? '',
      'service_token' => $this->serviceToken() !== NULL,
      'freshness_token' => $this->freshnessToken() !== NULL,
      'allow_dev_origin' => $this->allowDevOrigin(),
    ];
  }

  /**
   * Whether a host is localhost or a private/loopback/link-local IP literal.
   */
  public static function isPrivateHost(string $host): bool {
    $host = trim($host, '[]');
    if ($host === 'localhost' || str_ends_with($host, '.localhost')) {
      return TRUE;
    }
    if (filter_var($host, FILTER_VALIDATE_IP) === FALSE) {
      return FALSE;
    }
    return filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) === FALSE;
  }

  /**
   * The raw $settings['foliwake'] array.
   *
   * @return array<string, mixed>
   */
  private function raw(): array {
    $value = CoreSettings::get('foliwake', []);
    return is_array($value) ? $value : [];
  }

}
