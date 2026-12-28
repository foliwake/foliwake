// A PDF in the browser's own viewer, in a frame. The frame gets the bytes from an address of this page, whose type is
// set here: a file that is no PDF is never opened as what it is. No `sandbox` on the frame: Chrome and Safari then show
// no PDF at all. What the dashboard's policy allows for it is in src/admin/security-headers.ts.
import { FileText } from 'lucide-react';

import { type FileToShow, type ShownProps, lookViewer, upTo } from './look/Look';
import { NotShown } from './look/problem';
import { SaveFile } from './look/SaveFile';
import { useBlobAddress } from './look/use-blob-address';

const PDF_MAX_BYTES = 50_000_000;
const PDF_START = '%PDF-';

function isPdf(bytes: Uint8Array): boolean {
  return new TextDecoder('latin1').decode(bytes.subarray(0, PDF_START.length)) === PDF_START;
}

async function load({ source }: FileToShow, signal: AbortSignal): Promise<Blob> {
  const bytes = await source.read(PDF_MAX_BYTES, signal);
  if (!isPdf(bytes)) throw new NotShown('The file is damaged, or it is no PDF.');
  return new Blob([bytes], { type: 'application/pdf' });
}

/** For the viewers that take it: the width of the page fills the frame, and no list of pages takes a part of it. */
const VIEW = '#navpanes=0&pagemode=none&view=FitH';

function Pdf({ what, name, file: { source, version } }: ShownProps<Blob>) {
  const address = useBlobAddress(what);
  return (
    <>
      {address === null ? null : (
        <iframe
          src={`${address}${VIEW}`}
          title={name}
          className="bg-muted h-[70dvh] w-full rounded-lg border"
          data-testid="media-pdf"
        />
      )}
      <p className="text-muted-foreground text-xs">
        Some phones show the first page only, or nothing. Then download the file.
      </p>
      <SaveFile version={version} source={source} />
    </>
  );
}

const NO_VIEWER = 'This browser shows no PDF in a page. Download the file to read it.';
const isTooLarge = upTo(PDF_MAX_BYTES, 'PDFs');

export const pdf = lookViewer<Blob>({
  noun: 'the PDF',
  icon: FileText,
  atOnceBytes: 0,
  refuses: (bytes) => (navigator.pdfViewerEnabled ? isTooLarge(bytes) : NO_VIEWER),
  isHeavy: true,
  load,
  about: () => null,
  Shown: Pdf,
});
