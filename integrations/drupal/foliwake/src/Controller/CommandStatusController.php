<?php

declare(strict_types=1);

namespace Drupal\foliwake\Controller;

use Drupal\Core\Controller\ControllerBase;
use Drupal\Core\Url;
use Drupal\foliwake\CommandStore;
use Drupal\foliwake\Form\RetryCommandForm;
use Drupal\foliwake\Messages;
use Drupal\foliwake\Publisher;
use Symfony\Component\DependencyInjection\ContainerInterface;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;

/**
 * Status of one publish submission: its confirm-review and publish-reviewed
 * commands (/admin/content/website/command/{id}, polled as JSON).
 *
 * Each view refreshes the two local rows with one quick GET each
 * (GET /commands/{id}). A GET never resends anything: a request whose
 * dispatch is unconfirmed is resent with the same key by cron or by the
 * "Retry now" button (a Form API POST with its CSRF token). It never waits
 * for Foliwake's background work.
 */
final class CommandStatusController extends ControllerBase {

  public function __construct(
    private readonly CommandStore $store,
    private readonly Publisher $publisher,
    private readonly Messages $messages,
  ) {}

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container): self {
    return new self($container->get(CommandStore::class), $container->get(Publisher::class), $container->get(Messages::class));
  }

  /**
   * The HTML page.
   *
   * @return array<string, mixed>
   */
  public function page(int $id): array {
    [$render, $active, $retry] = $this->build($id);
    return [
      'status' => [
        '#type' => 'container',
        '#attributes' => ['id' => 'foliwake-status', 'aria-live' => 'polite'],
        'content' => $render,
      ],
      // A POST (Form API, CSRF token): the only way besides cron to resend.
      'retry' => $retry ? $this->formBuilder()->getForm(RetryCommandForm::class, $id) : [],
      'back' => [
        '#type' => 'link',
        '#title' => $this->t('Back to website publication'),
        '#url' => Url::fromRoute('foliwake.website'),
      ],
      '#attached' => [
        'library' => ['foliwake/status'],
        'drupalSettings' => ['foliwake' => ['statusUrl' => Url::fromRoute('foliwake.command_status_json', ['id' => $id])->toString(), 'active' => $active]],
      ],
      '#cache' => ['max-age' => 0],
    ];
  }

  /**
   * The JSON poll.
   */
  public function json(int $id): JsonResponse {
    [$render, $active, $retry] = $this->build($id);
    $response = new JsonResponse(['active' => $active, 'retry' => $retry, 'html' => (string) \Drupal::service('renderer')->renderInIsolation($render)]);
    $response->headers->set('Cache-Control', 'no-store');
    return $response;
  }

  /**
   * The rendered status and whether it is still running.
   *
   * @return array{0: array<string, mixed>, 1: bool, 2: bool}
   *   The render array, whether a command is still running, and whether a
   *   request awaits its (re)dispatch ("Retry now").
   */
  private function build(int $id): array {
    $publish = $this->store->byId($id);
    if ($publish === NULL || $publish['kind'] !== 'publish-reviewed') {
      throw new NotFoundHttpException();
    }
    $confirm = is_string($publish['parent_key']) ? $this->store->get($publish['parent_key']) : NULL;
    // GET: read-only refresh only (GET /commands/{id}). A request whose
    // dispatch is unconfirmed is resent by cron or the "Retry now" POST.
    foreach (array_filter([$confirm, $publish]) as $row) {
      if (!in_array($row['state'], CommandStore::TERMINAL, TRUE)) {
        $this->publisher->refresh($this->store->get((string) $row['idempotency_key']));
      }
    }
    $confirm = $confirm !== NULL ? $this->store->get((string) $confirm['idempotency_key']) : NULL;
    $publish = $this->store->get((string) $publish['idempotency_key']);
    $body = json_decode((string) $publish['request'], TRUE);
    $related = array_values(array_filter(array_map(static fn($p): ?string => is_array($p) && is_string($p['pageId'] ?? NULL) ? $p['pageId'] : NULL, (array) ($body['pages'] ?? []))));
    $items = [['#plain_text' => (string) $this->t('Version @t; pages: @p; related pages: @r', [
      '@t' => $publish['target_id'] ?? '-',
      '@p' => implode(', ', (array) json_decode((string) $publish['pages'], TRUE)),
      '@r' => $related === [] ? $this->t('none') : implode(', ', $related),
    ])]];
    $active = FALSE;
    $retry = FALSE;
    foreach (['confirm-review' => $confirm, 'publish-reviewed' => $publish] as $kind => $row) {
      if ($row === NULL) {
        continue;
      }
      $line = (string) $this->messages->state($kind, (string) $row['state'], '', $row['message'] !== NULL ? (string) $row['message'] : NULL);
      if ($row['message'] !== NULL && in_array($row['state'], [CommandStore::REJECTED, CommandStore::ABANDONED, CommandStore::UNKNOWN, 'failed', 'precommit-rejected'], TRUE)) {
        [$code, $detail] = Publisher::codeOf((string) $row['message']);
        $line .= ' — ' . $code . ': ' . $this->messages->error($code, $detail);
      }
      $items[] = ['#plain_text' => $line];
      if (!in_array($row['state'], CommandStore::TERMINAL, TRUE)) {
        $active = TRUE;
      }
      if (Publisher::awaitsDispatch($row)) {
        $retry = TRUE;
      }
    }
    return [['#theme' => 'item_list', '#items' => $items], $active, $retry];
  }

}
