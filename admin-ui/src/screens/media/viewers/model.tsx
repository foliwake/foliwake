// A model (.glb) to turn and look at. Nothing of it, nor of the library that draws it, is fetched before a person asks.
import { Box } from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef } from 'react';

import { formatBytes } from '../../storage/summary-texts';
import { FileMark } from '../Thumb';
import { ModelBar, onModelKey } from './model/ModelBar';
import { MODEL_MAX_BYTES } from './model/limits';
import { type ModelState, useModel } from './model/use-model';
import type { FileViewer, ViewerProps } from './viewer';
import { FILLS, FullWindow } from './window/FullWindow';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** A middle grey, in the light and in the dark dashboard: white and black models are both seen on it. */
const FRAME = cn(
  'relative overflow-hidden rounded-lg border bg-linear-to-b from-[#c3c8c5] to-[#8f9693]',
  'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px]',
);

interface StageProps {
  host: RefObject<HTMLDivElement | null>;
  name: string;
  state: ModelState;
  describedBy: string;
  className: string;
}

/** The place the model is drawn in; without a model it takes no room. */
function ModelStage({ host, name, state, describedBy, className }: StageProps) {
  const isOpen = state.is === 'loading' || state.is === 'shown';
  useWheelInFocusOnly(host);
  return (
    <div
      ref={host}
      role="application"
      aria-label={`${name} in 3D. The arrow keys turn it, + and - zoom, 0 shows all of it.`}
      aria-describedby={describedBy}
      aria-busy={state.is === 'loading'}
      tabIndex={0}
      hidden={!isOpen}
      className={cn(FRAME, className)}
      data-testid="media-model"
      onKeyDown={(event) => state.is === 'shown' && onModelKey(event, state.controls)}
    >
      {state.is === 'loading' ? (
        <p role="status" className="absolute inset-0 grid place-items-center text-sm text-[#17201b]">
          Loading the model…
        </p>
      ) : null}
    </div>
  );
}

/** The wheel zooms a model that has the focus or the whole window; over any other one it moves the page. */
function useWheelInFocusOnly(host: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    const onWheel = (event: WheelEvent) => {
      const isPinch = event.ctrlKey;
      const isAlone = element.closest('[data-full]') !== null;
      if (!isPinch && !isAlone && document.activeElement !== element) event.stopPropagation();
    };
    element.addEventListener('wheel', onWheel, { capture: true, passive: true });
    return () => element.removeEventListener('wheel', onWheel, { capture: true });
  }, [host]);
}

type Focused = RefObject<HTMLElement | null>;

/** Whether the focus was on something that went away with the change of the page. */
const isFocusLost = (host: HTMLElement | null): boolean =>
  document.activeElement === document.body || document.activeElement === host;

/**
 * Moves the focus along when what had it goes away: to the model that was opened, back to the button that opens it, or
 * to the one for another try. A model that fails by itself takes the focus from nothing else.
 */
function useFocus(state: ModelState, { host, opener, again }: Record<'host' | 'opener' | 'again', Focused>) {
  const isWanted = useRef(false);
  // Before the browser itself moves the focus away from what is hidden now.
  useLayoutEffect(() => {
    const isMoved = isWanted.current;
    isWanted.current = false;
    if (state.is === 'failed' && (isMoved || isFocusLost(host.current))) again.current?.focus();
    else if (isMoved) (state.is === 'closed' ? opener : host).current?.focus();
  }, [state, host, opener, again]);
  return () => void (isWanted.current = true);
}

interface LookProps extends ViewerProps {
  frame: string;
  /** The button that opens the model. */
  children: (open: () => void, ref: RefObject<HTMLButtonElement | null>) => ReactNode;
}

function Look({ item, title, version, source, frame, children }: LookProps) {
  const host = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const again = useRef<HTMLButtonElement>(null);
  const contents = useId();
  const { state, open, close } = useModel({ item, source }, host);
  const moveFocus = useFocus(state, { host, opener, again });
  const start = () => {
    moveFocus();
    open();
  };
  const stop = () => {
    moveFocus();
    close();
  };
  const name = `${title}, version ${version.n}`;
  return (
    <FullWindow
      ref={dialog}
      title={title}
      n={version.n}
      noun="the model"
      isShown={state.is === 'shown'}
      onClose={state.is === 'shown' ? stop : null}
    >
      {state.is === 'closed' ? children(start, opener) : null}
      <ModelStage host={host} name={name} state={state} describedBy={contents} className={cn(frame, FILLS)} />
      {state.is === 'loading' ? (
        <Button type="button" variant="ghost" className="justify-self-end pointer-coarse:h-11" onClick={stop}>
          Stop loading
        </Button>
      ) : null}
      {state.is === 'shown' ? <ModelBar model={state.controls} /> : null}
      <p id={contents} className="text-muted-foreground text-xs empty:hidden" data-testid="media-model-contents">
        {state.is === 'shown' ? state.contents : null}
      </p>
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm empty:hidden">
        {state.is === 'failed' ? (
          <>
            <span className="text-destructive">
              Version {version.n} is not shown. {state.reason}
            </span>
            <Button
              ref={again}
              type="button"
              variant="outline"
              size="sm"
              className="pointer-coarse:h-11"
              onClick={start}
            >
              Try again
            </Button>
          </>
        ) : null}
      </div>
    </FullWindow>
  );
}

const LOOK = 'Look at the model';
const isTooLarge = ({ version }: ViewerProps): boolean => version.bytes > MODEL_MAX_BYTES;

function TooLarge() {
  return (
    <p className="text-muted-foreground text-xs">
      Models up to {formatBytes(MODEL_MAX_BYTES)} are shown here. Download this one to look at it in another program.
    </p>
  );
}

const TILE = cn(
  'bg-muted hover:bg-accent grid h-40 w-full cursor-pointer place-items-center rounded-lg text-sm',
  'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px]',
);

function CurrentModel(props: ViewerProps) {
  const { version } = props;
  if (isTooLarge(props)) {
    return (
      <div className="grid gap-2">
        <FileMark version={version} className="h-24 w-full rounded-lg" />
        <TooLarge />
      </div>
    );
  }
  return (
    <Look {...props} frame="h-80 max-sm:h-64">
      {(open, ref) => (
        <button ref={ref} type="button" className={TILE} onClick={open}>
          <span className="grid justify-items-center gap-2">
            <Box className="text-muted-foreground size-6" aria-hidden="true" />
            <span className="font-medium">{LOOK}</span>
            <span className="text-muted-foreground text-xs">{formatBytes(version.bytes)}</span>
          </span>
        </button>
      )}
    </Look>
  );
}

function VersionModel(props: ViewerProps) {
  const { version } = props;
  if (isTooLarge(props)) return <TooLarge />;
  return (
    <Look {...props} frame="h-64">
      {(open, ref) => (
        <Button
          ref={ref}
          type="button"
          variant="outline"
          size="sm"
          className="justify-self-start pointer-coarse:h-11"
          onClick={open}
        >
          <Box aria-hidden="true" />
          {LOOK}
          <span className="sr-only"> of version {version.n}</span>
          <span className="text-muted-foreground font-normal">{formatBytes(version.bytes)}</span>
        </Button>
      )}
    </Look>
  );
}

export const model: FileViewer = {
  Details: CurrentModel,
  Version: VersionModel,
  versionPlace: 'below',
  note: null,
};
