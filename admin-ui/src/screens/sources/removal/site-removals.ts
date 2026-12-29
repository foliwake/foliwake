// The removals this page works on, by site: kept outside React, so a run goes on while its dialog is closed, another
// screen is open or Sources is drawn anew after the settings changed. Closing the page ends it; what was done stays on
// the server, and the next run goes on from there.
import { RemovalRun, type RemovalServer } from './removal-run';

export interface OpenRemoval {
  source: string;
  /** What people call it; the settings do not know it any more once it is out. */
  name: string;
  run: RemovalRun;
}

export class SiteRemovals {
  /** The one the dialog shows. */
  open: OpenRemoval | null = null;
  /** A step was sent since the settings of the site were read. */
  isStale = false;
  /** The source to give the focus to once the screen is drawn with what is left of it. */
  focusNext: string | null = null;
  /** Another number after each change. */
  version = 0;
  private readonly server: RemovalServer;
  private readonly site: string;
  private readonly kept = new Map<string, OpenRemoval>();
  private readonly views = new Set<() => void>();

  constructor(server: RemovalServer, site: string) {
    this.server = server;
    this.site = site;
  }

  subscribe = (view: () => void): (() => void) => {
    this.views.add(view);
    return () => void this.views.delete(view);
  };

  /** Opens the dialog: on the run that goes on, else on a new one, which begins with the plan of now. */
  show(source: string, name: string): void {
    this.open = this.kept.get(source) ?? this.begin(source, name);
    this.changed();
  }

  /** A new run in the open dialog: it reads the plan and asks again. */
  startAgain(): void {
    if (this.open === null || isWorking(this.open)) return;
    this.open = this.begin(this.open.source, this.open.name);
    this.changed();
  }

  /** Closes the dialog. Work goes on; a question that was not answered is asked anew the next time. */
  hide(): void {
    if (this.open === null) return;
    const { source } = this.open;
    if (this.isStale) this.focusNext = source;
    this.open = null;
    this.changed();
  }

  /** The removals that go on now. */
  working(): OpenRemoval[] {
    return [...this.kept.values()].filter(isWorking);
  }

  private begin(source: string, name: string): OpenRemoval {
    const { server, site } = this;
    const run = new RemovalRun({ server, site, source, changed: () => this.changed() });
    const removal = { source, name, run };
    this.kept.set(source, removal);
    void run.run();
    return removal;
  }

  private changed(): void {
    if (this.working().length > 0) this.isStale = true;
    this.forgetOver();
    this.version += 1;
    for (const view of this.views) view();
  }

  /** A run that ended, or asks, while nobody looks is dropped: what is left is in the plan of the next one. */
  private forgetOver(): void {
    for (const [source, removal] of this.kept) {
      if (removal !== this.open && !isWorking(removal)) this.kept.delete(source);
    }
  }
}

const isWorking = ({ run }: OpenRemoval): boolean => run.view.state.at === 'working';

const known = new WeakMap<object, Map<string, SiteRemovals>>();

/** The removals of a site for this sign-in; `owner`: what lives as long as the page does. */
export function removalsOf(owner: object, site: string, server: () => RemovalServer): SiteRemovals {
  const sites = known.get(owner) ?? new Map<string, SiteRemovals>();
  known.set(owner, sites);
  const removals = sites.get(site) ?? new SiteRemovals(server(), site);
  sites.set(site, removals);
  return removals;
}
