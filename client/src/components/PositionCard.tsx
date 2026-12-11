import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useHome, useNow } from '../hooks/useHome';
import {
  angka, durasi, hasil, hariJam, kataSkor, kelasJalur, persen, polaManusia, uang, type SahabatPosition,
} from '../lib/sahabat';
import { CoinLogo } from './CoinLogo';
import { TokenLink } from './TokenLink';
import { BrakeBar, peakPctOf } from './BrakeBar';

/**
 * A soft heartbeat when the price actually moves: the payload's own value
 * is compared with the last one this card saw, and only a real change
 * pulses, once, in the direction it moved. Polling an unchanged price
 * stays perfectly still, and reduced motion stills it in CSS.
 */
function useDenyut(value: number | null): 'up' | 'down' | null {
  const sebelum = useRef<number | null>(value);
  const [denyut, setDenyut] = useState<'up' | 'down' | null>(null);
  useEffect(() => {
    const lama = sebelum.current;
    sebelum.current = value;
    if (lama === null || value === null || lama === value) return;
    setDenyut(value > lama ? 'up' : 'down');
    const t = window.setTimeout(() => setDenyut(null), 1_100);
    return () => window.clearTimeout(t);
  }, [value]);
  return denyut;
}

function nada(v: number | null | undefined): string {
  if (v === null || v === undefined || v === 0) return 'sb-flat';
  return v > 0 ? 'sb-up' : 'sb-down';
}

function rincianSinyal(p: SahabatPosition): [string, string][] {
  const raw = p.signalDetail ?? p.signal;
  if (!raw) return [];
  if (typeof raw === 'string') return [['Signal', raw]];
  return Object.entries(raw)
    .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object')
    .map(([k, v]) => [
      k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase(),
      typeof v === 'number' ? angka(v, Number.isInteger(v) ? 0 : 2) : String(v),
    ]);
}

