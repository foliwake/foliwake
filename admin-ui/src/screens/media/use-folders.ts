// The folder tree of Media, one level at a time: a folder's subfolders are read when it is opened, and every open level
// again when the pictures changed.
import { useCallback, useEffect, useRef, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { MediaTree } from '../../api/media-types';
import { folderOf } from './path-name';

const TOP = '';

/** The folders above `path` and itself: all that must be open to show it. */
function above(path: string): string[] {
  const folders: string[] = [];
  for (let at = path; at !== TOP; at = folderOf(at)) folders.push(at);
  return folders;
}

export function useFolders(core: CoreClient, site: string, version: number, current: string) {
  const [levels, setLevels] = useState<Record<string, MediaTree>>({});
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set([TOP]));
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const openNow = useRef(open);
  openNow.current = open;

  const read = useCallback(
    async (folder: string) => {
      try {
        const level = await core.mediaTree(site, folder === TOP ? null : folder);
        setLevels((all) => ({ ...all, [folder]: level }));
        setFailed((now) => new Set([...now].filter((each) => each !== folder)));
      } catch {
        setFailed((now) => new Set([...now, folder]));
      }
    },
    [core, site],
  );

  useEffect(() => {
    for (const folder of openNow.current) void read(folder);
  }, [read, version]);

  const show = useCallback(
    (folders: readonly string[]) => {
      const fresh = folders.filter((folder) => !openNow.current.has(folder));
      if (fresh.length === 0) return;
      setOpen((now) => new Set([...now, ...fresh]));
      for (const folder of fresh) void read(folder);
    },
    [read],
  );
  useEffect(() => {
    show(above(folderOf(current)));
  }, [show, current]);

  const toggle = (folder: string) => {
    if (!open.has(folder)) return show([folder]);
    setOpen((now) => new Set([...now].filter((each) => each !== folder)));
  };
  const retry = () => failed.forEach((folder) => void read(folder));
  return { levels, open, isFailed: failed.size > 0, toggle, retry };
}

export type Folders = ReturnType<typeof useFolders>;
