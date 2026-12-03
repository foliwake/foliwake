<?php

declare(strict_types=1);

namespace Drupal\foliwake\Form;

use Drupal\Core\Form\FormBase;
use Drupal\Core\Form\FormStateInterface;
use Drupal\Core\Url;
use Drupal\foliwake\Exception\FoliwakeApiException;
use Drupal\foliwake\Exception\FoliwakeException;
use Drupal\foliwake\CommandStore;
use Drupal\foliwake\FoliwakeClient;
use Drupal\foliwake\FreshnessCalculator;
use Drupal\foliwake\Messages;
use Drupal\foliwake\PageResolver;
use Drupal\foliwake\Publisher;
use Drupal\foliwake\Remote;
use Drupal\foliwake\StatusBuilder;
use Symfony\Component\DependencyInjection\ContainerInterface;

/**
 * /admin/content/website/publish/{targetId}: confirm and publish (§10).
 *
 * Bound to exactly one review target (the route parameter). GET only shows
 * it: the target's pages with their freshness, related pages separately and
 * unticked, and blocks the form when a preselected page has newer saved
 * changes, a pending draft or is no longer eligible. POST (Form API, CSRF
 * token) re-checks permission, node update access and freshness for every
 * ticked page, then calls confirm and publish-reviewed with exactly the
 * ticked pages. The query parameter "pages" (comma-separated "uuid:lang")
 * only preselects; it never adds pages outside the target.
 */
final class ConfirmPublishForm extends FormBase {

