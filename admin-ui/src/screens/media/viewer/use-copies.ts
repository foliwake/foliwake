// The large pictures the viewer needs now: those it shows, and the versions beside them, so that a change of version is
// seen at once. What is not wanted any more is let go.
import { useEffect, useRef, useState } from 'react';

import { type PictureOf, thumbnail } from '../../../api/media-files';
import { useApp } from '../../../app-context';
import type { Size } from './view-math';

export type Copy = { kind: 'loading' } | { kind: 'failed'; message: string } | ({ kind: 'ready'; url: string } & Size);

interface Held {
  copy: Copy;
  drop(): void;
}

const LOADING: Copy = { kind: 'loading' };

const keyOf = ({ site, item, version }: PictureOf): string => JSON.stringify([site, item, version]);

/** The picture, ready to be drawn without a flash. */
async function decoded(url: string): Promise<Copy> {
  const image = new Image();
  image.src = url;
  await image.decode();
  return { kind: 'ready', url, width: image.naturalWidth, height: image.naturalHeight };
}

export function useCopies(wanted: readonly PictureOf[]): (of: PictureOf) => Copy {
  const { api } = useApp();
  const held = useRef(new Map<string, Held>());
  const [, setTurn] = useState(0);
  const keys = [...new Set(wanted.map(keyOf))].sort().join('\n');

  useEffect(() => {
    const hold = (key: string) => {
      const [site, item, version] = JSON.parse(key) as [string, string, number];
      const controller = new AbortController();
      let url: string | null = null;
      const entry: Held = {
        copy: LOADING,
        drop() {
          controller.abort();
          if (url !== null) URL.revokeObjectURL(url);
        },
      };
      const show = (copy: Copy) => {
        if (controller.signal.aborted) return;
        entry.copy = copy;
        setTurn((turn) => turn + 1);
      };
      held.current.set(key, entry);
      thumbnail(api, { site, item, version }, 'detail', controller.signal)
        .then((blob) => {
          if (controller.signal.aborted) return LOADING;
          url = URL.createObjectURL(blob);
          return decoded(url);
        })
        .then(show, (error: unknown) => show({ kind: 'failed', message: messageOf(error) }));
    };
    const now = new Set(keys === '' ? [] : keys.split('\n'));
    for (const [key, entry] of held.current) {
      if (now.has(key)) continue;
      entry.drop();
      held.current.delete(key);
    }
    for (const key of now) if (!held.current.has(key)) hold(key);
  }, [api, keys]);

  useEffect(
    () => () => {
      for (const entry of held.current.values()) entry.drop();
      held.current.clear();
    },
    [],
  );
  return (of) => held.current.get(keyOf(of))?.copy ?? LOADING;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
