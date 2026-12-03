<?php

declare(strict_types=1);

namespace Drupal\foliwake;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Component\Utility\Html;
use Drupal\Component\Uuid\Uuid;
use Drupal\Core\Config\ConfigFactoryInterface;
use Drupal\Core\Entity\EntityRepositoryInterface;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Language\LanguageManagerInterface;
use Drupal\file\FileInterface;
use Drupal\media\MediaInterface;
use Drupal\node\NodeInterface;
use Drupal\path_alias\AliasRepositoryInterface;
use Symfony\Component\HttpFoundation\RequestStack;

/**
 * Computes the freshness proof of one article translation (contract §3).
 *
 * The digest is computed ON READ (plan §6.1 option (a)): from the current
 * entity values and the current file bytes, hashed now. It covers every
 * input the Foliwake Drupal connector (plugins/drupal/lib/session.js)
 * consumes for an article page:
 *
 * - node: uuid, nid, langcode, title, status, field_body value + format,
 *   path alias (the `path` field of the translation, as JSON:API reports it)
 *   and the Drupal language prefix it is served under;
 * - lead image (field_media_image) and every embedded <drupal-media> /
 *   <img data-entity-type="file">: media uuid, bundle, status, alt, and the
 *   file uuid, uri, MIME type, recorded size and the SHA-256 of the bytes;
 * - every linked node in the body (data-entity-uuid links and internal
 *   href links, resolved like the connector does): uuid, language, bundle,
 *   publication in that language and its current alias.
 *
 * Canonical form: JSON with recursively sorted object keys, UTF-8,
 * unescaped slashes; lists keep a deterministic order (sorted here).
 */
final class FreshnessCalculator {

  public const PROTOCOL = 'foliwake-freshness/1';

  /**
   * Bumped whenever the digest input changes shape.
   */
  public const DIGEST_VERSION = 'foliwake-freshness-digest/1';

  /**
   * The only bundle the first version supports (fixed requirement).
   */
  public const BUNDLE = 'article';

  /**
   * Body and image fields the connector reads.
   */
  public const BODY_FIELD = 'field_body';
  public const IMAGE_FIELD = 'field_media_image';

  private const LANGCODE = '/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/';

  public function __construct(
    private readonly EntityTypeManagerInterface $entityTypeManager,
    private readonly EntityRepositoryInterface $entityRepository,
    private readonly AliasRepositoryInterface $aliasRepository,
    private readonly LanguageManagerInterface $languageManager,
    private readonly ConfigFactoryInterface $configFactory,
    private readonly TimeInterface $time,
    private readonly RequestStack $requestStack,
  ) {}

  /**
   * Whether the path arguments are well formed.
   */
  public static function isValidInput(string $uuid, string $langcode): bool {
    return Uuid::isValid($uuid) && strtolower($uuid) === $uuid && preg_match(self::LANGCODE, $langcode) === 1;
  }

  /**
   * The freshness response body for a node UUID and language.
   *
   * @return array<string, mixed>
   *
   * @throws \InvalidArgumentException
   *   On malformed input.
   */
  public function compute(string $uuid, string $langcode): array {
    if (!self::isValidInput($uuid, $langcode)) {
      throw new \InvalidArgumentException('malformed uuid or langcode');
    }
    $observed = gmdate('Y-m-d\TH:i:s\Z', $this->time->getCurrentTime());
    $result = [
      'protocol' => self::PROTOCOL,
      'uuid' => $uuid,
      'langcode' => $langcode,
      'nid' => NULL,
      'eligible' => FALSE,
      'default_revision' => NULL,
      'latest_revision' => NULL,
      'pending_draft' => FALSE,
      'digest' => NULL,
      'inputs' => NULL,
      'observed_at' => $observed,
    ];
    $node = $this->loadNode($uuid);
    if ($node === NULL) {
      return $result;
    }
    $storage = $this->entityTypeManager->getStorage('node');
    $default = (int) $node->getRevisionId();
    // Newest revision ID in any state (shared across translations, P-1).
    $latest = (int) ($storage->getLatestRevisionId($node->id()) ?? $default);
    $result['nid'] = (int) $node->id();
    $result['default_revision'] = $default;
    $result['latest_revision'] = $latest;
    $result['pending_draft'] = $latest > $default;
    if (!$this->isEligible($node, $langcode)) {
      return $result;
    }
    $result['eligible'] = TRUE;
    // One read of every input (and one hash of every file) per request: the
    // digest and the structured inputs come from the same values.
    $translation = $node->getTranslation($langcode);
    $input = $this->digestInput($translation);
    $result['digest'] = 'sha256:' . hash('sha256', self::canonicalJson($input));
    $result['inputs'] = self::inputsOf($input, $default, (int) $translation->getChangedTime());
    return $result;
  }

