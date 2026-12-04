// Light / dark / system theme of the dashboard: the `dark` class on <html> (index.css `@custom-variant dark`).
// The choice is a per-browser convenience in localStorage; where storage is unavailable it lasts for this page.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type ThemeChoice = 'light' | 'dark' | 'system';

const KEY = 'foliwake-admin-theme';
let memory: ThemeChoice = 'system';

function readChoice(): ThemeChoice {
  try {
    const stored = window.localStorage.getItem(KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  } catch {
    /* storage unavailable: the in-memory choice applies */
  }
  return memory;
}

function storeChoice(choice: ThemeChoice) {
  memory = choice;
  try {
    window.localStorage.setItem(KEY, choice);
  } catch {
    /* storage unavailable: kept in memory for this page */
  }
}

interface Theme {
  choice: ThemeChoice;
  dark: boolean;
  setChoice: (choice: ThemeChoice) => void;
}

const ThemeContext = createContext<Theme | null>(null);

/**
 * Sets the theme class with transitions held for one frame, so every colour changes at once instead of
 * each element fading at its own speed (#31: the switch animated unevenly for about a second).
 */
function switchTheme(dark: boolean) {
  const root = document.documentElement;
  root.classList.add('theme-switching');
  root.classList.toggle('dark', dark);
  const release = () => root.classList.remove('theme-switching');
  let inner = 0;
  const outer = requestAnimationFrame(() => (inner = requestAnimationFrame(release)));
  return () => {
    cancelAnimationFrame(outer);
    cancelAnimationFrame(inner);
    release();
  };
}
const systemDark = () => window.matchMedia('(prefers-color-scheme: dark)');

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [choice, setChoiceState] = useState<ThemeChoice>(readChoice);
  const [prefersDark, setPrefersDark] = useState(() => systemDark().matches);
  useEffect(() => {
    const query = systemDark();
    const onChange = () => setPrefersDark(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  const dark = choice === 'dark' || (choice === 'system' && prefersDark);
  useEffect(() => switchTheme(dark), [dark]);
  const setChoice = useCallback((next: ThemeChoice) => {
    storeChoice(next);
    setChoiceState(next);
  }, []);
  const value = useMemo(() => ({ choice, dark, setChoice }), [choice, dark, setChoice]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): Theme {
  const theme = useContext(ThemeContext);
  if (!theme) throw new Error('useTheme outside ThemeProvider');
  return theme;
}
