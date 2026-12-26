// Files a person drags over the window from their computer: how many. Known from the first move over
// the window until they are dropped or taken away.
import { useEffect, useState } from 'react';

const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') ?? false;

/** How many files are dragged. A browser that does not tell before the drop counts as one. */
const countOf = (event: DragEvent): number =>
  Math.max(1, [...(event.dataTransfer?.items ?? [])].filter(({ kind }) => kind === 'file').length);

/**
 * A file dropped where nothing takes it does nothing: left to itself, the browser would open it in place of the
 * dashboard.
 */
export function useIgnoredDrops(): void {
  useEffect(() => {
    const ignore = (event: DragEvent) => {
      if (event.defaultPrevented || !hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', ignore);
    window.addEventListener('drop', ignore);
    return () => {
      window.removeEventListener('dragover', ignore);
      window.removeEventListener('drop', ignore);
    };
  }, []);
}

/** The number of files that are dragged over the window; 0 for none. */
export function useDraggedFiles(): number {
  const [files, setFiles] = useState(0);
  useEffect(() => {
    const over = (event: DragEvent) => {
      if (hasFiles(event)) setFiles(countOf(event));
    };
    const end = () => setFiles(0);
    const leave = (event: DragEvent) => {
      // Between two elements of the page it is told where the pointer goes; out of the window it is not.
      if (event.relatedTarget === null) end();
    };
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    // Caught on the way down: what takes the drop may stop it there.
    window.addEventListener('drop', end, true);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', end, true);
    };
  }, []);
  return files;
}