  /**
   * The structured inputs of a digest input (slice-1 proof spec §1).
   *
   * - node: nid, vid (the default revision), langcode, status, alias (the
   *   Drupal alias without the language prefix, NULL when none: the
   *   connector then uses /node/<nid>);
   * - links: every resolved linked node, {uuid, nid, alias} in the language the
   *   link resolves in, sorted by uuid then alias;
   * - media: the lead image (role "lead") and every embedded media item or
   *   file (role "embedded"), with the alt the page uses, the file URI, MIME
   *   type and the SHA-256 of the current bytes (NULL when unreadable or
   *   missing: the engine then fails closed).
   *
   * Version 2 (`v: 2`, additive; the digest is unchanged) adds the raw
   * values the connector's read is bound to (Drupal can save without a new
   * revision, so the vid alone does not pin them): node `changed` (Unix
   * seconds of the translation), `title_sha256` and `body_sha256` (SHA-256
   * hex of the raw UTF-8 strings, not canonical JSON, so PHP and JS escaping
   * cannot differ; body NULL when the field is empty), `body_format`, and per
   * media `file_uuid` and `alt_raw` (the media item's own stored alt; NULL
   * for a file embed, whose alt is part of the body).
   *
   * @param array<string, mixed> $input
   *
   * @return array<string, mixed>
   */
  public static function inputsOf(array $input, int $vid, int $changed): array {
    $n = $input['node'];
    $media = [];
    $file = static fn(?array $f): array => [
      'file_uri' => $f['uri'] ?? NULL,
      'mime' => $f['mime'] ?? NULL,
      'sha256' => $f['sha256'] ?? NULL,
      'file_uuid' => $f['file_uuid'] ?? NULL,
    ];
    $lead = $input['lead_image'];
    if (is_array($lead)) {
      $media[] = ['uuid' => $lead['media_uuid'] ?? NULL, 'role' => 'lead', 'alt' => $lead['alt'] ?? NULL, 'alt_raw' => $lead['alt'] ?? NULL] + $file(is_array($lead['file'] ?? NULL) ? $lead['file'] : NULL);
    }
    foreach ($input['embeds'] as $e) {
      if ($e['kind'] === 'media') {
        $media[] = ['uuid' => $e['uuid'], 'role' => 'embedded', 'alt' => $e['alt_override'] ?? ($e['alt'] ?? NULL), 'alt_raw' => $e['alt'] ?? NULL] + $file(is_array($e['file'] ?? NULL) ? $e['file'] : NULL);
      }
      else {
        $media[] = ['uuid' => $e['uuid'], 'role' => 'embedded', 'alt' => $e['alt'] ?? NULL, 'alt_raw' => NULL] + $file(is_array($e['file'] ?? NULL) ? $e['file'] : NULL);
      }
    }
    $links = [];
    foreach ($input['links'] as $l) {
      if (is_array($l['target'] ?? NULL)) {
        $links[$l['target']['uuid'] . '|' . ($l['target']['alias'] ?? '')] = ['uuid' => $l['target']['uuid'], 'nid' => $l['target']['nid'], 'alias' => $l['target']['alias']];
      }
    }
    ksort($links, SORT_STRING);
    $body = $n['body'];
    return [
      'v' => 2,
      'node' => [
        'nid' => $n['nid'],
        'vid' => $vid,
        'langcode' => $n['langcode'],
        'status' => $n['status'],
        'alias' => $n['alias'],
        'changed' => $changed,
        'title_sha256' => hash('sha256', (string) $n['title']),
        'body_sha256' => is_string($body['value'] ?? NULL) ? hash('sha256', $body['value']) : NULL,
        'body_format' => is_string($body['value'] ?? NULL) ? ($body['format'] ?? NULL) : NULL,
      ],
      'links' => array_values($links),
      'media' => $media,
    ];
  }

