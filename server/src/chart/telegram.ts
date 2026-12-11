import type { Db } from '../db/client.js';
import { formatPrice } from './candles.js';
import { resolveTarget, type ChartService } from './service.js';
import type { ChartAnalysis } from './types.js';

/**
 * Telegram rendering of a chart analysis. Same numbers as the dashboard; no path to the wallet, the
 * signer or the executor. The message states that the classification is analytical, not authorisation.
 */

export function formatChartMessage(a: ChartAnalysis): string {
  const setup = a.setup;
  const tf = a.multiTimeframe.views.map((v) => `${v.timeframe}:${v.bias}`).join(' ');
  const rsi = a.indicators.find((i) => i.name === 'RSI14');
  const macd = a.indicators.find((i) => i.name === 'MACD');
  const ema9 = a.indicators.find((i) => i.name === 'EMA9');
  const ema20 = a.indicators.find((i) => i.name === 'EMA20');
  const ema50 = a.indicators.find((i) => i.name === 'EMA50');
  const support = a.zones.find((z) => z.kind === 'support' && !z.invalidated);
  const resistance = a.zones.find((z) => z.kind === 'resistance' && !z.invalidated);
  const pattern = a.chartPatterns[0];

  const lines = [
    `${a.symbol ?? a.mint.slice(0, 6)} · ${a.classification}${a.score === null ? '' : ` (${a.score}/100)`}`,
    `Price ${formatPrice(a.priceUsd)} at ${a.analyzedAt.replace('T', ' ').slice(0, 16)} UTC`,
    `Trend: ${a.multiTimeframe.primaryBias} primary / ${a.multiTimeframe.secondaryBias} secondary${a.multiTimeframe.conflict ? ' — CONFLICT' : ''}`,
    `Timeframes: ${tf}`,
    `RSI ${rsi?.value ?? 'n/a'} · MACD ${macd?.value ?? 'n/a'} · EMA ${ema9?.value ?? 'n/a'}/${ema20?.value ?? 'n/a'}/${ema50?.value ?? 'n/a'}`,
    support || resistance
      ? `Support ${support ? `${formatPrice(support.low)}–${formatPrice(support.high)}` : 'n/a'} · Resistance ${resistance ? `${formatPrice(resistance.low)}–${formatPrice(resistance.high)}` : 'n/a'}`
      : 'No confirmed support/resistance zones',
    a.volume?.relativeVolume !== undefined
      ? `Volume ${a.volume?.relativeVolume ?? 'n/a'}x average${a.volume?.breakoutVolumeConfirmed === false ? ', breakout unconfirmed' : ''}`
      : 'Volume n/a',
  ];
  if (pattern) lines.push(`Pattern: ${pattern.name} (${pattern.state}, ${pattern.bias})`);
  if (setup) {
    lines.push(
      `Entry ${formatPrice(setup.entryLow)}–${formatPrice(setup.entryHigh)}`,
      `Stop ${formatPrice(setup.stopLoss)} · TP ${setup.targets.map((t) => formatPrice(t)).join(' / ')} · R:R ${setup.riskReward}`,
    );
  } else {
    lines.push('No setup: entry/stop/target are not drawn on this analysis.');
  }
  if (a.manipulation.flags.length) lines.push(`Warnings: ${a.manipulation.flags.join(', ')}`);
  if (a.visual?.disagreements.length) lines.push(`Visual disagreement: ${a.visual.disagreements.join('; ')}`);
  lines.push('Analytical output only — not execution authorisation. Live trading must be enabled separately by the owner.');
  return lines.join('\n');
}

export async function lookupAndAnalyze(
  db: Db,
  chart: ChartService,
  query: string,
): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  const trimmed = query.trim();
  if (!trimmed) return { ok: false, message: 'Usage: /chart <symbol|mint>' };
  const row = db
    .prepare(
      `SELECT t.mint FROM tokens t WHERE t.mint = ? OR UPPER(t.symbol) = UPPER(?) ORDER BY t.updated_at DESC LIMIT 1`,
    )
    .get(trimmed, trimmed) as { mint: string } | undefined;
  if (!row) return { ok: false, message: `No scanned token matches "${trimmed}".` };
  const target = resolveTarget(db, row.mint);
  if (!target) return { ok: false, message: 'That token has no priced pair yet — run /scan first.' };
  const analysis = await chart.analyze(target);
  return { ok: true, message: formatChartMessage(analysis) };
}
