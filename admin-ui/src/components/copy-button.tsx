// A text button that copies a value to the clipboard and then says "Copied" (addresses, trace IDs).
import { useState } from 'react';

import { textButtonClass } from '@/lib/classes';

/** Copies `text`; `label` names what it copies for screen readers ("Copy <label>"). */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={textButtonClass}
      aria-label={`Copy ${label}`}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(
          () => setDone(true),
          () => setDone(false),
        );
      }}
    >
      {done ? 'Copied' : 'Copy'}
    </button>
  );
}
