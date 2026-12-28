// A drawing (SVG). It is shown by an <img> only, where a browser runs no script of it and fetches nothing it names. Its
// text never becomes a part of this page, and never a page of its own: that one would run in the dashboard's origin.
import { Shapes } from 'lucide-react';
import { useEffect, useState } from 'react';

import { DAMAGED, checkDrawing } from './drawing/check';
import { type FileToShow, type ShownProps, lookViewer, upTo } from './look/Look';
import { useBlobAddress } from './look/use-blob-address';
import { FILLS } from './window/FullWindow';

import { cn } from '@/lib/utils';

const DRAWING_MAX_BYTES = 5_000_000;
/** Most icons, signs and diagrams are smaller. */
const AT_ONCE_BYTES = 500_000;

async function load({ source }: FileToShow, signal: AbortSignal): Promise<Blob> {
  const bytes = await source.read(DRAWING_MAX_BYTES, signal);
  checkDrawing(bytes);
  return new Blob([bytes], { type: 'image/svg+xml' });
}

/** Two middle greys, the same in the light and in the dark dashboard: black and white lines are both seen on them. */
const CHEQUER = 'bg-[repeating-conic-gradient(#a9b0ac_0_25%,#b6bcb9_0_50%)] bg-size-[1rem_1rem]';

function Drawing({ what, name }: ShownProps<Blob>) {
  const address = useBlobAddress(what);
  const [isBroken, setIsBroken] = useState(false);
  useEffect(() => setIsBroken(false), [what]);
  if (isBroken) {
    return (
      <p role="alert" className="text-destructive text-sm">
        {DAMAGED}
      </p>
    );
  }
  return (
    <div className={cn('h-64 overflow-hidden rounded-lg border p-3', FILLS, CHEQUER)}>
      {address === null ? null : (
        <img
          src={address}
          alt={name}
          className="size-full object-contain"
          data-testid="media-drawing"
          // Once it is drawn nobody needs the address, and "Open image in new tab" would make a page of it.
          onLoad={() => URL.revokeObjectURL(address)}
          onError={() => {
            URL.revokeObjectURL(address);
            setIsBroken(true);
          }}
        />
      )}
    </div>
  );
}

export const drawing = lookViewer<Blob>({
  noun: 'the drawing',
  icon: Shapes,
  atOnceBytes: AT_ONCE_BYTES,
  refuses: upTo(DRAWING_MAX_BYTES, 'Drawings'),
  isHeavy: false,
  load,
  about: () => null,
  Shown: Drawing,
});
