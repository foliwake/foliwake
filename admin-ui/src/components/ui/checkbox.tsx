import type { ComponentProps } from 'react';

import { cn } from '@/lib/utils';

// A native checkbox styled like shadcn/ui's Checkbox. Kept native (not Radix) on purpose: `indeterminate`,
// Space/Enter, form semantics and the browser tests' check()/isChecked() behave exactly as before.
function Checkbox({ className, ...props }: Omit<ComponentProps<'input'>, 'type'>) {
  return <input type="checkbox" data-slot="checkbox" className={cn('accent-primary size-4 shrink-0 cursor-pointer rounded-[4px] align-middle disabled:cursor-not-allowed disabled:opacity-50', className)} {...props} />;
}

export { Checkbox };