  /**
   * The freshness proof of the generated article list of a language.
   *
   * Members are the published article translations in that language, in
   * the connector's list order (created descending, then nid descending),
   * with every field the list page displays: title, path alias, the lead
   * image (bytes and alt) and the summary (derived from the body; hashed
   * here as the canonical body value + format, a superset of the summary).
   *
   * @return array<string, mixed>
   *
   * @throws \InvalidArgumentException
   *   On a malformed language code.
   */
  public function computeList(string $langcode): array {
    if (preg_match(self::LANGCODE, $langcode) !== 1) {
      throw new \InvalidArgumentException('malformed langcode');
    }
    $storage = $this->entityTypeManager->getStorage('node');
    $members = [];
    if ($this->languageManager->getLanguage($langcode) !== NULL) {
      $ids = $storage->getQuery()->accessCheck(FALSE)
        ->condition('type', self::BUNDLE)
        ->condition('langcode', $langcode)
        ->condition('status', 1)
        ->execute();
      foreach ($storage->loadMultiple($ids) as $node) {
        if (!$node instanceof NodeInterface || !$node->hasTranslation($langcode)) {
          continue;
        }
        $t = $node->getTranslation($langcode);
        if (!$t->isPublished()) {
          continue;
        }
        $in = $this->digestInput($t);
        $lead = is_array($in['lead_image']) ? $in['lead_image'] : NULL;
        $member = [
          'uuid' => $t->uuid(),
          'nid' => (int) $t->id(),
          'vid' => (int) $t->getRevisionId(),
          'created' => (int) $t->getCreatedTime(),
          'alias' => $in['node']['alias'],
          'title' => $in['node']['title'],
          'summary_sha256' => hash('sha256', self::canonicalJson($in['node']['body'])),
          'lead_media_sha256' => is_array($lead['file'] ?? NULL) ? ($lead['file']['sha256'] ?? NULL) : NULL,
          'lead_media_alt' => $lead['alt'] ?? NULL,
        ];
        // v2 (additive, outside the list digest): the raw values the connector's list read is bound to.
        $bodyValue = $in['node']['body']['value'] ?? NULL;
        $raw = [
          'changed' => (int) $t->getChangedTime(),
          'title_sha256' => hash('sha256', (string) $in['node']['title']),
          'body_sha256' => is_string($bodyValue) ? hash('sha256', $bodyValue) : NULL,
          'body_format' => is_string($bodyValue) ? ($in['node']['body']['format'] ?? NULL) : NULL,
          'lead_file_uuid' => is_array($lead['file'] ?? NULL) ? ($lead['file']['file_uuid'] ?? NULL) : NULL,
          'lead_alt_raw' => $lead['alt'] ?? NULL,
        ];
        $members[] = ['member' => $member, 'raw' => $raw];
      }
    }
    usort($members, static fn(array $a, array $b): int => [$b['member']['created'], $b['member']['nid']] <=> [$a['member']['created'], $a['member']['nid']]);
    // The digest keeps its definition (over the v1 member fields).
    $digestInput = ['v' => self::DIGEST_VERSION, 'kind' => 'list', 'langcode' => $langcode, 'language_prefix' => $this->languagePrefix($langcode), 'members' => array_map(static fn(array $m): array => $m['member'], $members)];
    return [
      'protocol' => self::PROTOCOL,
      'kind' => 'list',
      'v' => 2,
      'langcode' => $langcode,
      'members' => array_map(static fn(array $m): array => $m['member'] + $m['raw'], $members),
      'digest' => 'sha256:' . hash('sha256', self::canonicalJson($digestInput)),
      'observed_at' => gmdate('Y-m-d\TH:i:s\Z', $this->time->getCurrentTime()),
    ];
  }

