// What makes a decision about old operations possible once, and only once. Every answer with the numbers has a ticket:
// a random ID that this process made and remembers, for one account and one site as they were shown. The first
// submission uses it up, whatever comes of it (details-attempt.ts). So a submission that is sent again, after a restart
// or to another server finds no ticket to use, and is never carried out: it can only ask what became of the first.
import { randomBytes } from 'node:crypto';

import type { ShownSite } from '../operations/detail-removal/decide.js';
import type { Submission } from '../operations/detail-removal/records.js';
import type { Site } from '../sites/config.js';
import type { DecisionRecord } from './details-decision.js';

const VALID_FOR_MS = 60 * 60 * 1000;
/** A used or an old one is known for longer, to say what became of it; it is forgotten with a later reading. */
const KNOWN_FOR_MS = 24 * 60 * 60 * 1000;

/** What a submission began, or why it began nothing. */
export interface Use {
  record: DecisionRecord;
  /** Resolves when the choice is approved; rejects with the reason when it is not. */
  approved: Promise<void>;
}

export interface Ticket {
  id: string;
  by: string;
  site: Pick<Site, 'id' | 'stateDir' | 'storageTarget'>;
  shown: Pick<ShownSite, 'seen' | 'basis'> & { scannedAt: string };
  issuedAt: number;
  use: Use | null;
}

/** Who submits: the outcome is only for the account and the choice that the ID belongs to. */
export type Submitted = Submission & { by: string };

export class Tickets {
  readonly #tickets = new Map<string, Ticket>();

  issue({ id: site, stateDir, storageTarget }: Site, by: string, { seen, basis, report }: ShownSite): string {
    this.#forgetOld();
    const id = randomBytes(16).toString('hex');
    const shown = { seen, basis, scannedAt: report.scannedAt };
    const ticket = { id, by, site: { id: site, stateDir, storageTarget }, shown, issuedAt: Date.now(), use: null };
    this.#tickets.set(id, ticket);
    return id;
  }

  /** Undefined: this process made none with this ID for this account and site. */
  of(site: string, { id, by }: Submitted): Ticket | undefined {
    const ticket = this.#tickets.get(id);
    return ticket?.by === by && ticket.site.id === site ? ticket : undefined;
  }

  #forgetOld(): void {
    const oldest = Date.now() - KNOWN_FOR_MS;
    for (const [id, { issuedAt }] of this.#tickets) if (issuedAt < oldest) this.#tickets.delete(id);
  }
}

/** Whether what was shown may still be decided about: not for long, and not when the site has another place by now. */
export function isValid({ site: shown, issuedAt }: Ticket, { stateDir, storageTarget }: Site): boolean {
  const age = Date.now() - issuedAt;
  const isSamePlace = shown.stateDir === stateDir && shown.storageTarget === storageTarget;
  return age >= 0 && age <= VALID_FOR_MS && isSamePlace;
}