  public function __construct(
    private readonly FoliwakeClient $client,
    private readonly FreshnessCalculator $freshness,
    private readonly PageResolver $resolver,
    private readonly Publisher $publisher,
    private readonly StatusBuilder $statusBuilder,
    private readonly Messages $messages,
    private readonly CommandStore $store,
  ) {}

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container): self {
    return new self(
      $container->get(FoliwakeClient::class),
      $container->get(FreshnessCalculator::class),
      $container->get(PageResolver::class),
      $container->get(Publisher::class),
      $container->get(StatusBuilder::class),
      $container->get(Messages::class),
      $container->get(CommandStore::class),
    );
  }

  /**
   * {@inheritdoc}
   */
  public function getFormId(): string {
    return 'foliwake_confirm_publish_form';
  }

  /**
   * Title callback.
   */
  public function title(string $targetId): string {
    return (string) $this->t('Publish version @id to the website', ['@id' => $targetId]);
  }

  /**
   * {@inheritdoc}
   */
  public function buildForm(array $form, FormStateInterface $form_state, string $targetId = ''): array {
    $form['#cache']['max-age'] = 0;
    if (preg_match(Remote::TARGET_ID, $targetId) !== 1) {
      $form['error'] = ['#markup' => $this->messages->error('NO_REVIEW_TARGET')];
      return $form;
    }
    if (!$this->client->isConfigured()) {
      $form['error'] = ['#markup' => $this->messages->error('NOT_CONFIGURED')];
      return $form;
    }
    try {
      $target = Remote::target($this->client->review($targetId));
    }
    catch (FoliwakeException $e) {
      $form['error'] = ['#markup' => $this->messages->error($e->errorCode(), $e->getMessage())];
      return $form;
    }
    if ($target === NULL || $target['id'] !== $targetId) {
      $form['error'] = ['#markup' => $this->messages->error('NO_REVIEW_TARGET')];
      return $form;
    }
    $form_state->set('foliwake_target', $target);

    $requested = array_filter(explode(',', (string) $this->getRequest()->query->get('pages', '')));
    $rows = [];
    $defaults = [];
    $blockedPreselected = FALSE;
    $blockCode = NULL;
    $blockPage = NULL;
    foreach ($target['pages'] as $page) {
      $key = $page['uuid'] . ':' . $page['lang'];
      $translation = $this->resolver->byUuid($page['uuid'], $page['lang']);
      $proof = $this->freshness->compute($page['uuid'], $page['lang']);
      $problem = $target['stale'] ? 'PREVIEW_CHANGED' : self::problem($proof, $page['proof']);
      $preselected = $requested === [] || in_array($key, $requested, TRUE);
      if ($preselected && $problem !== NULL) {
        $blockedPreselected = TRUE;
        $blockCode ??= $problem;
        $blockPage ??= ($translation?->getTitle() ?? $key) . ' (' . $page['lang'] . ')';
      }
      $defaults[$key] = $preselected && $problem === NULL;
      $reviewUrl = $this->statusBuilder->reviewUrl(['id' => $target['id'], 'review_url' => NULL, 'path' => $page['path']], $page['path']);
      $rows[$key] = [
        'title' => $translation !== NULL
          ? ['data' => ['#type' => 'link', '#title' => $translation->getTitle(), '#url' => $translation->toUrl('edit-form')]]
          : $this->t('(article not found)'),
        'lang' => $page['lang'],
        'path' => $page['path'] ?? '-',
        'freshness' => $problem === NULL
          ? $this->t('Unchanged since the preview (revision @r)', ['@r' => $proof['latest_revision'] ?? '-'])
          : ['data' => ['#markup' => '<strong>' . $this->messages->error($problem) . '</strong>']],
        'open' => $reviewUrl !== NULL
          ? ['data' => ['#type' => 'link', '#title' => $this->t('Open preview'), '#url' => Url::fromUri($reviewUrl), '#attributes' => ['target' => '_blank', 'rel' => 'noopener noreferrer']]]
          : '-',
        '#disabled' => $problem !== NULL,
      ];
    }

    $form['intro'] = [
      '#markup' => '<p>' . $this->t('Version @id was prepared @at. Publishing puts exactly this reviewed version of the ticked pages on the live website; nothing newer is substituted.', ['@id' => $target['id'], '@at' => $target['created'] ?? '-']) . '</p>',
    ];
    $form['pages'] = [
      '#type' => 'tableselect',
      '#caption' => $this->t('Pages of this version'),
      '#header' => [
        'title' => $this->t('Article'),
        'lang' => $this->t('Language'),
        'path' => $this->t('Website path'),
        'freshness' => $this->t('Changes since the preview'),
        'open' => $this->t('Preview'),
      ],
      '#options' => $rows,
      '#default_value' => $defaults,
      '#empty' => $this->t('This version has no pages.'),
    ];
    $relatedProblems = [];
    if ($target['related'] !== []) {
      $related = [];
      foreach ($target['related'] as $r) {
        $problem = $target['stale'] ? 'PREVIEW_CHANGED' : $this->relatedProblem($r);
        $relatedProblems[$r['page_id']] = $problem;
        $reviewUrl = $this->statusBuilder->reviewUrl(['id' => $target['id'], 'review_url' => $r['review_url'], 'path' => $r['path']], $r['path']);
        $related[$r['page_id']] = [
          'path' => $r['path'] ?? $r['page_id'],
          'reason' => $r['reason'],
          'freshness' => $problem === NULL
            ? $this->t('Unchanged since the preview')
            : ['data' => ['#markup' => '<strong>' . $this->messages->error($problem) . '</strong>']],
          'open' => $reviewUrl !== NULL
            ? ['data' => ['#type' => 'link', '#title' => $this->t('Open preview'), '#url' => Url::fromUri($reviewUrl), '#attributes' => ['target' => '_blank', 'rel' => 'noopener noreferrer']]]
            : '-',
          '#disabled' => $problem !== NULL,
        ];
      }
      $form['related'] = [
        '#type' => 'tableselect',
        '#caption' => $this->t('Related pages (published only if you tick them)'),
        '#header' => [
          'path' => $this->t('Website path'),
          'reason' => $this->t('Why it changes'),
          'freshness' => $this->t('Changes since the preview'),
          'open' => $this->t('Preview'),
        ],
        '#options' => $related,
        '#default_value' => [],
      ];
    }
    $form_state->set('foliwake_related_problems', $relatedProblems);
    $form_state->set('foliwake_blocked', $blockCode);
    $form_state->set('foliwake_blocked_page', $blockPage);
    if ($blockedPreselected) {
      $form['blocked'] = [
        '#type' => 'container',
        '#attributes' => ['class' => ['messages', 'messages--error']],
        'text' => ['#markup' => $this->t('Publishing is blocked: @page — @m', ['@page' => $blockPage, '@m' => $this->messages->error($blockCode)])],
      ];
    }
    $form['acknowledge'] = [
      '#type' => 'checkbox',
      '#title' => $this->t('I reviewed version @id of the ticked pages and want to publish exactly this version.', ['@id' => $target['id']]),
      '#disabled' => $blockedPreselected,
    ];
    $form['actions'] = [
      '#type' => 'actions',
      'submit' => [
        '#type' => 'submit',
        '#value' => $this->t('Publish to website'),
        '#button_type' => 'primary',
        '#disabled' => $blockedPreselected || !$this->currentUser()->hasPermission('publish foliwake website'),
      ],
      'cancel' => [
        '#type' => 'link',
        '#title' => $this->t('Back to website publication'),
        '#url' => Url::fromRoute('foliwake.website'),
      ],
    ];
    return $form;
  }

  /**
   * {@inheritdoc}
   */
  public function validateForm(array &$form, FormStateInterface $form_state): void {
    $target = $form_state->get('foliwake_target');
    $account = $this->currentUser();
    if (!is_array($target)) {
      $form_state->setErrorByName('', $this->messages->error('NO_REVIEW_TARGET'));
      return;
    }
    if (!$account->hasPermission('publish foliwake website')) {
      $form_state->setErrorByName('', $this->messages->error('ACCESS_DENIED'));
      return;
    }
    if (is_string($form_state->get('foliwake_blocked'))) {
      // Re-evaluated on this POST: a selected page changed since the preview.
      $form_state->setErrorByName('pages', $form_state->get('foliwake_blocked_page') . ': ' . $this->messages->error($form_state->get('foliwake_blocked')));
      return;
    }
    if (!$form_state->getValue('acknowledge')) {
      $form_state->setErrorByName('acknowledge', $this->messages->error('NOT_REVIEWED'));
      return;
    }
    $ticked = array_keys(array_filter((array) $form_state->getValue('pages', [])));
    if ($ticked === []) {
      $form_state->setErrorByName('pages', $this->t('Tick at least one page of this version.'));
      return;
    }
    $byKey = [];
    foreach ($target['pages'] as $page) {
      $byKey[$page['uuid'] . ':' . $page['lang']] = $page;
    }
    $translations = [];
    foreach ($ticked as $key) {
      $page = $byKey[$key] ?? NULL;
      $translation = $page !== NULL ? $this->resolver->byUuid($page['uuid'], $page['lang']) : NULL;
      if ($translation === NULL || !PageResolver::mayMutate($translation, $account, 'publish foliwake website')) {
        $form_state->setErrorByName('pages', $this->messages->error('ACCESS_DENIED'));
        return;
      }
      $problem = $target['stale'] ? 'PREVIEW_CHANGED' : self::problem($this->freshness->compute($page['uuid'], $page['lang']), $page['proof']);
      if ($problem !== NULL) {
        $form_state->setErrorByName('pages', $translation->getTitle() . ': ' . $this->messages->error($problem));
        return;
      }
      $translations[] = $translation;
    }
    $relatedIds = array_column($target['related'], 'page_id');
    $relatedTicked = array_values(array_map('strval', array_keys(array_filter((array) $form_state->getValue('related', [])))));
    if (array_diff($relatedTicked, $relatedIds) !== []) {
      $form_state->setErrorByName('related', $this->t('Unknown related page.'));
      return;
    }
    foreach ($target['related'] as $r) {
      if (!in_array($r['page_id'], $relatedTicked, TRUE)) {
        continue;
      }
      // Re-checked on this POST, naming the page.
      $problem = $target['stale'] ? 'PREVIEW_CHANGED' : $this->relatedProblem($r);
      if ($problem !== NULL) {
        $form_state->setErrorByName('related', ($r['path'] ?? $r['page_id']) . ': ' . $this->messages->error($problem));
        return;
      }
    }
    $form_state->set('foliwake_translations', $translations);
    $form_state->set('foliwake_related', $relatedTicked);
  }

  /**
   * {@inheritdoc}
   */
  public function submitForm(array &$form, FormStateInterface $form_state): void {
    $target = $form_state->get('foliwake_target');
    $targetPages = array_map(static fn(array $p): array => ['uuid' => $p['uuid'], 'lang' => $p['lang']], $target['pages']);
    try {
      // Two quick requests, back to back; nothing here waits for Foliwake's
      // background checks. The status view shows the outcome.
      $keys = $this->publisher->publishReviewed($target['id'], $targetPages, $form_state->get('foliwake_translations'), $form_state->get('foliwake_related'), $this->currentUser(), CommandStore::seedOf($form_state->getUserInput(), (int) $this->currentUser()->id()));
      $row = $this->store->get($keys['publish']);
      $this->messenger()->addStatus($this->t('Publishing of version @target was submitted. This page shows the review check and then "Published; cache refresh pending" and "Published".', ['@target' => $target['id']]));
      $form_state->setRedirect('foliwake.command_status', ['id' => (int) $row['id']]);
    }
    catch (FoliwakeException $e) {
      $this->messenger()->addError($this->messages->error($e->errorCode(), $e instanceof FoliwakeApiException ? $e->getMessage() : ''));
    }
  }

  /**
   * The blocking problem of a related page, or NULL.
   *
   * A related page is selectable only with the proof captured at Update:
   * an article proof (uuid + langcode) is compared like a requested page;
   * a list proof (kind "list") with the current list proof of its language.
   *
   * @param array<string, mixed> $r
   */
  private function relatedProblem(array $r): ?string {
    $proof = $r['proof'];
    if (!$r['selectable'] || !is_array($proof)) {
      return 'RELATED_NOT_VERIFIABLE';
    }
    // Engine shape: {kind: "article"|"list", lang, uuid?, proof: <the
    // freshness answer>}; a bare freshness answer is accepted as well.
    if (is_array($proof['proof'] ?? NULL)) {
      $proof = $proof['proof'] + ['kind' => $proof['kind'] ?? NULL];
    }
    if (($proof['kind'] ?? NULL) === 'list') {
      $lang = is_string($proof['langcode'] ?? NULL) ? $proof['langcode'] : '';
      try {
        $current = $this->freshness->computeList($lang);
      }
      catch (\InvalidArgumentException) {
        return 'CANNOT_VERIFY';
      }
      return hash_equals((string) ($proof['digest'] ?? ''), $current['digest']) ? NULL : 'LIST_CHANGED';
    }
    if (is_string($proof['uuid'] ?? NULL) && is_string($proof['langcode'] ?? NULL) && FreshnessCalculator::isValidInput($proof['uuid'], $proof['langcode'])) {
      return self::problem($this->freshness->compute($proof['uuid'], $proof['langcode']), $proof);
    }
    return 'RELATED_NOT_VERIFIABLE';
  }

  /**
   * The blocking problem of a page, or NULL.
   *
   * @param array<string, mixed> $current
   * @param array<string, mixed>|null $stored
   */
  public static function problem(array $current, ?array $stored): ?string {
    if (!$current['eligible']) {
      return 'NOT_ELIGIBLE';
    }
    if ($current['pending_draft']) {
      return 'PENDING_DRAFT';
    }
    if ($stored === NULL) {
      // Fail closed: without the stored proof there is nothing to compare.
      return 'CANNOT_VERIFY';
    }
    return Remote::newerSavedChanges($current, $stored) ? 'NEWER_SAVED_CHANGES' : NULL;
  }

}
