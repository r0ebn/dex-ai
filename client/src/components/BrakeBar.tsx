import { persen } from '../lib/sahabat';

/**
 * The three brakes as one journey you can read at a glance (11 Dec
 * 2026): the hard loss brake in red on the left, entry in the middle, the
 * profit target in green on the right, the peak the price has actually
 * reached, the trailing brake following under that peak, and the live
 * price travelling between them. Everything is drawn in percent from
 * entry, because that is the language the ticket is filled in.
 *
 * The rules are the engine's own (server/src/positions/lifecycle.ts,
 * evaluateExit), not a prettier invention:
 *  - hard stop  = entry × (1 − stopLossPct/100), checked first, always;
 *  - the trail arms only once the high-water price has reached
 *    entry × (1 + trailingPct/100) — a peak of +trailingPct% or more;
 *  - armed, its stop is highWater × (1 − trailingPct/100), which in
 *    percent-from-entry is ((1 + peak/100) × (1 − trailing/100) − 1) × 100;
 *  - the high water the engine judges is max(stored, current price), so
 *    a peak below the live price is raised to it here too.
 * When the payload carries no peak, no peak is drawn and the legend says
 * so — a guessed marker on a money chart is worse than an honest gap.
 */

export interface BrakeInput {
  takeProfitPct: number;
  stopLossPct: number;
  trailingPct: number;
  /** Live price, percent from entry. Null/absent in a ticket preview. */
  currentPct?: number | null;
  /** High-water price, percent from entry. Null when the engine does not report it. */
  peakPct?: number | null;
}

export interface BrakeGeometry {
  /** Percent-from-entry of each marker. */
  stopLoss: number;
  takeProfit: number;
  current: number | null;
  peak: number | null;
  /** Where the trail wakes up (+trailingPct%), or null when trailing is off. */
  armsAt: number | null;
  /** The armed trailing stop, percent from entry; null while unarmed/unknown/off. */
  trailingStop: number | null;
  trail: 'armed' | 'waiting' | 'unknown' | 'off';
  /** Percent-from-entry -> percent along the bar, clamped to the bar. */
  at: (pct: number) => number;
}

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

export function brakeGeometry(input: BrakeInput): BrakeGeometry | null {
  const { takeProfitPct: tp, stopLossPct: sl, trailingPct: tr } = input;
  if (!finite(tp) || !finite(sl) || tp <= 0 || sl <= 0) return null;
  const trailing = finite(tr) && tr > 0 ? tr : 0;
  const current = finite(input.currentPct) ? input.currentPct : null;
  // The engine judges max(stored high water, live price); so does the bar.
  const peak = finite(input.peakPct)
    ? Math.max(input.peakPct, current ?? Number.NEGATIVE_INFINITY)
    : null;
  const armed = trailing > 0 && peak !== null && peak >= trailing - 1e-9;
  const trailingStop = armed && peak !== null
    ? ((1 + peak / 100) * (1 - trailing / 100) - 1) * 100
    : null;
  const trail: BrakeGeometry['trail'] = trailing === 0
    ? 'off'
    : peak === null
      ? 'unknown'
      : armed
        ? 'armed'
        : 'waiting';

  // The bar always holds every marker, even a price that has overshot a
  // brake between checks, with a little air at both ends so the end
  // markers never sit on the rim.
  const points = [-sl, 0, tp, ...(current !== null ? [current] : []), ...(peak !== null ? [peak] : []),
    ...(trailing > 0 ? [trailing] : []), ...(trailingStop !== null ? [trailingStop] : [])];
  const lo = Math.min(...points);
  const hi = Math.max(...points);
  const air = Math.max(1.5, (hi - lo) * 0.09);
  const at = (pct: number) => Math.max(0, Math.min(100, ((pct - (lo - air)) / (hi - lo + air * 2)) * 100));
  return {
    stopLoss: -sl,
    takeProfit: tp,
    current,
    peak,
    armsAt: trailing > 0 ? trailing : null,
    trailingStop,
    trail,
    at,
  };
}

/** Peak in percent from entry, from the payload's raw prices — or null, honestly. */
export function peakPctOf(entryPrice: number | null | undefined, highWaterPrice: number | null | undefined): number | null {
  if (!finite(entryPrice) || !finite(highWaterPrice) || entryPrice <= 0 || highWaterPrice <= 0) return null;
  return ((highWaterPrice - entryPrice) / entryPrice) * 100;
}

const pc = (v: number) => persen(v, Number.isInteger(Math.round(v * 10) / 10) ? 0 : 1);

function Tick({ kind, left, title }: { kind: string; left: number; title: string }) {
  return <i className={`sb-brake-tick sb-brake-tick--${kind}`} style={{ left: `${left}%` }} title={title} aria-hidden="true" />;
}

function Legend({ kind, children }: { kind: string; children: React.ReactNode }) {
  return (
    <span className="sb-brake-key">
      <i className={`sb-brake-dot sb-brake-dot--${kind}`} aria-hidden="true" />
      {children}
    </span>
  );
}

