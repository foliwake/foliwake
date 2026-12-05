import { Mail } from 'lucide-react';
import type { ReactNode } from 'react';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card';

import { Brand } from './Brand';
import { ThemeToggle } from './ThemeToggle';

const hintCode = 'bg-muted rounded px-1 py-0.5 font-mono text-[11px] break-all';

export function SignIn({ error }: { error?: string | undefined }) {
  // The server's sign-in page (its authentication adapter) brings the browser back here once signed in.
  return (
    <div className="bg-background relative flex min-h-dvh items-center justify-center p-4">
      <div className="absolute top-3 right-3">
        <ThemeToggle />
      </div>
      <Card className="w-full max-w-md gap-6 py-8" aria-labelledby="sign-in-title">
        <CardHeader className="justify-items-center gap-4 text-center">
          <Brand />
          <h1 id="sign-in-title" className="text-2xl font-semibold tracking-tight">
            Sign in to the admin
          </h1>
          <CardDescription>We e-mail you a one-time link to sign in with your account.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {error ? (
            <Alert variant="destructive" role="alert" id="login-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          <Button asChild size="lg" className="w-full">
            <a href="/auth/sign-in?returnTo=%2F">
              <Mail aria-hidden="true" />
              Sign in by e-mail
            </a>
          </Button>
          <p className="text-muted-foreground text-xs leading-relaxed" data-testid="sign-in-hint">
            On a server without mail, run{' '}
            <code className={hintCode}>foliwake account link --email you@example.com</code> there. Installed with{' '}
            <code className={hintCode}>foliwake docker</code>: run{' '}
            <code className={hintCode}>foliwake docker link &lt;instance&gt;</code> on the computer that runs it (
            <code className={hintCode}>foliwake docker list</code> names the instances).
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

/** Loading and failure states before the workspace: the brand and one line (or a retry). */
export function CenterScreen({ role, children }: { role: 'status' | 'alert'; children: ReactNode }) {
  return (
    <div className="bg-background flex min-h-dvh flex-col items-center justify-center gap-4 p-4 text-center" role={role}>
      <Brand />
      {children}
    </div>
  );
}
