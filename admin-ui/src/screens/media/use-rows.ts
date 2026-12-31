// The rows of an upload, and always the latest ones for work that runs across renders.
import { useCallback, useRef, useState } from 'react';

import type { UploadRow } from './upload-rows';

export function useRows() {
  const [rows, setRows] = useState<UploadRow[]>([]);
  const latest = useRef(rows);
  const update = useCallback((change: (rows: UploadRow[]) => UploadRow[]) => {
    latest.current = change(latest.current);
    setRows(latest.current);
  }, []);
  const patch = useCallback(
    (key: number, change: Partial<UploadRow>) =>
      update((all) => all.map((row) => (row.key === key ? { ...row, ...change } : row))),
    [update],
  );
  return { rows, latest, update, patch };
}

export type Rows = ReturnType<typeof useRows>;
