// Form fields of the settings screens: a labelled input with help and an inline error, a credential
// reference (an environment-variable NAME, never a value) and the summary of a refused save.
import { CircleAlert, Lock } from 'lucide-react';
import { useId, type ReactNode } from 'react';

import { cn } from '@/lib/utils';

import { Alert, AlertDescription, AlertTitle } from './ui/alert';
import { Badge } from './ui/badge';
import { Input } from './ui/input';

interface TextFieldProps {
  label: string;
  name: string;
  value: string;
  onChange?: (value: string) => void;
  help?: ReactNode;
  error?: string | undefined;
  readOnly?: boolean;
  readOnlyReason?: string;
  required?: boolean;
  mono?: boolean;
  type?: 'text' | 'url' | 'number';
  placeholder?: string;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
}

/** The label of a field, with the required mark and the "Fixed" mark of a read-only field. */
export function FieldLabel({
  htmlFor,
  children,
  required,
  fixed,
}: {
  htmlFor: string;
  children: ReactNode;
  required?: boolean | undefined;
  fixed?: boolean | undefined;
}) {
  return (
    <label className="flex items-center gap-1 text-sm font-medium" htmlFor={htmlFor}>
      {children}
      {required ? (
        <span className="text-destructive" aria-hidden="true">
          {' '}
          *
        </span>
      ) : null}
      {fixed ? (
        <span className="text-muted-foreground ml-2 inline-flex items-center gap-1 text-[11px] font-semibold">
          <Lock className="size-3" aria-hidden="true" />
          <span>Fixed</span>
        </span>
      ) : null}
    </label>
  );
}

/** A field's help line. */
export function FieldHelp({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <small className="text-muted-foreground block text-xs" id={id}>
      {children}
    </small>
  );
}

/** A field's error line (data-slot="field-error": what the browser tests look for). */
export function FieldError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <small className="text-destructive block text-xs font-medium" id={id} data-slot="field-error">
      {children}
    </small>
  );
}

/** Labelled input with help text and an inline error (aria-invalid + aria-describedby). */
export function TextField(props: TextFieldProps) {
  const id = useId();
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  const describedBy = [props.help || props.readOnlyReason ? helpId : '', props.error ? errorId : ''].filter(Boolean).join(' ') || undefined;
  return (
    <div className="grid gap-1.5" data-slot="field" data-invalid={props.error ? true : undefined}>
      <FieldLabel htmlFor={id} required={props.required} fixed={props.readOnly}>
        {props.label}
      </FieldLabel>
      <Input
        id={id}
        name={props.name}
        className={cn(props.mono && 'font-mono text-xs', props.readOnly && 'bg-muted text-muted-foreground')}
        type={props.type ?? 'text'}
        value={props.value}
        onChange={(event) => props.onChange?.(event.target.value)}
        readOnly={props.readOnly}
        aria-readonly={props.readOnly || undefined}
        required={props.required}
        aria-invalid={props.error ? true : undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        spellCheck={false}
        placeholder={props.placeholder}
        min={props.min}
        max={props.max}
        minLength={props.minLength}
        maxLength={props.maxLength}
      />
      {props.help || props.readOnlyReason ? <FieldHelp id={helpId}>{props.readOnlyReason ?? props.help}</FieldHelp> : null}
      {props.error ? <FieldError id={errorId}>{props.error}</FieldError> : null}
    </div>
  );
}

interface CredentialFieldProps {
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  status: 'set' | 'missing' | null;
  savedName: string | null;
  error?: string | undefined;
  required?: boolean;
  help?: ReactNode;
}

/** Credential reference: env-var NAME input + set/missing status. Never a value. */
export function CredentialField({ label, name, value, onChange, status, savedName, error, required, help }: CredentialFieldProps) {
  const changed = (savedName ?? '') !== value;
  let badge: ReactNode;
  if (!value) badge = <Badge variant="neutral">Not configured</Badge>;
  else if (changed || status === null) badge = <Badge variant="neutral">Status shown after saving</Badge>;
  else if (status === 'set') badge = <Badge variant="good">Variable set</Badge>;
  else badge = <Badge variant="warning">Variable missing</Badge>;
  return (
    <div className="grid gap-1.5" data-credential={name}>
      <TextField
        label={label}
        name={name}
        value={value}
        onChange={onChange}
        mono
        required={required}
        error={error}
        placeholder="ENV_VARIABLE_NAME"
        help={help ?? 'Environment-variable name only. The value stays on the server and is never shown.'}
      />
      <div data-credential-status={!value ? 'none' : changed || status === null ? 'unknown' : status}>{badge}</div>
    </div>
  );
}

/** The problems of a refused save, as one alert (role="alert"). */
export function ErrorSummary({ title = 'Fix these problems before saving.', problems }: { title?: string; problems: string[] }) {
  if (problems.length === 0) return null;
  return (
    <Alert variant="destructive" role="alert" data-slot="error-summary">
      <CircleAlert aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <ul className="list-disc pl-5">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
