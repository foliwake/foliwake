// The controls under the picture: the next one of the list, its version, the comparison and the zoom.
import { ChevronLeft, ChevronRight, Columns2, Maximize, Minus, Plus } from 'lucide-react';
import type { ReactNode } from 'react';

import type { MediaItem } from '../../../api/media-types';
import { type Pair, numbersOf } from './version-pair';

import { Button } from '@/components/ui/button';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';

const TOUCH = 'pointer-coarse:size-11';

interface StepButtonProps {
  label: string;
  onClick: (() => void) | null;
  children: ReactNode;
}

function IconButton({ label, onClick, children }: StepButtonProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={TOUCH}
      aria-label={label}
      title={label}
      // Not `disabled`: at the end of the list the button keeps the focus.
      aria-disabled={onClick === null}
      onClick={() => onClick?.()}
    >
      {children}
    </Button>
  );
}

interface StepsProps {
  place: number | null;
  total: number;
  previous: (() => void) | null;
  next: (() => void) | null;
}

export function Steps({ place, total, previous, next }: StepsProps) {
  if (place === null) return null;
  return (
    <div
      role="group"
      aria-label="Pictures of the list"
      className="flex items-center gap-1 [&_[aria-disabled=true]]:opacity-40"
    >
      <IconButton label="Previous picture" onClick={previous}>
        <ChevronLeft aria-hidden="true" />
      </IconButton>
      <span className="text-sm tabular-nums">
        {place} of {total}
      </span>
      <IconButton label="Next picture" onClick={next}>
        <ChevronRight aria-hidden="true" />
      </IconButton>
    </div>
  );
}

interface VersionSelectProps {
  item: MediaItem;
  label: string;
  n: number;
  onPick: (n: number) => void;
}

export function VersionSelect({ item, label, n, onPick }: VersionSelectProps) {
  return (
    <NativeSelect
      aria-label={label}
      value={n}
      className="pointer-coarse:h-11"
      onChange={(event) => onPick(Number(event.target.value))}
    >
      {numbersOf(item)
        .toReversed()
        .map((each) => (
          <NativeSelectOption key={each} value={each}>
            {each === item.current ? `Version ${each} (current)` : `Version ${each}`}
          </NativeSelectOption>
        ))}
    </NativeSelect>
  );
}

/** The two compared versions in one place, one after the other. */
export function Turns({ pair, n, onTurn }: { pair: Pair; n: number; onTurn: (n: number) => void }) {
  return (
    <div role="group" aria-label="Compared versions" className="inline-flex rounded-md border">
      {[pair.left, pair.right].map((each) => (
        <Button
          key={each}
          type="button"
          variant={each === n ? 'secondary' : 'ghost'}
          className="pointer-coarse:h-11"
          aria-pressed={each === n}
          onClick={() => onTurn(each)}
        >
          Version {each}
        </Button>
      ))}
    </div>
  );
}

export function CompareButton({ isOn, onClick }: { isOn: boolean; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant={isOn ? 'secondary' : 'outline'}
      className="pointer-coarse:h-11"
      aria-pressed={isOn}
      onClick={onClick}
    >
      <Columns2 aria-hidden="true" />
      <span>
        Compare<span className="max-sm:sr-only"> versions</span>
      </span>
    </Button>
  );
}

interface ZoomProps {
  /** 100 is one pixel of the picture for one of the screen; null before the picture is there. */
  percent: number | null;
  isFit: boolean;
  /** The version the number and 1:1 are about. */
  n: number;
  /** It is smaller than its original. */
  isReduced: boolean;
  onStep: (direction: 1 | -1) => void;
  onFit: () => void;
  onReal: () => void;
}

export function Zoom({ n, percent, isFit, isReduced, onStep, onFit, onReal }: ZoomProps) {
  const real = `1:1, ${isReduced ? 'every pixel of the reduced copy' : 'the real size'} of version ${n}`;
  return (
    <div role="group" aria-label="Zoom" className="flex items-center gap-1">
      <IconButton label="Zoom out" onClick={() => onStep(-1)}>
        <Minus aria-hidden="true" />
      </IconButton>
      <span className="w-12 text-center text-sm tabular-nums" data-testid="viewer-zoom">
        {percent === null ? '–' : `${percent}%`}
      </span>
      <IconButton label="Zoom in" onClick={() => onStep(1)}>
        <Plus aria-hidden="true" />
      </IconButton>
      <Button
        type="button"
        variant={isFit ? 'secondary' : 'ghost'}
        className="pointer-coarse:h-11"
        aria-pressed={isFit}
        onClick={onFit}
      >
        <Maximize aria-hidden="true" />
        Fit
      </Button>
      <Button
        type="button"
        variant={percent === 100 && !isFit ? 'secondary' : 'ghost'}
        className="pointer-coarse:h-11"
        aria-pressed={percent === 100}
        aria-label={real}
        title={real}
        onClick={onReal}
      >
        1:1
      </Button>
    </div>
  );
}
