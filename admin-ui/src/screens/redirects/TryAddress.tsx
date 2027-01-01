// "Does the old address work?": one address, asked of live and of the preview. Each answer says what a visitor gets and
// which row or folder rule gives it. A 404 says where the reason can be.
import { type FormEvent, useEffect, useId, useState } from 'react';

import type { AddressAnswer } from '../../api/redirects-types';
import { useCore } from '../live-change/use-live-change';
import { type Result, result } from './use-paged';
import { tryAddress } from './use-redirects';
import { ADDRESS_MAX, NO_RELEASE, afterAnswers, answerSaid, pathOf, ruleText } from './words';

import { ICON, TONE_ICON, TONE_TEXT, type Tone } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { codeClass, panelClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

type Channel = 'live' | 'preview';
type Submission = { path: string | null; problem: string | null };
type Tried = Awaited<ReturnType<typeof tryAddress>>;

const TONES: Record<'ok' | 'none' | 'failed', Tone> = { ok: 'ok', none: 'warning', failed: 'failed' };
const TITLES: Record<Channel, string> = { live: 'Live', preview: 'Preview' };

function Answer({ channel, answer }: { channel: Channel; answer: AddressAnswer | null }) {
  const Place = channel === 'live' ? ICON.live : ICON.preview;
  const said = answer === null ? null : answerSaid(answer);
  const Mark = said === null ? null : TONE_ICON[TONES[said.tone]];
  const rule = answer === null ? null : ruleText(answer);
  return (
    <div className="grid content-start gap-1 rounded-lg border p-3" data-testid={`try-${channel}`}>
      <h3 className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
        <Place className="size-3.5" aria-hidden="true" />
        {TITLES[channel]}
      </h3>
      {said === null || Mark === null ? (
        <p className="text-muted-foreground">{NO_RELEASE[channel]}</p>
      ) : (
        <>
          <p className="flex items-start gap-1.5 font-medium">
            <Mark className={cn('mt-0.5 size-4 shrink-0', TONE_TEXT[TONES[said.tone]])} aria-hidden="true" />
            <span>
              {said.title}
              {said.destination === null ? null : (
                <>
                  {' '}
                  <code className={codeClass}>{said.destination}</code> {said.status}
                </>
              )}
            </span>
          </p>
          {said.text === '' ? null : <p className="text-muted-foreground">{said.text}</p>}
          {rule === null ? null : <p className="text-muted-foreground text-xs wrap-anywhere">{rule}</p>}
        </>
      )}
    </div>
  );
}

function Answers({ asked }: { asked: Result<Tried> }) {
  const { answer: tried, failure } = asked;
  if (failure !== null) return <p className="text-destructive">{failure.message}</p>;
  if (tried === null) return null;
  const after = afterAnswers(tried.live, tried.preview);
  return (
    <>
      <p>
        <code className={codeClass}>{tried.path}</code> answers:
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        <Answer channel="live" answer={tried.live} />
        <Answer channel="preview" answer={tried.preview} />
      </div>
      {after === null ? null : (
        <p className="text-muted-foreground max-w-prose text-xs" data-testid="try-after">
          {after}
        </p>
      )}
    </>
  );
}

/** The path a person asks for, checked before it is sent. */
function readPath(typed: string): Submission {
  const path = pathOf(typed);
  if (path === null) return { path, problem: 'Type an old address, for example /news/bridge.html.' };
  if (path.length > ADDRESS_MAX) return { path: null, problem: 'This address is too long to try.' };
  return { path, problem: null };
}

export function TryAddress({ site, version }: { site: string; version: number }) {
  const core = useCore();
  const id = useId();
  const [typed, setTyped] = useState('');
  const [sent, setSent] = useState<Submission>({ path: null, problem: null });
  const [asked, setAsked] = useState<Result<Tried>>();
  useEffect(() => {
    if (sent.path === null) return;
    let current = true;
    result(tryAddress(core, site, sent.path)).then((answer) => current && setAsked(answer));
    return () => void (current = false);
  }, [core, site, sent, version]);
  const isAsking = sent.path !== null && !asked;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isAsking) return;
    setAsked(undefined);
    setSent(readPath(typed));
  };
  return (
    <section className={panelClass} aria-labelledby={`${id}-title`} data-testid="redirects-try">
      <h2 id={`${id}-title`} className="font-semibold">
        Try an address
      </h2>
      <form className="flex flex-wrap items-end gap-3" onSubmit={submit} noValidate>
        <label className="grid min-w-48 flex-1 gap-1 text-sm" htmlFor={`${id}-address`}>
          <span className="font-medium">Old address</span>
          <Input
            id={`${id}-address`}
            value={typed}
            placeholder="/news/bridge.html"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={sent.problem !== null}
            aria-describedby={`${id}-said`}
            onChange={(event) => setTyped(event.target.value)}
          />
        </label>
        <Button type="submit" aria-disabled={isAsking}>
          {isAsking ? <Spinner /> : null}
          Try
        </Button>
      </form>
      <div id={`${id}-said`} role="status" className="grid gap-3 text-sm empty:hidden" data-testid="try-said">
        {sent.problem === null ? null : <p className="text-destructive">{sent.problem}</p>}
        {isAsking ? <p className="text-muted-foreground">Asking live and the preview…</p> : null}
        {asked ? <Answers asked={asked} /> : null}
      </div>
    </section>
  );
}
