// Pages before the first preview: a small proof sheet with crop marks and a caret, and the one next step. Pages of a
// project folder are sent from there, with the command; of any other source the strip above builds the first preview.
import { CommandLine } from '../../components/command-line';
import { PUSH_COMMAND } from '../sources/cli-push';

/** The proof sheet: cyan crop marks at two corners, grey lines of text and the vermilion caret. */
function ProofSheet() {
  return (
    <svg viewBox="0 0 120 150" className="h-36 w-28 shrink-0" aria-hidden="true">
      <path d="M10 18h14 M24 4v14 M110 132H96 M96 146v-14" className="stroke-process" strokeWidth="2" fill="none" />
      <rect x="24" y="18" width="72" height="114" className="fill-card stroke-border" strokeWidth="1.5" />
      {[34, 46, 54, 62, 70, 82, 90].map((y, i) => (
        <rect
          key={y}
          x="33"
          y={y}
          width={[44, 54, 50, 54, 32, 54, 46][i]}
          height="3"
          rx="1.5"
          className="fill-muted-foreground/40"
        />
      ))}
      <path
        d="M64 80l4-8 4 8"
        className="stroke-mark"
        strokeWidth="2"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Pages come from a project folder, and none was sent yet. */
function SendThem() {
  return (
    <>
      <h2 className="text-base font-semibold">Your site is ready for its pages</h2>
      <p className="text-muted-foreground max-w-prose text-sm">
        They are still in your project folder. Send them from there, and they show up here. Nothing goes live until you
        publish.
      </p>
      <CommandLine command={PUSH_COMMAND} testId="empty-command" />
    </>
  );
}

function BuildPreview() {
  return (
    <>
      <h2 className="text-base font-semibold">No pages yet</h2>
      <p className="text-muted-foreground max-w-prose text-sm">
        They show up here with the first preview. Nothing goes live until you publish.
      </p>
    </>
  );
}

/** `awaitsPages`: a source waits for its first pages from a project folder (cli-push.ts). */
export function EmptyPages({ awaitsPages }: { awaitsPages: boolean }) {
  return (
    <section
      className="bg-card flex items-center gap-8 rounded-xl border p-8 max-sm:flex-col max-sm:items-start max-sm:p-5"
      data-testid="pages-empty"
    >
      <ProofSheet />
      <div className="grid gap-3">{awaitsPages ? <SendThem /> : <BuildPreview />}</div>
    </section>
  );
}
