import type { ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import { useHome, useNow } from '../hooks/useHome';
import { useTheme } from '../hooks/useTheme';
import { modeSwitchAction } from '../lib/theme';
import { BrandMark } from './Brand';
import { HunterCore } from './HunterCore';

function Freshness() {
  const { home, receivedAt, live, error } = useHome();
  const now = useNow();
  if (!receivedAt) {
    return (
      <span className="sb-fresh">
        <i className="sb-dot sb-dot--rest" /> {error ? 'engine not connected yet' : 'reaching the engine…'}
      </span>
    );
  }
  const detik = Math.max(0, Math.round((now - receivedAt) / 1000));
  const teks = detik < 2 ? 'just updated' : detik < 90 ? `updated ${detik} seconds ago` : `updated ${Math.round(detik / 60)} minutes ago`;
  return (
    <span className="sb-fresh" title={live ? 'Balance pushed live from the server' : 'Balance fetched regularly'}>
      <i className={`sb-dot ${home?.running ? 'sb-dot--live' : 'sb-dot--rest'}`} />
      {home?.running ? (home.paused ? 'paused · ' : 'engine running · ') : 'engine resting · '}
      {teks}
    </span>
  );
}

/** The one switch: Azure Daydream by day, the same sky by night. */
export function ModeSwitch() {
  const { theme, night, toggleTheme } = useTheme();
  const action = modeSwitchAction(theme);
  return (
    <button
      type="button"
      className="sb-mode"
      aria-pressed={night}
      aria-label={`Azure Daydream, ${action.now} now. ${action.label}.`}
      title={`Azure Daydream, ${action.now} now. ${action.label}.`}
      onClick={toggleTheme}
    >
      <span aria-hidden="true">{action.icon}</span>
      {action.label}
    </button>
  );
}

export function SahabatLayout({ children }: { children: ReactNode }) {
  useTheme(); // tema terpasang & mengikuti pilihan tersimpan
  return (
    <div className="sb-shell">
      <header className="sb-top">
        <NavLink to="/" className="sb-brand">
          <BrandMark size={34} />
          <b>DEX AI <span>Sahabat</span></b>
        </NavLink>
        <nav className="sb-nav" aria-label="Main pages">
          <NavLink to="/" end>Home</NavLink>
          <NavLink to="/brain">Brain</NavLink>
          <NavLink to="/posisi">Positions</NavLink>
          <NavLink to="/catatan">Journal</NavLink>
          <NavLink to="/wallet">Wallet</NavLink>
          <NavLink to="/setelan">Settings</NavLink>
        </nav>
        <Freshness />
        <ModeSwitch />
      </header>
      <main className="sb-main">{children}</main>
    </div>
  );
}

/** Keadaan ramah saat mesin belum bisa dihubungi: bukan layar putih, bukan terlihat rusak. */
export function MesinBelumTerhubung() {
  const { error, refresh } = useHome();
  return (
    <section className="sb-card sb-empty">
      <HunterCore mood="resting" />
      <h2>The engine is not answering yet</h2>
      <p>
        The sky is quiet — the DEX AI server cannot be reached from here yet. Nothing on this page is
        broken; once the engine wakes up, the numbers and their stories will appear on their own, no reload needed.
      </p>
      {error ? <p className="sb-muted" style={{ marginTop: 12 }}>{error}</p> : null}
      <p style={{ marginTop: 18 }}>
        <button type="button" className="sb-btn" onClick={refresh}>Try reaching it again</button>
      </p>
    </section>
  );
}
