<?php

declare(strict_types=1);

namespace Drupal\foliwake\Controller;

use Drupal\Core\DependencyInjection\ContainerInjectionInterface;
use Drupal\Core\Render\RendererInterface;
use Drupal\foliwake\StatusBuilder;
use Drupal\node\NodeInterface;
use Symfony\Component\DependencyInjection\ContainerInterface;
use Symfony\Component\HttpFoundation\JsonResponse;

/**
 * GET /node/{node}/foliwake/status?_format=json — polled by the tab.
 *
 * Read-only towards Foliwake (GET requests only). Same access as the tab.
 */
final class StatusController implements ContainerInjectionInterface {

  public function __construct(
    private readonly StatusBuilder $statusBuilder,
    private readonly RendererInterface $renderer,
  ) {}

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container): self {
    return new self($container->get(StatusBuilder::class), $container->get('renderer'));
  }

  /**
   * The status as JSON plus the rendered list for the tab.
   */
  public function status(NodeInterface $node): JsonResponse {
    $status = $this->statusBuilder->build($node);
    $render = $this->statusBuilder->render($status);
    $f = $status['freshness'];
    $response = new JsonResponse([
      'active' => $status['active'],
      'eligible' => $f['eligible'],
      'pending_draft' => $f['pending_draft'],
      'default_revision' => $f['default_revision'],
      'latest_revision' => $f['latest_revision'],
      'target_id' => $status['target_id'],
      'review_url' => $status['review_url'],
      'update' => $status['update'],
      'publish' => $status['publish'],
      'remote' => $status['remote'],
      'remote_error' => $status['remote_error'],
      'html' => (string) $this->renderer->renderInIsolation($render),
    ]);
    $response->headers->set('Cache-Control', 'no-store');
    return $response;
  }

}
