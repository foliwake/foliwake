<?php

declare(strict_types=1);

namespace Drupal\foliwake\Form;

use Drupal\Core\Form\FormBase;
use Drupal\Core\Form\FormStateInterface;
use Drupal\Core\Url;
use Drupal\foliwake\CommandStore;
use Drupal\foliwake\Exception\FoliwakeApiException;
use Drupal\foliwake\Exception\FoliwakeException;
use Drupal\foliwake\Exception\FoliwakeTransportException;
use Drupal\foliwake\FoliwakeClient;
use Drupal\foliwake\FreshnessCalculator;
use Drupal\foliwake\Messages;
use Drupal\foliwake\PageResolver;
use Drupal\foliwake\Publisher;
use Drupal\foliwake\StatusBuilder;
use Drupal\node\NodeInterface;
use Symfony\Component\DependencyInjection\ContainerInterface;

/**
 * The node "Foliwake" tab: status, Update preview, Open preview, and a link
 * to the confirmation page (contract §10) for Publish.
 *
 * Trust boundary 1 (plan §4): Drupal session + Form API (CSRF form token) +
 * operation permission + node update access + translation, re-checked at
 * submission. The browser never calls Foliwake. Open preview is a plain
 * link (GET) to the review URL of the target; it never mutates.
 */
final class NodeTabForm extends FormBase {

