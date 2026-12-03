// How a server sends mail. Behind an interface: tests use memory, Docker without
// mail uses none (a server command prints the link instead), a provider (Resend)
// is added when the owner has its key.

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface MailSender {
  send(message: MailMessage): Promise<void>;
}

/** No mail service: nothing is sent and nothing is printed, because anyone can ask for a sign-in link. */
export const noMail: MailSender = { send: async () => {} };

/** For tests and for the server command that prints a link: keeps what was sent. */
export function memoryMail(): MailSender & { sent: MailMessage[] } {
  const sent: MailMessage[] = [];
  return { sent, send: async (message) => void sent.push(message) };
}

/** Resend (https://resend.com): one HTTPS call per message; the key never appears in an error. */
export function resendMail({ apiKey, from, fetch: fetchImpl = fetch }: { apiKey: string; from: string; fetch?: typeof fetch }): MailSender {
  return {
    async send({ to, subject, text }) {
      const response = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, text }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Resend refused the message (HTTP ${response.status}).`);
    },
  };
}

export class MailSettingsError extends Error {}

/**
 * The server's mail, as its environment names it: `FOLIWAKE_MAIL=resend` with `FOLIWAKE_MAIL_FROM` and
 * `FOLIWAKE_RESEND_API_KEY`; unset or `none`: no mail (Docker without mail; `account link` prints links).
 */
export function mailFromEnv(env: NodeJS.ProcessEnv = process.env): MailSender {
  const provider = env.FOLIWAKE_MAIL ?? 'none';
  if (provider === 'none') return noMail;
  if (provider !== 'resend') throw new MailSettingsError(`FOLIWAKE_MAIL names "${provider}"; this server knows none and resend.`);
  const apiKey = env.FOLIWAKE_RESEND_API_KEY;
  const from = env.FOLIWAKE_MAIL_FROM;
  if (!apiKey || !from) throw new MailSettingsError('FOLIWAKE_MAIL=resend needs FOLIWAKE_RESEND_API_KEY and FOLIWAKE_MAIL_FROM.');
  return resendMail({ apiKey, from });
}
