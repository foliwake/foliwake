// Pages before the first preview: a small proof sheet with crop marks and a caret, one sentence, and the
// command that sends pages from a project folder. The strip keeps its shape above it; its one action is
// «Build first preview».
import { CommandLine } from '../../components/command-line';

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

export function EmptyPages() {
  return (
    <section
      className="bg-card flex items-center gap-8 rounded-xl border p-8 max-sm:flex-col max-sm:items-start max-sm:p-5"
      data-testid="pages-empty"
    >
      <ProofSheet />
      <div className="grid gap-3">
        <h2 className="text-base font-semibold">No pages yet</h2>
        <p className="text-muted-foreground max-w-prose text-sm">
          Build the first preview, or send pages from your project folder. They show up here as a preview; nothing goes
          live until you publish.
        </p>
        <CommandLine command="foliwake preview" testId="empty-command" />
      </div>
    </section>
  );
}
