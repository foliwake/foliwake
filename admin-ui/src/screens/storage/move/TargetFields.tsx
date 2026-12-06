// Step 1, the fields of the picked kind. R2: account ID (the endpoint follows from it, region auto) and
// bucket. AWS S3: region and bucket. Another service: endpoint, region and bucket. Every bucket kind: the
// NAMES of the two key variables on the server; the keys themselves never pass through this page.
import { Fragment, type ReactNode } from 'react';

import type { StorageKind } from '../../../api/storage-types';
import { endpointPreview, type DraftField, type MoveDraft } from './move-draft';

import { TextField } from '@/components/fields';
import { codeClass } from '@/lib/classes';

interface TargetFieldsProps {
  draft: MoveDraft;
  errors: Partial<Record<DraftField, string>>;
  onField: (field: DraftField, value: string) => void;
}

type FieldProps = TargetFieldsProps & { field: DraftField; label: string; help?: string; placeholder?: string };

function Field({ draft, errors, onField, field, label, help, placeholder }: FieldProps) {
  return (
    <TextField
      label={label}
      name={`move-${field}`}
      value={draft[field]}
      onChange={(value) => onField(field, value)}
      mono
      help={help}
      placeholder={placeholder}
      error={errors[field]}
    />
  );
}

const NO_BUCKET_MADE = 'Foliwake does not create buckets.';

/** A long address may break after its dots, not inside a word. */
function breakAtDots(address: string): ReactNode[] {
  return address.split('.').map((part, i) => (
    <Fragment key={i}>
      {i > 0 ? '.' : null}
      {i > 0 ? <wbr /> : null}
      {part}
    </Fragment>
  ));
}

function Derived({ draft }: { draft: MoveDraft }) {
  const endpoint = endpointPreview(draft);
  const wait = draft.kind === 'r2' ? 'Shown once the account ID is in' : 'Shown once the region is in';
  return (
    <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm" data-testid="move-derived">
      <dt className="text-muted-foreground">Endpoint</dt>
      <dd className="min-w-0">
        {endpoint ? (
          <code className={codeClass}>{breakAtDots(endpoint)}</code>
        ) : (
          <span className="text-muted-foreground">{wait}</span>
        )}
      </dd>
      {draft.kind === 'r2' ? (
        <>
          <dt className="text-muted-foreground">Region</dt>
          <dd>
            <code className={codeClass}>auto</code>
            <span className="text-muted-foreground">, set by R2</span>
          </dd>
        </>
      ) : null}
    </dl>
  );
}

function Place(props: TargetFieldsProps & { kind: Exclude<StorageKind, 'local'> }) {
  if (props.kind === 'r2') {
    return (
      <>
        <Field
          {...props}
          field="accountId"
          label="Account ID"
          help="In Cloudflare, under R2 › Overview, on the right."
        />
        <Derived draft={props.draft} />
        <Field
          {...props}
          field="bucket"
          label="Bucket"
          help={`Create an empty bucket in Cloudflare first. ${NO_BUCKET_MADE}`}
        />
      </>
    );
  }
  if (props.kind === 's3') {
    return (
      <>
        <div className="grid items-start gap-3 sm:grid-cols-2">
          <Field {...props} field="region" label="Region" placeholder="eu-west-1" />
          <Field {...props} field="bucket" label="Bucket" />
        </div>
        <Derived draft={props.draft} />
        <p className="text-muted-foreground text-sm">Create an empty bucket in AWS first. {NO_BUCKET_MADE}</p>
      </>
    );
  }
  return (
    <>
      <Field
        {...props}
        field="endpoint"
        label="Endpoint"
        placeholder="https://…"
        help="The S3 address your provider gives you."
      />
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <Field {...props} field="region" label="Region" help="Ask the provider. Often us-east-1." />
        <Field {...props} field="bucket" label="Bucket" help={`An empty bucket. ${NO_BUCKET_MADE}`} />
      </div>
    </>
  );
}

function Keys(props: TargetFieldsProps) {
  return (
    <div className="grid gap-3 border-t pt-4" data-testid="move-keys">
      <p className="text-sm">
        <strong>Keys.</strong>{' '}
        <span className="text-muted-foreground">
          Names of variables on the server, not the keys. The keys never pass through this page.
        </span>
      </p>
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <Field {...props} field="keyIdEnv" label="Key ID variable" placeholder="SITE_R2_KEY_ID" />
        <Field {...props} field="secretEnv" label="Secret variable" placeholder="SITE_R2_SECRET" />
      </div>
    </div>
  );
}

export function TargetFields(props: TargetFieldsProps) {
  const kind = props.draft.kind;
  if (!kind) return <p className="text-muted-foreground text-sm">Pick a place to see what it needs.</p>;
  if (kind === 'local') {
    return (
      <section
        className="grid gap-2 text-sm"
        aria-label="This server’s disk"
        data-testid="move-fields"
        data-kind="local"
      >
        <h3>This server’s disk</h3>
        <p>Releases go to the storage folder on this server. Nothing to fill in, and no keys.</p>
      </section>
    );
  }
  return (
    <section
      className="grid gap-4 max-sm:[&_input]:h-11"
      aria-labelledby="move-fields-title"
      data-testid="move-fields"
      data-kind={kind}
    >
      <h3 id="move-fields-title">{kind === 'other' ? 'The service and its bucket' : 'The bucket'}</h3>
      <Place {...props} kind={kind} />
      <Keys {...props} />
    </section>
  );
}
