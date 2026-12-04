// Tailwind class sets used across the screens (one definition, so the screens stay consistent).
import { cn } from '@/lib/utils';

/** Inline code: a command, a path, an ID. */
export const codeClass = 'bg-muted rounded px-1 py-0.5 font-mono text-xs wrap-anywhere';

/** A block of code on its own line (a command to run). */
export const codeBlockClass = 'bg-muted mt-1 block w-fit max-w-full overflow-x-auto rounded-md px-2 py-1 font-mono text-xs';

/** A link inside text. */
export const linkClass = 'text-primary font-medium underline-offset-4 hover:underline';

/**
 * A hit area larger than the visible mark (#31: targets of at least 24 px, 44 px on touch), drawn by an
 * empty ::after so the text keeps its place in its line.
 */
export const hitAreaClass = cn(
  "relative after:absolute after:-inset-x-1 after:-inset-y-1 after:content-['']",
  'pointer-coarse:after:-inset-y-3',
);

/** A button that looks like a link inside text (Dismiss, Show all …). */
export const textButtonClass = cn(
  'text-primary cursor-pointer font-medium underline-offset-4 hover:underline',
  'disabled:cursor-not-allowed disabled:opacity-50',
  hitAreaClass,
);

/** Monospace text that may wrap anywhere (IDs, hashes, engine messages). */
export const monoClass = 'font-mono text-xs break-all';

/** The muted explanation under a section title. */
export const sectionIntroClass = 'text-muted-foreground text-sm';

/** A card-like panel holding one form or one topic. */
export const panelClass = 'bg-card text-card-foreground grid gap-4 rounded-xl border p-5';

/** A definition list shown as label / value rows. */
export const reviewListClass = cn(
  'grid text-sm [&>div]:grid [&>div]:gap-1 [&>div]:border-b [&>div]:py-2 [&>div:last-child]:border-0',
  'sm:[&>div]:grid-cols-[10rem_minmax(0,1fr)] [&_dt]:text-muted-foreground',
);

/** A <details> section: its summary is the clickable title. */
export const disclosureClass = 'grid gap-3 [&>summary]:w-fit [&>summary]:cursor-pointer [&>summary]:text-sm [&>summary]:font-semibold';

/** A narrow aside next to a form (explanations, what saving does). */
export const sideNoteClass = 'bg-muted/50 text-muted-foreground grid h-fit gap-2 rounded-xl border p-4 text-sm [&_h2]:text-foreground [&_h3]:text-foreground';

/** A form with a side note on wide screens. */
export const settingsLayoutClass = 'grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_16rem]';

/** One choice of a radio group, drawn as a card (checked: highlighted). */
export const optionCardClass =
  'has-[:checked]:border-primary has-[:checked]:bg-accent/60 hover:bg-accent/40 flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors';

/** A full-width message block standing in for a screen (not available, nothing to show). */
export const noticeBlockClass = 'bg-card grid gap-2 rounded-xl border p-5 text-sm [&_h1]:text-2xl';

/**
 * A plain <table> styled like the shadcn Table (for tables that keep their own markup). Below 768 px
 * every row is a stacked block (no header row), so its cells and actions stay within the screen.
 */
export const dataTableClass = [
  'w-full text-sm [&_th]:text-muted-foreground [&_th]:h-10 [&_th]:px-3 [&_th]:text-left [&_th]:text-xs [&_th]:font-medium',
  '[&_td]:px-3 [&_td]:py-2 [&_td]:align-middle [&_tr]:border-b [&_tbody_tr:last-child]:border-0',
  'max-md:block max-md:[&_thead]:hidden max-md:[&_tbody]:block max-md:[&_tr]:block max-md:[&_tr]:py-2',
  'max-md:[&_td]:block max-md:[&_td]:px-0 max-md:[&_td]:py-0.5 max-md:[&_td]:wrap-anywhere',
].join(' ');
