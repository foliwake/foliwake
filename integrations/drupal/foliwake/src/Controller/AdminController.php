<?php

declare(strict_types=1);

namespace Drupal\foliwake\Controller;

use Drupal\Core\Controller\ControllerBase;
use Drupal\foliwake\CommandStore;
use Drupal\foliwake\Exception\FoliwakeException;
use Drupal\foliwake\FoliwakeClient;
use Drupal\foliwake\Settings;
use Symfony\Component\DependencyInjection\ContainerInterface;

/**
 * Read-only configuration check and the local command log.
 *
 * Shows presence of secrets only, never their values. The pairing check is
 * a GET /capabilities; nothing is published.
 */
final class AdminController extends ControllerBase {

  public function __construct(
    private readonly Settings $settings,
    private readonly FoliwakeClient $client,
    private readonly CommandStore $store,
  ) {}

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container): self {
    return new self($container->get(Settings::class), $container->get(FoliwakeClient::class), $container->get(CommandStore::class));
  }

  /**
   * The overview page.
   *
   * @return array<string, mixed>
   */
  public function overview(): array {
    $s = $this->settings->summary();
    $yes = $this->t('set');
    $no = $this->t('missing');
    $rows = [
      [$this->t('Origin'), $s['origin'] !== '' ? $s['origin'] : $this->t('missing or refused (https required unless allow_dev_origin)')],
      [$this->t('Connection'), $s['connection'] !== '' ? $s['connection'] : $no],
      [$this->t('Service token'), $s['service_token'] ? $yes : $no],
      [$this->t('Freshness token'), $s['freshness_token'] ? $yes : $no],
      [$this->t('Development origin allowed'), $s['allow_dev_origin'] ? $this->t('yes (test only)') : $this->t('no')],
    ];
    $check = $this->t('Not checked: configuration incomplete.');
    if ($this->client->isConfigured()) {
      try {
        $caps = $this->client->capabilities();
        $protocol = is_string($caps['protocol'] ?? NULL) ? $caps['protocol'] : '?';
        $check = $protocol === FoliwakeClient::PROTOCOL
          ? $this->t('Paired: @p.', ['@p' => $protocol])
          : $this->t('Unexpected protocol @p.', ['@p' => $protocol]);
      }
      catch (FoliwakeException $e) {
        $check = $this->t('Failed (@code): @m', ['@code' => $e->errorCode(), '@m' => $e->getMessage()]);
      }
    }
    $log = array_map(static fn(array $r): array => [
      $r['id'], $r['kind'], $r['nid'] . ' ' . $r['langcode'], $r['state'], (string) $r['command_id'], (string) $r['target_id'], (string) $r['message'], date('c', (int) $r['changed']),
    ], $this->store->recent());
    return [
      'settings' => ['#type' => 'table', '#caption' => $this->t('Settings (settings.php)'), '#rows' => $rows],
      'check' => ['#type' => 'item', '#title' => $this->t('Pairing check (GET /capabilities)'), '#markup' => $check],
      'log' => [
        '#type' => 'table',
        '#caption' => $this->t('Local command record'),
        '#header' => [$this->t('ID'), $this->t('Kind'), $this->t('Node'), $this->t('State'), $this->t('Foliwake ID'), $this->t('Review version'), $this->t('Message'), $this->t('Changed')],
        '#rows' => $log,
        '#empty' => $this->t('No commands yet.'),
      ],
      '#cache' => ['max-age' => 0],
    ];
  }

}
