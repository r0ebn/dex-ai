import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { auth, onAuthLost, setCsrfToken, type AuthSession } from '../lib/api';
import { BrandMark } from './Brand';

type Phase = 'loading' | 'login' | 'setup' | 'ready' | 'unreachable';

/**
 * What the gate does with a session answer — pure, because this exact
 * decision locked the owner out of his own dashboard (11 Dec 2026).
 *
 * Sign-in was turned off by default on the server that day: the probe
 * answers `{ authEnabled: false, authenticated: true, csrfToken: null }`.
 * The gate, never updated, still demanded `authenticated && csrfToken`
 * before opening, fell through with a null token, and read the old
 * database's stored passphrase (`configured: true`) as "show the login".
 * Backend verified authEnabled:false, browser showed "Welcome back" on
 * every reload, for a password nobody needed or remembered. A fresh
 * install fared no better: not configured meant the setup screen.
 *
 * The rule now, in order: auth explicitly off means open, whatever an old
 * database still holds and with no CSRF token to wait for; auth on means
 * the full old contract, a live session with its token or the form.
 * `authEnabled` absent (an older engine) keeps the old contract too.
 */
export function gatePhaseFor(session: AuthSession): 'ready' | 'login' | 'setup' {
  if (session.authEnabled === false) return 'ready';
  if (session.authenticated && session.csrfToken) return 'ready';
  return session.configured ? 'login' : 'setup';
}

const MIN_LENGTH = 12;
const LOGIN_MARKER = 'dex.login.pending';
const LOGIN_MARKER_TTL_MS = 60_000;
const LOGIN_WAIT_ATTEMPTS = 12;

function markLoginPending(): void {
  try {
    localStorage.setItem(LOGIN_MARKER, String(Date.now()));
  } catch {
    // Private mode without storage: the wait below simply does not happen.
  }
}

function clearLoginMarker(): void {
  try {
    localStorage.removeItem(LOGIN_MARKER);
  } catch {
    // Nothing to clear if storage is unavailable.
  }
}

/** True while a sign-in submitted in this browser may still be landing. */
function loginPending(): boolean {
  try {
    const raw = localStorage.getItem(LOGIN_MARKER);
    if (!raw) return false;
    const age = Date.now() - Number(raw);
    return Number.isFinite(age) && age >= 0 && age < LOGIN_MARKER_TTL_MS;
  } catch {
    return false;
  }
}

type ApiState = 'checking' | 'ok' | 'degraded' | 'down';

/**
 * Whether the API and its dependencies answer right now. The gate is the only screen a signed-out
 * visitor sees, so an outage — a gateway 502 or a proxy 500 — must be readable here instead of
 * looking like a wrong passphrase.
 */
function useApiState(): ApiState {
  const [state, setState] = useState<ApiState>('checking');

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        const health = await fetch('/api/health', { signal: AbortSignal.timeout(8_000) });
        if (!health.ok) {
          if (!cancelled) setState('down');
          return;
        }
      } catch {
        if (!cancelled) setState('down');
        return;
      }
      try {
        const ready = await fetch('/api/ready', { signal: AbortSignal.timeout(8_000) });
        if (!cancelled) setState(ready.ok ? 'ok' : 'degraded');
      } catch {
        // Liveness answered, so the API is up; an unreachable readiness probe is not an outage.
        if (!cancelled) setState('ok');
      }
    };
    void check();
    const timer = setInterval(() => void check(), 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  return state;
}

const API_STATE_TEXT: Record<ApiState, string> = {
  checking: 'Engine: checking…',
  ok: 'Engine connected',
  degraded: 'Engine connected, its book is not ready yet',
  down: 'Engine cannot be reached yet',
};

/**
 * The door to the dashboard — open by default since 11 Dec 2026. With owner sign-in off
 * (the default) the probe says so and the desk simply opens, old stored passphrase or not.
 * With OWNER_AUTH_ENABLED=true nothing inside renders until the server confirms a live owner
 * session; every write later carries the per-session CSRF token, and a lost session comes back
 * here. First-run setup additionally demands the one-time setup token from the server host, so
 * a visitor of a shared or public URL cannot claim ownership.
 */
