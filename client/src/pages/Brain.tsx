import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { request } from '../lib/api';
import { useNow } from '../hooks/useHome';
import {
  angka, durasi, jam, kelasJalur, persen, polaManusia, sejak, uangRingkas,
  type BrainItem, type BrainVerdict, type SahabatBrain,
} from '../lib/sahabat';
import { CoinLogo } from '../components/CoinLogo';
import { HunterCore } from '../components/HunterCore';
import { TokenLink } from '../components/TokenLink';
import { RpcOnboarding } from '../components/RpcOnboarding';

/**
 * The brain, thinking out loud (watching it work matters). Candidates
 * flow in, get filtered, and are turned away or let through — one roomy
 * thought at a time, never the old crowded table. Everything is read from
 * rows the engine already wrote (/api/sahabat/brain, read-only), refreshed
 * every five seconds while the page is visible; the last good reading is
 * never thrown away because one fetch failed.
 */

const VERDICT: Record<BrainVerdict, { label: string; chip: string }> = {
  bought: { label: 'Bought', chip: 'sb-chip--up' },
  through: { label: 'Through the gates', chip: 'sb-chip--pink' },
  watching: { label: 'Still watching', chip: 'sb-chip--gold' },
  turned_away: { label: 'Turned away', chip: 'sb-chip--down' },
};

const GUARD_WORDS: Record<string, string> = {
  clean: 'clean',
  dirty: 'said no',
  fallback_clean: 'clean on on-chain facts',
  unknown: 'could not be verified',
  unavailable: 'not reachable',
};

type Saringan = 'all' | 'through' | 'watching' | 'turned_away';
const SARINGAN: { key: Saringan; label: string; cocok: (v: BrainVerdict) => boolean }[] = [
  { key: 'all', label: 'Every thought', cocok: () => true },
  { key: 'through', label: 'Got through', cocok: (v) => v === 'bought' || v === 'through' },
  { key: 'watching', label: 'Still watching', cocok: (v) => v === 'watching' },
  { key: 'turned_away', label: 'Turned away', cocok: (v) => v === 'turned_away' },
];

const nama = (t: BrainItem) => t.symbol ?? `${t.mint.slice(0, 6)}…`;

function Ring({ t, elite, trialFloor }: { t: BrainItem; elite: number; trialFloor: number }) {
  if (t.score === null) {
    return t.strategy === 'p6'
      ? <div className="sb-p6-ring" aria-label="P6, which does not use a score" title="P6 does not use a score">⚡</div>
      : <div className="sb-no-ring" aria-label="No score recorded">—</div>;
  }
  const kelas = t.score >= elite ? 'sb-score-ring--gold' : t.score >= trialFloor ? 'sb-score-ring--pink' : '';
  return (
    <div
      className={`sb-score-ring ${kelas}`}
      style={{ '--v': Math.max(0, Math.min(100, t.score)) } as CSSProperties}
      aria-label={`Score ${angka(t.score, 1)}`}
    >
      <span>{angka(t.score)}</span>
    </div>
  );
}

function Fakta({ t }: { t: BrainItem }) {
  const g = t.guards;
  const fakta: [string, string][] = [];
  if (t.liquidityUsd !== null) fakta.push(['Liquidity', uangRingkas(t.liquidityUsd)]);
  if (t.chgH1 !== null) fakta.push(['Last hour', persen(t.chgH1)]);
  if (t.pressureScore !== null) fakta.push(['Buy pressure', angka(t.pressureScore)]);
  if (t.buyRatioH1 !== null) fakta.push(['Buyers this hour', `${angka(t.buyRatioH1 * 100)}%`]);
  if (g.rugcheck) fakta.push(['RugCheck', GUARD_WORDS[g.rugcheck] ?? g.rugcheck]);
  if (g.solanaTracker && g.solanaTracker !== 'unavailable') fakta.push(['Solana Tracker', GUARD_WORDS[g.solanaTracker] ?? g.solanaTracker]);
  if (g.narrativeMentions !== null) fakta.push(['Talk on X', `${angka(g.narrativeMentions)} mentions`]);
  if (!fakta.length) return null;
  return (
    <div className="sb-facts">
      {fakta.map(([k, v]) => <span key={k}>{k} <b>{v}</b></span>)}
    </div>
  );
}

