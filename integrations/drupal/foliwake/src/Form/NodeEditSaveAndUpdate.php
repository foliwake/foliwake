<?php

declare(strict_types=1);

namespace Drupal\foliwake\Form;

use Drupal\Core\Entity\EntityFormInterface;
use Drupal\Core\Form\FormStateInterface;
use Drupal\foliwake\CommandStore;
use Drupal\foliwake\Exception\FoliwakeApiException;
use Drupal\foliwake\Exception\FoliwakeException;
use Drupal\foliwake\FoliwakeClient;
use Drupal\foliwake\FreshnessCalculator;
use Drupal\foliwake\Messages;
use Drupal\foliwake\PageResolver;
use Drupal\foliwake\Publisher;
use Drupal\node\NodeInterface;

/**
 * "Save and update preview" on the article edit form (contract §10.1).
 *
 * The button runs the form's normal save handlers first, then this handler
 * dispatches update-preview for the saved node and its language, so Update
 * always uses saved content. A save that leaves a pending draft (content
 * moderation) does not dispatch; the author gets the recovery text.
 */
final class NodeEditSaveAndUpdate {

  /**
   * Adds the action to an article edit form.
   *
   * @param array<string, mixed> $form
   */
  public static function alter(array &$form, FormStateInterface $form_state): void {
    $object = $form_state->getFormObject();
    if (!$object instanceof EntityFormInterface) {
      return;
    }
    $node = $object->getEntity();
    if (!$node instanceof NodeInterface || $node->bundle() !== FreshnessCalculator::BUNDLE || $node->isNew() || !isset($form['actions']['submit']['#submit'])) {
      return;
    }
    $account = \Drupal::currentUser();
    if (!$account->hasPermission('update foliwake preview') || !\Drupal::service(FoliwakeClient::class)->isConfigured()) {
      return;
    }
    $form['actions']['foliwake_save_update'] = [
      '#type' => 'submit',
      '#value' => t('Save and update preview'),
      '#submit' => array_merge($form['actions']['submit']['#submit'], [[self::class, 'submit']]),
      '#weight' => ($form['actions']['submit']['#weight'] ?? 5) + 1,
      '#access' => $form['actions']['submit']['#access'] ?? TRUE,
    ];
  }

  /**
   * Submit handler, after the node was saved.
   *
   * @param array<string, mixed> $form
   */
  public static function submit(array &$form, FormStateInterface $form_state): void {
    /** @var \Drupal\foliwake\Messages $messages */
    $messages = \Drupal::service(Messages::class);
    $messenger = \Drupal::messenger();
    $object = $form_state->getFormObject();
    $edited = $object instanceof EntityFormInterface ? $object->getEntity() : NULL;
    if (!$edited instanceof NodeInterface || $edited->id() === NULL) {
      return;
    }
    $lang = $edited->language()->getId();
    $translation = \Drupal::service(PageResolver::class)->byNid((int) $edited->id(), $lang);
    $account = \Drupal::currentUser();
    // Re-checked after the save: permission and update access.
    if ($translation === NULL || !PageResolver::mayMutate($translation, $account, 'update foliwake preview')) {
      $messenger->addError($messages->error('ACCESS_DENIED'));
      return;
    }
    $proof = \Drupal::service(FreshnessCalculator::class)->compute($translation->uuid(), $lang);
    if ($proof['pending_draft']) {
      $messenger->addWarning(t('Saved, but the preview was not updated.') . ' ' . $messages->error('PENDING_DRAFT'));
      return;
    }
    if (!$proof['eligible']) {
      $messenger->addWarning(t('Saved, but the preview was not updated.') . ' ' . $messages->error('NOT_ELIGIBLE'));
      return;
    }
    try {
      $result = \Drupal::service(Publisher::class)->updatePreview([$translation], $account, CommandStore::seedOf($form_state->getUserInput(), (int) $account->id()));
      if (($result['row']['state'] ?? NULL) === CommandStore::UNKNOWN) {
        $messenger->addWarning(t('Saved.') . ' ' . $messages->error('FOLIWAKE_UNREACHABLE'));
        return;
      }
      $messenger->addStatus(t('Saved. Update preview started (@id); follow it on the Foliwake tab.', ['@id' => $result['row']['command_id'] ?? '-']));
    }
    catch (FoliwakeException $e) {
      $messenger->addError($messages->error($e->errorCode(), $e instanceof FoliwakeApiException ? $e->getMessage() : ''));
    }
  }

}
