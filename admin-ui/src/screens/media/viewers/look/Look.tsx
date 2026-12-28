// What viewers share that read a file and then show it: a button that opens it, with the size, or no button where it is
// small enough to be shown at once; the wait, which can be stopped; what is shown, with a line about it and a button
// that closes it; and why it is not shown. A viewer says how its file is read and how it looks (`Shown`).
import type { LucideIcon } from 'lucide-react';
import { type ComponentType, type ReactNode, type RefObject, useCallback, useEffect, useRef } from 'react';

import type { SizedVersion } from '../../../../api/media-types';
import { formatBytes } from '../../../storage/summary-texts';
import { FileMark } from '../../Thumb';
import type { FileSource, FileViewer, ViewerProps } from '../viewer';
import { FullWindow } from '../window/FullWindow';
import { SaveFile } from './SaveFile';
import { type LookState, useLook } from './use-look';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export interface FileToShow {
  source: FileSource;
  version: SizedVersion;
  /** The type its author gave it, in lower case and without a dot. */
  type: string;
}

export interface ShownProps<What> {
  what: What;
  /** The file and its version, for a screen reader. */
  name: string;
  file: FileToShow;
}

export interface LookOf<What> {
  /** "the drawing", after "Look at", "Close" and "Loading". */
  noun: string;
  icon: LucideIcon;
  /** Files up to this size are shown with the details, without a click; the versions in the list always want one. */
  atOnceBytes: number;
  /** Why a file is not offered to be looked at, in words; null when it is. */
  refuses: (bytes: number) => string | null;
  /** To be known before it is opened. */
  warning?: string;
  /** The browser holds one of them at a time. */
  isHeavy: boolean;
  /** Reads and checks the file. A `NotShown` says why it cannot be shown, whoever tries again. */
  load: (file: FileToShow, signal: AbortSignal) => Promise<What>;
  /** What is said above it, such as how much of the file it is. */
  about: (what: What) => string | null;
  Shown: ComponentType<ShownProps<What>>;
}

const Reason = ({ children }: { children: string }) => <p className="text-muted-foreground text-xs">{children}</p>;

type Opener = (open: () => void, ref: RefObject<HTMLButtonElement | null>) => ReactNode;

/** Moves the focus along when the button that had it goes away: to what was opened, or back to the button. */
function useFocus(isClosed: boolean, host: RefObject<HTMLElement | null>, opener: RefObject<HTMLElement | null>) {
  const isWanted = useRef(false);
  useEffect(() => {
    if (!isWanted.current) return;
    isWanted.current = false;
    (isClosed ? opener : host).current?.focus();
  }, [isClosed, host, opener]);
  return () => void (isWanted.current = true);
}

interface FailedProps {
  n: number;
  state: Extract<LookState<unknown>, { is: 'failed' }>;
  onRetry: () => void;
}

function Failed({ n, state: { reason, isFinal }, onRetry }: FailedProps) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-destructive">
        Version {n} is not shown. {reason}
      </span>
      {isFinal ? null : (
        <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

const typeOf = ({ original, ext }: SizedVersion): string => (original ?? ext).toLowerCase();

interface LookProps<What> extends ViewerProps {
  look: LookOf<What>;
  isAtOnce: boolean;
  children: Opener;
}

function Look<What>({ look, isAtOnce, title, version, source, children }: LookProps<What>) {
  const { noun, isHeavy, load, about, Shown } = look;
  const { n } = version;
  const file: FileToShow = { source, version, type: typeOf(version) };
  // A source is of one version, whose file never changes: another object that says the same is no other file.
  const loadThis = useCallback(
    (signal: AbortSignal) => load(file, signal),
    [load, source], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const { state, open, close } = useLook({ load: loadThis, isAtOnce, isHeavy });
  const host = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const moveFocus = useFocus(state.is === 'closed', host, opener);
  const start = () => {
    moveFocus();
    open();
  };
  const stop = () => {
    moveFocus();
    close();
  };
  if (state.is === 'closed') {
    return (
      <div className="grid gap-1.5">
        {children(start, opener)}
        {look.warning === undefined ? null : <Reason>{look.warning}</Reason>}
      </div>
    );
  }
  const isLoading = state.is === 'loading';
  return (
    <FullWindow
      ref={host}
      title={title}
      n={n}
      noun={noun}
      about={state.is === 'shown' ? about(state.what) : isLoading ? <span role="status">Loading {noun}…</span> : null}
      isShown={state.is === 'shown'}
      isBusy={isLoading}
      closeLabel={isLoading ? 'Stop loading' : 'Close'}
      onClose={isAtOnce || state.is === 'failed' ? null : stop}
    >
      {state.is === 'shown' ? <Shown what={state.what} name={`${title}, version ${n}`} file={file} /> : null}
      {state.is === 'failed' ? <Failed n={n} state={state} onRetry={open} /> : null}
    </FullWindow>
  );
}

const TILE = cn(
  'bg-muted hover:bg-accent grid h-40 w-full cursor-pointer place-items-center rounded-lg text-sm',
  'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px]',
);

function currentOf<What>(look: LookOf<What>) {
  return function CurrentFile(props: ViewerProps) {
    const { version, source } = props;
    const refusal = look.refuses(version.bytes);
    if (refusal !== null) {
      return (
        <div className="grid gap-2">
          <FileMark version={version} className="h-24 w-full rounded-lg" />
          <Reason>{refusal}</Reason>
          <SaveFile version={version} source={source} />
        </div>
      );
    }
    return (
      <Look {...props} look={look} isAtOnce={version.bytes <= look.atOnceBytes}>
        {(open, ref) => (
          <button ref={ref} type="button" className={TILE} onClick={open}>
            <span className="grid justify-items-center gap-2">
              <look.icon className="text-muted-foreground size-6" aria-hidden="true" />
              <span className="font-medium">Look at {look.noun}</span>
              <span className="text-muted-foreground text-xs">{formatBytes(version.bytes)}</span>
            </span>
          </button>
        )}
      </Look>
    );
  };
}

function versionOf<What>(look: LookOf<What>) {
  return function VersionFile(props: ViewerProps) {
    const { version } = props;
    const refusal = look.refuses(version.bytes);
    if (refusal !== null) return <Reason>{refusal}</Reason>;
    return (
      <Look {...props} look={look} isAtOnce={false}>
        {(open, ref) => (
          <Button
            ref={ref}
            type="button"
            variant="outline"
            size="sm"
            className="justify-self-start pointer-coarse:h-11"
            onClick={open}
          >
            <look.icon aria-hidden="true" />
            Look at {look.noun}
            <span className="sr-only"> of version {version.n}</span>
            <span className="text-muted-foreground font-normal">{formatBytes(version.bytes)}</span>
          </Button>
        )}
      </Look>
    );
  };
}

export function lookViewer<What>(look: LookOf<What>): FileViewer {
  return { Details: currentOf(look), Version: versionOf(look), versionPlace: 'below', note: null };
}

/** For `refuses`: only the size stands in the way. */
export const upTo =
  (most: number, files: string) =>
  (bytes: number): string | null =>
    bytes > most ? `${files} up to ${formatBytes(most)} are shown here. This one is only downloaded.` : null;
