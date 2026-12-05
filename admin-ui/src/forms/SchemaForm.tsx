// Engine-owned generic form controls rendered from a plugin's declarative
// `configSchema` (plugin contract §3). No plugin
// browser code and no provider-specific branches: every plugin, bundled or
// community, gets the same controls for the same schema vocabulary.
import type { ReactNode } from 'react';

import { BooleanField, SelectField, helpFor, type FieldProps } from './controls';
import { OptionalFields, needsShowing } from './OptionalFields';
import {
  hasValue,
  isSupported,
  defaultValue,
  type ArraySchema,
  type FieldErrors,
  type FieldSchema,
  type ObjectSchema,
} from './schema';

import { FieldError, FieldHelp, TextField } from '@/components/fields';
import { Button } from '@/components/ui/button';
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

const join = (path: string, key: string | number) => (path ? `${path}.${key}` : String(key));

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
          {/* An optional group's own required fields are required only once the group is used. */}
          <SchemaFields
            schema={schema}
            value={value}
            path={path}
            errors={errors}
            onChange={onChange}
            used={required || hasValue(value)}
          />
        </fieldset>
      );
  }
}

/**
 * All properties of an object schema, in schema order. `split`: the required ones, then the optional ones
 * under «More settings». `used`: false for an optional group nobody filled in, whose fields are not required.
 */
export function SchemaFields({
  schema,
  value,
  path,
  errors,
  onChange,
  split = false,
  used = true,
}: {
  schema: ObjectSchema;
  value: unknown;
  path: string;
  errors: FieldErrors;
  onChange: (value: Record<string, unknown>) => void;
  split?: boolean;
  used?: boolean;
}) {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const required = new Set(schema.required ?? []);
  const unknownKeys = Object.keys(record).filter((key) => !(key in schema.properties));
  const field = ([key, child]: [string, FieldSchema]) => (
    <SchemaField
      key={key}
      schema={child}
      name={join(path, key)}
      label={child.title ?? key}
      path={join(path, key)}
      value={record[key]}
      required={used && required.has(key)}
      errors={errors}
      onChange={(next) => {
        const copy = { ...record };
        if (next === undefined) delete copy[key];
        else copy[key] = next;
        onChange(copy);
      }}
    />
  );
  const entries = Object.entries(schema.properties);
  const optional = split ? entries.filter(([key]) => !required.has(key)) : [];
  return (
    <>
      {entries.filter((entry) => !optional.includes(entry)).map(field)}
      <OptionalFields
        label="More settings"
        count={optional.length}
        open={optional.some(([key]) => needsShowing(record[key], errors, join(path, key)))}
        testId="optional-settings"
      >
        {optional.map(field)}
      </OptionalFields>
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
