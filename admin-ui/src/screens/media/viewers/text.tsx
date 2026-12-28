// A file of text, or the start of a long one: always as letters, never as a page, whatever is written in it.
import { FileText } from 'lucide-react';

import { type FileToShow, type ShownProps, lookViewer } from './look/Look';
import { TEXT_READ_BYTES, type TextContents, readContents } from './text/contents';
import type { Table } from './text/table';
import { FILLS } from './window/FullWindow';
import { KEEPS_PLACE } from './window/keep-place';

import { cn } from '@/lib/utils';

async function load({ source, version, type }: FileToShow, signal: AbortSignal): Promise<TextContents> {
  const bytes = await source.read(TEXT_READ_BYTES, signal);
  return readContents({ bytes, size: version.bytes, type });
}

/** A box that scrolls by itself, by the arrow keys too. */
const BOX = cn(
  'max-h-80 overflow-auto rounded-lg border group-data-full/window:max-h-none',
  FILLS,
  'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px]',
);

const CELL = 'max-w-72 min-w-16 border-b px-3 py-1.5 text-left align-top whitespace-pre-wrap wrap-anywhere';

function Rows({ head, rows }: Table) {
  return (
    <table className="min-w-full text-xs">
      <thead>
        <tr>
          {head.map((cell, i) => (
            <th key={i} scope="col" className={cn(CELL, 'bg-muted sticky top-0 font-medium')}>
              {cell}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="[&_tr:last-child_td]:border-0">
        {rows.map((row, i) => (
          <tr key={i}>
            {row.map((cell, j) => (
              <td key={j} className={CELL}>
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Text({ what, name }: ShownProps<TextContents>) {
  return (
    <div
      role="region"
      aria-label={`Contents of ${name}`}
      tabIndex={0}
      className={BOX}
      data-testid="media-text"
      {...KEEPS_PLACE}
    >
      {what.as === 'table' ? (
        <Rows {...what.table} />
      ) : (
        <pre className="mx-auto max-w-[100ch] p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere">{what.text}</pre>
      )}
    </div>
  );
}

export const text = lookViewer<TextContents>({
  noun: 'the text',
  icon: FileText,
  // Of a file of any size only its start is read.
  atOnceBytes: Infinity,
  refuses: () => null,
  isHeavy: false,
  load,
  about: ({ about }) => about,
  Shown: Text,
});
