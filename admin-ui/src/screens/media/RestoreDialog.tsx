// An earlier version shown again: a new version with its bytes.
import type { SizedVersion } from '../../api/media-types';
import { ChangeButtons, ChangeProblem, closeChange } from './ChangeProblem';
import type { ItemDialogProps } from './MoveDialog';
import { Thumb } from './Thumb';
import { nextNumber } from './Versions';
import { useChange } from './use-change';

import { Modal } from '@/components/modal';

type RestoreDialogProps = ItemDialogProps & { version: SizedVersion };

export function RestoreDialog({ core, site, item, version, onSaved, onClose }: RestoreDialogProps) {
  const changing = useChange(core, site, (saved) => {
    onSaved(saved);
    onClose();
  });
  const { sha256, bytes, ext, n } = version;
  const next = nextNumber(item);
  const restore = () =>
    changing.start('addVersion', { item: `~${item.id}`, rev: item.rev, file: { sha256, bytes, ext } });
  return (
    <Modal
      title={`Restore version ${n}?`}
      onClose={closeChange(changing, onClose)}
      testId="media-restore"
      footer={
        <ChangeButtons
          changing={changing}
          label={`Restore as version ${next}`}
          busy="Restoring…"
          disabled={false}
          onSubmit={restore}
          onClose={onClose}
        />
      }
    >
      <Thumb of={{ site, item: item.id, version: n }} alt={`Version ${n}`} className="h-48 w-full rounded-md" />
      <p>
        This adds version {next} with the picture of version {n}. Version {item.current} is kept. The path, title, alt
        text and tags stay as they are.
      </p>
      <ChangeProblem changing={changing} />
    </Modal>
  );
}
