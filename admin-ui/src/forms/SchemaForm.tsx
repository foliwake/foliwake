// Engine-owned generic form controls rendered from a plugin's declarative
// `configSchema` (plugin contract §3). No plugin
// browser code and no provider-specific branches: every plugin, bundled or
// community, gets the same controls for the same schema vocabulary.
import { useId, type ReactNode } from 'react';

import { isSupported, defaultValue, type ArraySchema, type FieldErrors, type FieldSchema, type ObjectSchema } from './schema';

import { FieldError, FieldHelp, FieldLabel, TextField } from '@/components/fields';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { NativeSelect } from '@/components/ui/native-select';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

/** A group of settings (an object or a list): a bordered fieldset. */
const groupClass = 'grid gap-3 rounded-lg border p-4';

function Legend({ required, children }: { required: boolean; children: ReactNode }) {
  return (
    <legend className="px-1 text-sm font-semibold">
      {children}
      {required ? (
        <span className="text-destructive" aria-hidden="true">
          {' '}
          *
        </span>
      ) : null}
    </legend>
  );
}

const KIND_HELP: Record<string, string> = {
  'server-path': 'A path on the machine running Foliwake (or inside its container), not on this browser’s computer.',
  url: 'Full address including https://.',
};

function helpFor(schema: FieldSchema): ReactNode {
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

const join = (path: string, key: string | number) => (path ? `${path}.${key}` : String(key));

interface FieldProps {
  schema: FieldSchema;
  name: string;
  label: string;
  path: string;
  value: unknown;
  required: boolean;
  errors: FieldErrors;
  onChange: (value: unknown) => void;
}

function SelectField({ label, path, value, required, errors, onChange, schema, name }: FieldProps & { schema: { enum: (string | number)[] } & FieldSchema }) {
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

function BooleanField({ label, path, value, errors, onChange, schema, name }: FieldProps) {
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

function ArrayField({ label, path, value, required, errors, onChange, schema }: FieldProps & { schema: ArraySchema }) {
  const items = Array.isArray(value) ? value : [];
  const max = schema.maxItems ?? Infinity;
  const help = helpFor(schema);
  const error = errors[path];
  return (
    <fieldset className={groupClass} data-path={path} data-invalid={error ? true : undefined}>
      <Legend required={required}>{label}</Legend>
      {help ? <FieldHelp>{help}</FieldHelp> : null}
      {items.length === 0 ? <p className="text-muted-foreground text-sm">No items.</p> : null}
      {items.map((item, index) => (
        <div className="flex items-end gap-2 [&>*:first-child]:flex-1" key={index}>
          <SchemaField
            schema={schema.items}
            name={`${path}.${index}`}
            label={`${schema.items.title ?? 'Item'} ${index + 1}`}
            path={join(path, index)}
            value={item}
            required
            errors={errors}
            onChange={(next) => onChange(items.map((old, i) => (i === index ? next : old)))}
          />
          <button type="button" className={cn(textButtonClass, 'pb-2 text-sm')} onClick={() => onChange(items.filter((_, i) => i !== index))}>
            Remove<span className="sr-only"> {label} item {index + 1}</span>
          </button>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-fit"
        disabled={items.length >= max}
        onClick={() => onChange([...items, defaultValue(schema.items) ?? ''])}
      >
        Add item<span className="sr-only"> to {label}</span>
      </Button>
      {error ? <FieldError>{error}</FieldError> : null}
    </fieldset>
  );
}

export function SchemaField(props: FieldProps) {
  const { schema, label, path, value, required, errors, onChange, name } = props;
  if (!isSupported(schema)) {
    return (
      <div className="grid gap-1">
        <span className="text-sm font-medium">{label}</span>
        <FieldHelp>This setting uses a type the dashboard cannot edit. Change it with the CLI.</FieldHelp>
      </div>
    );
  }
  switch (schema.type) {
    case 'string':
      if (schema.enum) return <SelectField {...props} schema={{ ...schema, enum: schema.enum }} />;
      return (
        <div data-path={path}>
          <TextField
            label={label}
            name={name}
            value={typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)}
            onChange={(next) => onChange(next)}
            help={helpFor(schema)}
            error={errors[path]}
            required={required}
            mono={schema.kind === 'server-path'}
            type={schema.kind === 'url' ? 'url' : 'text'}
            minLength={schema.minLength}
            maxLength={schema.maxLength}
          />
        </div>
      );
    case 'integer':
      if (schema.enum) return <SelectField {...props} schema={{ ...schema, enum: schema.enum }} />;
      return (
        <div data-path={path}>
          <TextField
            label={label}
            name={name}
            type="number"
            value={value === undefined || value === null ? '' : String(value)}
            onChange={(next) => {
              if (next.trim() === '') onChange(undefined);
              else {
                const number = Number(next);
                onChange(Number.isFinite(number) ? number : next);
              }
            }}
            help={helpFor(schema)}
            error={errors[path]}
            required={required}
            min={schema.minimum}
            max={schema.maximum}
          />
        </div>
      );
    case 'boolean':
      return <BooleanField {...props} />;
    case 'array':
      return <ArrayField {...props} schema={schema} />;
    case 'object':
      return (
        <fieldset className={groupClass} data-path={path}>
          <Legend required={required}>{label}</Legend>
          {schema.description ? <FieldHelp>{schema.description}</FieldHelp> : null}
          {errors[path] ? <FieldError>{errors[path]}</FieldError> : null}
          <SchemaFields schema={schema} value={value} path={path} errors={errors} onChange={onChange} />
        </fieldset>
      );
  }
}

/** All properties of an object schema, in schema order. */
export function SchemaFields({
  schema,
  value,
  path,
  errors,
  onChange,
}: {
  schema: ObjectSchema;
  value: unknown;
  path: string;
  errors: FieldErrors;
  onChange: (value: Record<string, unknown>) => void;
}) {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const required = new Set(schema.required ?? []);
  const unknownKeys = Object.keys(record).filter((key) => !(key in schema.properties));
  return (
    <>
      {Object.entries(schema.properties).map(([key, child]) => (
        <SchemaField
          key={key}
          schema={child}
          name={join(path, key)}
          label={child.title ?? key}
          path={join(path, key)}
          value={record[key]}
          required={required.has(key)}
          errors={errors}
          onChange={(next) => {
            const copy = { ...record };
            if (next === undefined) delete copy[key];
            else copy[key] = next;
            onChange(copy);
          }}
        />
      ))}
      {unknownKeys.map((key) => (
        <div className="grid justify-items-start gap-1" key={key} data-path={join(path, key)} data-invalid>
          <span className="text-sm font-medium">{key}</span>
          <FieldError>{errors[join(path, key)] ?? 'Not part of this plugin’s settings.'}</FieldError>
          <button
            type="button"
            className={textButtonClass}
            onClick={() => {
              const copy = { ...record };
              delete copy[key];
              onChange(copy);
            }}
          >
            Remove “{key}”
          </button>
        </div>
      ))}
    </>
  );
}
