// "Move storage…": the engine cannot move a site between this server's disk, R2 and S3 yet. The dialog
// says so, says what the owner can do today, and links to the docs. It moves nothing and offers no
// button that would pretend to.
import { Modal } from '@/components/modal';
import { ICON } from '@/components/icons';
import { linkClass } from '@/lib/classes';

import { STORAGE_DOCS_URL } from './move-texts';
import { KIND_NAME, type StorageKind } from './storage-kind';

interface MoveStorageDialogProps {
  siteId: string;
  kind: StorageKind;
  onClose: () => void;
}

export function MoveStorageDialog({ siteId, kind, onClose }: MoveStorageDialogProps) {
  return (
    <Modal title="Moving storage is not available yet" onClose={onClose} testId="move-storage-dialog">
      <p>
        Foliwake cannot yet move a site between this server’s disk, Cloudflare R2 and AWS S3 or another S3-compatible
        service. {siteId} stays on {KIND_NAME[kind]}.
      </p>
      <h3 className="text-sm font-semibold">What you can do today</h3>
      <ul className="grid list-disc gap-2 pl-5">
        <li>
          <strong>Create a new site on the storage you want.</strong> A new site takes its storage from the server’s
          settings. Then connect its content and publish it there.
        </li>
        <li>
          <strong>Start {siteId} again with Reset storage</strong>, at the bottom of this tab. It deletes everything{' '}
          {siteId} has stored and starts over at version 1, in the same place. Visitors see an empty site until you
          preview and publish again.
        </li>
      </ul>
      <p>
        <a className={linkClass} href={STORAGE_DOCS_URL} target="_blank" rel="noreferrer">
          Read about a site’s storage
          <ICON.external className="ml-1 inline size-3.5 align-[-0.125em]" aria-hidden="true" />
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      </p>
    </Modal>
  );
}