  /**
   * Eligibility: an article whose default revision is published in langcode.
   */
  public function isEligible(NodeInterface $node, string $langcode): bool {
    return $node->bundle() === self::BUNDLE
      && $node->isDefaultRevision()
      && $this->languageManager->getLanguage($langcode) !== NULL
      && $node->hasTranslation($langcode)
      && $node->getTranslation($langcode)->isPublished();
  }

  /**
   * The canonical digest input of an eligible translation.
   *
   * Public for diagnostics and tests; contains no secrets.
   *
   * @return array<string, mixed>
   */
  public function digestInput(NodeInterface $translation): array {
    $langcode = $translation->language()->getId();
    $body = $translation->hasField(self::BODY_FIELD) && !$translation->get(self::BODY_FIELD)->isEmpty()
      ? $translation->get(self::BODY_FIELD)->first()
      : NULL;
    $bodyValue = $body?->get('value')->getValue();
    $bodyFormat = $body?->get('format')->getValue();
    $alias = $translation->hasField('path') ? ($translation->get('path')->alias ?? NULL) : NULL;

    $lead = NULL;
    if ($translation->hasField(self::IMAGE_FIELD) && !$translation->get(self::IMAGE_FIELD)->isEmpty()) {
      $item = $translation->get(self::IMAGE_FIELD)->first();
      $media = $item?->get('entity')->getValue();
      $lead = $media instanceof MediaInterface
        ? $this->mediaInput($media, $langcode, NULL)
        : ['missing' => TRUE, 'target_id' => (string) ($item?->get('target_id')->getValue() ?? '')];
    }

    $embeds = [];
    $links = [];
    if (is_string($bodyValue) && $bodyValue !== '') {
      [$embeds, $links] = $this->bodyDependencies($bodyValue, $langcode);
    }

    return [
      'v' => self::DIGEST_VERSION,
      'node' => [
        'uuid' => $translation->uuid(),
        'nid' => (int) $translation->id(),
        'langcode' => $langcode,
        'title' => (string) $translation->getTitle(),
        'status' => $translation->isPublished(),
        'body' => [
          'value' => is_string($bodyValue) ? $bodyValue : NULL,
          'format' => is_string($bodyFormat) ? $bodyFormat : NULL,
        ],
        'alias' => is_string($alias) && $alias !== '' ? $alias : NULL,
        'language_prefix' => $this->languagePrefix($langcode),
      ],
      'lead_image' => $lead,
      'embeds' => $embeds,
      'links' => $links,
    ];
  }

  /**
   * Canonical JSON: object keys sorted recursively, UTF-8, no escaping.
   */
  public static function canonicalJson(mixed $value): string {
    return json_encode(self::sortKeys($value), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION | JSON_THROW_ON_ERROR);
  }

  /**
   * Recursively sorts associative array keys; lists keep their order.
   */
  private static function sortKeys(mixed $value): mixed {
    if (!is_array($value)) {
      return $value;
    }
    $out = array_map(self::sortKeys(...), $value);
    if (!array_is_list($out)) {
      ksort($out, SORT_STRING);
    }
    return $out;
  }

