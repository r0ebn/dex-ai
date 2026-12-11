import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type LiveState, type WalletOverview } from '../lib/api';
import { HUNTERS, hasil, hariJam, uang, type HunterKey } from '../lib/sahabat';
import { useMode } from '../hooks/useMode';
import { CoinLogo } from './CoinLogo';
import { HunterCore } from './HunterCore';
import { TokenLink, dexscreenerUrlOf } from './TokenLink';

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

function Field(props: { label: string; value: number; onChange: (v: number) => void; step?: number; min?: number; hint?: string; disabled?: boolean }) {
  return (
    <label className="sb-field">
      {props.label}
      <input className="sb-input" type="number" inputMode="decimal" value={Number.isFinite(props.value) ? props.value : ''}
        step={props.step ?? 1} min={props.min} disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.valueAsNumber)} />
      {props.hint ? <small>{props.hint}</small> : null}
    </label>
  );
}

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
      {live.openPositions.map((p) => (
        <article className="sb-card sb-position sb-position--live" key={p.id}>
          <div className="sb-row sb-row--coin">
            <CoinLogo symbol={p.symbol} mint={p.mint} imageUrl={p.imageUrl} />
            <span className="sb-grow">
              <b><TokenLink url={dexscreenerUrlOf(p.mint, p.pairAddress, p.pairUrl)} symbol={p.symbol} /></b>{' '}
              <span className="sb-chip sb-chip--live-money">LIVE</span>{' '}
              <span className="sb-muted">{p.strategy ?? ''}{p.lane ? ` · ${p.lane}` : ''} · opened {hariJam(p.openedAt)}</span>
            </span>
            <span className="sb-num"><b>{hasil(p.pnlUsd)}</b></span>
          </div>
          <div className="sb-facts">
            <span>Bought with <b>{solFmt(p.entrySol)}</b> ({uang(p.costBasisUsd)})</span>
            <span>Worth now <b>{uang(p.valueUsd)}</b></span>
            <span>Brakes <b>+{p.takeProfitPct}% / −{p.stopLossPct}% / trail {p.trailingPct}%</b></span>
          </div>
        </article>
      ))}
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

