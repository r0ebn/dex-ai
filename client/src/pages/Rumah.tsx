import { Link } from 'react-router-dom';
import { useEffect, useRef, useState } from 'react';
import { useHome } from '../hooks/useHome';
import { Controls } from '../components/Controls';
import { MesinBelumTerhubung } from '../components/SahabatLayout';
import { PositionCard } from '../components/PositionCard';
import { Ticket } from '../components/Ticket';
import { CoinLogo } from '../components/CoinLogo';
import { HunterCore } from '../components/HunterCore';
import { HUNTERS, hasil, persen, sapaan, uang } from '../lib/sahabat';
import { useMode } from '../hooks/useMode';
import { LiveHome } from '../components/Live';
import { TokenLink } from '../components/TokenLink';
import { RpcOnboarding } from '../components/RpcOnboarding';

/** Angka besar yang bergerak halus ke nilai barunya, tidak melompat. */
function useAngkaHalus(target: number | null): number | null {
  const [nilai, setNilai] = useState<number | null>(target);
  const dari = useRef<number | null>(target);
  useEffect(() => {
    if (target === null) { setNilai(null); dari.current = null; return; }
    const awal = dari.current ?? target;
    if (awal === target) { setNilai(target); return; }
    const mulai = performance.now();
    let raf = 0;
    const langkah = (t: number) => {
      const k = Math.min(1, (t - mulai) / 650);
      const halus = 1 - (1 - k) ** 3;
      const v = awal + (target - awal) * halus;
      dari.current = v;
      setNilai(v);
      if (k < 1) raf = requestAnimationFrame(langkah);
    };
    raf = requestAnimationFrame(langkah);
    return () => cancelAnimationFrame(raf);
  }, [target]);
  return nilai;
}

const nada = (v: number | null | undefined) => (v === null || v === undefined || v === 0 ? 'sb-flat' : v > 0 ? 'sb-up' : 'sb-down');

