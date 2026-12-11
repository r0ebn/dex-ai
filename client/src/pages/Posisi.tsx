import { Link } from 'react-router-dom';
import { useHome } from '../hooks/useHome';
import { Controls } from '../components/Controls';
import { MesinBelumTerhubung } from '../components/SahabatLayout';
import { PositionCard } from '../components/PositionCard';
import { HunterCore } from '../components/HunterCore';
import { hasil } from '../lib/sahabat';
import { useMode } from '../hooks/useMode';
import { LivePositions, useLive } from '../components/Live';
import { PaperTradeHistory, TradeHistory, liveHistory } from '../components/TradeHistory';

export function Posisi() {
  const { mode } = useMode();
  const { home } = useHome();
  const { live } = useLive();
  if (mode === 'live') {
    return (
      <div className="sb-page">
        <section>
          <p className="sb-greet sb-greet--live">Live positions · real money</p>
          <h1 className="sb-sentence">{live?.openPositions.length ? `${live.openPositions.length} live position(s) under watch.` : 'Nothing is being held live right now.'}</h1>
          <p className="sb-sub">
            Only real SOL positions live here. Paper positions are on the other side of the switch, untouched.
            What is open comes first; <a className="sb-hist-jump" href="#trade-history">every finished live trade is below</a>.
          </p>
        </section>
        {live ? <LivePositions live={live} /> : <MesinBelumTerhubung />}
        {live ? (
          <TradeHistory
            trades={liveHistory(live.closedPositions)}
            mode="live"
            cappedNote={live.openPositions.length + live.closedPositions.length >= 100
              ? 'the engine sends the newest 100 live positions; anything older is still in its database'
              : null}
            emptyText="No live trade has finished yet. The first real position to close will land here — SOL in, entry and exit prices, the result in dollars and percent, and the reason it ended. Every fill with its on-chain signature stays in the Journal."
          />
        ) : null}
      </div>
    );
  }
  if (!home) return <div className="sb-page"><MesinBelumTerhubung /></div>;
  const total = home.positions.reduce((n, p) => n + (p.pnlUsd ?? 0), 0);

  return (
    <div className="sb-page">
      <section>
        <p className="sb-greet">Positions</p>
        <h1 className="sb-sentence">
          {home.positions.length
            ? `${home.positions.length} ${home.positions.length === 1 ? 'position' : 'positions'} under watch, ${home.positions.length === 1 ? '' : 'together '}${total >= 0 ? 'above' : 'below'} water at ${hasil(total)}.`
            : home.running
              ? 'Nothing is being held right now — and that is fine.'
              : 'The engine is resting, nothing is being held.'}
        </h1>
        <p className="sb-sub">
          Each position tells who caught it, why it was bought, which brakes are guarding it, and how
          much longer it may be held. A score of 72 or more is <b>Elite</b>, 68–71 is <b>Watchlist</b>.
          What is open comes first; <a className="sb-hist-jump" href="#trade-history">your whole trade history is below</a>.
        </p>
      </section>

      {home.idleReason && home.running ? (
        <div className="sb-idle" role="status"><span aria-hidden="true">🍃</span><span><b>Why the engine is quiet?</b> {home.idleReason}</span></div>
      ) : null}

      {home.positions.length ? (
        <div className="sb-positions">
          {home.positions.map((p) => <PositionCard key={p.id} p={p} detail />)}
        </div>
      ) : (
        <section className="sb-card sb-empty">
          <HunterCore mood={home.running && !home.paused ? 'hunting' : 'resting'} />
          <h2>The hunters’ hands are still empty</h2>
          <p>
            {home.running
              ? 'They are on watch; nothing has passed every filter yet. This patience is part of the strategy, not a sign of breakage.'
              : 'Start a paper session from Home, and the positions they catch will tell their stories here.'}
          </p>
          {!home.running ? (
            <p style={{ marginTop: 18 }}><Link to="/" className="sb-btn sb-btn--primary" style={{ textDecoration: 'none' }}>To the ticket on Home</Link></p>
          ) : null}
        </section>
      )}

      <Controls />

      <PaperTradeHistory />
    </div>
  );
}
