// The alt text of a picture: one text, or one for each language, or none on purpose.
import { X } from 'lucide-react';
import { useId } from 'react';

import type { AltRow } from './alt-rows';

import { FieldHelp } from '@/components/fields';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const TEXT_MAX = 2000;

const TEXTAREA = cn(
  'border-input bg-card min-h-18 w-full rounded-md border px-3 py-2 text-sm outline-none',
  'focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]',
);

interface AltFieldsProps {
  rows: AltRow[];
  setRows: (rows: AltRow[]) => void;
  isDecoration: boolean;
  setIsDecoration: (isDecoration: boolean) => void;
}

export function AltFields({ rows, setRows, isDecoration, setIsDecoration }: AltFieldsProps) {
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1.5 text-sm font-medium">Alt text</legend>
      {isDecoration ? null : <AltRows rows={rows} setRows={setRows} />}
      <label className="flex w-fit items-center gap-2 text-sm pointer-coarse:min-h-11">
        <Checkbox checked={isDecoration} onChange={(event) => setIsDecoration(event.target.checked)} />
        Only decoration: it needs no alt text
      </label>
    </fieldset>
  );
}

function AltRows({ rows, setRows }: Pick<AltFieldsProps, 'rows' | 'setRows'>) {
  const id = useId();
  const patch = (at: number, change: Partial<AltRow>) =>
    setRows(rows.map((row, i) => (i === at ? { ...row, ...change } : row)));
  const hasLanguages = rows.length > 1 || rows[0]?.language !== '';
  return (
    <>
      {rows.map((row, at) => (
        // The rows have no identity of their own: the place in the list is what a person sees.
        <div key={at} className="flex items-start gap-2">
          {hasLanguages ? (
            <Input
              className="w-20 shrink-0"
              aria-label={`Language of alt text ${at + 1}`}
              placeholder="en"
              value={row.language}
              onChange={(event) => patch(at, { language: event.target.value })}
            />
          ) : null}
          <textarea
            className={TEXTAREA}
            aria-label={row.language ? `Alt text (${row.language})` : 'Alt text'}
            aria-describedby={`${id}-help`}
            maxLength={TEXT_MAX}
            value={row.text}
            onChange={(event) => patch(at, { text: event.target.value })}
          />
          {rows.length > 1 ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Remove alt text ${row.language || at + 1}`}
              onClick={() => setRows(rows.filter((_, i) => i !== at))}
            >
              <X aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      ))}
      <FieldHelp id={`${id}-help`}>What the picture shows, for people who do not see it.</FieldHelp>
      <button
        type="button"
        className={cn(textButtonClass, 'w-fit text-sm')}
        onClick={() => setRows([...rows, { language: '', text: '' }])}
      >
        Add a language
      </button>
    </>
  );
}