export function LiveHome() {
  const { live, wallet, error, refresh } = useLive();
  const { refresh: refreshMode } = useMode();
  const [ikut, setIkut] = useState<Record<HunterKey, boolean>>({ new_token: true, momentum: true, p6: true });
  const [rem, setRem] = useState<Record<HunterKey, Brakes>>({ new_token: { ...DEFAULTS }, momentum: { ...DEFAULTS }, p6: { ...DEFAULTS } });
  const [budgetSol, setBudgetSol] = useState(0.5);
  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [galat, setGalat] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);

  if (!live) return <div className="sb-page"><p className="sb-notice">{error ?? 'Reaching the engine…'}</p></div>;
  const solPrice = wallet?.solPrice?.priceUsd ?? null;
  const dollars = (sol: number) => (solPrice ? ` ≈ ${uang(sol * solPrice)}` : '');
  const dipilih = HUNTERS.filter((h) => ikut[h.key]);
  const running = live.status === 'running';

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
      setNote(`Live trading is running with real money: ${solFmt(budgetSol)}${dollars(budgetSol)} on the ticket, ${dipilih.map((h) => h.name).join(' + ')} hunting.`);
      refresh(); refreshMode();
    } catch (err) {
      setGalat(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  };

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

      {!running && wallet?.wallet ? (
        <section className="sb-card sb-card--live" aria-labelledby="live-tiket-h">
          <p className="sb-label">Live session ticket</p>
          <h2 className="sb-h" id="live-tiket-h" style={{ marginTop: 6 }}>One wallet, your choice of hunters, real SOL</h2>
          <p className="sb-sub">
            By default a 20% profit target, 10% loss brake, 10% trailing brake, max 5 positions each.
            Sizes are in SOL and stay in SOL — dollars beside them are just today’s translation. The Trial
            lane opens at half size. Start smaller than feels exciting; memecoins can go to zero.
          </p>
          <div className="sb-grid" style={{ marginTop: 20 }}>
            <Field label="Session budget (SOL)" value={budgetSol} step={0.05} min={0.01}
              onChange={(v) => { setBudgetSol(v); setConfirming(false); }}
              hint={`Open positions may never commit more than this${dollars(budgetSol || 0)}. The gas reserve stays outside it.`} />
          </div>
          <div style={{ display: 'grid', gap: 14, marginTop: 20 }}>
            {HUNTERS.map((h) => (
              <div key={h.key} className={`sb-ticket-hunter ${ikut[h.key] ? '' : 'sb-ticket-hunter--off'}`}>
                <label className="sb-check">
                  <input type="checkbox" checked={ikut[h.key]} onChange={(e) => { setIkut((s) => ({ ...s, [h.key]: e.target.checked })); setConfirming(false); }} />
                  <span><b>{h.name}</b> — {h.watak.toLowerCase()}.</span>
                </label>
                <div className="sb-grid">
                  {([['Profit target (%)', 'takeProfitPct', 1, 1], ['Loss brake (%)', 'stopLossPct', 0.5, 0.5], ['Trailing brake (%)', 'trailingPct', 0.5, 0.5], ['Max positions', 'maxPositions', 1, 1]] as const).map(([label, field, step, min]) => (
                    <Field key={field} label={label} value={rem[h.key][field]} step={step} min={min} disabled={!ikut[h.key]}
                      onChange={(v) => { setRem((r) => ({ ...r, [h.key]: { ...r[h.key], [field]: v } })); setConfirming(false); }} />
                  ))}
                  <Field label="Size per position (SOL)" value={rem[h.key].sizeSol} step={0.01} min={0.005} disabled={!ikut[h.key]}
                    hint={solPrice ? `≈ ${uang((rem[h.key].sizeSol || 0) * solPrice)} today` : undefined}
                    onChange={(v) => { setRem((r) => ({ ...r, [h.key]: { ...r[h.key], sizeSol: v } })); setConfirming(false); }} />
                </div>
              </div>
            ))}
          </div>

          {confirming ? (
            <div className="sb-notice sb-notice--live" style={{ marginTop: 20 }}>
              <p style={{ margin: '0 0 12px' }}>
                <b>This is real money.</b> {dipilih.map((h) => h.name).join(' + ')} will hunt autonomously with up to{' '}
                <b>{solFmt(budgetSol)}{dollars(budgetSol)}</b> from wallet <code>{wallet.wallet.address.slice(0, 8)}…</code>,
                opening {dipilih.map((h) => `${h.name} ${solFmt(rem[h.key].sizeSol, 3)}`).join(', ')} per position.
                It can lose money, including all of the budget. Exits, brakes and the emergency stop stay on; nothing else will ask you first.
              </p>
              <label className="sb-field" style={{ maxWidth: 360 }}>
                Wallet password
                <input className="sb-input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
                <small>The one time it is asked: it unlocks the encrypted key in memory for this session only.</small>
              </label>
              <div className="sb-actions" style={{ marginTop: 14 }}>
                <button type="button" className="sb-btn sb-btn--live" disabled={busy || !dipilih.length} onClick={() => void start()}>
                  {busy ? 'Reconciling with the chain…' : `Yes — start live with ${solFmt(budgetSol)} of real money`}
                </button>
                <button type="button" className="sb-btn sb-btn--ghost" onClick={() => { setConfirming(false); setPassword(''); }}>Not yet</button>
              </div>
            </div>
          ) : (
            <div className="sb-actions" style={{ marginTop: 20 }}>
              <button type="button" className="sb-btn sb-btn--live" disabled={!dipilih.length || !(budgetSol > 0)} onClick={() => setConfirming(true)}>
                Start live trading…
              </button>
              <span className="sb-muted">{dipilih.length ? `${dipilih.map((h) => h.name).join(' + ')} · budget ${solFmt(budgetSol)}${dollars(budgetSol || 0)}` : 'No hunter ticked yet.'}</span>
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