/** Satu posisi sebagai cerita: siapa menangkap, jalurnya, kenapa dibeli, remnya, sisa waktunya. */
export function PositionCard({ p, detail = false }: { p: SahabatPosition; detail?: boolean }) {
  const { receivedAt } = useHome();
  const now = useNow(p.timeLeftMinutes !== null ? 1000 : 30_000);
  const [buka, setBuka] = useState(detail);
  const kata = kataSkor(p.score);
  const pola = polaManusia(p.pattern);
  const sisa =
    p.timeLeftMinutes === null ? null : p.timeLeftMinutes - (receivedAt ? (now - receivedAt) / 60_000 : 0);
  const sinyal = rincianSinyal(p);
  // Time left as something you can feel: the share of the allowance still in
  // hand, and a quiet pulse once under ten minutes remain (P6 lives fast).
  const jatah = p.holdLimitMinutes;
  const bagianWaktu = sisa === null || !jatah ? null : Math.max(0, Math.min(100, (sisa / jatah) * 100));
  const mendesak = sisa !== null && sisa <= 10;
  const denyut = useDenyut(p.pnlPct ?? p.valueUsd);

  return (
    <article
      className={`sb-card sb-card--soft sb-position ${p.lane === 'istimewa' ? 'sb-position--elite' : ''} ${denyut ? `sb-position--tick-${denyut}` : ''}`}
      data-hunter={p.strategy || undefined}
      data-lane={p.lane ?? undefined}
    >
      <div className="sb-pos-head">
        <CoinLogo symbol={p.symbol} mint={p.mint} imageUrl={p.imageUrl} size={62} className="sb-coin--hero" />
        {p.score !== null ? (
          <div
            className={`sb-score-ring ${kata === 'Elite' ? 'sb-score-ring--gold' : kata === 'Watchlist' ? 'sb-score-ring--pink' : ''}`}
            style={{ '--v': Math.max(0, Math.min(100, p.score)) } as CSSProperties}
            aria-label={`Score ${angka(p.score, 1)}`}
          >
            <span>{angka(p.score, 0)}</span>
          </div>
        ) : null}
        <div>
          <div className="sb-pos-symbol">
            <TokenLink url={p.dexscreenerUrl} symbol={p.symbol} /> {kata === 'Elite' ? <span aria-hidden="true">★</span> : null}
          </div>
          <div className="sb-muted">
            Caught by <b>{p.strategyName}</b>
            {p.laneLabel ? <> through the <b>{p.laneLabel} lane</b></> : null} · entered {hariJam(p.openedAt)}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {kata ? <span className={`sb-chip ${kata === 'Elite' ? 'sb-chip--gold' : kata === 'Watchlist' ? 'sb-chip--pink' : ''}`}>{kata}</span> : null}
          {p.laneLabel ? <span className={`sb-chip ${kelasJalur(p.lane)}`}>{p.lane === 'p6' ? '⚡ ' : p.lane === 'istimewa' ? '★ ' : ''}{p.laneLabel}</span> : null}
        </div>
        <div className="sb-pos-pnl">
          <b className={nada(p.pnlUsd)}>{hasil(p.pnlUsd)}</b>
          <span>{persen(p.pnlPct)} · now {uang(p.valueUsd)}</span>
        </div>
      </div>

      <p className="sb-story">{p.story}</p>

      <BrakeBar
        input={{
          takeProfitPct: p.takeProfitPct,
          stopLossPct: p.stopLossPct,
          trailingPct: p.trailingPct,
          currentPct: p.pnlPct,
          peakPct: peakPctOf(p.entryPrice, p.highWaterPrice),
        }}
      />

      <div className="sb-facts">
        <span>Entry capital <b>{uang(p.entryUsd)}</b></span>
        <span>Worth now <b>{uang(p.valueUsd)}</b></span>
        {sisa !== null ? (
          <span className={`sb-hold ${mendesak ? 'sb-hold--urgent' : ''}`}>
            <span>
              {sisa > 0
                ? <>{p.lane === 'p6' ? '⚡ P6 time left' : 'Hold time left'} <span className="sb-countdown">{durasi(sisa)}</span>{jatah ? <span className="sb-muted"> of {durasi(jatah)}</span> : null}</>
                : <span className="sb-countdown">time is up, being let go</span>}
            </span>
            {bagianWaktu !== null ? (
              <span
                className="sb-hold-bar"
                role="img"
                aria-label={sisa > 0 ? `${durasi(sisa)} of hold time left` : 'Hold time is up'}
              >
                <i style={{ width: `${bagianWaktu}%` }} />
              </span>
            ) : null}
          </span>
        ) : null}
      </div>

      <button type="button" className="sb-btn sb-btn--ghost" aria-expanded={buka} onClick={() => setBuka((v) => !v)}>
        {buka ? 'Hide the full reasoning ▴' : 'See the full reasoning ▾'}
      </button>
      {buka ? (
        <div className="sb-facts" style={{ marginTop: 4 }}>
          {p.score !== null ? <span>Score when bought <b>{angka(p.score, 1)}{kata ? ` (${kata})` : ''}</b></span> : null}
          {pola ? <span>Market behavior <b>{pola}</b></span> : null}
          <span>Hunter <b>{p.strategyName}</b></span>
          {p.laneLabel ? <span>Lane <b>{p.laneLabel}</b></span> : null}
          <span>Full brakes <b>profit +{angka(p.takeProfitPct)}% · loss -{angka(p.stopLossPct)}% · trailing {angka(p.trailingPct)}%</b></span>
          {sinyal.map(([k, v]) => (
            <span key={k}>{k} <b>{v}</b></span>
          ))}
          <span>Token address <b style={{ wordBreak: 'break-all' }}>{p.mint}</b></span>
          {!sinyal.length ? <span>The raw signal detail stays with the engine; the story above is its summary.</span> : null}
        </div>
      ) : null}
    </article>
  );
}
