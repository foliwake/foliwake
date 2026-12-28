// The download of a file, where a viewer cannot show it.
import { Download } from 'lucide-react';
import { useState } from 'react';

import type { SizedVersion } from '../../../../api/media-types';
import { isTooLargeToDownload } from '../../file-kind';
import { failureOf } from '../../use-answer';
import type { FileSource } from '../viewer';

import { Button } from '@/components/ui/button';

interface SaveFileProps {
  version: SizedVersion;
  source: FileSource;
}

export function SaveFile({ version, source }: SaveFileProps) {
  const [isBusy, setIsBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (isTooLargeToDownload(version)) return null;
  const save = async () => {
    setIsBusy(true);
    setProblem(null);
    await source.save().catch((error: unknown) => setProblem(failureOf(error).message));
    setIsBusy(false);
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="pointer-coarse:h-11"
        aria-busy={isBusy}
        disabled={isBusy}
        onClick={() => void save()}
      >
        <Download aria-hidden="true" />
        Download the file
      </Button>
      <p role="alert" className="text-destructive empty:hidden">
        {problem === null ? null : `It was not downloaded. ${problem}`}
      </p>
    </div>
  );
}
