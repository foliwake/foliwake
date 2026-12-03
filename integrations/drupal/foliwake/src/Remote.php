<?php

declare(strict_types=1);

namespace Drupal\foliwake;

/**
 * Tolerant normalizers of Foliwake answers (review targets, page states).
 *
 * Unknown or malformed fields become NULL; nothing from the answer is used
 * as markup or as a URL without validation by the caller.
 */
final class Remote {

  public const TARGET_ID = '/^rt_[0-9a-f]{32}$/';
  private const ID = '/^[A-Za-z0-9_.:-]{1,128}$/';

  /**
   * A review target (GET /reviews/{id}, or embedded in a state answer).
   *
   * @param mixed $t
   *
   * @return array{id: string, created: ?string, review_url: ?string, stale: bool, proof: ?array<string, mixed>, body_sha256: ?string, pages: list<array{uuid: string, lang: string, page_id: ?string, path: ?string, proof: ?array<string, mixed>}>, related: list<array{page_id: string, path: ?string, reason: string, native_id: ?string, body_sha256: ?string, proof: ?array<string, mixed>, selectable: bool, review_url: ?string}>}|null
   */
  public static function target(mixed $t): ?array {
    if (!is_array($t) || !is_string($t['targetId'] ?? NULL) || preg_match(self::TARGET_ID, $t['targetId']) !== 1) {
      return NULL;
    }
    $proofs = [];
    foreach ((array) ($t['freshness'] ?? []) as $f) {
      if (is_array($f) && is_string($f['uuid'] ?? NULL) && is_string($f['lang'] ?? NULL) && is_array($f['proof'] ?? NULL)) {
        $proofs[$f['uuid'] . ':' . $f['lang']] = $f['proof'];
      }
    }
    $pages = [];
    foreach ((array) ($t['pages'] ?? []) as $p) {
      if (!is_array($p) || !is_string($p['uuid'] ?? NULL) || !is_string($p['lang'] ?? NULL)) {
        continue;
      }
      $key = $p['uuid'] . ':' . $p['lang'];
      $pages[] = [
        'uuid' => $p['uuid'],
        'lang' => $p['lang'],
        'page_id' => self::id($p['pageId'] ?? NULL),
        'path' => self::path($p['path'] ?? NULL),
        'proof' => $proofs[$key] ?? (is_array($p['proof'] ?? NULL) ? $p['proof'] : NULL),
      ];
    }
    $relatedProofs = [];
    foreach ((array) ($t['relatedFreshness'] ?? []) as $f) {
      if (is_array($f) && is_string($f['pageId'] ?? NULL) && is_array($f['proof'] ?? NULL)) {
        $relatedProofs[$f['pageId']] = $f['proof'];
      }
    }
    $related = [];
    foreach ((array) ($t['related'] ?? []) as $r) {
      $id = is_array($r) ? self::id($r['pageId'] ?? NULL) : NULL;
      if ($id !== NULL) {
        $related[] = [
          'page_id' => $id,
          'path' => self::path($r['path'] ?? NULL),
          'reason' => is_string($r['reason'] ?? NULL) ? mb_substr($r['reason'], 0, 200) : '',
          'native_id' => is_string($r['nativeId'] ?? NULL) && preg_match('/^([0-9a-f-]{36}|list):[a-z0-9-]{2,24}$/', $r['nativeId']) ? $r['nativeId'] : NULL,
          'body_sha256' => is_string($r['bodySha256'] ?? NULL) ? $r['bodySha256'] : NULL,
          // The proof captured at Update; without one the page cannot be
          // selected (the engine answers 400 RELATED_NOT_VERIFIABLE).
          'proof' => is_array($r['proof'] ?? NULL) ? $r['proof'] : ($relatedProofs[$id] ?? NULL),
          // Engine: only `selectable: true` entries may be ticked (else 400
          // RELATED_NOT_VERIFIABLE). Older answers without the flag: a proof
          // is required.
          'selectable' => array_key_exists('selectable', $r) ? $r['selectable'] === TRUE : (is_array($r['proof'] ?? NULL) || isset($relatedProofs[$id])),
          'review_url' => is_string($r['reviewUrl'] ?? NULL) ? $r['reviewUrl'] : NULL,
        ];
      }
    }
    return [
      'id' => $t['targetId'],
      'created' => is_string($t['createdAt'] ?? NULL) ? $t['createdAt'] : NULL,
      'review_url' => is_string($t['reviewUrl'] ?? NULL) ? $t['reviewUrl'] : NULL,
      // Engine: "current" is FALSE when the shared preview moved on since
      // this target was made (confirm would answer PREVIEW_CHANGED).
      'stale' => ($t['stale'] ?? FALSE) === TRUE || ($t['current'] ?? NULL) === FALSE,
      // Page-state answers embed one page's proof and body hash directly.
      'proof' => is_array($t['proof'] ?? NULL) ? $t['proof'] : NULL,
      'body_sha256' => is_string($t['bodySha256'] ?? NULL) ? $t['bodySha256'] : NULL,
      'pages' => $pages,
      'related' => $related,
    ];
  }