function Pikiran({ t, brain, now, baru = false }: { t: BrainItem; brain: SahabatBrain; now: number; baru?: boolean }) {
  const pola = polaManusia(t.pattern);
  return (
    <article
      className={`sb-thought ${baru ? 'sb-thought--new' : ''} ${t.lane === 'istimewa' ? 'sb-thought--elite' : ''}`}
      data-verdict={t.verdict}
      data-hunter={t.strategy ?? undefined}
      data-lane={t.lane ?? undefined}
    >
      <Ring t={t} elite={brain.thresholds.elite} trialFloor={brain.thresholds.trialFloor} />
      <div className="sb-thought-body">
        <div className="sb-thought-head">
          <CoinLogo symbol={t.symbol} mint={t.mint} imageUrl={t.imageUrl} size={34} />
          <span className="sb-thought-symbol"><TokenLink url={t.dexscreenerUrl} symbol={nama(t)} /></span>
          <span className={`sb-chip ${VERDICT[t.verdict].chip}`}>{VERDICT[t.verdict].label}</span>
          {t.laneLabel ? <span className={`sb-chip ${kelasJalur(t.lane)}`}>{t.lane === 'p6' ? '⚡ ' : t.lane === 'istimewa' ? '★ ' : ''}{t.laneLabel} lane</span> : null}
          {pola ? <span className="sb-chip">{pola}</span> : null}
          <span className="sb-thought-when">{sejak(t.at, now)}</span>
        </div>
        <div className="sb-muted">
          {t.strategyName ? <>Looked at by <b className="sb-hunter-name">{t.strategyName}</b></> : 'No hunter claimed this one'}
          {t.score !== null ? <> · score <b>{angka(t.score, 1)}</b></> : t.strategy === 'p6' ? ' · P6 judges the spike, not a score' : null}
        </div>
        <p className="sb-story">{t.reason}</p>
        <Fakta t={t} />
      </div>
    </article>
  );
}

const TAHAP = [
  { key: 'looked', nama: 'Looked at', kecil: 'every candidate check today' },
  { key: 'behaviour', nama: 'Passed behaviour', kecil: 'no distribution, exhaustion, or wash trading' },
  { key: 'guards', nama: 'Cleared the guards', kecil: 'RugCheck and friends, into a lane' },
  { key: 'bought', nama: 'Bought', kecil: 'positions actually opened' },
] as const;

