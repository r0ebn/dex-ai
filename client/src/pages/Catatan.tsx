import { useCallback, useEffect, useState } from 'react';
import { request } from '../lib/api';
import { alasanKeluar, angka, hariJam, hasil, kelasJalur, persen, type SahabatCatatan } from '../lib/sahabat';
import { CoinLogo } from '../components/CoinLogo';
import { HunterCore } from '../components/HunterCore';
import { TokenLink } from '../components/TokenLink';
import { useMode } from '../hooks/useMode';
import { LiveJournal, useLive } from '../components/Live';

const nada = (v: number) => (v === 0 ? 'sb-flat' : v > 0 ? 'sb-up' : 'sb-down');
/** winRate boleh datang sebagai 0,42 atau 42; dua-duanya dibaca sama. */
const persenMenang = (v: number) => `${angka(v <= 1 ? v * 100 : v)}%`;

export function Catatan() {
  const { mode } = useMode();
  const { live } = useLive();
  const [data, setData] = useState<SahabatCatatan | null>(null);
  const [galat, setGalat] = useState<string | null>(null);

  const ambil = useCallback(async () => {
    try {
      setData(await request<SahabatCatatan>('/sahabat/catatan', { signal: AbortSignal.timeout(4_000) }));
      setGalat(null);
    } catch (err) {
      setGalat(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void ambil();
    const t = window.setInterval(() => { if (document.visibilityState === 'visible') void ambil(); }, 30_000);
    const bangun = () => { if (document.visibilityState === 'visible') void ambil(); };
    window.addEventListener('focus', bangun);
    return () => { window.clearInterval(t); window.removeEventListener('focus', bangun); };
  }, [ambil]);

  if (mode === 'live') {
    return (
      <div className="sb-page">
        <section>
          <p className="sb-greet sb-greet--live">Live journal · real money</p>
          <h1 className="sb-sentence">The real-money book, kept apart from practice.</h1>
        </section>
        {live ? <LiveJournal live={live} /> : <p className="sb-notice">Reaching the engine…</p>}
      </div>
    );
  }
  if (!data) {
    return (
      <div className="sb-page">
        <section className="sb-card sb-empty">
          <HunterCore mood={galat ? 'resting' : 'hunting'} />
          <h2>{galat ? 'The journal cannot be opened yet' : 'Opening the journal…'}</h2>
          <p>{galat ? 'The engine is not answering yet, so the book cannot be read. Once it wakes up, this page will fill in on its own.' : 'One moment, fetching this week’s stories from the engine.'}</p>
          {galat ? <p style={{ marginTop: 18 }}><button type="button" className="sb-btn" onClick={() => void ambil()}>Try again</button></p> : null}
        </section>
      </div>
    );
  }

  const terbaik = [...data.weekly].sort((a, b) => b.pnlUsd - a.pnlUsd)[0];
  return (
    <div className="sb-page">
      <section>
        <p className="sb-greet">Journal</p>
        <h1 className="sb-sentence">
          {terbaik && terbaik.trades
            ? `This week ${terbaik.strategyName}${terbaik.laneLabel ? ` (${terbaik.laneLabel} lane)` : ''} has the most to tell: ${hasil(terbaik.pnlUsd)} from ${terbaik.trades} ${terbaik.trades === 1 ? 'hunt' : 'hunts'}.`
            : 'The book is still clean this week. The first story is on its way.'}
        </h1>
        <p className="sb-sub">Evidence per hunter and per lane, so next week’s decisions are born from our own data — not from feelings.</p>
      </section>

      <section className="sb-card" aria-label="Weekly report">
        <h2 className="sb-h">The last week, per hunter</h2>
        {data.weekly.length ? (
          <div className="sb-rows" style={{ marginTop: 8 }}>
            {data.weekly.map((w, i) => (
              <div className="sb-row sb-row--hunter" key={`${w.strategy}-${w.lane ?? ''}-${i}`} data-hunter={w.strategy ?? undefined}>
                <div className="sb-grow">
                  <b className="sb-hunter-name">{w.strategyName}</b>{' '}
                  {w.laneLabel ? <span className={`sb-chip ${kelasJalur(w.lane)}`}>{w.lane === 'p6' ? '⚡ ' : w.lane === 'istimewa' ? '★ ' : ''}{w.laneLabel} lane</span> : null}
                  <div className="sb-muted">
                    {w.trades ? `${w.trades} ${w.trades === 1 ? 'hunt' : 'hunts'} finished, ${w.wins} in profit (${persenMenang(w.winRate)} win rate)` : 'no hunts finished yet'}
                  </div>
                </div>
                <div className={`sb-num ${nada(w.pnlUsd)}`} style={{ fontSize: 20 }}>{hasil(w.pnlUsd)}</div>
              </div>
            ))}
          </div>
        ) : (
          <p className="sb-sub">Nothing has finished this week yet. This report fills in on its own once the first position closes.</p>
        )}
      </section>

      <section className="sb-card" aria-label="Stories already finished">
        <h2 className="sb-h">Stories already finished</h2>
        {data.closed.length ? (
          <div className="sb-rows" style={{ marginTop: 8 }}>
            {data.closed.map((c) => (
              <div className="sb-row sb-row--coin" key={c.id} data-hunter={c.strategy ?? undefined} data-lane={c.lane ?? undefined}>
                <CoinLogo symbol={c.symbol} mint={c.mint} imageUrl={c.imageUrl} size={40} />
                <div className="sb-grow">
                  <b><TokenLink url={c.dexscreenerUrl} symbol={c.symbol} /></b>{' '}
                  {c.laneLabel ? <span className={`sb-chip ${kelasJalur(c.lane)}`}>{c.lane === 'p6' ? '⚡ ' : c.lane === 'istimewa' ? '★ ' : ''}{c.laneLabel}</span> : null}{' '}
                  <span className="sb-muted">· <b className="sb-hunter-name">{c.strategyName}</b> · {hariJam(c.closedAt)}</span>
                  <div className="sb-muted" style={{ fontSize: 'var(--fs-md)', color: 'var(--text)' }}>{c.story}</div>
                  <div className="sb-muted">Finished because {alasanKeluar(c.exitReason)}.</div>
                </div>
                <div className="sb-num">
                  <span className={nada(c.pnlUsd)} style={{ fontSize: 18 }}>{hasil(c.pnlUsd)}</span>
                  <div className="sb-muted">{persen(c.pnlPct)}</div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="sb-sub">No story has ended yet. The first one to finish will appear here, reason and all.</p>
        )}
      </section>

      <section className="sb-card sb-card--soft" aria-label="Shadow mode">
        <h2 className="sb-h">Even the rejected stay under watch</h2>
        <p className="sb-sub">
          {data.shadow.tracked
            ? `The engine follows the fate of ${angka(data.shadow.tracked)} ${data.shadow.tracked === 1 ? 'candidate' : 'candidates'} it rejected: ${angka(data.shadow.wouldHaveWon)} would have won after all, ${angka(data.shadow.wouldHaveLost)} would have lost. This is how we learn whether its filters are too strict, or whether they are saving us.`
            : 'Candidates the filters reject are still recorded and followed, so we know the price of every “no”. Nothing has gathered yet.'}
        </p>
        {data.shadow.note ? <p className="sb-muted" style={{ marginTop: 8 }}>{data.shadow.note}</p> : null}
      </section>

      <section className="sb-card sb-card--soft" aria-label="The guards’ quotas">
        <h2 className="sb-h">The guards’ quotas</h2>
        <p className="sb-sub">Security checks and narration are used as sparingly as possible: only for candidates that have already passed every free filter.</p>
        {data.usage.length ? (
          <div className="sb-rows" style={{ marginTop: 8 }}>
            {data.usage.map((u) => (
              <div className="sb-row" key={u.provider}>
                <div className="sb-grow">
                  <b>{u.provider}</b>
                  {u.note ? <div className="sb-muted">{u.note}</div> : null}
                </div>
                <div className="sb-muted" style={{ textAlign: 'right' }}>
                  <b style={{ color: 'var(--heading)' }}>{angka(u.callsToday)}</b> today · {angka(u.callsMonth)} this month
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="sb-sub">No usage recorded yet.</p>
        )}
      </section>
    </div>
  );
}