  /**
   * Embedded media/files and linked nodes of a body, as digest input.
   *
   * @return array{0: list<array<string, mixed>>, 1: list<array<string, mixed>>}
   */
  private function bodyDependencies(string $html, string $langcode): array {
    $dom = Html::load($html);
    $embeds = [];
    foreach ($dom->getElementsByTagName('drupal-media') as $el) {
      if ($el->getAttribute('data-entity-type') !== 'media') {
        continue;
      }
      $uuid = $el->getAttribute('data-entity-uuid');
      $alt = $el->hasAttribute('alt') ? $el->getAttribute('alt') : NULL;
      $media = Uuid::isValid($uuid) ? $this->loadByUuid('media', $uuid) : NULL;
      $embeds['media:' . $uuid] = ['kind' => 'media', 'uuid' => $uuid] + ($media instanceof MediaInterface
        ? $this->mediaInput($media, $langcode, $alt)
        : ['missing' => TRUE]);
    }
    foreach ($dom->getElementsByTagName('img') as $el) {
      if ($el->getAttribute('data-entity-type') !== 'file') {
        continue;
      }
      $uuid = $el->getAttribute('data-entity-uuid');
      $file = Uuid::isValid($uuid) ? $this->loadByUuid('file', $uuid) : NULL;
      $embeds['file:' . $uuid] = ['kind' => 'file', 'uuid' => $uuid, 'alt' => $el->hasAttribute('alt') ? $el->getAttribute('alt') : NULL]
        + ['file' => $file instanceof FileInterface ? $this->fileInput($file) : NULL];
    }
    ksort($embeds, SORT_STRING);

    $links = [];
    $requestHost = $this->requestStack->getCurrentRequest()?->getHttpHost();
    foreach ($dom->getElementsByTagName('a') as $el) {
      $href = trim($el->getAttribute('href'));
      if ($el->getAttribute('data-entity-type') === 'node' && Uuid::isValid($el->getAttribute('data-entity-uuid'))) {
        $uuid = $el->getAttribute('data-entity-uuid');
        // The connector resolves entity links in the article's own language.
        $links['uuid:' . $uuid] = ['by' => 'uuid', 'ref' => $uuid] + $this->linkTarget($this->loadNode($uuid), $langcode);
        continue;
      }
      $internal = $this->internalPath($href, $requestHost);
      if ($internal === NULL) {
        continue;
      }
      [$targetLang, $rest] = $this->splitPrefix($internal);
      $links['path:' . $internal] = ['by' => 'path', 'ref' => $internal] + $this->linkTarget($this->resolvePath($rest, $targetLang), $targetLang);
    }
    ksort($links, SORT_STRING);
    return [array_values($embeds), array_values($links)];
  }

  /**
   * The Drupal path of an internal href (no fragment, no trailing slash).
   *
   * Root-relative hrefs and absolute http(s) hrefs on the requesting host
   * (the address Foliwake reads Drupal through) are internal; links with a
   * query string are refused by the connector and need no dependency.
   */
  private function internalPath(string $href, ?string $requestHost): ?string {
    if ($href === '' || str_starts_with($href, '#') || str_starts_with($href, '//')) {
      return NULL;
    }
    if (preg_match('/^[A-Za-z][A-Za-z0-9+.-]*:/', $href)) {
      $parts = parse_url($href);
      $scheme = strtolower((string) ($parts['scheme'] ?? ''));
      if (($scheme !== 'http' && $scheme !== 'https') || $requestHost === NULL) {
        return NULL;
      }
      $host = strtolower((string) ($parts['host'] ?? '')) . (isset($parts['port']) ? ':' . $parts['port'] : '');
      if ($host !== strtolower($requestHost) || isset($parts['query'])) {
        return NULL;
      }
      $path = (string) ($parts['path'] ?? '/');
    }
    elseif (str_starts_with($href, '/')) {
      $path = explode('#', $href, 2)[0];
      if (str_contains($path, '?')) {
        return NULL;
      }
    }
    else {
      return NULL;
    }
    $decoded = rawurldecode($path);
    return rtrim($decoded, '/') === '' ? '/' : rtrim($decoded, '/');
  }

  /**
   * Splits a language prefix off a Drupal path.
   *
   * @return array{0: string, 1: string}
   *   The target langcode and the path without the prefix.
   */
  private function splitPrefix(string $path): array {
    $first = explode('/', ltrim($path, '/'), 2)[0];
    $prefixes = $this->configFactory->get('language.negotiation')->get('url.prefixes') ?? [];
    foreach (is_array($prefixes) ? $prefixes : [] as $code => $prefix) {
      if ($prefix !== '' && $prefix === $first) {
        $rest = substr($path, strlen($first) + 1);
        return [(string) $code, $rest === '' || $rest === FALSE ? '/' : $rest];
      }
    }
    return [$this->languageManager->getDefaultLanguage()->getId(), $path];
  }