export function Brain() {
  const [brain, setBrain] = useState<SahabatBrain | null>(null);
  const [galat, setGalat] = useState<string | null>(null);
  const [saringan, setSaringan] = useState<Saringan>('all');
  const [tampil, setTampil] = useState(12);
  const [baru, setBaru] = useState<ReadonlySet<string>>(new Set());
  // Every thought id this visit has already seen. The first reading fills it
  // silently; after that, only ids that were not in it count as new arrivals,
  // so a five-second poll never re-animates the whole stream.
  const terlihat = useRef<Set<string> | null>(null);
  const now = useNow(5_000);

  const ambil = useCallback(async () => {
    try {
      const segar = await request<SahabatBrain>('/sahabat/brain', { signal: AbortSignal.timeout(4_000) });
      if (terlihat.current === null) {
        terlihat.current = new Set(segar.stream.map((t) => t.id));
        setBaru(new Set());
      } else {
        const datang = segar.stream.filter((t) => !terlihat.current!.has(t.id)).map((t) => t.id);
        for (const t of segar.stream) terlihat.current.add(t.id);
        setBaru(new Set(datang));
      }
      setBrain(segar);
      setGalat(null);
    } catch (err) {
      setGalat(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void ambil();
    const t = window.setInterval(() => { if (document.visibilityState === 'visible') void ambil(); }, 5_000);
    const bangun = () => { if (document.visibilityState === 'visible') void ambil(); };
    window.addEventListener('focus', bangun);
    document.addEventListener('visibilitychange', bangun);
    return () => {
      window.clearInterval(t);
      window.removeEventListener('focus', bangun);
      document.removeEventListener('visibilitychange', bangun);
    };
  }, [ambil]);

  if (!brain) {
    return (
      <div className="sb-page">
        <section className="sb-card sb-empty">
          <HunterCore mood={galat ? 'resting' : 'hunting'} />
          <h2>{galat ? 'The brain cannot be reached yet' : 'Waking the brain…'}</h2>
          <p>{galat ? 'The engine is not answering yet, so its thoughts cannot be read. Once it wakes up, this page will fill in on its own.' : 'One moment, fetching what the engine has been thinking.'}</p>
          {galat ? <p style={{ marginTop: 18 }}><button type="button" className="sb-btn" onClick={() => void ambil()}>Try again</button></p> : null}
        </section>
      </div>
    );
  }

  const f = brain.funnel;
  const aktif = brain.hunters.filter((h) => h.enabled);
  const { elite, trialFloor } = brain.thresholds;
  const kalimat = brain.paused
    ? 'The brain is paused by your hand. Its last thoughts are still here, and the brakes on open positions keep working.'
    : !brain.running
      ? 'The brain is resting. No session is running, but everything it last thought about is still here.'
      : f.looked === 0
        ? 'The brain is awake and waiting for its first scan of the day.'
        : f.bought > 0
          ? `The brain is awake. Today it has made ${angka(f.looked)} candidate checks, let ${angka(f.guards)} through the guards, and bought ${angka(f.bought)}.`
          : `The brain is awake. Today it has made ${angka(f.looked)} candidate checks and bought nothing yet — that is patience, not sleep.`;

  const scanTerakhir = brain.scan.lastScanAt ? Date.parse(brain.scan.lastScanAt) : NaN;
  const scanBerikut = brain.scan.nextScanAt ? Date.parse(brain.scan.nextScanAt) : NaN;
  const iramaScan = brain.running && Number.isFinite(scanTerakhir) && Number.isFinite(scanBerikut) && scanBerikut > scanTerakhir
    ? Math.max(0, Math.min(100, ((now - scanTerakhir) / (scanBerikut - scanTerakhir)) * 100))
    : null;
  const cocok = SARINGAN.find((s) => s.key === saringan)!.cocok;
  const aliran = brain.stream.filter((t) => cocok(t.verdict));
  const jarak = (t: BrainItem) => {
    if (t.score === null) return null;
    if (t.score >= elite) return 'Elite score, still stopped by something';
    if (t.score >= trialFloor) return `in the Trial band, ${angka(elite - t.score, 1)} points from Elite`;
    return `${angka(trialFloor - t.score, 1)} points from the Trial lane`;
  };

  return (
    <div className="sb-page">
      <section>
        <p className="sb-greet">Brain</p>
        <h1 className="sb-sentence">{kalimat}</h1>
        <p className="sb-sub">
          Watch it think: candidates come in, behaviour and the guards filter them, and almost everything
          is turned away for a reason you can read. This page refreshes itself every few seconds.
        </p>
      </section>

      {brain.idleReason && brain.running ? (
        <div className="sb-idle" role="status"><span aria-hidden="true">🍃</span><span><b>Why the engine is quiet?</b> {brain.idleReason}</span></div>
      ) : null}

      <RpcOnboarding rpcConfigured={brain.rpcConfigured} />

      <section className="sb-brain-state" aria-label="The brain right now">
        <article className="sb-card sb-card--soft">
          <p className="sb-label">Market season</p>
          <div className="sb-state-big">{brain.season.caution ? '🌧️' : '☀️'} {brain.season.label}</div>
          <p className="sb-sub">
            {brain.season.solChangeH24 !== null
              ? <>SOL <b className={brain.season.solChangeH24 >= 0 ? 'sb-up' : 'sb-down'}>{persen(brain.season.solChangeH24)}</b> in the last day. </>
              : 'SOL has not been read yet, so the season is honestly unknown. '}
            {brain.season.caution
              ? 'The Trial lane is closed; only Elite candidates and clean P6 spikes get through.'
              : 'Both score lanes and P6 may work with their usual courage.'}
          </p>
        </article>

        <article className="sb-card sb-card--soft">
          <p className="sb-label">
            Last scan{' '}
            {brain.running && !brain.paused ? <i className="sb-dot sb-dot--live" aria-hidden="true" /> : null}
          </p>
          <div className="sb-state-big">{brain.scan.lastScanAt ? jam(brain.scan.lastScanAt) : 'Not yet'}</div>
          <p className="sb-sub">
            {brain.scan.lastScanAt
              ? <>
                  {sejak(brain.scan.lastScanAt, now)}
                  {brain.scan.discovered !== null ? <> · {angka(brain.scan.discovered)} found, <span className="sb-term" title="Priced: a live trading pair with a fresh price was found, so the coin could actually be judged">{angka(brain.scan.priced)} priced</span>, {angka(brain.scan.scored)} scored closely</> : null}
                  {' '}· {angka(brain.scan.decisions.buy)} buy, {angka(brain.scan.decisions.wait)} watching, {angka(brain.scan.decisions.reject)} turned away.
                </>
              : 'No scan has been recorded yet.'}
            {' '}Scans run every {durasi(brain.scan.intervalSeconds / 60)}
            {brain.scan.nextScanAt && brain.running ? <>, next around {jam(brain.scan.nextScanAt)}</> : null}.
          </p>
          {brain.scan.discovered !== null ? (
            <p className="sb-muted" style={{ marginTop: 6 }}>
              “Priced” means a live pair with a fresh price was found, so the coin could actually be judged.
              {brain.scan.pricedNote ? <> {brain.scan.pricedNote}</> : null}
            </p>
          ) : null}
          {iramaScan !== null ? (
            <div className="sb-scan-rhythm">
              <span className="sb-scan-bar" role="img" aria-label={`About ${angka(iramaScan)} percent of the wait for the next scan`}>
                <i style={{ width: `${iramaScan}%` }} />
              </span>
              <span className="sb-muted">
                {scanBerikut > now ? <>next scan in <b>{durasi((scanBerikut - now) / 60_000)}</b></> : 'next scan due any moment'}
              </span>
            </div>
          ) : null}
        </article>

        <article className="sb-card sb-card--soft">
          <p className="sb-label">On watch</p>
          <div className="sb-state-big">{aktif.length ? `${aktif.length} ${aktif.length === 1 ? 'hunter' : 'hunters'}` : 'Nobody'}</div>
          <div className="sb-watch-chips">
            {brain.hunters.map((h) => (
              <span key={h.key} data-hunter={h.key} className={`sb-chip ${h.enabled ? 'sb-chip--hunter' : ''}`}>
                {h.enabled ? <i className="sb-dot sb-dot--live sb-dot--hunter" aria-hidden="true" /> : null}
                {h.name.replace(' Hunter', '')} · {h.enabled ? 'on watch' : 'resting'}
              </span>
            ))}
          </div>
          <p className="sb-sub" style={{ marginTop: 10 }}>
            {brain.hunters.find((h) => h.key === 'p6')?.enabled
              ? <>P6 looks for a spike every 50 seconds{brain.scan.lastP6At ? <>; its last recorded thought was {sejak(brain.scan.lastP6At, now)}</> : null}.</>
              : 'P6 only hunts when it is ticked on the session ticket.'}
          </p>
        </article>
      </section>

      <section className="sb-card" aria-label="Today's funnel">
        <h2 className="sb-h">Today, through the funnel</h2>
        <p className="sb-sub">How many candidate checks survived each step since midnight. A small last step is the whole point.</p>
        {f.looked > 0 ? (
          <>
            <div className="sb-funnel">
              {TAHAP.map((tahap) => {
                const n = f[tahap.key];
                const lebar = n === 0 ? 0 : Math.max(1.5, (n / f.looked) * 100);
                return (
                  <div className="sb-funnel-step" data-stage={tahap.key} key={tahap.key}>
                    <div className="sb-step-name">{tahap.nama}<small>{tahap.kecil}</small></div>
                    <div className="sb-bar" role="img" aria-label={`${tahap.nama}: ${angka(n)} of ${angka(f.looked)}`}>
                      <i style={{ width: `${lebar}%` }} />
                    </div>
                    <div className="sb-step-num">
                      <b>{angka(n)}</b>
                      <small>{tahap.key === 'looked' ? 'checks' : `${angka((n / f.looked) * 100, (n / f.looked) * 100 < 10 ? 1 : 0)}% of checks`}</small>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="sb-rows sb-funnel-hunters">
              {f.hunters.map((h) => (
                <div className="sb-row sb-row--hunter" key={h.key} data-hunter={h.key}>
                  <div className="sb-grow">
                    <b className="sb-hunter-name">{h.name}</b>
                    <div className="sb-muted">
                      {h.looked
                        ? `${angka(h.looked)} looked at · ${angka(h.behaviour)} passed behaviour · ${angka(h.guards)} cleared the guards · ${angka(h.bought)} bought`
                        : 'nothing claimed yet today'}
                    </div>
                  </div>
                  <div className="sb-num">{angka(h.bought)} <span className="sb-muted">bought</span></div>
                </div>
              ))}
            </div>
            {f.unattributed > 0 ? (
              <p className="sb-muted" style={{ marginTop: 10 }}>
                Another {angka(f.unattributed)} {f.unattributed === 1 ? 'check' : 'checks'} no hunter claimed — counted in the funnel above, in nobody’s row.
              </p>
            ) : null}
            <p className="sb-muted" style={{ marginTop: 6 }}>{f.note}</p>
          </>
        ) : (
          <p className="sb-sub" style={{ marginTop: 12 }}>
            Nothing has been checked yet today. The funnel fills in on its own from the first scan.
          </p>
        )}
      </section>

      <div className="sb-brain-cols">
        <section aria-label="The latest thoughts">
          <h2 className="sb-h">The latest thoughts</h2>
          <p className="sb-sub">Newest first. Every coin gets one sentence: why it got through, or why it did not.</p>
          <div className="sb-filters" role="group" aria-label="Filter the stream">
            {SARINGAN.map((s) => {
              const n = brain.stream.filter((t) => s.cocok(t.verdict)).length;
              return (
                <button
                  key={s.key} type="button" className="sb-filter" aria-pressed={saringan === s.key}
                  onClick={() => { setSaringan(s.key); setTampil(12); }}
                >
                  {s.label} · {angka(n)}
                </button>
              );
            })}
          </div>
          {aliran.length ? (
            <>
              <div className="sb-stream">
                {aliran.slice(0, tampil).map((t) => <Pikiran key={t.id} t={t} brain={brain} now={now} baru={baru.has(t.id)} />)}
              </div>
              {aliran.length > tampil ? (
                <p style={{ marginTop: 16, textAlign: 'center' }}>
                  <button type="button" className="sb-btn" onClick={() => setTampil((n) => n + 12)}>
                    Show older thoughts ({angka(aliran.length - tampil)} more)
                  </button>
                </p>
              ) : null}
            </>
          ) : (
            <div className="sb-card sb-empty">
              <HunterCore mood={brain.running && !brain.paused ? 'hunting' : 'resting'} />
              <h2>{brain.stream.length ? 'Nothing like that lately' : 'No thoughts recorded yet'}</h2>
              <p>
                {brain.stream.length
                  ? 'The recent stream has no thought of this kind. Try another filter, or wait for the next scan.'
                  : 'Once a session runs its first scan, every candidate the brain considers will appear here, reason and all.'}
              </p>
            </div>
          )}
        </section>

        <div className="sb-brain-side">
          <section className="sb-card sb-card--soft" aria-label="Closest to the door">
            <h2 className="sb-h">Closest to the door</h2>
            <p className="sb-sub">The strongest scores still under watch, and what is holding each one back.</p>
            {brain.watchlist.length ? (
              <div className="sb-watch" style={{ marginTop: 6 }}>
                {brain.watchlist.map((t) => (
                  <div className="sb-watch-row" key={t.id} data-hunter={t.strategy ?? undefined}>
                    <div className={`sb-watch-score ${t.score !== null && t.score >= elite ? 'sb-watch-score--elite' : t.score !== null && t.score >= trialFloor ? 'sb-watch-score--trial' : ''}`}>{angka(t.score)}<small>score</small></div>
                    <div style={{ minWidth: 0 }}>
                      <span className="sb-coin-line">
                        <CoinLogo symbol={t.symbol} mint={t.mint} imageUrl={t.imageUrl} size={28} />
                        <b style={{ color: 'var(--heading)' }}><TokenLink url={t.dexscreenerUrl} symbol={nama(t)} /></b>
                      </span>
                      <span className="sb-muted">
                        {polaManusia(t.pattern) ? <> · {polaManusia(t.pattern)}</> : null}
                        {t.strategyName ? <> · {t.strategyName.replace(' Hunter', '')}</> : null}
                      </span>
                      <div className="sb-muted"><b>{jarak(t)}</b> · checked {sejak(t.at, now)}</div>
                      <div className="sb-muted">{t.reason}</div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="sb-sub" style={{ marginTop: 10 }}>Nobody is queueing yet. The first scored candidates will line up here.</p>
            )}
          </section>

          <section className="sb-card sb-card--soft" aria-label="How a coin gets in">
            <h2 className="sb-h">How a coin gets in</h2>
            <div className="sb-lanes">
              <p data-lane="istimewa"><b>★ Elite · {angka(elite)}+</b> — a strong score, sane behaviour, and the guards clean. Full ticket size, even in a caution season.</p>
              <p data-lane="uji"><b>Trial · {angka(trialFloor)}–{angka(elite - 1)}</b> — only a breakout or accumulation with buyers in charge, volume alive, and a genuinely clean RugCheck. Half size: the price of learning.</p>
              <p data-lane="p6"><b>⚡ P6</b> — no score at all. A young pair, one loud five-minute bar, caught inside its short window, RugCheck clean, gone again within the hour.</p>
              <p>Distribution, exhaustion, and wash trading veto everything, whatever the score says.</p>
            </div>
          </section>

          <section className="sb-card sb-card--soft" aria-label="Shadow mode">
            <h2 className="sb-h">Even the rejected stay under watch</h2>
            <p className="sb-sub" style={{ marginTop: 8 }}>
              {brain.shadow.tracked
                ? <>
                    Shadow mode follows <b>{angka(brain.shadow.tracked)}</b> rejected {brain.shadow.tracked === 1 ? 'candidate' : 'candidates'} from
                    the last week ({angka(brain.shadow.today)} added today): <b className="sb-up">{angka(brain.shadow.wouldHaveWon)}</b> would
                    have won after all, <b className="sb-down">{angka(brain.shadow.wouldHaveLost)}</b> would have lost. That is how the
                    filters earn, or lose, their strictness.
                  </>
                : 'Candidates the filters reject are still recorded and followed, so we know the price of every “no”. Nothing has gathered yet.'}
            </p>
            {brain.shadow.tracked ? <p className="sb-muted" style={{ marginTop: 8 }}>{brain.shadow.note}</p> : null}
          </section>
        </div>
      </div>
    </div>
  );
}
