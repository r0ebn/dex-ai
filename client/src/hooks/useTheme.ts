import { useCallback, useEffect, useState } from 'react';
import { applyTheme, isTheme, nextTheme, resolveTheme, saveTheme, THEME_EVENT, THEME_STORAGE_KEY, type Theme } from '../lib/theme';

function initialTheme(): Theme {
  const painted = document.documentElement.dataset.theme;
  return isTheme(painted) ? painted : resolveTheme();
}

/**
 * Azure Daydream, day or night. Every copy of this hook stays in step: a
 * change in the header reaches Settings (and the other way round) through a
 * window event, and another tab reaches this one through the storage event.
 */
export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(initialTheme);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    const onTheme = (event: Event) => {
      const next = (event as CustomEvent<Theme>).detail;
      if (isTheme(next)) setThemeState(next);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY && isTheme(event.newValue)) setThemeState(event.newValue);
    };
    window.addEventListener(THEME_EVENT, onTheme);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(THEME_EVENT, onTheme);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setTheme = useCallback((next: Theme) => {
    saveTheme(next);
    setThemeState(next);
  }, []);

  // Toggle from the value in hand, NEVER inside a state updater. The old
  // version called saveTheme() inside the updater, and saveTheme fires the
  // theme event synchronously: the listener queued the new value first,
  // then React applied the updater function on top of it and toggled a
  // second time — straight back to where it started. The switch looked
  // dead (reported regression). A plain value update cannot flip twice.
  const toggleTheme = useCallback(() => {
    setTheme(nextTheme(theme));
  }, [theme, setTheme]);

  return { theme, setTheme, toggleTheme, night: theme === 'azure-night' };
}
