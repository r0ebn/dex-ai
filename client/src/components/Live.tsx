import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type LiveState, type WalletOverview } from '../lib/api';
import { HUNTERS, hasil, hariJam, uang, type HunterKey } from '../lib/sahabat';
import { useMode } from '../hooks/useMode';
import { CoinLogo } from './CoinLogo';
import { HunterCore } from './HunterCore';
import { TokenLink, dexscreenerUrlOf } from './TokenLink';
import { BrakeBar, peakPctOf } from './BrakeBar';
import { HunterRow, NumField, rapi, remRingkas } from './TicketParts';

/**
 * Live trading, plainly: the same three hunters and the same ticket as paper,
 * but the money is SOL in a real wallet. One clear confirmation names the real
 * amount; the wallet password is typed there and nowhere else; the emergency
 * stop is always in reach while it runs. Paper numbers never appear here.
 */

export const solFmt = (v: number | null | undefined, dp = 4) =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(dp)} SOL`;

export function useLive() {
  const [live, setLive] = useState<LiveState | null>(null);
  const [wallet, setWallet] = useState<WalletOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    api.liveState().then((s) => { setLive(s); setError(null); }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    api.walletOverview().then(setWallet).catch(() => undefined);
  }, []);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 10_000);
    return () => clearInterval(t);
  }, [refresh]);
  return { live, wallet, error, refresh };
}

interface Brakes { takeProfitPct: number; stopLossPct: number; trailingPct: number; maxPositions: number; sizeSol: number }
const DEFAULTS: Brakes = { takeProfitPct: 20, stopLossPct: 10, trailingPct: 10, maxPositions: 5, sizeSol: 0.1 };


export function LiveEmergency({ onDone }: { onDone?: () => void }) {
  const { refresh } = useMode();
  const [arming, setArming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (note) return <p className="sb-notice" role="status">{note}</p>;
  return arming ? (
    <span className="sb-actions">
      <b>Freeze everything now?</b>
      <button type="button" className="sb-btn sb-btn--danger-solid" disabled={busy} onClick={() => {
        setBusy(true);
        api.liveEmergencyStop().then((r) => { setNote(r.note); refresh(); onDone?.(); })
          .catch((e: unknown) => setNote(e instanceof Error ? e.message : String(e)))
          .finally(() => setBusy(false));
      }}>Yes — emergency stop</button>
      <button type="button" className="sb-btn sb-btn--ghost" onClick={() => setArming(false)}>Cancel</button>
    </span>
  ) : (
    <button type="button" className="sb-btn sb-btn--danger-solid" onClick={() => setArming(true)}>Emergency stop</button>
  );
}

export function LivePositions({ live }: { live: LiveState }) {
  if (!live.openPositions.length) {
    return (
      <section className="sb-card sb-empty">
        <HunterCore mood={live.status === 'running' ? 'hunting' : 'resting'} />
        <h2>{live.status === 'running' ? 'Nothing held live yet' : 'No live positions open'}</h2>
        <p>{live.status === 'running'
          ? 'Your SOL is whole in the wallet, waiting for a chance worth taking. Patient quiet is a healthy decision, especially with real money.'
          : 'When a live session catches something, it will tell its story here — SOL in, dollars beside it, brakes guarding it.'}</p>
      </section>
    );
  }
  return (
    <div className="sb-positions">
      {live.openPositions.map((p) => {
        // The bar is measured from the entry price the brakes use, never
        // from cost basis: fees would quietly bend every marker.
        const currentPct = p.pnlPct
          ?? (p.entryPriceUsd && p.entryPriceUsd > 0 && p.priceUsd !== null
            ? ((p.priceUsd - p.entryPriceUsd) / p.entryPriceUsd) * 100
            : null);
        return (
          <article className="sb-card sb-position sb-position--live" key={p.id} data-hunter={p.strategy ?? undefined} data-lane={p.lane ?? undefined}>
            <div className="sb-pos-head">
              <CoinLogo symbol={p.symbol} mint={p.mint} imageUrl={p.imageUrl} size={62} className="sb-coin--hero" />
              <div>
                <div className="sb-pos-symbol">
                  <TokenLink url={dexscreenerUrlOf(p.mint, p.pairAddress, p.pairUrl)} symbol={p.symbol} />{' '}
                  <span className="sb-chip sb-chip--live-money">LIVE</span>
                </div>
                <div className="sb-muted">{p.strategy ?? ''}{p.lane ? ` · ${p.lane}` : ''} · opened {hariJam(p.openedAt)}</div>
              </div>
              <div className="sb-pos-pnl">
                <b className={p.pnlUsd === null || p.pnlUsd === 0 ? 'sb-flat' : p.pnlUsd > 0 ? 'sb-up' : 'sb-down'}>{hasil(p.pnlUsd)}</b>
                <span>now {uang(p.valueUsd)}</span>
              </div>
            </div>
            {currentPct !== null || p.entryPriceUsd ? (
              <BrakeBar
                input={{
                  takeProfitPct: p.takeProfitPct,
                  stopLossPct: p.stopLossPct,
                  trailingPct: p.trailingPct,
                  currentPct,
                  peakPct: peakPctOf(p.entryPriceUsd, p.highWaterPrice),
                }}
              />
            ) : null}
            <div className="sb-facts">
              <span>Bought with <b>{solFmt(p.entrySol)}</b> ({uang(p.costBasisUsd)})</span>
              <span>Worth now <b>{uang(p.valueUsd)}</b></span>
              {currentPct === null && !p.entryPriceUsd ? (
                <span>Brakes <b>+{p.takeProfitPct}% / −{p.stopLossPct}% / trail {p.trailingPct}%</b></span>
              ) : null}
            </div>
          </article>
        );
      })}
    </div>
  );
}

export function LiveJournal({ live }: { live: LiveState }) {
  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <section className="sb-card" aria-label="Live journal">
        <p className="sb-label">Live journal · real money only</p>
        <h2 className="sb-h" style={{ marginTop: 6 }}>{live.trades.length ? 'Every live fill, with its signature' : 'No live trades yet'}</h2>
        <p className="sb-sub">Paper history lives on the other side of the switch and never mixes into this book.</p>
        <div className="sb-rows">
          {live.trades.map((t) => (
            <div className="sb-row" key={t.id}>
              <span className="sb-grow">
                <b>{t.side === 'buy' ? 'Bought' : 'Sold'} <TokenLink url={dexscreenerUrlOf(t.mint)} symbol={t.symbol ?? t.mint.slice(0, 6)} /></b>{' '}
                <span className="sb-muted">{hariJam(t.executedAt)} · {solFmt(t.sol)} · {uang(t.amountUsd)}{t.strategy ? ` · ${t.strategy}` : ''}</span>
                {t.signature ? <> · <a className="sb-token-link" href={`https://solscan.io/tx/${t.signature}`} target="_blank" rel="noopener noreferrer">on chain ↗</a></> : null}
              </span>
              <span className="sb-num">{t.netPnlUsd !== null ? hasil(t.netPnlUsd) : ''}</span>
            </div>
          ))}
        </div>
        {live.uncertainOrders.length ? (
          <p className="sb-notice sb-notice--error" style={{ marginTop: 14 }}>
            {live.uncertainOrders.length} order(s) are still uncertain on chain ({live.uncertainOrders.map((o) => `#${o.id} ${o.status}`).join(', ')}).
            Retries stay blocked until reconciliation settles them — nothing is ever re-sent blindly.
          </p>
        ) : null}
      </section>
      {live.closedPositions.length ? (
        <section className="sb-card" aria-label="Finished live positions">
          <h2 className="sb-h">Finished live positions</h2>
          <div className="sb-rows">
            {live.closedPositions.map((p) => (
              <div className="sb-row sb-row--coin" key={p.id}>
                <CoinLogo symbol={p.symbol} mint={p.mint} imageUrl={p.imageUrl} />
                <span className="sb-grow">
                  <b><TokenLink url={dexscreenerUrlOf(p.mint, p.pairAddress, p.pairUrl)} symbol={p.symbol} /></b>{' '}
                  <span className="sb-muted">{p.exitReason?.replace(/_/g, ' ') ?? 'closed'} · {hariJam(p.closedAt)} · in {solFmt(p.entrySol)}</span>
                </span>
                <span className="sb-num"><b>{hasil(p.realizedPnlUsd)}</b></span>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

/**
 * The one moment real money is agreed to, never folded, never hurried: the
 * exact SOL and its dollars, which wallet, what each hunter opens with, that
 * all of it can be lost, and the wallet password asked here and nowhere
 * else. It takes over the ticket's pinned start bar, so it is wholly on
 * screen wherever the reader was standing in the folds — compactness stops
 * at this panel's edge.
 */
export function LiveRealMoneyConfirm(props: {
  hunters: { name: string; sizeSol: number }[];
  budgetSol: number;
  dollars: string;
  address: string;
  password: string;
  onPassword: (v: string) => void;
  busy: boolean;
  onStart: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="sb-tk-real">
      <p style={{ margin: 0 }}>
        <b>This is real money.</b> {props.hunters.map((h) => h.name).join(' + ')} will hunt autonomously with up to{' '}
        <b>{solFmt(props.budgetSol)}{props.dollars}</b> from wallet <code>{props.address.slice(0, 8)}…</code>,
        opening {props.hunters.map((h) => `${h.name} ${solFmt(h.sizeSol, 3)}`).join(', ')} per position.
        It can lose money, including all of the budget. Exits, brakes and the emergency stop stay on; nothing else will ask you first.
      </p>
      <div className="sb-tk-real-row">
        <label className="sb-field sb-tk-real-pass">
          Wallet password
          <input className="sb-input" type="password" autoComplete="current-password" value={props.password} onChange={(e) => props.onPassword(e.target.value)} />
          <small>The one time it is asked: it unlocks the encrypted key in memory for this session only.</small>
        </label>
        <div className="sb-actions sb-tk-real-go">
          <button type="button" className="sb-btn sb-btn--live sb-tk-start" disabled={props.busy || !props.hunters.length} onClick={props.onStart}>
            {props.busy ? 'Reconciling with the chain…' : `Yes — start live with ${solFmt(props.budgetSol)} of real money`}
          </button>
          <button type="button" className="sb-btn sb-btn--ghost" onClick={props.onCancel}>Not yet</button>
        </div>
      </div>
    </div>
  );
}

/**
 * The live ticket in the paper ticket's exact shape (TicketParts.tsx):
 * budget on the left with the wallet it draws from, three hunter switches
 * with their brakes at a glance, every number under that hunter's Tune, and
 * the start bar pinned to the bottom of the screen. Live has no advanced
 * fold because it never had those fields — nothing is invented here, and
 * nothing that existed is gone. The numbers are the ones that were always
 * here; only the furniture moved.
 */
export function LiveTicket(props: {
  address: string;
  balanceSol: number | null;
  balanceUsd: number | null;
  gasReserveSol: number;
  solPrice: number | null;
  /** Real positions still on chain from an earlier session, if any. */
  openCount: number;
  onStarted: (note: string) => void;
}) {
  const [ikut, setIkut] = useState<Record<HunterKey, boolean>>({ new_token: true, momentum: true, p6: true });
  const [rem, setRem] = useState<Record<HunterKey, Brakes>>({ new_token: { ...DEFAULTS }, momentum: { ...DEFAULTS }, p6: { ...DEFAULTS } });
  const [budgetSol, setBudgetSol] = useState(0.5);
  const [buka, setBuka] = useState<Record<HunterKey, boolean>>({ new_token: false, momentum: false, p6: false });
  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [galat, setGalat] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  // The confirmation is taller than the bar it replaces, and on a phone the
  // pinned bar can be clamped by the top of its own card — which would put
  // the password or the final button below the screen at the one moment
  // that must be wholly visible. So the page, not the reader, does the
  // small scroll that brings the whole panel in.
  useEffect(() => {
    if (!confirming || !barRef.current) return;
    const lewat = barRef.current.getBoundingClientRect().bottom - (window.innerHeight - 12);
    if (lewat > 0) {
      window.scrollBy({ top: lewat, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
  }, [confirming]);

  const { solPrice } = props;
  const dollars = (sol: number) => (solPrice ? ` ≈ ${uang(sol * solPrice)}` : '');
  const dipilih = HUNTERS.filter((h) => ikut[h.key]);
  const totalSlot = dipilih.reduce((n, h) => n + (rem[h.key].maxPositions || 0), 0);
  // Any change to the deal withdraws a confirmation already on screen: the
  // real-money panel only ever names numbers the reader has just seen.
  const ubahRem = (key: HunterKey, field: keyof Brakes) => (v: number) => {
    setRem((r) => ({ ...r, [key]: { ...r[key], [field]: v } }));
    setConfirming(false);
  };

  const start = async () => {
    setBusy(true); setGalat(null);
    try {
      const strategySettings: Record<string, Record<string, number>> = {};
      for (const h of dipilih) {
        const r = rem[h.key];
        strategySettings[h.key] = {
          takeProfitPct: r.takeProfitPct, stopLossPct: r.stopLossPct, trailingPct: r.trailingPct,
          maxPositions: r.maxPositions, sizeSol: r.sizeSol,
          sizeUsd: Math.max(1, Math.round(r.sizeSol * (solPrice ?? 0) * 100) / 100),
        };
      }
      await api.startLive({
        budgetSol, strategyKeys: dipilih.map((h) => h.key), strategySettings,
        ...(password ? { walletPassphrase: password } : {}), confirmed: true,
      });
      setPassword(''); setConfirming(false);
      props.onStarted(`Live trading is running with real money: ${solFmt(budgetSol)}${dollars(budgetSol)} on the ticket, ${dipilih.map((h) => h.name).join(' + ')} hunting.`);
    } catch (err) {
      setGalat(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  };

  return (
    <section className="sb-card sb-card--live sb-tk" aria-labelledby="live-tiket-h">
      <div className="sb-tk-head">
        <div>
          <p className="sb-label">Live session ticket · real SOL</p>
          <h2 className="sb-h" id="live-tiket-h" style={{ marginTop: 6 }}>One wallet, your choice of hunters</h2>
        </div>
        <p className="sb-sub sb-tk-head-note">
          20% profit target · 10% loss brake · 10% trailing, max 5 positions each by default.
          Sizes stay in SOL — dollars are just today’s translation — and Trial opens at half size.
          Start smaller than feels exciting; memecoins can go to zero.
        </p>
      </div>

      <div className="sb-tk-body">
        <div className="sb-tk-money sb-tk-money--live">
          <label className="sb-field">
            Session budget
            <span className="sb-tk-amount sb-tk-amount--sol">
              <input
                className="sb-input" type="number" inputMode="decimal" step={0.05} min={0.01} aria-label="Session budget in SOL"
                value={Number.isFinite(budgetSol) ? budgetSol : ''}
                onChange={(e) => { setBudgetSol(e.target.valueAsNumber); setConfirming(false); }}
              />
              <span aria-hidden="true">SOL</span>
            </span>
            <small>Open positions may never commit more than this{dollars(budgetSol || 0)}. The gas reserve stays outside it.</small>
          </label>
          <p className="sb-tk-math" role="status">
            In the wallet now <b>{solFmt(props.balanceSol)}</b>
            {props.balanceUsd !== null ? <> · worth <b>{uang(props.balanceUsd)}</b></> : null}
            {' '}· gas reserve <b>{solFmt(props.gasReserveSol, 3)}</b> always stays behind, so exits can
            always pay their way out.
            {props.openCount ? (
              <> <b>{props.openCount} live position{props.openCount === 1 ? ' is' : 's are'} still open on chain</b> —
              starting again puts their brakes back on watch; nothing is force-sold.</>
            ) : null}
          </p>
        </div>

        <div className="sb-tk-hunters" role="group" aria-label="Who hunts this live session, and their brakes">
          {HUNTERS.map((h) => (
            <HunterRow
              key={h.key}
              hunterKey={h.key}
              name={h.name}
              watak={h.watak}
              brakes={remRingkas(rem[h.key])}
              slots={`${rapi(rem[h.key].maxPositions)} × ${solFmt(rem[h.key].sizeSol, 3)}`}
              on={ikut[h.key]}
              onToggle={(on) => { setIkut((s) => ({ ...s, [h.key]: on })); setConfirming(false); }}
              open={buka[h.key]}
              onOpen={(open) => setBuka((b) => ({ ...b, [h.key]: open }))}
              panelId={`tiket-live-${h.key}`}
            >
              <div className="sb-grid sb-tk-fields">
                <NumField label="Profit target (%)" value={rem[h.key].takeProfitPct} min={1} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'takeProfitPct')} />
                <NumField label="Loss brake (%)" value={rem[h.key].stopLossPct} step={0.5} min={0.5} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'stopLossPct')} />
                <NumField label="Trailing brake (%)" value={rem[h.key].trailingPct} step={0.5} min={0.5} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'trailingPct')} />
                <NumField label="Max positions" value={rem[h.key].maxPositions} min={1} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'maxPositions')} />
                <NumField label="Size per position (SOL)" value={rem[h.key].sizeSol} step={0.01} min={0.005} disabled={!ikut[h.key]}
                  hint={solPrice ? `≈ ${uang((rem[h.key].sizeSol || 0) * solPrice)} today` : undefined}
                  onChange={ubahRem(h.key, 'sizeSol')} />
              </div>
              {ikut[h.key] ? (
                <BrakeBar
                  preview
                  input={{
                    takeProfitPct: rem[h.key].takeProfitPct,
                    stopLossPct: rem[h.key].stopLossPct,
                    trailingPct: rem[h.key].trailingPct,
                  }}
                />
              ) : (
                <p className="sb-muted" style={{ margin: 0 }}>{h.name} is resting this session, so these numbers wait with it. Switch it on to change them.</p>
              )}
            </HunterRow>
          ))}
        </div>
      </div>

      {/* Pinned like paper's, with one difference that matters: pressing
          start does not start anything. This bar becomes the real-money
          confirmation above, in full, and only that panel can begin. */}
      <div ref={barRef} className={`sb-tk-bar sb-tk-bar--live ${confirming ? 'sb-tk-bar--confirming' : ''}`}>
        {galat ? <div className="sb-notice sb-notice--error" role="alert">{galat}</div> : null}
        {confirming ? (
          <LiveRealMoneyConfirm
            hunters={dipilih.map((h) => ({ name: h.name, sizeSol: rem[h.key].sizeSol }))}
            budgetSol={budgetSol}
            dollars={dollars(budgetSol)}
            address={props.address}
            password={password}
            onPassword={setPassword}
            busy={busy}
            onStart={() => void start()}
            onCancel={() => { setConfirming(false); setPassword(''); }}
          />
        ) : (
          <div className="sb-tk-bar-row">
            <p className="sb-tk-confirm sb-tk-confirm--live">
              <b>Real SOL, real fills.</b> This button starts nothing by itself — the next step names the
              exact amount and asks for the wallet password before a single lamport can move.
            </p>
            <div className="sb-tk-go">
              <span className="sb-tk-summary">
                {dipilih.length ? `${dipilih.map((h) => h.name).join(' + ')} · ${totalSlot} ${totalSlot === 1 ? 'slot' : 'slots'} · ${solFmt(budgetSol)}${dollars(budgetSol || 0)}` : 'No hunter switched on yet.'}
              </span>
              <button type="button" className="sb-btn sb-btn--live sb-tk-start" disabled={!dipilih.length || !(budgetSol > 0)} onClick={() => setConfirming(true)}>
                Start live trading…
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

export function LiveHome() {
  const { live, wallet, error, refresh } = useLive();
  const { refresh: refreshMode } = useMode();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [galat, setGalat] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);

  if (!live) return <div className="sb-page"><p className="sb-notice">{error ?? 'Reaching the engine…'}</p></div>;
  const solPrice = wallet?.solPrice?.priceUsd ?? null;
  const running = live.status === 'running';


  return (
    <div className="sb-page">
      <section>
        <p className="sb-greet sb-greet--live">Live trading · real money</p>
        <h1 className="sb-sentence">
          {running
            ? `The hunters are live with ${solFmt(live.session?.budgetSol)} of real SOL${live.openPositions.length ? `, holding ${live.openPositions.length} position${live.openPositions.length === 1 ? '' : 's'}` : ', nothing caught yet'}.`
            : 'This side of the switch trades real SOL.'}
        </h1>
        <p className="sb-sub">
          Same hunters, same brakes, same patience as paper — the only difference is that every fill
          moves SOL in your wallet{solPrice ? <>, priced at <b>{uang(solPrice)}</b> per SOL right now</> : ''}.
          {wallet?.devFee ? <> Developer fee: {wallet.devFee.bps === 0 ? 'off on this install' : `${wallet.devFee.percent}% per live swap${wallet.devFee.active ? '' : ' — inactive right now, swaps proceed without it'}`}.</> : null}
        </p>
      </section>

      {note ? <p className="sb-notice" role="status">{note}</p> : null}
      {galat ? <p className="sb-notice sb-notice--error" role="alert">{galat}</p> : null}
      {error ? <p className="sb-notice sb-notice--error" role="alert">{error}</p> : null}

      {/* Not running, starting is what this page is for — the ticket comes
          before the wallet card and the empty positions, and carries the
          balance it draws from so nothing needed is below the fold
          (11 Dec 2026). Running, or with no wallet yet, the page is
          exactly what it always was. */}
      {!running && wallet?.wallet ? (
        <LiveTicket
          address={wallet.wallet.address}
          balanceSol={wallet.balance?.sol ?? null}
          balanceUsd={wallet.balance?.usd ?? null}
          gasReserveSol={wallet.gasReserveSol}
          solPrice={solPrice}
          openCount={live.openPositions.length}
          onStarted={(n) => { setNote(n); refresh(); refreshMode(); }}
        />
      ) : null}

      <section className="sb-card sb-card--live" aria-label="Live wallet now">
        <p className="sb-label">Your live wallet{running ? ' · session running' : ''}</p>
        {wallet?.wallet ? (
          <>
            <div className="sb-equity" style={{ marginTop: 8 }}>
              <div className="sb-equity-num">{wallet.balance ? solFmt(wallet.balance.sol) : '—'}</div>
              <div className="sb-equity-side">
                <span>{wallet.balance?.usd !== null && wallet.balance?.usd !== undefined ? <>worth <b>{uang(wallet.balance.usd)}</b></> : 'dollar value waits for a SOL price'} · gas reserve {solFmt(wallet.gasReserveSol, 3)} always stays behind</span>
                <span className="sb-muted"><code>{wallet.wallet.address}</code></span>
                {running && live.session ? <span>Session budget <b>{solFmt(live.session.budgetSol)}</b> · started {hariJam(live.session.startedAt)}{live.session.lastReconciledAt ? ` · reconciled ${hariJam(live.session.lastReconciledAt)}` : ''}</span> : null}
              </div>
            </div>
            {running ? (
              <div style={{ marginTop: 18, display: 'grid', gap: 12 }}>
                {stopping ? (
                  <div className="sb-notice">
                    <p style={{ margin: '0 0 12px' }}>
                      Stop the live session? Hunting ends and the wallet locks. {live.openPositions.length
                        ? `${live.openPositions.length} open position(s) stay on chain untouched — their exits run again inside the next live session, or sell them yourself from your wallet app. Nothing is force-sold.`
                        : 'No positions are open.'}
                    </p>
                    <div className="sb-actions">
                      <button type="button" className="sb-btn" disabled={busy} onClick={() => {
                        setBusy(true);
                        api.stopLive().then((r) => { setNote(`Live session stopped. ${r.note}`); setStopping(false); refresh(); refreshMode(); })
                          .catch((e: unknown) => setGalat(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
                      }}>Yes, stop live trading</button>
                      <button type="button" className="sb-btn sb-btn--ghost" onClick={() => setStopping(false)}>Cancel</button>
                    </div>
                  </div>
                ) : (
                  <div className="sb-actions">
                    <button type="button" className="sb-btn" onClick={() => setStopping(true)}>Stop the live session</button>
                    <LiveEmergency onDone={refresh} />
                  </div>
                )}
              </div>
            ) : null}
          </>
        ) : (
          <p className="sb-sub" style={{ marginTop: 10 }}>
            No trading wallet yet. <Link to="/wallet">Create one on this machine, or import a dedicated wallet</Link> — two choices, one password, done.
          </p>
        )}
      </section>

      <section aria-label="Live positions">
        <h2 className="sb-h" style={{ marginBottom: 16 }}>What they are holding live</h2>
        <LivePositions live={live} />
      </section>

    </div>
  );
}
