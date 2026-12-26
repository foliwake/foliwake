// One version of a picture in its window: drawn where the view says, moved and zoomed by hand.
import { ImageOff } from 'lucide-react';
import { useEffect, useRef, type RefObject } from 'react';

import { Spinner } from '@/components/spinner';
import { cn } from '@/lib/utils';

import type { Copy } from './use-copies';
import { type ChangeView, useGestures } from './use-gestures';
import { type Frame, type Size, type View, boxOf, canMove } from './view-math';

/** Tells the size of an element, now and whenever it changes. */
function useSize(ref: RefObject<HTMLElement | null>, onSize: (size: Size) => void) {
  const latest = useRef(onSize);
  latest.current = onSize;
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect;
      if (width > 0 && height > 0) latest.current({ width, height });
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
}

interface StageProps {
  copy: Copy;
  /** Null until the picture and the size of the window are known. */
  frame: Frame | null;
  alt: string;
  view: View;
  onSize: (size: Size) => void;
  onView: (change: (view: View) => View) => void;
}

/** From this many times its size a picture shows its pixels instead of a blur. */
const PIXELS_SHOWN = 3;

function Drawn({ copy, alt, view, frame }: { copy: Copy & { kind: 'ready' }; alt: string; view: View; frame: Frame }) {
  const { width, height, left, top } = boxOf(view, frame);
  const isEnlarged = width >= copy.width * PIXELS_SHOWN;
  return (
    <img
      src={copy.url}
      alt={alt}
      draggable={false}
      data-testid="viewer-picture"
      className={cn('absolute max-w-none', isEnlarged && '[image-rendering:pixelated]')}
      style={{ width, height, left, top }}
    />
  );
}

export function Stage({ copy, frame, alt, view, onSize, onView }: StageProps) {
  const ref = useRef<HTMLDivElement>(null);
  useSize(ref, onSize);
  const change: ChangeView = (next) => {
    if (frame) onView((now) => next(now, frame));
  };
  const gestures = useGestures(ref, change);
  const isMovable = frame !== null && canMove(view, frame);
  return (
    <div
      ref={ref}
      className={cn(
        'bg-muted relative min-h-0 min-w-0 flex-1 touch-none overflow-hidden select-none',
        isMovable && 'cursor-grab active:cursor-grabbing',
      )}
      data-testid="viewer-stage"
      {...gestures}
    >
      {frame && copy.kind === 'ready' ? <Drawn copy={copy} alt={alt} view={view} frame={frame} /> : null}
      {copy.kind === 'loading' ? (
        <p role="status" className="text-muted-foreground absolute inset-0 grid place-items-center text-sm">
          <span className="flex items-center gap-2">
            <Spinner />
            Loading the picture…
          </span>
        </p>
      ) : null}
      {copy.kind === 'failed' ? (
        <div role="alert" className="absolute inset-0 grid place-content-center justify-items-center gap-2 p-6 text-sm">
          <ImageOff className="text-muted-foreground size-8" aria-hidden="true" />
          <p className="max-w-prose text-center">{copy.message}</p>
        </div>
      ) : null}
    </div>
  );
}
