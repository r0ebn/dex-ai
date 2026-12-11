import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { modeSwitchAction, nextTheme } from '../src/lib/theme';

describe('day/night switch (owner, 11 Dec 2026: "in night mode but it says day mode, and it cannot be clicked")', () => {
  it('one click moves exactly one step, both ways', () => {
    expect(nextTheme('azure-night')).toBe('azure-day');
    expect(nextTheme('azure-day')).toBe('azure-night');
    expect(nextTheme(nextTheme('azure-night'))).toBe('azure-night');
  });

  it('the label names the action, never a bare mode that reads like a status', () => {
    expect(modeSwitchAction('azure-night')).toEqual({ icon: '☀️', label: 'Switch to day', now: 'night mode' });
    expect(modeSwitchAction('azure-day')).toEqual({ icon: '🌙', label: 'Switch to night', now: 'day mode' });
  });

  it('toggle never runs a side effect inside a state updater again', () => {
    // The dead click: saveTheme() inside the updater fired the theme event
    // synchronously, the listener queued the new value first, then React
    // applied the updater on top of it and toggled straight back.
    const hook = readFileSync(new URL('../src/hooks/useTheme.ts', import.meta.url), 'utf8');
    expect(hook).not.toMatch(/setThemeState\(\(current\)/);
    expect(hook).toContain('setTheme(nextTheme(theme))');
  });
});
