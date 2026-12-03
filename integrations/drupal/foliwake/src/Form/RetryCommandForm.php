<?php

declare(strict_types=1);

namespace Drupal\foliwake\Form;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\Form\FormBase;
use Drupal\Core\Form\FormStateInterface;
use Drupal\Core\Session\AccountInterface;
use Drupal\foliwake\CommandStore;
use Drupal\foliwake\PageResolver;
use Drupal\foliwake\Publisher;
use Symfony\Component\DependencyInjection\ContainerInterface;

/**
 * "Retry now": resends a stored request whose dispatch is unconfirmed.
 *
 * Status views (GET) never resend anything. A request that Foliwake did not
 * confirm (network failure, timeout, lost answer) is resent with the SAME
 * idempotency key by cron, or earlier by this button: a Form API POST
 * (CSRF form token) that re-checks the current user's operation permission
 * and update access to every page of the row before the resend. Foliwake
 * then answers with the same command (replayed) instead of a second one.
 *
 * Embedded in the publishing status page; one instance per local row ID.
 */
final class RetryCommandForm extends FormBase {

  public function __construct(
    private readonly CommandStore $store,
    private readonly Publisher $publisher,
    private readonly PageResolver $resolver,
    private readonly TimeInterface $time,
  ) {}

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container): self {
    return new self(
      $container->get(CommandStore::class),
      $container->get(Publisher::class),
      $container->get(PageResolver::class),
      $container->get('datetime.time'),
    );
  }

  /**
   * {@inheritdoc}
   */
  public function getFormId(): string {
    return 'foliwake_retry_command_form';
  }

  /**
   * {@inheritdoc}
   */
  public function buildForm(array $form, FormStateInterface $form_state, int $id = 0): array {
    $form['#cache']['max-age'] = 0;
    $form_state->set('foliwake_row_id', $id);
    $form['help'] = [
      '#markup' => '<p>' . $this->t('Foliwake has not confirmed that it received this request. It is sent again automatically (cron) with the same key, so it never runs twice. You can also send it again now.') . '</p>',
    ];
    $form['actions'] = [
      '#type' => 'actions',
      'retry' => [
        '#type' => 'submit',
        '#value' => $this->t('Retry now'),
        '#name' => 'foliwake_retry',
      ],
    ];
    return $form;
  }

  /**
   * {@inheritdoc}
   */
  public function validateForm(array &$form, FormStateInterface $form_state): void {
    $error = self::denied($this->store, $this->resolver, (int) $form_state->get('foliwake_row_id'), $this->currentUser());
    if ($error !== NULL) {
      $form_state->setErrorByName('', $error);
    }
  }

  /**
   * {@inheritdoc}
   */
  public function submitForm(array &$form, FormStateInterface $form_state): void {
    $row = $this->store->byId((int) $form_state->get('foliwake_row_id'));
    if ($row === NULL) {
      return;
    }
    $this->publisher->retry($row, $this->time->getCurrentTime());
    $this->messenger()->addStatus($this->t('The request was sent again with the same key.'));
  }

  /**
   * Why the current user may not retry a row (NULL: allowed).
   *
   * Shared with the node tab's "Retry now" button.
   */
  public static function denied(CommandStore $store, PageResolver $resolver, int $id, AccountInterface $account): ?string {
    $row = $store->byId($id);
    if ($row === NULL) {
      return (string) t('Unknown request.');
    }
    $rows = [$row];
    if (is_string($row['parent_key'] ?? NULL) && ($parent = $store->get($row['parent_key'])) !== NULL) {
      $rows[] = $parent;
    }
    if (array_filter($rows, [Publisher::class, 'awaitsDispatch']) === []) {
      return (string) t('Nothing to retry: Foliwake already confirmed this request.');
    }
    $permission = Publisher::permissionFor((string) $row['kind']);
    if ($permission === NULL || !$account->hasPermission($permission)) {
      return (string) t('You do not have permission to do this for this article.');
    }
    foreach ((array) json_decode((string) $row['pages'], TRUE) as $local) {
      [$nid, $lang] = array_pad(explode(':', (string) $local, 2), 2, '');
      $translation = $resolver->byNid((int) $nid, $lang);
      if ($translation === NULL || !PageResolver::mayMutate($translation, $account, $permission)) {
        return (string) t('You do not have permission to do this for this article.');
      }
    }
    return NULL;
  }

}