  public function __construct(
    private readonly StatusBuilder $statusBuilder,
    private readonly Publisher $publisher,
    private readonly FoliwakeClient $client,
    private readonly FreshnessCalculator $freshness,
    private readonly Messages $messages,
    private readonly PageResolver $resolver,
    private readonly CommandStore $store,
  ) {}

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container): self {
    return new self(
      $container->get(StatusBuilder::class),
      $container->get(Publisher::class),
      $container->get(FoliwakeClient::class),
      $container->get(FreshnessCalculator::class),
      $container->get(Messages::class),
      $container->get(PageResolver::class),
      $container->get(CommandStore::class),
    );
  }

  /**
   * {@inheritdoc}
   */
  public function getFormId(): string {
    return 'foliwake_node_tab_form';
  }

  /**
   * {@inheritdoc}
   */
  public function buildForm(array $form, FormStateInterface $form_state, ?NodeInterface $node = NULL): array {
    if ($node === NULL) {
      return $form;
    }
    $form_state->set('foliwake_nid', (int) $node->id());
    $form_state->set('foliwake_langcode', $node->language()->getId());
    $status = $this->statusBuilder->build($node);
    $f = $status['freshness'];
    $account = $this->currentUser();
    $blocked = !$status['configured'] || !$f['eligible'] || $f['pending_draft'] || $status['active'];

    $form['#attached']['library'][] = 'foliwake/status';
    $form['#attached']['drupalSettings']['foliwake'] = [
      'statusUrl' => Url::fromRoute('foliwake.node_status', ['node' => $node->id()], ['query' => ['_format' => 'json'], 'language' => $node->language()])->toString(),
      'active' => $status['active'],
    ];
    $form['#cache']['max-age'] = 0;

    $form['intro'] = [
      '#type' => 'item',
      '#markup' => $this->t('Foliwake publishes this article (@lang) to the website. Update the preview, open and review it, then publish exactly the version you reviewed.', ['@lang' => $node->language()->getName()]),
    ];
    $form['status'] = [
      '#type' => 'details',
      '#title' => $this->t('Status'),
      '#open' => TRUE,
      'list' => [
        '#type' => 'container',
        '#attributes' => ['id' => 'foliwake-status', 'aria-live' => 'polite'],
        'content' => $this->statusBuilder->render($status),
      ],
    ];

    // A stored request Foliwake did not confirm: resent by cron, or now by
    // this POST (never by viewing this page).
    if ($status['retry'] !== []) {
      $form_state->set('foliwake_retry', array_values(array_unique($status['retry'])));
      $form['retry'] = [
        '#type' => 'details',
        '#title' => $this->t('Request not confirmed by Foliwake'),
        '#open' => TRUE,
        'help' => ['#markup' => '<p>' . $this->t('Foliwake has not confirmed that it received your last request. It is sent again automatically (cron) with the same key, so it never runs twice. You can also send it again now.') . '</p>'],
        'actions' => [
          '#type' => 'actions',
          'retry' => [
            '#type' => 'submit',
            '#value' => $this->t('Retry now'),
            '#name' => 'foliwake_retry',
            '#submit' => ['::submitRetry'],
          ],
        ],
      ];
    }

    // 1. Update preview.
    if ($account->hasPermission('update foliwake preview')) {
      $form['update'] = [
        '#type' => 'details',
        '#title' => $this->t('1. Update preview'),
        '#open' => TRUE,
        'help' => ['#markup' => '<p>' . $this->messages->saveFirst() . '</p>'],
        'actions' => [
          '#type' => 'actions',
          'update' => [
            '#type' => 'submit',
            '#value' => $this->t('Update preview'),
            '#name' => 'foliwake_update',
            '#submit' => ['::submitUpdate'],
            '#disabled' => $blocked,
          ],
        ],
      ];
    }

    // 2. Open preview: GET only, the exact review target, in a new tab.
    $form['open'] = [
      '#type' => 'details',
      '#title' => $this->t('2. Open preview'),
      '#open' => TRUE,
    ];
    if ($status['review_url'] !== NULL) {
      $form['open']['link'] = [
        '#type' => 'link',
        '#title' => $this->t('Open preview of version @id', ['@id' => $status['target_id']]),
        '#url' => Url::fromUri($status['review_url']),
        '#attributes' => ['target' => '_blank', 'rel' => 'noopener noreferrer', 'class' => ['button']],
      ];
      $form['open']['note'] = ['#markup' => '<p>' . $this->t('Opens in a new tab and shows exactly this version. Use the preview login you were given.') . '</p>'];
    }
    else {
      $form['open']['none'] = ['#markup' => '<p>' . $this->t('No preview to open yet. Update preview first.') . '</p>'];
    }

    // 3. Publish: through the confirmation page bound to this exact target.
    if ($account->hasPermission('publish foliwake website')) {
      $form['publish'] = [
        '#type' => 'details',
        '#title' => $this->t('3. Publish to website'),
        '#open' => TRUE,
      ];
      $stale = (bool) ($status['remote']['target']['stale'] ?? FALSE);
      if ($status['target_id'] !== NULL && !$blocked && !$status['newer_saved_changes'] && !$stale) {
        $form['publish']['link'] = [
          '#type' => 'link',
          '#title' => $this->t('Review and publish version @id', ['@id' => $status['target_id']]),
          '#url' => Url::fromRoute('foliwake.confirm_publish', ['targetId' => $status['target_id']], ['query' => ['pages' => $node->uuid() . ':' . $node->language()->getId()]]),
          '#attributes' => ['class' => ['button', 'button--primary']],
        ];
        $form['publish']['note'] = ['#markup' => '<p>' . $this->t('Opens the confirmation page, where you confirm that you reviewed this version and publish exactly it.') . '</p>'];
      }
      elseif ($stale) {
        $form['publish']['none'] = ['#markup' => '<p>' . $this->messages->error('PREVIEW_CHANGED') . '</p>'];
      }
      elseif ($status['newer_saved_changes']) {
        $form['publish']['none'] = ['#markup' => '<p>' . $this->messages->error('NEWER_SAVED_CHANGES') . '</p>'];
      }
      elseif ($status['target_id'] === NULL) {
        $form['publish']['none'] = ['#markup' => '<p>' . $this->messages->error('NO_REVIEW_TARGET') . '</p>'];
      }
      else {
        $form['publish']['none'] = ['#markup' => '<p>' . $this->t('Publishing is not available right now; see the status above.') . '</p>'];
      }
    }
    return $form;
  }

  /**
   * {@inheritdoc}
   */
  public function validateForm(array &$form, FormStateInterface $form_state): void {
    if (($form_state->getTriggeringElement()['#name'] ?? '') === 'foliwake_retry') {
      $ids = (array) $form_state->get('foliwake_retry');
      if ($ids === []) {
        $form_state->setErrorByName('', $this->t('Nothing to retry: Foliwake already confirmed this request.'));
        return;
      }
      foreach ($ids as $id) {
        $error = RetryCommandForm::denied($this->store, $this->resolver, (int) $id, $this->currentUser());
        if ($error !== NULL) {
          $form_state->setErrorByName('', $error);
          return;
        }
      }
      return;
    }
    if (($form_state->getTriggeringElement()['#name'] ?? '') !== 'foliwake_update') {
      $form_state->setErrorByName('', $this->t('Nothing was started: another Foliwake action for this article is still running, or Update preview is not available right now. See the status above.'));
      return;
    }
    $nid = $form_state->get('foliwake_nid');
    $langcode = $form_state->get('foliwake_langcode');
    $translation = is_int($nid) && is_string($langcode) ? $this->resolver->byNid($nid, $langcode) : NULL;
    // Re-checked at submission: permission, node update access, translation.
    if ($translation === NULL || !PageResolver::mayMutate($translation, $this->currentUser(), 'update foliwake preview')) {
      $form_state->setErrorByName('', $this->messages->error('ACCESS_DENIED'));
      return;
    }
    if (!$this->client->isConfigured()) {
      $form_state->setErrorByName('', $this->messages->error('NOT_CONFIGURED'));
      return;
    }
    $proof = $this->freshness->compute($translation->uuid(), $translation->language()->getId());
    if (!$proof['eligible']) {
      $form_state->setErrorByName('', $this->messages->error('NOT_ELIGIBLE'));
      return;
    }
    if ($proof['pending_draft']) {
      $form_state->setErrorByName('', $this->messages->error('PENDING_DRAFT'));
      return;
    }
    $form_state->set('foliwake_translation', $translation);
  }

  /**
   * {@inheritdoc}
   */
  public function submitForm(array &$form, FormStateInterface $form_state): void {
    // Each button has its own submit handler.
  }

  /**
   * Retry now: resends the unconfirmed request(s) with the same key.
   */
  public function submitRetry(array &$form, FormStateInterface $form_state): void {
    foreach ((array) $form_state->get('foliwake_retry') as $id) {
      $row = $this->store->byId((int) $id);
      if ($row !== NULL) {
        $this->publisher->retry($row, \Drupal::time()->getCurrentTime());
      }
    }
    $this->messenger()->addStatus($this->t('The request was sent again with the same key.'));
  }

  /**
   * Update preview.
   */
  public function submitUpdate(array &$form, FormStateInterface $form_state): void {
    $translation = $form_state->get('foliwake_translation');
    try {
      $result = $this->publisher->updatePreview([$translation], $this->currentUser(), CommandStore::seedOf($form_state->getUserInput(), (int) $this->currentUser()->id()));
      $this->reportDispatch($result['row']);
    }
    catch (FoliwakeException $e) {
      $this->report($e);
    }
  }

  /**
   * The outcome of a dispatch that did not throw.
   *
   * @param array<string, mixed>|null $row
   */
  private function reportDispatch(?array $row): void {
    if ($row !== NULL && $row['state'] === CommandStore::UNKNOWN) {
      $this->messenger()->addWarning($this->messages->error('FOLIWAKE_UNREACHABLE'));
      return;
    }
    $this->messenger()->addStatus($this->t('Update preview started (@id). This page shows the progress.', ['@id' => $row['command_id'] ?? '-']));
  }

  /**
   * Shows a failure with its recovery path.
   */
  private function report(FoliwakeException $e): void {
    if ($e instanceof FoliwakeTransportException) {
      $this->messenger()->addWarning($this->messages->error('FOLIWAKE_UNREACHABLE'));
      return;
    }
    $detail = $e instanceof FoliwakeApiException ? $e->getMessage() : '';
    $this->messenger()->addError($this->messages->error($e->errorCode(), $detail));
  }

}