  /**
   * POST /pages/states answer, keyed by "uuid:lang".
   *
   * Each page: page_id, path, nid, live (not-published|same|older|unknown
   * plus release), target (normalized, may be NULL), proof (the target's
   * proof for this page) and active command.
   *
   * @param array<string, mixed> $answer
   *
   * @return array<string, array<string, mixed>>
   */
  public static function pageStates(array $answer): array {
    $list = $answer['pages'] ?? $answer;
    $out = [];
    foreach (is_array($list) ? $list : [] as $s) {
      if (!is_array($s) || !is_string($s['uuid'] ?? NULL) || !is_string($s['lang'] ?? NULL)) {
        continue;
      }
      $key = $s['uuid'] . ':' . $s['lang'];
      $target = self::target($s['target'] ?? $s['reviewTarget'] ?? $s['latestTarget'] ?? NULL);
      $proof = is_array($s['proof'] ?? NULL) ? $s['proof'] : ($target['proof'] ?? NULL);
      if ($proof === NULL && $target !== NULL) {
        foreach ($target['pages'] as $p) {
          if ($p['uuid'] . ':' . $p['lang'] === $key) {
            $proof = $p['proof'];
          }
        }
      }
      $a = $s['activeCommand'] ?? NULL;
      $out[$key] = [
        'page_id' => self::id($s['pageId'] ?? NULL),
        'path' => self::path($s['path'] ?? NULL),
        'nid' => is_int($s['nid'] ?? NULL) ? $s['nid'] : NULL,
        'live' => self::live($s['live'] ?? $s['liveState'] ?? NULL, $target['body_sha256'] ?? (is_array($s['preview'] ?? NULL) && is_string($s['preview']['bodySha256'] ?? NULL) ? $s['preview']['bodySha256'] : NULL)),
        'target' => $target,
        'proof' => $proof,
        'active' => is_array($a) && is_string($a['commandId'] ?? NULL) ? [
          'id' => $a['commandId'],
          'kind' => is_string($a['kind'] ?? NULL) ? $a['kind'] : '',
          'state' => is_string($a['state'] ?? NULL) ? $a['state'] : '',
          'stage' => is_string($a['stage'] ?? NULL) ? $a['stage'] : '',
        ] : NULL,
      ];
    }
    return $out;
  }

  /**
   * The live state of a page.
   *
   * Engine shape: NULL (no live release at all) or {siteRelease, generation,
   * contains, path, bodySha256}; compared with the preview body hash of the
   * page (the review target's, else the current preview's). Also accepts an
   * object with "state" ("not-published" | "same" | "older") and "release",
   * or a bare release ID.
   *
   * @return array{state: string, release: ?string}
   */
  public static function live(mixed $v, ?string $previewSha = NULL): array {
    if ($v === NULL) {
      return ['state' => 'not-published', 'release' => NULL];
    }
    if (is_string($v)) {
      return ['state' => 'unknown', 'release' => self::id($v)];
    }
    if (!is_array($v)) {
      return ['state' => 'unknown', 'release' => NULL];
    }
    $release = self::id($v['siteRelease'] ?? $v['release'] ?? $v['releaseId'] ?? NULL);
    if (array_key_exists('contains', $v)) {
      if ($v['contains'] !== TRUE) {
        return ['state' => 'not-published', 'release' => $release];
      }
      $liveSha = is_string($v['bodySha256'] ?? NULL) ? $v['bodySha256'] : NULL;
      if ($liveSha === NULL || $previewSha === NULL) {
        return ['state' => 'unknown', 'release' => $release];
      }
      return ['state' => hash_equals($previewSha, $liveSha) ? 'same' : 'older', 'release' => $release];
    }
    $state = match ($v['state'] ?? NULL) {
      'not-published', 'none' => 'not-published',
      'same', 'same-as-preview', 'current' => 'same',
      'older', 'outdated' => 'older',
      default => $release === NULL ? 'not-published' : 'unknown',
    };
    return ['state' => $state, 'release' => $release];
  }

  /**
   * Whether a current local proof differs from the proof stored in a target.
   *
   * "Newer saved changes" (contract §10): any of digest, latest or default
   * revision, or eligibility differs.
   *
   * @param array<string, mixed> $current
   * @param array<string, mixed>|null $stored
   */
  public static function newerSavedChanges(array $current, ?array $stored): bool {
    if ($stored === NULL) {
      return FALSE;
    }
    foreach (['digest', 'latest_revision', 'default_revision', 'eligible'] as $k) {
      if (array_key_exists($k, $stored) && ($stored[$k] ?? NULL) !== ($current[$k] ?? NULL)) {
        return TRUE;
      }
    }
    return FALSE;
  }

  /**
   * A safe opaque ID or NULL.
   */
  public static function id(mixed $v): ?string {
    return is_string($v) && preg_match(self::ID, $v) === 1 ? $v : NULL;
  }

  /**
   * A website path ("/…", no scheme, no "//") or NULL.
   */
  public static function path(mixed $v): ?string {
    return is_string($v) && preg_match('~^/(?!/)[^\s?#]{0,300}$~', $v) === 1 ? $v : NULL;
  }

}
