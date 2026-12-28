// The original of a version, to keep: the very file that was uploaded, under a name that says the picture and version.
import { Download } from 'lucide-react';
import { useState } from 'react';

import { original } from '../../api/media-files';
import { useApp } from '../../app-context';
import { failureOf } from './use-answer';

import { Button } from '@/components/ui/button';

/** Gives a file to the browser, which saves it as it saves any download. */
function save({ name, blob }: { name: string; blob: Blob }): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  // The browser reads the address after the click.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

interface Problem {
  item: string;
  version: number;
  text: string;
}

export interface Downloading {
  /** The version on its way. */
  busy: number | null;
  problem: Problem | null;
  start: (item: string, version: number) => void;
}

export function useDownload(site: string): Downloading {
  const { api } = useApp();
  const [state, setState] = useState<Omit<Downloading, 'start'>>({ busy: null, problem: null });
  const start = (item: string, version: number) => {
    setState({ busy: version, problem: null });
    original(api, { site, item, version }).then(
      (file) => {
        save(file);
        setState({ busy: null, problem: null });
      },
      (error: unknown) => {
        const text = `Version ${version} was not downloaded. ${failureOf(error).message}`;
        setState({ busy: null, problem: { item, version, text } });
      },
    );
  };
  return { ...state, start };
}

interface DownloadButtonProps {
  download: Downloading;
  item: string;
  version: number;
  /** With its words beside the icon, where there is room. */
  isWide?: boolean;
  /** The page would hold the whole file: it is not downloaded here. */
  isTooLarge?: boolean;
}

const TOO_LARGE = 'This file is too large to be downloaded on this page.';

export function DownloadButton({ download, item, version, isWide = false, isTooLarge = false }: DownloadButtonProps) {
  const label = isTooLarge ? TOO_LARGE : `Download the original of version ${version}`;
  return (
    <Button
      type="button"
      variant={isWide ? 'outline' : 'ghost'}
      size="sm"
      className="pointer-coarse:h-11 pointer-coarse:min-w-11"
      aria-label={label}
      title={label}
      aria-busy={download.busy === version}
      disabled={isTooLarge || download.busy !== null}
      onClick={() => download.start(item, version)}
    >
      <Download aria-hidden="true" />
      {isWide ? <span className="max-sm:sr-only">Original of version {version}</span> : null}
    </Button>
  );
}

interface DownloadProblemProps {
  download: Downloading;
  /** Only what went wrong with this file, where one is shown at a time. */
  of?: { item: string; version: number };
}

export function DownloadProblem({ download: { problem }, of }: DownloadProblemProps) {
  const isAbout = of === undefined || (problem?.item === of.item && problem.version === of.version);
  return (
    <p role="alert" className="text-destructive w-full text-sm empty:hidden" data-testid="download-problem">
      {isAbout ? problem?.text : null}
    </p>
  );
}
