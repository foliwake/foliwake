// Leaf controls of the engine-owned settings form (SchemaForm.tsx): a select for an enum, a checkbox for a
// boolean, and the help text a field gets from its schema.
import { useId, type ReactNode } from 'react';

import type { FieldErrors, FieldSchema } from './schema';

import { FieldError, FieldHelp, FieldLabel } from '@/components/fields';
import { Checkbox } from '@/components/ui/checkbox';
import { NativeSelect } from '@/components/ui/native-select';

const KIND_HELP: Record<string, string> = {
  'server-path': 'A path on the machine running Foliwake (or inside its container), not on this browser’s computer.',
  url: 'Full address including https://.',
};

export function helpFor(schema: FieldSchema): ReactNode {
  const parts: string[] = [];
  if (schema.description) parts.push(schema.description);
  if (schema.type === 'string' && schema.kind) parts.push(KIND_HELP[schema.kind] ?? '');
  if (schema.type === 'integer' && (schema.minimum !== undefined || schema.maximum !== undefined)) {
    parts.push(`Allowed: ${schema.minimum ?? '…'}–${schema.maximum ?? '…'}.`);
  }
  if (schema.type === 'array' && (schema.minItems !== undefined || schema.maxItems !== undefined)) {
    parts.push(`${schema.minItems ?? 0}–${schema.maxItems ?? 'any number of'} item(s).`);
  }
  return parts.filter(Boolean).join(' ') || undefined;
}

export interface FieldProps {
  schema: FieldSchema;
  name: string;
  label: string;
  path: string;
  value: unknown;
  required: boolean;
  errors: FieldErrors;
  onChange: (value: unknown) => void;
}

export function SelectField({
  label,
  path,
  value,
  required,
  errors,
  onChange,
  schema,
  name,
}: FieldProps & { schema: { enum: (string | number)[] } & FieldSchema }) {
  const id = useId();
  const error = errors[path];
  const help = helpFor(schema);
  const options = schema.enum;
  return (
    <div className="grid gap-1.5" data-slot="field" data-invalid={error ? true : undefined}>
      <FieldLabel htmlFor={id} required={required}>
        {label}
      </FieldLabel>
      <NativeSelect
        className="w-full"
        id={id}
        name={name}
        data-path={path}
        value={value === undefined || value === null ? '' : String(value)}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={[help ? `${id}-help` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined}
        onChange={(event) => {
          const raw = event.target.value;
          if (raw === '') onChange(undefined);
          else onChange(schema.type === 'integer' ? Number(raw) : raw);
        }}
      >
        {!required ? <option value="">— Not set —</option> : null}
        {options.map((option, index) => (
          <option key={String(option)} value={String(option)}>
            {String(option)}
          </option>
        ))}
      </NativeSelect>
      {help ? <FieldHelp id={`${id}-help`}>{help}</FieldHelp> : null}
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </div>
  );
}

export function BooleanField({ label, path, value, errors, onChange, schema, name }: FieldProps) {
  const id = useId();
  const error = errors[path];
  const help = helpFor(schema);
  return (
    <div className="flex items-start gap-2.5" data-slot="field" data-invalid={error ? true : undefined}>
      <Checkbox
        id={id}
        className="mt-0.5"
        name={name}
        data-path={path}
        checked={value === true}
        aria-describedby={help ? `${id}-help` : undefined}
        onChange={(event) => onChange(event.target.checked)}
      />
      <div className="grid gap-1">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {help ? <FieldHelp id={`${id}-help`}>{help}</FieldHelp> : null}
        {error ? <FieldError>{error}</FieldError> : null}
      </div>
    </div>
  );
}
