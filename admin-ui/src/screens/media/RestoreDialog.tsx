// An earlier version shown again: a new version with its bytes.
import type { SizedVersion } from '../../api/media-types';
import { ChangeProblem } from './ChangeProblem';
import type { ItemDialogProps } from './MoveDialog';
import { Thumb } from './Thumb';
import { nextNumber } from './Versions';
import { useChange } from './use-change';

import { Modal } from '@/components/modal';
import { Button } from '@/components/ui/button';

type RestoreDialogProps = ItemDialogProps & { version: SizedVersion };

export function RestoreDialog({ core, site, item, version, onSaved, onClose }: RestoreDialogProps) {
  const changing = useChange(core, site, (saved) => {
    onSaved(saved);
    onClose();
  });
  const { sha256, bytes, ext, n } = version;
  const next = nextNumber(item);
  const restore = () => changing.run(item, (change) => core.addMediaVersion(change, { sha256, bytes, ext }));
  return (
    <Modal
      title={`Restore version ${n}?`}
      onClose={onClose}
      testId="media-restore"
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={changing.isRunning} onClick={() => void restore()}>
            {changing.isRunning ? 'Restoring…' : `Restore as version ${next}`}
          </Button>
        </>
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
