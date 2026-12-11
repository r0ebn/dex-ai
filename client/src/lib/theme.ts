/**
 * One theme — Azure Daydream — in two lights (the owner's order, 11 Dec 2026).
 * The old picker (Sahabat Lunar Shrine, Neo Rain City, Moon Shrine, Starlight
 * Coast, Midnight Room, Senja Sky) is gone, shrine artwork and sakura with it.
 *
 * Day is Azure Daydream under our own painted sky (made for this project,
 * 11 Dec 2026; see design-v2.css) and its light wash. Night is the same sky
 * after dark — deep azure, a heavy night wash, code-drawn stars and a
 * crescent moon where the sun stood, sky-blue ink that stays easy on the
 * eyes. It is its own palette, not an old theme renamed.
 *
 * The choice lives in the same localStorage key the picker always used.
 * Anything stored by the old picker ('sahabat', 'anime-city',
 * …) is not a value this file knows, so it falls gracefully to Azure day;
 * the boot script in index.html rewrites it once, and a stored day/night
 * choice is always honoured after that.
 */
export type Theme = 'azure-day' | 'azure-night';

export const THEMES: { id: Theme; label: string; scheme: 'light' | 'dark' }[] = [
  { id: 'azure-day', label: 'Day', scheme: 'light' },
  { id: 'azure-night', label: 'Night', scheme: 'dark' },
];

export const THEME_STORAGE_KEY = 'dexai.theme.v2';

/** Fired on window whenever the mode changes, so header and Settings agree. */
export const THEME_EVENT = 'dexai:theme';

/** Matches the --bg of each mode, so the browser chrome follows the sky. */
const THEME_COLOR: Record<Theme, string> = {
  'azure-day': '#dceef8',
  'azure-night': '#0a1c2e',
};

export function isTheme(value: unknown): value is Theme {
  return value === 'azure-day' || value === 'azure-night';
}

/** The mode the operator picked by hand, or null for a first visit / old theme. */
export function readStoredTheme(): Theme | null {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** A stored choice always wins; everyone else starts in the original Azure day. */
export function resolveTheme(): Theme {
  return readStoredTheme() ?? 'azure-day';
}

export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme === 'azure-night' ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[theme]);
}

export function saveTheme(theme: Theme): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // A blocked storage still switches the session; only persistence is lost.
  }
  window.dispatchEvent(new CustomEvent<Theme>(THEME_EVENT, { detail: theme }));
}

/** The other light. Pure, so the switch logic can be tested without a DOM. */
export function nextTheme(current: Theme): Theme {
  return current === 'azure-night' ? 'azure-day' : 'azure-night';
}

/**
 * What the header switch says. It names the ACTION, never a bare mode:
 * "Day mode" while the sky is dark read like a status and confused the owner
 * (11 Dec 2026). "Switch to day" cannot be misread, and the icon always
 * matches where the click will take you.
 */
export function modeSwitchAction(current: Theme): { icon: string; label: string; now: string } {
  return current === 'azure-night'
    ? { icon: '☀️', label: 'Switch to day', now: 'night mode' }
    : { icon: '🌙', label: 'Switch to night', now: 'day mode' };
}