export function Rumah() {
  const { mode } = useMode();
  const { home } = useHome();
  const equityHalus = useAngkaHalus(home?.equity ?? null);
  if (mode === 'live') return <LiveHome />;
  if (!home) return <div className="sb-page"><MesinBelumTerhubung /></div>;

  const musim = home.season;
  return (
    <div className="sb-page">
      <section>
        <p className="sb-greet">{sapaan()}</p>
        <h1 className="sb-sentence">{home.sentence}</h1>
      </section>

      {/* Resting, the one thing this page is for is starting — so the ticket
          comes first and the capital, weather and hunter cards follow it
          (11 Dec 2026: nobody should scroll just to begin). Running,
          there is no ticket and the page is exactly what it always was. */}
      {!home.running ? <Ticket /> : null}

      <section className="sb-card" aria-label="Your capital now">
        <p className="sb-label">Your capital now{home.running ? '' : ' · engine resting'}</p>
        <div className="sb-equity" style={{ marginTop: 8 }}>
          <div className="sb-equity-num">{uang(equityHalus)}</div>
          <div className="sb-equity-side">
            {home.sessionPnl !== null ? (
              <span>
                This session <b className={nada(home.sessionPnl)}>{hasil(home.sessionPnl)}</b>
                {home.startingEquity !== null ? <> from starting capital of {uang(home.startingEquity, 0)}</> : null}
              </span>
            ) : null}
            <span>Today <b className={nada(home.todayPnl)}>{hasil(home.todayPnl)}</b></span>
            {home.cash !== null ? <span>Free cash <b>{uang(home.cash)}</b> · paper mode, pretend money</span> : null}
          </div>
        </div>
        <div style={{ marginTop: 18 }}>
          <Controls />
        </div>
      </section>

      {home.idleReason ? (
        <div className="sb-idle" role="status">
          <span aria-hidden="true">🍃</span>
          <span><b>Why the engine is quiet?</b> {home.idleReason}</span>
        </div>
      ) : null}

      <RpcOnboarding rpcConfigured={home.rpcConfigured} />

      <section className="sb-card sb-card--soft" aria-label="Market season">
        <div className="sb-season">
          <span aria-hidden="true">{musim.caution ? '🌧️' : '☀️'}</span>
          <b>{musim.label}</b>
          {musim.solChangeH24 !== null ? (
            <span className="sb-muted">SOL <b className={nada(musim.solChangeH24)}>{persen(musim.solChangeH24)}</b> in the last day</span>
          ) : null}
        </div>
        <p className="sb-sub">
          {musim.caution
            ? 'The weather is not very friendly, so the hunters are holding back: only truly Elite candidates and clean P6 spikes are allowed through.'
            : 'The weather is friendly enough. The hunters may work with their usual courage, still with their own brakes on.'}
        </p>
      </section>

      <section aria-label="Three hunters">
        <h2 className="sb-h">Your three hunters</h2>
        <p className="sb-sub" style={{ marginBottom: 16 }}>One shared wallet, three temperaments. Today’s result, and what each one is holding.</p>
        <div className="sb-hunters">
          {HUNTERS.map((meta) => {
            const h = home.hunters.find((x) => x.key === meta.key);
            const aktif = Boolean(h?.enabled && home.running);
            const dipegang = home.positions.filter((x) => x.strategy === meta.key);
            return (
              <article key={meta.key} className={`sb-card sb-card--soft sb-hunter ${aktif ? 'sb-hunter--live' : 'sb-hunter--off'}`} data-key={meta.key} data-hunter={meta.key}>
                <h3>
                  {h?.name ?? meta.name}
                  <span className={`sb-chip ${aktif ? 'sb-chip--hunter' : ''}`}>
                    {aktif ? <i className="sb-dot sb-dot--live sb-dot--hunter" aria-hidden="true" /> : null}
                    {aktif ? 'on watch' : h?.enabled ? 'ready' : 'resting'}
                  </span>
                </h3>
                <p className="sb-muted" style={{ margin: '4px 0 0' }}>{meta.watak}.</p>
                <div className={`sb-big ${nada(h?.todayPnl ?? 0)}`}>{hasil(h?.todayPnl ?? 0)}</div>
                <p className="sb-muted" style={{ margin: 0 }}>
                  today · holding <b>{h?.openCount ?? 0}</b> {(h?.openCount ?? 0) === 1 ? 'position' : 'positions'}
                  {h && h.closedToday > 0 ? <> · {h.closedToday} finished, {h.winsToday} of them in profit</> : <> · nothing finished yet today</>}
                </p>
                {dipegang.length ? (
                  <div className="sb-hunter-coins" aria-label={`Holding ${dipegang.map((x) => x.symbol).join(', ')}`}>
                    {dipegang.slice(0, 4).map((x) => (
                      <span className="sb-coin-chip" key={x.id} data-lane={x.lane ?? undefined}>
                        <CoinLogo symbol={x.symbol} mint={x.mint} imageUrl={x.imageUrl} size={24} />
                        <b><TokenLink url={x.dexscreenerUrl} symbol={x.symbol} /></b>
                        <span className={nada(x.pnlPct)}>{persen(x.pnlPct)}</span>
                      </span>
                    ))}
                    {dipegang.length > 4 ? <span className="sb-muted">+{dipegang.length - 4} more</span> : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      </section>

      <section aria-label="What they are holding">
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 14, flexWrap: 'wrap' }}>
          <h2 className="sb-h">What they are holding</h2>
          {home.positions.length ? <Link to="/posisi" className="sb-btn sb-btn--ghost">All positions & their brakes →</Link> : null}
        </div>
        <div style={{ marginTop: 16 }}>
          {home.positions.length ? (
            <div className="sb-positions">
              {home.positions.map((p) => <PositionCard key={p.id} p={p} />)}
            </div>
          ) : (
            <div className="sb-card sb-empty">
              <HunterCore mood={home.running && !home.paused ? 'hunting' : 'resting'} />
              <h2>{home.running ? 'Nothing held yet' : 'The engine is resting'}</h2>
              <p>
                {home.running
                  ? 'Your money is whole in cash, waiting for a chance worth taking — not forcing a buy. Patient quiet is a healthy decision.'
                  : 'No paper session is running. The ticket at the top of this page is ready whenever you are; nothing here is in a hurry.'}
              </p>
            </div>
          )}
        </div>
      </section>

    </div>
  );
}