export function OwnerGate({ children }: { children: React.ReactNode }) {
  const [phase, setPhase] = useState<Phase>('loading');
  const apiState = useApiState();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [setupLocked, setSetupLocked] = useState(false);

  const probe = useCallback(() => {
    let cancelled = false;
    setError(null);

    const check = async (attemptsLeft: number): Promise<void> => {
      try {
        const session = await auth.session();
        if (cancelled) return;
        if (gatePhaseFor(session) === 'ready') {
          clearLoginMarker();
          setCsrfToken(session.csrfToken); // null when sign-in is off: no token exists, none is sent
          setPhase('ready');
          return;
        }
        // A sign-in submitted moments ago may still be landing after a reload: wait for it instead
        // of showing the form to someone who just signed in.
        if (attemptsLeft > 0 && loginPending()) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          if (cancelled) return;
          await check(attemptsLeft - 1);
          return;
        }
        clearLoginMarker();
        setSetupLocked(Boolean(session.setupLocked));
        setPhase(gatePhaseFor(session));
      } catch (err: unknown) {
        if (cancelled) return;
        // An unreachable engine is not a locked door: never answer a failed
        // probe with a password form (the other half of the 11 Dec bug).
        setError(err instanceof Error ? err.message : 'The engine cannot be reached yet.');
        setPhase('unreachable');
      }
    };

    void check(LOGIN_WAIT_ATTEMPTS);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => probe(), [probe]);

  useEffect(() => {
    onAuthLost(() => {
      setCsrfToken(null);
      setPassphrase('');
      setNotice('Your session has ended. Please sign in again.');
      setError(null);
      setPhase('login');
    });
    return () => onAuthLost(null);
  }, []);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (phase === 'setup') {
      // Check what the user typed before asking for the operator token, so a typo is reported first.
      if (passphrase.length < MIN_LENGTH) {
        setError(`Use at least ${MIN_LENGTH} characters.`);
        return;
      }
      if (passphrase !== confirmation) {
        setError('The two passwords do not match.');
        return;
      }
      if (setupToken.trim().length === 0) {
        setError('Enter the one-time setup token from the server.');
        return;
      }
    } else if (passphrase.length === 0) {
      setError('Enter your password.');
      return;
    }
    setBusy(true);
    try {
      markLoginPending();
      const session =
        phase === 'setup' ? await auth.setup(passphrase, setupToken.trim()) : await auth.login(passphrase);
      if (!session.csrfToken) throw new Error('The engine did not issue a session.');
      clearLoginMarker();
      setCsrfToken(session.csrfToken);
      setPassphrase('');
      setConfirmation('');
      setSetupToken('');
      setPhase('ready');
    } catch (err) {
      clearLoginMarker();
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
      setPassphrase('');
    } finally {
      setBusy(false);
    }
  };

  if (phase === 'ready') return <>{children}</>;

  if (phase === 'loading') {
    return (
      <div className="auth-shell">
        <div className="card auth-card">
          <p className="muted">Checking your session…</p>
        </div>
      </div>
    );
  }

  if (phase === 'unreachable') {
    return (
      <div className="auth-shell">
        <main className="card auth-card" aria-labelledby="auth-title">
          <div className="brand auth-brand">
            <BrandMark size={26} />
            <span>
              <span className="brand-name">DEX AI</span>
              <br />
              <span className="brand-sub">The owner’s private desk</span>
            </span>
          </div>
          <h1 className="card-title auth-title" id="auth-title">
            The engine is not answering yet
          </h1>
          <p className="muted auth-lede">
            {error ?? 'The engine cannot be reached yet.'} Nothing is locked and no password is
            being asked for — start the engine, then check again.
          </p>
          <button
            type="button"
            className="btn btn--primary auth-submit"
            onClick={() => {
              setPhase('loading');
              probe();
            }}
          >
            Check again
          </button>
        </main>
      </div>
    );
  }

  const setup = phase === 'setup';
  if (setup && setupLocked) {
    return (
      <div className="auth-shell">
        <main className="card auth-card" aria-labelledby="auth-title">
          <div className="brand auth-brand">
            <BrandMark size={26} />
            <span>
              <span className="brand-name">DEX AI</span>
              <br />
              <span className="brand-sub">The owner’s private desk</span>
            </span>
          </div>
          <h1 className="card-title auth-title" id="auth-title">
            Setup is locked
          </h1>
          <p className="muted auth-lede">
            This dashboard has no owner yet, and first setup needs a one-time token that exists only on
            the server. A stranger cannot claim to be the owner.
          </p>
          <p className="muted auth-lede">
            On the server, set <code>OWNER_SETUP_TOKEN</code> or read the token written to{' '}
            <code>owner-setup-token</code> beside the database, then restart the server.
          </p>
          <button type="button" className="btn btn--primary auth-submit" onClick={() => probe()}>
            Check again
          </button>
        </main>
      </div>
    );
  }
  return (
    <div className="auth-shell">
      <main className="card auth-card" aria-labelledby="auth-title">
        <div className="brand auth-brand">
          <BrandMark size={26} />
          <span>
            <span className="brand-name">DEX AI</span>
            <br />
            <span className="brand-sub">The owner’s private desk</span>
          </span>
        </div>
        <h1 className="card-title auth-title" id="auth-title">
          {setup ? 'Create the owner password' : 'Welcome back'}
        </h1>
        <p className="muted auth-lede">
          {setup
            ? 'First time here: paste the one-time setup token from the server, then choose one password that opens this desk. The password is only ever stored as a salted hash.'
            : 'This desk is private. Enter the owner password to come in.'}
        </p>
        <p
          className={`auth-api auth-api--${apiState}`}
          role="status"
          aria-live="polite"
          data-state={apiState}
        >
          <span className="auth-api__dot" aria-hidden="true" />
          {API_STATE_TEXT[apiState]}
        </p>
        <form onSubmit={submit} className="auth-form" noValidate>
          {setup ? (
            <label className="field">
              <span>One-time setup token</span>
              <input
                className="input"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={setupToken}
                onChange={(event) => setSetupToken(event.target.value)}
                required
                autoFocus
              />
            </label>
          ) : null}
          <div className="field auth-passwords">
            <label htmlFor="owner-passphrase">Password</label>
            <input
              id="owner-passphrase"
              className="input"
              type="password"
              autoComplete={setup ? 'new-password' : 'current-password'}
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
              minLength={setup ? MIN_LENGTH : undefined}
              required
              autoFocus={!setup}
            />
            {setup ? (
              <>
                <label htmlFor="owner-passphrase-confirm">Repeat the password</label>
                <input
                  id="owner-passphrase-confirm"
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  minLength={MIN_LENGTH}
                  required
                />
              </>
            ) : null}
          </div>
          {error ? (
            <p className="auth-error" role="alert">
              {error}
            </p>
          ) : null}
          {notice ? (
            <p className="muted" role="status">
              {notice}
            </p>
          ) : null}
          <button type="submit" className="btn btn--primary auth-submit" disabled={busy}>
            {busy ? 'One moment…' : setup ? 'Create password and continue' : 'Sign in'}
          </button>
        </form>
        <p className="muted auth-foot">
          Five wrong tries lock the door for 15 minutes. A session ends after 12 hours, or an hour without activity.
        </p>
      </main>
    </div>
  );
}
