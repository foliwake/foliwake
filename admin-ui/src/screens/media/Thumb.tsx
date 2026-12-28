// The small picture of a version. It is fetched with the session's CSRF header when it comes near the screen, and shown
// from memory; a picture that cannot be had leaves an icon, with the reason for a screen reader.
import { File as FileIcon, ImageOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { type PictureOf, type ThumbnailProfile, thumbnail } from '../../api/media-files';
import type { MediaVersion } from '../../api/media-types';
import { useApp } from '../../app-context';
import { formatName } from './file-kind';

import { cn } from '@/lib/utils';

/** Pictures this far below the screen are fetched already. */
const AHEAD = '200px';

/** True from the first time the element is near the screen. */
function useNear(ref: React.RefObject<HTMLElement | null>): boolean {
  const [isNear, setIsNear] = useState(false);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new IntersectionObserver(
      (entries) => entries.some(({ isIntersecting }) => isIntersecting) && setIsNear(true),
      { rootMargin: AHEAD },
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
  return isNear;
}

type Loaded = { url: string } | 'failed' | null;

function useThumbnail({ site, item, version }: PictureOf, profile: ThumbnailProfile, isWanted: boolean): Loaded {
  const { api } = useApp();
  const [loaded, setLoaded] = useState<Loaded>(null);
  useEffect(() => {
    if (!isWanted) return;
    const controller = new AbortController();
    let url: string | null = null;
    thumbnail(api, { site, item, version }, profile, controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setLoaded({ url });
      },
      () => controller.signal.aborted || setLoaded('failed'),
    );
    return () => {
      controller.abort();
      if (url !== null) URL.revokeObjectURL(url);
      setLoaded(null);
    };
  }, [api, site, item, version, profile, isWanted]);
  return loaded;
}

interface ThumbProps {
  of: PictureOf;
  profile?: ThumbnailProfile;
  /** '' beside a text that names the picture. */
  alt: string;
  className?: string;
}

const FRAME = 'bg-muted text-muted-foreground relative grid place-items-center overflow-hidden';

export function Thumb({ of, profile = 'grid', alt, className }: ThumbProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const loaded = useThumbnail(of, profile, useNear(ref));
  return (
    <span ref={ref} className={cn(FRAME, className)} data-thumb={loaded === null ? 'loading' : 'done'}>
      {loaded === 'failed' ? (
        <>
          <ImageOff className="size-5" aria-hidden="true" />
          <span className="sr-only">The small picture could not be loaded.</span>
        </>
      ) : null}
      {loaded !== null && loaded !== 'failed' ? (
        <img src={loaded.url} alt={alt} className="absolute inset-0 size-full object-contain" />
      ) : null}
    </span>
  );
}

/** In the place of a small picture, of a file that is none: nothing is asked of the server. */
export function FileMark({ version, className }: { version: MediaVersion; className?: string }) {
  return (
    <span className={cn(FRAME, className)} data-thumb="none">
      <span className="grid place-items-center gap-0.5">
        <FileIcon className="size-5" aria-hidden="true" />
        <span className="text-[0.625rem] leading-none font-medium">{formatName(version)}</span>
      </span>
    </span>
  );
}

/** A picture on this computer, before it is sent. */
export function LocalPicture({ file, alt, className }: { file: File; alt: string; className?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [isBroken, setIsBroken] = useState(false);
  useEffect(() => {
    const made = URL.createObjectURL(file);
    setUrl(made);
    setIsBroken(false);
    return () => URL.revokeObjectURL(made);
  }, [file]);
  return (
    <span className={cn(FRAME, className)}>
      {isBroken ? <ImageOff className="size-5" aria-hidden="true" /> : null}
      {url !== null && !isBroken ? (
        <img
          src={url}
          alt={alt}
          className="absolute inset-0 size-full object-contain"
          onError={() => setIsBroken(true)}
        />
      ) : null}
    </span>
  );
}
