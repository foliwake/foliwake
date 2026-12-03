<?php

declare(strict_types=1);

namespace Drupal\foliwake\Hook;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\Extension\Requirement\RequirementSeverity;
use Drupal\Core\Form\FormStateInterface;
use Drupal\Core\Hook\Attribute\Hook;
use Drupal\Core\StringTranslation\StringTranslationTrait;
use Drupal\foliwake\CommandStore;
use Drupal\foliwake\FoliwakeClient;
use Drupal\foliwake\Form\NodeEditSaveAndUpdate;
use Drupal\foliwake\Publisher;
use Drupal\foliwake\Settings;

/**
 * Hook implementations (OOP hooks; .install only holds the schema).
 */
final class FoliwakeHooks {

  use StringTranslationTrait;

  public function __construct(
    private readonly CommandStore $store,
    private readonly Publisher $publisher,
    private readonly FoliwakeClient $client,
    private readonly Settings $settings,
    private readonly TimeInterface $time,
  ) {}

  /**
   * Implements hook_cron(): reconcile unresolved local commands.
   *
   * Undispatched or unknown-outcome rows are resent with the SAME key and
   * body; dispatched rows are refreshed by GET /commands/{id}.
   */
  #[Hook('cron')]
  public function cron(): void {
    if (!$this->client->isConfigured()) {
      return;
    }
    $now = $this->time->getCurrentTime();
    foreach ($this->store->unresolved() as $row) {
      $this->publisher->reconcile($row, $now);
    }
  }

  /**
   * Implements hook_form_BASE_FORM_ID_alter() for node_form.
   *
   * @param array<string, mixed> $form
   */
  #[Hook('form_node_form_alter')]
  public function nodeFormAlter(array &$form, FormStateInterface $form_state): void {
    NodeEditSaveAndUpdate::alter($form, $form_state);
  }

  /**
   * Implements hook_runtime_requirements().
   *
   * @return array<string, array<string, mixed>>
   */
  #[Hook('runtime_requirements')]
  public function runtimeRequirements(): array {
    $ok = $this->settings->isClientConfigured() && $this->settings->freshnessToken() !== NULL;
    return [
      'foliwake' => [
        'title' => $this->t('Foliwake'),
        'value' => $ok ? $this->t('Configured') : $this->t('Not configured'),
        'description' => $ok
          ? $this->t('Origin, connection, service token and freshness token are set in settings.php.')
          : $this->t("Set \$settings['foliwake'] (origin, connection, service_token) and \$settings['foliwake_freshness_token'] in settings.php from environment variables. See the module README."),
        'severity' => $ok ? RequirementSeverity::OK : RequirementSeverity::Warning,
      ],
    ];
  }

}
