# Chart intelligence

The chart engine is recorded evidence, not an oracle and not an authorisation. It reads candles,
explains what it sees, and by default only annotates decisions the hunters and safety filters have
already made.

## Data and freshness

- GeckoTerminal is the live candle source because Jupiter publishes no candle series. Stored
  candles are the labelled fallback when the keyless provider quota is spent or unavailable.
- Requests honour the provider's full `Retry-After`, share one in-flight fetch per pair and
  timeframe, and cache for a fraction of a bar rather than pretending old data is new.
- Every analysis carries its source, age and stale state. Stored data is never presented as live,
  and missing freshness information stays missing.
- Under 30 usable candles, or an unusable/stale required timeframe, the read is `REJECT` or
  unavailable rather than a partial guess. A thin pool caps the classification at `WATCH`.

## What it reads

Multi-timeframe EMA structure, RSI, MACD, VWAP, volume, candle patterns, swing structure
(BOS/CHoCH), support/resistance zones and agreement between timeframes. Warm-up values are
`null`, not zero. A visual cross-check re-reads the same window as the numeric engine; that checks
internal consistency, not an independent view of the market.

The relevant code lives in `server/src/chart/`; hand-built trend, range, breakout, breakdown,
volume-spike, low-liquidity and insufficient-history paths are covered in
`server/tests/chart-*.test.ts`.

## Trading integration

- `settings.chart_gate = "annotate"` by default; live trading is off by default.
- The scanner runs the chart engine after the existing strategy decides, annotating approved BUYs
  plus the strongest WAITs (capped) and never adding a BUY.
- In `block` mode a chart disagreement downgrades a BUY to WAIT and rewrites the stored decision;
  in `annotate` mode it only records the analysis. Chart output can never authorise a trade by
  itself.
- Enabling `block` changes trade frequency. Study it in paper first and keep the decision records.

## Honest limits

- No performance claim is made for the chart filter. A small replay is not evidence of an edge,
  and paper results are a model, not a promise.
- One keyless candle provider means quota exhaustion can degrade analyses to labelled stored
  candles.
- Memecoin charts are adversarial and often too young or too thin to read. `REJECT`, `WATCH` and
  "insufficient history" are useful answers.
- The visual cross-check re-parses the engine's own SVG; it is not an independent market source.

## Verification

```bash
npm test
npm run typecheck
npm run build
```