export function BrakeBar({ input, preview = false }: { input: BrakeInput; preview?: boolean }) {
  const g = brakeGeometry(input);
  if (!g) {
    return preview ? <p className="sb-muted" style={{ margin: 0 }}>Fill in a profit target and a loss brake above zero, and the journey draws itself here.</p> : null;
  }
  const tr = input.trailingPct;
  const trailWords = preview
    ? g.armsAt !== null
      ? <>trailing wakes at <b>{pc(g.armsAt)}</b>, then follows the peak {pc(tr).replace('+', '')} below it</>
      : <>no trailing brake</>
    : g.trail === 'armed' && g.trailingStop !== null
      ? <>trailing stop <b>{pc(g.trailingStop)}</b>{g.trailingStop <= g.stopLoss ? ' (the hard brake is closer)' : ''}</>
      : g.trail === 'waiting' && g.armsAt !== null
        ? <>trailing not awake yet — it wakes at <b>{pc(g.armsAt)}</b></>
        : g.trail === 'unknown'
          ? <>trailing brake <b>{pc(tr).replace('+', '')}</b> — this engine does not report the peak yet</>
          : <>no trailing brake</>;
  const summary = [
    `Loss brake ${pc(g.stopLoss)}`,
    'entry in the middle',
    g.peak !== null && !preview ? `peak so far ${pc(g.peak)}` : null,
    g.trailingStop !== null ? `trailing stop ${pc(g.trailingStop)}` : g.armsAt !== null ? `trailing wakes at ${pc(g.armsAt)}` : null,
    `profit target ${pc(g.takeProfit)}`,
    g.current !== null ? `price now ${pc(g.current)}` : null,
  ].filter(Boolean).join(', ');

  return (
    <div className={`sb-brakes ${preview ? 'sb-brakes--preview' : ''}`}>
      <div className="sb-brakes-stage" role="img" aria-label={summary}>
        <i className="sb-brakes-rail" aria-hidden="true" />
        <i
          className="sb-brakes-zone sb-brakes-zone--loss" aria-hidden="true"
          style={{ left: `${g.at(g.stopLoss)}%`, width: `${g.at(0) - g.at(g.stopLoss)}%` }}
        />
        <i
          className="sb-brakes-zone sb-brakes-zone--profit" aria-hidden="true"
          style={{ left: `${g.at(0)}%`, width: `${g.at(g.takeProfit) - g.at(0)}%` }}
        />
        {/* The road already travelled, from entry to the live price. */}
        {g.current !== null && g.current !== 0 ? (
          <i
            className={`sb-brakes-travelled ${g.current > 0 ? 'sb-brakes-travelled--up' : 'sb-brakes-travelled--down'}`}
            aria-hidden="true"
            style={{
              left: `${Math.min(g.at(0), g.at(g.current))}%`,
              width: `${Math.abs(g.at(g.current) - g.at(0))}%`,
            }}
          />
        ) : null}
        <Tick kind="sl" left={g.at(g.stopLoss)} title={`Loss brake ${pc(g.stopLoss)}`} />
        <Tick kind="entry" left={g.at(0)} title="Entry" />
        {g.armsAt !== null && (preview || g.trail === 'waiting') ? (
          <Tick kind="arms" left={g.at(g.armsAt)} title={`Trailing brake wakes at ${pc(g.armsAt)}`} />
        ) : null}
        {g.trailingStop !== null ? (
          <Tick kind="trail" left={g.at(g.trailingStop)} title={`Trailing stop ${pc(g.trailingStop)}`} />
        ) : null}
        {g.peak !== null && !preview && g.peak > 0 ? (
          <Tick kind="peak" left={g.at(g.peak)} title={`Peak so far ${pc(g.peak)}`} />
        ) : null}
        <Tick kind="tp" left={g.at(g.takeProfit)} title={`Profit target ${pc(g.takeProfit)}`} />
        {g.current !== null ? (
          <>
            <span
              className={`sb-brakes-now ${g.current > 0 ? 'sb-brakes-now--up' : g.current < 0 ? 'sb-brakes-now--down' : ''}`}
              style={{ left: `${Math.max(5, Math.min(95, g.at(g.current)))}%` }}
              aria-hidden="true"
            >
              {pc(g.current)}
            </span>
            <i
              className={`sb-brakes-price ${g.current > 0 ? 'sb-brakes-price--up' : g.current < 0 ? 'sb-brakes-price--down' : ''}`}
              style={{ left: `${g.at(g.current)}%` }}
              aria-hidden="true"
            />
          </>
        ) : null}
      </div>
      <div className="sb-brakes-legend">
        <Legend kind="sl">loss brake <b>{pc(g.stopLoss)}</b></Legend>
        <Legend kind="entry">entry</Legend>
        {g.peak !== null && !preview && g.peak > 0 ? <Legend kind="peak">peak <b>{pc(g.peak)}</b></Legend> : null}
        <Legend kind={g.trailingStop !== null ? 'trail' : 'arms'}>{trailWords}</Legend>
        <Legend kind="tp">target <b>{pc(g.takeProfit)}</b></Legend>
        {!preview && g.current === null ? <span className="sb-muted">price not read yet</span> : null}
      </div>
      {preview ? (
        <p className="sb-muted sb-brakes-caption">
          {g.armsAt !== null && g.takeProfit <= g.armsAt
            ? <>With these numbers the profit target arrives before the trailing brake can wake, so the trail will rarely get a say. The hard loss brake still guards the downside.</>
            : g.armsAt !== null
              ? <>A coin that climbs past {pc(g.armsAt)} and then fades {pc(tr).replace('+', '')} from its peak is handed back with what is left, not ridden all the way down. If the hard loss brake is ever closer, it wins.</>
              : <>Only the two hard brakes: out at the target, out at the loss brake, nothing follows the peak.</>}
        </p>
      ) : null}
    </div>
  );
}
