/**
 * The 11 Dec 2026 lockout, pinned. The server turned owner sign-in off by
 * default and answered the session probe with authEnabled:false and a null
 * CSRF token; the gate still demanded authenticated && csrfToken, fell
 * through, and read an old database's stored passphrase as "show the
 * login". The owner got "Welcome back / Enter the owner password" on every
 * reload, for a password the product no longer asks for. These cases are
 * the exact answers the live server gave that day.
 */
import { describe, expect, it } from 'vitest';
import { gatePhaseFor } from '../src/components/OwnerGate';
import type { AuthSession } from '../src/lib/api';

const session = (over: Partial<AuthSession>): AuthSession => ({
  configured: false,
  authenticated: false,
  csrfToken: null,
  expiresAt: null,
  ...over,
});

describe('the gate opens when sign-in is off, whatever the database holds', () => {
  it("the owner's real install: old passphrase stored, auth off, no token — open", () => {
    expect(
      gatePhaseFor(
        session({ configured: true, authenticated: true, authEnabled: false, csrfToken: null, setupLocked: true }),
      ),
    ).toBe('ready');
  });

  it('a fresh clone: nothing configured, auth off — open, never the setup screen', () => {
    expect(gatePhaseFor(session({ configured: false, authenticated: true, authEnabled: false, setupLocked: true }))).toBe(
      'ready',
    );
  });

  it('auth off wins even over a strange answer, because the server said off', () => {
    expect(gatePhaseFor(session({ configured: true, authenticated: false, authEnabled: false }))).toBe('ready');
  });
});

describe('explicit opt-in keeps the full old contract', () => {
  it('auth on with a live session and its token opens', () => {
    expect(gatePhaseFor(session({ configured: true, authenticated: true, authEnabled: true, csrfToken: 'tok' }))).toBe(
      'ready',
    );
  });

  it('auth on, signed out, passphrase exists — the login, as before', () => {
    expect(gatePhaseFor(session({ configured: true, authenticated: false, authEnabled: true }))).toBe('login');
  });

  it('auth on, authenticated but no CSRF token is not a session', () => {
    expect(gatePhaseFor(session({ configured: true, authenticated: true, authEnabled: true, csrfToken: null }))).toBe(
      'login',
    );
  });

  it('auth on, first run — setup with the one-time token', () => {
    expect(gatePhaseFor(session({ configured: false, authenticated: false, authEnabled: true }))).toBe('setup');
  });

  it('an older engine that never says authEnabled keeps the old contract', () => {
    expect(gatePhaseFor(session({ configured: true, authenticated: false }))).toBe('login');
    expect(gatePhaseFor(session({ configured: true, authenticated: true, csrfToken: 'tok' }))).toBe('ready');
  });
});
