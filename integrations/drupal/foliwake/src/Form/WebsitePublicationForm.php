<?php

declare(strict_types=1);

namespace Drupal\foliwake\Form;

use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Form\FormBase;
use Drupal\Core\Form\FormStateInterface;
use Drupal\Core\Url;
use Drupal\foliwake\CommandStore;
use Drupal\foliwake\Exception\FoliwakeApiException;
use Drupal\foliwake\Exception\FoliwakeException;
use Drupal\foliwake\FoliwakeClient;
use Drupal\foliwake\FreshnessCalculator;
use Drupal\foliwake\Messages;
use Drupal\foliwake\PageResolver;
use Drupal\foliwake\Publisher;
use Drupal\foliwake\Remote;
use Drupal\foliwake\StatusBuilder;
use Symfony\Component\DependencyInjection\ContainerInterface;

/**
 * /admin/content/website: the Website publication page (contract §10).
 *
 * One row per article and language: Saved (latest revision, pending draft),
 * Preview (none / version X / newer saved changes), Live (from
 * POST /pages/states) and Open preview. "Update selected previews" sends ONE
 * update-preview command for all selected rows. "Publish selected" is only
 * allowed when all selected rows are in the same current target without
 * newer saved changes, and goes through the confirmation page.
 */
final class WebsitePublicationForm extends FormBase {

  private const PAGE_SIZE = 50;

