import { useState, type ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import { useHome, useNow } from '../hooks/useHome';
import { useTheme } from '../hooks/useTheme';
import { modeSwitchAction } from '../lib/theme';
import { BrandMark } from './Brand';
import { HunterCore } from './HunterCore';
import { modeSwitchView, useMode } from '../hooks/useMode';
import { LiveEmergency } from './Live';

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

/** The star of the dashboard: PAPER TRADING | LIVE TRADING, readable at a glance. */
export function TradingModeSwitch() {
  const { mode, state, flip } = useMode();
  const [galat, setGalat] = useState<string | null>(null);
  const { locked, reason } = modeSwitchView(state);
  const choose = (m: 'paper' | 'live') => {
    if (m === mode) return;
    if (locked) { setGalat(reason); return; }
    setGalat(null);
    void flip(m).then((err) => setGalat(err));
  };
  return (
    <div className="sb-trading-switch-wrap">
      <div className={`sb-trading-switch sb-trading-switch--${mode}`} role="group" aria-label="Paper trading or live trading">
        <button type="button" className={mode === 'paper' ? 'is-on' : ''} aria-pressed={mode === 'paper'} onClick={() => choose('paper')}>
          <b>PAPER TRADING</b><small>pretend money</small>
        </button>
        <button type="button" className={`sb-trading-switch-live ${mode === 'live' ? 'is-on' : ''}`} aria-pressed={mode === 'live'} onClick={() => choose('live')}>
          <b>{state?.liveRunning ? '● ' : ''}LIVE TRADING</b><small>{state?.liveRunning ? 'running · real money' : 'real money'}</small>
        </button>
      </div>
      {galat ? <p className="sb-trading-switch-note" role="alert">{galat}</p> : null}
    </div>
  );
}

export function SahabatLayout({ children }: { children: ReactNode }) {
  useTheme(); // tema terpasang & mengikuti pilihan tersimpan
  const { mode, state } = useMode();
  return (
    <div className={`sb-shell sb-shell--${mode}`}>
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
      <div className="sb-switch-row">
        <TradingModeSwitch />
        {state?.liveRunning ? (
          <div className="sb-live-banner" role="status">
            <b>● LIVE — real money is trading.</b>
            <span>Exits and brakes are on. This button freezes everything and locks the wallet; it never force-sells.</span>
            <LiveEmergency />
          </div>
        ) : mode === 'live' ? (
          <p className="sb-live-banner sb-live-banner--calm">Live mode: every number on this side is real SOL. Nothing is running yet.</p>
        ) : (
          <p className="sb-paper-banner">Paper mode: pretend money, honest practice. Real SOL lives on the other side of the switch.</p>
        )}
      </div>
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
