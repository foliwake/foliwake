// The publishers a core runtime opens for one site: one that reads no content
// (commit, rollback) and one over the site's pinned content (a whole-site rebuild).
// Shared by the CLI and the admin, so their runtimes open content the same way.
import type { Publisher, PublishProgress } from '../publish/index.js';
import type { CredentialedSite } from '../sites/config.js';
import { refusePublishedPathClashes, refuseStalePages } from '../sources/snapshots.js';
import { retryBusy } from './busy.js';
import { type ContentRoot, contentFolderRoot, fixedRoot, openSiteContentRoot, openSitePublisher } from './site-content.js';
import { type SourceInputs, pinWithInputs } from './source-inputs.js';

export interface OpenedSitePublisher {
  publisher: Publisher;
  /** The source snapshots the content was pinned with; null without content, or for a content folder. */
  inputs: SourceInputs | null;
  /** What the content checks let through with a warning (a stale source, for example). */
  warnings: string[];
  close(): Promise<void>;
}

/**
 * `content: 'pinned'` reads every page of the site's sources, pinned between two reads of their
 * selections, with the refusals of a preview of every page; `contentFolder` replaces the sources
 * where they allow it. `content: 'none'` reads no page. `onProgress`: the publisher's progress events.
 */
export async function openPublisherFor(config: CredentialedSite, { content, contentFolder = null, onProgress }: { content: 'pinned' | 'none'; contentFolder?: string | null; onProgress?: (event: PublishProgress) => void }): Promise<OpenedSitePublisher> {
  let root: ContentRoot;
  let inputs: SourceInputs | null = null;
  if (content === 'none') root = fixedRoot(config.contentRoot);
  else if (contentFolder) root = await contentFolderRoot(config, contentFolder);
  else ({ content: root, inputs } = await retryBusy(() => pinWithInputs(config, () => openSiteContentRoot(config, { persistIdentity: true }))));
  try {
    const { warnings } = content === 'none' ? { warnings: [] } : refuseStalePages({ stale: root.stale, requested: null, state: root.identity, useSelected: [], channel: 'preview', notReread: root.notReread });
    if (content !== 'none') refusePublishedPathClashes(root, null, 'preview');
    const { publisher } = await retryBusy(() => openSitePublisher({ config, contentRoot: root.root, sourceRoots: root.sourceRoots, pinWithLinks: root.pinWithLinks ?? null, mapper: root.mapper, onProgress, intent: 'use' }));
    return {
      publisher,
      inputs,
      warnings,
      async close() {
        try {
          publisher.close();
        } finally {
          await root.dispose();
        }
      },
    };
  } catch (error) {
    await root.dispose();
    throw error;
  }
}