  public function __construct(
    private readonly EntityTypeManagerInterface $entityTypeManager,
    private readonly FoliwakeClient $client,
    private readonly FreshnessCalculator $freshness,
    private readonly PageResolver $resolver,
    private readonly Publisher $publisher,
    private readonly StatusBuilder $statusBuilder,
    private readonly Messages $messages,
  ) {}

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container): self {
    return new self(
      $container->get('entity_type.manager'),
      $container->get(FoliwakeClient::class),
      $container->get(FreshnessCalculator::class),
      $container->get(PageResolver::class),
      $container->get(Publisher::class),
      $container->get(StatusBuilder::class),
      $container->get(Messages::class),
    );
  }

  /**
   * {@inheritdoc}
   */
  public function getFormId(): string {
    return 'foliwake_website_publication_form';
  }

  /**
   * {@inheritdoc}
   */
  public function buildForm(array $form, FormStateInterface $form_state): array {
    $form['#cache']['max-age'] = 0;
    $storage = $this->entityTypeManager->getStorage('node');
    $ids = $storage->getQuery()->accessCheck(TRUE)->condition('type', FreshnessCalculator::BUNDLE)
      ->sort('changed', 'DESC')->pager(self::PAGE_SIZE)->execute();
    /** @var \Drupal\node\NodeInterface[] $nodes */
    $nodes = $storage->loadMultiple($ids);

    $pages = [];
    foreach ($nodes as $node) {
      foreach (array_keys($node->getTranslationLanguages()) as $lang) {
        $pages[] = ['uuid' => $node->uuid(), 'lang' => (string) $lang, 'node' => $node->getTranslation($lang)];
      }
    }
    $states = [];
    $remoteError = NULL;
    if (!$this->client->isConfigured()) {
      $remoteError = $this->messages->error('NOT_CONFIGURED');
    }
    elseif ($pages !== []) {
      try {
        $states = Remote::pageStates($this->client->pageStates(array_map(static fn(array $p): array => ['uuid' => $p['uuid'], 'lang' => $p['lang']], $pages)));
      }
      catch (FoliwakeException $e) {
        $remoteError = $this->messages->error($e->errorCode(), $e->getMessage());
      }
    }

    $rows = [];
    $meta = [];
    foreach ($pages as $p) {
      /** @var \Drupal\node\NodeInterface $t */
      $t = $p['node'];
      $key = $p['uuid'] . ':' . $p['lang'];
      $proof = $this->freshness->compute($p['uuid'], $p['lang']);
      $state = $states[$key] ?? NULL;
      $target = $state['target'] ?? NULL;
      $newer = $target !== NULL && Remote::newerSavedChanges($proof, $state['proof']);
      $stale = $target !== NULL && $target['stale'];
      $meta[$key] = [
        'nid' => (int) $t->id(),
        'lang' => $p['lang'],
        'uuid' => $p['uuid'],
        'target' => $target['id'] ?? NULL,
        'newer' => $newer || $stale,
        'eligible' => $proof['eligible'],
        'pending' => $proof['pending_draft'],
        'has_proof' => is_array($state['proof'] ?? NULL),
      ];
      $saved = $this->t('Revision @r', ['@r' => $proof['latest_revision'] ?? '-']);
      if ($proof['pending_draft']) {
        $saved = $this->t('Revision @r — draft pending (published: @d)', ['@r' => $proof['latest_revision'], '@d' => $proof['default_revision']]);
      }
      elseif (!$proof['eligible']) {
        $saved = $this->t('Revision @r — not published in Drupal', ['@r' => $proof['latest_revision'] ?? '-']);
      }
      $preview = match (TRUE) {
        $state === NULL => $this->t('Unknown'),
        $target === NULL => $this->t('None'),
        $newer => ['data' => ['#markup' => '<strong>' . $this->t('Newer saved changes') . '</strong> ' . $this->t('(version @id)', ['@id' => $target['id']])]],
        $stale => ['data' => ['#markup' => '<strong>' . $this->t('Preview changed since version @id', ['@id' => $target['id']]) . '</strong>']],
        default => $this->t('Current: version @id', ['@id' => $target['id']]),
      };
      $live = $state === NULL ? $this->t('Unknown') : match ($state['live']['state']) {
        'not-published' => $this->t('Not published'),
        'same' => $this->t('Same as preview'),
        'older' => $this->t('Older version'),
        default => $this->t('Published (@r)', ['@r' => $state['live']['release'] ?? '-']),
      };
      $reviewUrl = $target !== NULL ? $this->statusBuilder->reviewUrl(['id' => $target['id'], 'review_url' => $target['review_url'], 'path' => $state['path']], $state['path']) : NULL;
      $rows[$key] = [
        'title' => ['data' => ['#type' => 'link', '#title' => $t->getTitle(), '#url' => $t->toUrl('edit-form')]],
        'lang' => $p['lang'],
        'saved' => $saved,
        'preview' => $preview,
        'live' => $live,
        'open' => $reviewUrl !== NULL
          ? ['data' => ['#type' => 'link', '#title' => $this->t('Open preview'), '#url' => Url::fromUri($reviewUrl), '#attributes' => ['target' => '_blank', 'rel' => 'noopener noreferrer']]]
          : '-',
      ];
    }
    $form_state->set('foliwake_rows', $meta);

    if ($remoteError !== NULL) {
      $form['remote_error'] = [
        '#type' => 'container',
        '#attributes' => ['class' => ['messages', 'messages--warning']],
        'text' => ['#markup' => $this->t('Foliwake status unavailable: @m', ['@m' => $remoteError])],
      ];
    }
    $form['help'] = [
      '#markup' => '<p>' . $this->t('Select articles to update their preview together, open and review the preview, then publish exactly the reviewed version. Update preview uses the last saved version; Save first.') . '</p>',
    ];
    $form['rows'] = [
      '#type' => 'tableselect',
      '#header' => [
        'title' => $this->t('Article'),
        'lang' => $this->t('Language'),
        'saved' => $this->t('Saved'),
        'preview' => $this->t('Preview'),
        'live' => $this->t('Live'),
        'open' => $this->t('Preview link'),
      ],
      '#options' => $rows,
      '#empty' => $this->t('No articles.'),
    ];
    $form['pager'] = ['#type' => 'pager'];

    // Related pages of the current review versions on this page (§10): shown
    // with their review link; published only when ticked on the
    // confirmation page, and only with a freshness proof.
    $targetIds = array_slice(array_values(array_unique(array_filter(array_column($meta, 'target')))), 0, 5);
    $relatedRows = [];
    foreach ($targetIds as $tid) {
      try {
        $t = Remote::target($this->client->review($tid));
      }
      catch (FoliwakeException) {
        continue;
      }
      foreach ($t['related'] ?? [] as $r) {
        $url = $this->statusBuilder->reviewUrl(['id' => $tid, 'review_url' => $r['review_url'], 'path' => $r['path']], $r['path']);
        $relatedRows[] = [
          $tid,
          $r['path'] ?? $r['page_id'],
          $r['reason'],
          $r['selectable'] ? $this->t('Can be selected on the confirmation page') : $this->messages->error('RELATED_NOT_VERIFIABLE'),
          $url !== NULL ? ['data' => ['#type' => 'link', '#title' => $this->t('Open preview'), '#url' => Url::fromUri($url), '#attributes' => ['target' => '_blank', 'rel' => 'noopener noreferrer']]] : '-',
        ];
      }
    }
    if ($relatedRows !== []) {
      $form['related'] = [
        '#type' => 'table',
        '#caption' => $this->t('Related pages (not published unless you select them on the confirmation page)'),
        '#header' => [$this->t('Version'), $this->t('Website path'), $this->t('Why it changes'), $this->t('Publishing'), $this->t('Preview link')],
        '#rows' => $relatedRows,
      ];
    }
    $account = $this->currentUser();
    $form['actions'] = ['#type' => 'actions'];
    $form['actions']['update'] = [
      '#type' => 'submit',
      '#value' => $this->t('Update selected previews'),
      '#name' => 'foliwake_update_selected',
      '#submit' => ['::submitUpdate'],
      '#access' => $account->hasPermission('update foliwake preview'),
    ];
    $form['actions']['publish'] = [
      '#type' => 'submit',
      '#value' => $this->t('Publish selected'),
      '#name' => 'foliwake_publish_selected',
      '#submit' => ['::submitPublish'],
      '#access' => $account->hasPermission('publish foliwake website'),
    ];
    return $form;
  }

  /**
   * {@inheritdoc}
   */
  public function validateForm(array &$form, FormStateInterface $form_state): void {
    $trigger = $form_state->getTriggeringElement()['#name'] ?? '';
    $meta = (array) $form_state->get('foliwake_rows');
    $selected = array_values(array_filter(array_keys(array_filter((array) $form_state->getValue('rows', []))), static fn($k): bool => isset($meta[$k])));
    if ($selected === []) {
      $form_state->setErrorByName('rows', $this->t('Select at least one article.'));
      return;
    }
    if (!$this->client->isConfigured()) {
      $form_state->setErrorByName('', $this->messages->error('NOT_CONFIGURED'));
      return;
    }
    $permission = $trigger === 'foliwake_publish_selected' ? 'publish foliwake website' : 'update foliwake preview';
    $translations = [];
    foreach ($selected as $key) {
      $m = $meta[$key];
      $t = $this->resolver->byNid($m['nid'], $m['lang']);
      if ($t === NULL || !PageResolver::mayMutate($t, $this->currentUser(), $permission)) {
        $form_state->setErrorByName('rows', $this->messages->error('ACCESS_DENIED'));
        return;
      }
      $proof = $this->freshness->compute($m['uuid'], $m['lang']);
      if (!$proof['eligible'] || $proof['pending_draft']) {
        $form_state->setErrorByName('rows', $t->getTitle() . ' (' . $m['lang'] . '): ' . $this->messages->error($proof['eligible'] ? 'PENDING_DRAFT' : 'NOT_ELIGIBLE'));
        return;
      }
      $translations[] = $t;
    }
    if ($trigger === 'foliwake_publish_selected') {
      $targets = array_unique(array_map(static fn(string $k): string => (string) $meta[$k]['target'], $selected));
      $newer = array_filter($selected, static fn(string $k): bool => $meta[$k]['newer'] || !$meta[$k]['has_proof']);
      if (count($targets) !== 1 || reset($targets) === '' || $newer !== []) {
        $form_state->setErrorByName('rows', $this->messages->error('NOT_SAME_TARGET'));
        return;
      }
      $form_state->set('foliwake_target', reset($targets));
    }
    elseif ($trigger !== 'foliwake_update_selected') {
      $form_state->setErrorByName('', $this->t('Unknown action.'));
      return;
    }
    $form_state->set('foliwake_selected', $selected);
    $form_state->set('foliwake_translations', $translations);
  }

  /**
   * {@inheritdoc}
   */
  public function submitForm(array &$form, FormStateInterface $form_state): void {
    // Each button has its own submit handler.
  }

  /**
   * One update-preview command for all selected rows.
   */
  public function submitUpdate(array &$form, FormStateInterface $form_state): void {
    try {
      $result = $this->publisher->updatePreview($form_state->get('foliwake_translations'), $this->currentUser(), CommandStore::seedOf($form_state->getUserInput(), (int) $this->currentUser()->id()));
      if (($result['row']['state'] ?? NULL) === CommandStore::UNKNOWN) {
        $this->messenger()->addWarning($this->messages->error('FOLIWAKE_UNREACHABLE'));
        return;
      }
      $this->messenger()->addStatus($this->t('Update preview started for @n page(s) (@id). Reload this page to follow the progress.', ['@n' => count($form_state->get('foliwake_translations')), '@id' => $result['row']['command_id'] ?? '-']));
    }
    catch (FoliwakeException $e) {
      $this->messenger()->addError($this->messages->error($e->errorCode(), $e instanceof FoliwakeApiException ? $e->getMessage() : ''));
    }
  }

  /**
   * Publish selected: to the confirmation page with that subset (GET).
   */
  public function submitPublish(array &$form, FormStateInterface $form_state): void {
    $form_state->setRedirect('foliwake.confirm_publish', ['targetId' => $form_state->get('foliwake_target')], [
      'query' => ['pages' => implode(',', $form_state->get('foliwake_selected'))],
    ]);
  }

}