  /**
   * The node an internal path (without prefix) points to, if any.
   */
  private function resolvePath(string $path, string $langcode): ?NodeInterface {
    if (preg_match('#^/node/(\d{1,10})$#', $path, $m)) {
      $node = $this->entityTypeManager->getStorage('node')->load($m[1]);
      return $node instanceof NodeInterface ? $node : NULL;
    }
    if ($path === '/') {
      return NULL;
    }
    $alias = $this->aliasRepository->lookupByAlias($path, $langcode);
    if ($alias !== NULL && preg_match('#^/node/(\d{1,10})$#', $alias['path'], $m)) {
      $node = $this->entityTypeManager->getStorage('node')->load($m[1]);
      return $node instanceof NodeInterface ? $node : NULL;
    }
    return NULL;
  }

  /**
   * Digest input of a link target in a language.
   *
   * @return array<string, mixed>
   */
  private function linkTarget(?NodeInterface $node, string $langcode): array {
    if ($node === NULL) {
      return ['target' => NULL];
    }
    $has = $node->hasTranslation($langcode);
    $translation = $has ? $node->getTranslation($langcode) : NULL;
    $alias = $translation?->get('path')->alias;
    return [
      'target' => [
        'uuid' => $node->uuid(),
        'nid' => (int) $node->id(),
        'bundle' => $node->bundle(),
        'langcode' => $langcode,
        'translated' => $has,
        'status' => $translation?->isPublished() ?? FALSE,
        'alias' => is_string($alias) && $alias !== '' ? $alias : NULL,
      ],
    ];
  }

  /**
   * Digest input of a media item in a language (as JSON:API reads it).
   *
   * @return array<string, mixed>
   */
  private function mediaInput(MediaInterface $media, string $langcode, ?string $altOverride): array {
    $media = $this->entityRepository->getTranslationFromContext($media, $langcode);
    assert($media instanceof MediaInterface);
    $out = [
      'media_uuid' => $media->uuid(),
      'bundle' => $media->bundle(),
      'langcode' => $media->language()->getId(),
      'status' => $media->isPublished(),
      'alt' => NULL,
      'alt_override' => $altOverride,
      'file' => NULL,
    ];
    if ($media->hasField(self::IMAGE_FIELD) && !$media->get(self::IMAGE_FIELD)->isEmpty()) {
      $item = $media->get(self::IMAGE_FIELD)->first();
      $alt = $item?->get('alt')->getValue();
      $out['alt'] = is_string($alt) ? $alt : NULL;
      $file = $item?->get('entity')->getValue();
      $out['file'] = $file instanceof FileInterface ? $this->fileInput($file) : ['missing' => TRUE];
    }
    return $out;
  }

  /**
   * Digest input of a file: identity, metadata and the bytes hashed NOW.
   *
   * @return array<string, mixed>
   */
  private function fileInput(FileInterface $file): array {
    $uri = (string) $file->getFileUri();
    $sha = NULL;
    // Hash on read: the stored bytes as they are at this moment.
    if ($uri !== '' && is_file($uri) && is_readable($uri)) {
      $hash = hash_file('sha256', $uri);
      $sha = $hash === FALSE ? NULL : $hash;
    }
    return [
      'file_uuid' => $file->uuid(),
      'uri' => $uri,
      'mime' => strtolower((string) $file->getMimeType()),
      'size' => (int) $file->getSize(),
      'permanent' => $file->isPermanent(),
      'sha256' => $sha,
    ];
  }

  /**
   * The URL prefix Drupal serves a language under ('' when none).
   */
  private function languagePrefix(string $langcode): string {
    $prefixes = $this->configFactory->get('language.negotiation')->get('url.prefixes') ?? [];
    $prefix = is_array($prefixes) ? ($prefixes[$langcode] ?? '') : '';
    return is_string($prefix) ? $prefix : '';
  }

  /**
   * Loads the default revision of a node by UUID.
   */
  private function loadNode(string $uuid): ?NodeInterface {
    $node = $this->loadByUuid('node', $uuid);
    return $node instanceof NodeInterface ? $node : NULL;
  }

  /**
   * Loads the default revision of an entity by UUID, bypassing access.
   */
  private function loadByUuid(string $type, string $uuid): ?object {
    $found = $this->entityTypeManager->getStorage($type)->loadByProperties(['uuid' => $uuid]);
    return $found === [] ? NULL : reset($found);
  }

}
