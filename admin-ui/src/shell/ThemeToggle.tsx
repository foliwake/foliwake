// One button cycles the theme: light → dark → system. (A button, not a menu: the dropdown primitives
// would add ~20 KB gzip to the dashboard for three choices.)
import { Monitor, Moon, Sun } from 'lucide-react';

import { Button } from '@/components/ui/button';

import { useTheme, type ThemeChoice } from './theme';

const NEXT: Record<ThemeChoice, ThemeChoice> = { light: 'dark', dark: 'system', system: 'light' };
const LABEL: Record<ThemeChoice, string> = { light: 'Light', dark: 'Dark', system: 'System' };

export function ThemeToggle() {
  const { choice, setChoice } = useTheme();
  const Icon = choice === 'light' ? Sun : choice === 'dark' ? Moon : Monitor;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={`Theme: ${LABEL[choice]} (switch to ${LABEL[NEXT[choice]]})`}
      title={`Theme: ${LABEL[choice]}`}
      data-testid="theme-toggle"
      onClick={() => setChoice(NEXT[choice])}
    >
      <Icon aria-hidden="true" />
    </Button>
  );
}
