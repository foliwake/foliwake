// The one-step setup sheet: four ruled groups (Name, Pages, Code, Storage) and one primary, "Create site
// and prepare preview". Each group is the form of a former stage (stages.tsx), unchanged in behaviour.
import type { ReactNode } from 'react';

import type { SiteIdRules } from '../../api/types';
import { ContentStage, FrontendStage, HostingStage, WebsiteStage, type StageProps } from './stages';

import { ErrorSummary } from '@/components/fields';
import { buttonVariants } from '@/components/ui/button';

function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = `setup-group-${title.toLowerCase()}`;
  return (
    <section
      className="grid gap-4 border-b p-5 md:grid-cols-[10rem_minmax(0,1fr)] md:gap-8 md:p-7"
      aria-labelledby={id}
    >
      <h2 id={id} className="text-base">
        {title}
      </h2>
      <fieldset className="grid min-w-0 gap-4">
        <legend className="sr-only">{title}</legend>
        {children}
      </fieldset>
    </section>
  );
}

export interface SetupSheetProps {
  stageProps: StageProps;
  rules: SiteIdRules | null;
  managed: boolean;
  problems: string[];
  locked: boolean;
  busy: string | null;
  onCreate: () => void;
}

export function SetupSheet({ stageProps, rules, managed, problems, locked, busy, onCreate }: SetupSheetProps) {
  return (
    <form
      className="bg-card min-w-0 rounded-xl border"
      noValidate
      aria-label="New site"
      onSubmit={(e) => {
        e.preventDefault();
        onCreate();
      }}
    >
      <fieldset className="contents" disabled={locked}>
        <legend className="sr-only">New site</legend>
        <Group title="Name">
          <WebsiteStage {...stageProps} rules={rules} managed={managed} />
        </Group>
        <Group title="Pages">
          <ContentStage {...stageProps} />
        </Group>
        <Group title="Code">
          <FrontendStage {...stageProps} />
        </Group>
        <Group title="Storage">
          <HostingStage {...stageProps} />
        </Group>
      </fieldset>
      <div className="grid gap-3 p-5 md:p-7">
        {problems.length > 0 ? <ErrorSummary title="Fix these first:" problems={problems} /> : null}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <button type="submit" className={buttonVariants({ size: 'lg' })} disabled={locked} data-testid="setup-create">
            {busy === 'create' ? 'Creating…' : 'Create site and prepare preview'}
          </button>
          <p className="text-muted-foreground">Nothing goes live until you publish.</p>
        </div>
      </div>
    </form>
  );
}
