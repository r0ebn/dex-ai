import { at, type IndicatorSet } from './indicators.js';
import { formatPrice } from './candles.js';
import type { Candle, PatternHit, Timeframe, Zone } from './types.js';

/**
 * Server-side candlestick renderer.
 *
 * The SVG is the visual layer the analyst (and Telegram) look at. It is deterministic for a given
 * candle slice, and it embeds its own price scale plus data attributes for each drawn element, so the
 * visual cross-check in `visual.ts` can read the picture back and compare it with the numbers.
 */

export interface RenderOptions {
  candles: Candle[];
  timeframe: Timeframe;
  indicators: IndicatorSet;
  zones: Zone[];
  patterns: PatternHit[];
  setup: { entryLow: number; entryHigh: number; stopLoss: number; targets: number[] } | null;
  symbol: string;
  width?: number;
  height?: number;
}

const PAD = { left: 8, right: 78, top: 24, bottom: 26 };
const VOLUME_SHARE = 0.2;

export function renderChartSvg(opts: RenderOptions): string {
  const width = opts.width ?? 900;
  const height = opts.height ?? 440;
  const candles = opts.candles;
  const symbol = escapeXml(opts.symbol);
  if (candles.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${symbol} ${opts.timeframe} chart, no data"><rect width="${width}" height="${height}" fill="#0b1220"/><text x="${width / 2}" y="${height / 2}" fill="#94a3b8" font-family="ui-sans-serif,system-ui" font-size="14" text-anchor="middle">No completed candles available</text><g id="chart-scale" data-count="0"/></svg>`;
  }

  const priceAreaHeight = (height - PAD.top - PAD.bottom) * (1 - VOLUME_SHARE);
  const priceTop = PAD.top;
  const priceBottom = PAD.top + priceAreaHeight;
  const volumeTop = priceBottom + 12;
  const volumeBottom = height - PAD.bottom;
  const plotLeft = PAD.left;
  const plotRight = width - PAD.right;
  const plotWidth = plotRight - plotLeft;

  const zonePrices = opts.zones.flatMap((z) => [z.low, z.high]);
  const setupPrices = opts.setup ? [opts.setup.stopLoss, ...opts.setup.targets, opts.setup.entryLow, opts.setup.entryHigh] : [];
  const highs = Math.max(...candles.map((c) => c.high), ...zonePrices, ...setupPrices);
  const lows = Math.min(...candles.map((c) => c.low), ...zonePrices, ...setupPrices);
  const pad = (highs - lows) * 0.04 || highs * 0.01;
  const max = highs + pad;
  const min = Math.max(0, lows - pad);
  const maxVol = Math.max(...candles.map((c) => c.volume), 1);

  const y = (price: number) => priceTop + ((max - price) / (max - min || 1)) * priceAreaHeight;
  const step = plotWidth / candles.length;
  const x = (i: number) => plotLeft + step * (i + 0.5);
  const bodyW = Math.max(1, Math.min(9, step * 0.62));

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${symbol} ${opts.timeframe} candlestick chart with ${candles.length} completed candles">`,
  );
  parts.push(`<rect width="${width}" height="${height}" fill="#0b1220"/>`);
  parts.push(
    `<g id="chart-scale" data-count="${candles.length}" data-min="${min}" data-max="${max}" data-top="${priceTop}" data-height="${priceAreaHeight}" data-left="${plotLeft}" data-width="${plotWidth}" data-timeframe="${opts.timeframe}" data-first-time="${candles[0]!.time}" data-last-time="${candles[candles.length - 1]!.time}" data-last-close="${candles[candles.length - 1]!.close}"/>`,
  );

  // Horizontal grid + price axis.
  for (let i = 0; i <= 4; i += 1) {
    const price = min + ((max - min) * i) / 4;
    const gy = y(price);
    parts.push(`<line x1="${plotLeft}" y1="${gy.toFixed(1)}" x2="${plotRight}" y2="${gy.toFixed(1)}" stroke="#1e293b" stroke-width="1"/>`);
    parts.push(`<text x="${plotRight + 6}" y="${(gy + 4).toFixed(1)}" fill="#94a3b8" font-family="ui-monospace,monospace" font-size="10">${formatPrice(price)}</text>`);
  }

  // Zones behind the candles.
  for (const z of opts.zones) {
    if (z.invalidated) continue;
    const top = y(z.high);
    const bottom = y(z.low);
    const fill = z.kind === 'support' || z.kind === 'demand' ? '#10b981' : '#ef4444';
    parts.push(
      `<rect class="zone" data-kind="${z.kind}" data-low="${z.low}" data-high="${z.high}" x="${plotLeft}" y="${top.toFixed(1)}" width="${plotWidth}" height="${Math.max(1, bottom - top).toFixed(1)}" fill="${fill}" fill-opacity="0.1" stroke="${fill}" stroke-opacity="0.35" stroke-dasharray="3 3"/>`,
    );
  }

  // Candles.
  candles.forEach((c, i) => {
    const bull = c.close >= c.open;
    const colour = bull ? '#22c55e' : '#ef4444';
    const openY = y(c.open);
    const closeY = y(c.close);
    const top = Math.min(openY, closeY);
    const bodyHeight = Math.max(1, Math.abs(closeY - openY));
    parts.push(
      `<line x1="${x(i).toFixed(1)}" y1="${y(c.high).toFixed(1)}" x2="${x(i).toFixed(1)}" y2="${y(c.low).toFixed(1)}" stroke="${colour}" stroke-width="1"/>`,
    );
    parts.push(
      `<rect class="candle" data-i="${i}" data-time="${c.time}" data-open="${c.open}" data-high="${c.high}" data-low="${c.low}" data-close="${c.close}" data-volume="${c.volume}" x="${(x(i) - bodyW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${bodyHeight.toFixed(1)}" fill="${colour}"/>`,
    );
  });

  // EMA overlays. The caller passes at most 120 candles, so indicator indices line up with the
  // drawn candles and overlays are positioned with the same x() scale.
  const overlay = (series: (number | null)[], colour: string, name: string) => {
    const pts: string[] = [];
    for (let i = 0; i < candles.length; i += 1) {
      const v = at(series, i);
      if (v === null) continue;
      pts.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`);
    }
    if (pts.length < 2) return;
    const lastVal = at(series, candles.length - 1);
    parts.push(
      `<polyline class="overlay" data-name="${name}" data-last="${lastVal ?? ''}" points="${pts.join(' ')}" fill="none" stroke="${colour}" stroke-width="1.4" stroke-opacity="0.9"/>`,
    );
  };
  overlay(opts.indicators.ema9, '#38bdf8', 'EMA9');
  overlay(opts.indicators.ema20, '#f59e0b', 'EMA20');
  overlay(opts.indicators.ema50, '#a78bfa', 'EMA50');

  // Volume panel.
  candles.forEach((c, i) => {
    const barHeight = (c.volume / maxVol) * (volumeBottom - volumeTop);
    const bull = c.close >= c.open;
    parts.push(
      `<rect class="volume" data-i="${i}" x="${(x(i) - bodyW / 2).toFixed(1)}" y="${(volumeBottom - barHeight).toFixed(1)}" width="${bodyW.toFixed(1)}" height="${Math.max(0.5, barHeight).toFixed(1)}" fill="${bull ? '#22c55e' : '#ef4444'}" fill-opacity="0.45"/>`,
    );
  });

  // Setup levels: entry band, stop, targets.
  if (opts.setup) {
    const { entryLow, entryHigh, stopLoss, targets } = opts.setup;
    const entryTop = Math.min(y(entryHigh), y(entryLow));
    const entryHeight = Math.max(2, Math.abs(y(entryLow) - y(entryHigh)));
    parts.push(`<rect class="setup-entry" data-low="${entryLow}" data-high="${entryHigh}" x="${plotLeft}" y="${entryTop.toFixed(1)}" width="${plotWidth}" height="${entryHeight.toFixed(1)}" fill="#38bdf8" fill-opacity="0.16" stroke="#38bdf8" stroke-opacity="0.6"/>`);
    parts.push(`<line class="setup-stop" data-price="${stopLoss}" x1="${plotLeft}" y1="${y(stopLoss).toFixed(1)}" x2="${plotRight}" y2="${y(stopLoss).toFixed(1)}" stroke="#ef4444" stroke-width="1.3" stroke-dasharray="6 4"/>`);
    parts.push(`<text x="${plotRight + 6}" y="${(y(stopLoss) + 3).toFixed(1)}" fill="#ef4444" font-family="ui-monospace,monospace" font-size="9">SL</text>`);
    targets.forEach((t, i) => {
      parts.push(`<line class="setup-target" data-price="${t}" data-index="${i}" x1="${plotLeft}" y1="${y(t).toFixed(1)}" x2="${plotRight}" y2="${y(t).toFixed(1)}" stroke="#22c55e" stroke-width="1.1" stroke-dasharray="2 4"/>`);
      parts.push(`<text x="${plotRight + 6}" y="${(y(t) + 3).toFixed(1)}" fill="#22c55e" font-family="ui-monospace,monospace" font-size="9">TP${i + 1}</text>`);
    });
  }

  // Pattern markers on the candles they were detected at.
  for (const p of opts.patterns.slice(0, 6)) {
    const idx = candles.findIndex((c) => c.time === p.detectedAt);
    if (idx < 0) continue;
    const anchor = p.bias === 'bearish' ? y(candles[idx]!.high) - 10 : y(candles[idx]!.low) + 14;
    const colour = p.bias === 'bullish' ? '#22c55e' : p.bias === 'bearish' ? '#ef4444' : '#94a3b8';
    parts.push(
      `<text class="pattern-label" data-name="${escapeXml(p.name)}" data-state="${p.state}" x="${x(idx).toFixed(1)}" y="${anchor.toFixed(1)}" fill="${colour}" font-family="ui-sans-serif,system-ui" font-size="9" text-anchor="middle">${escapeXml(p.name)}${p.state === 'developing' ? '?' : ''}</text>`,
    );
  }

  // Header.
  const firstTime = new Date(candles[0]!.time * 1000).toISOString().slice(0, 16).replace('T', ' ');
  const lastTime = new Date(candles[candles.length - 1]!.time * 1000).toISOString().slice(0, 16).replace('T', ' ');
  parts.push(`<text x="${plotLeft + 4}" y="16" fill="#e2e8f0" font-family="ui-sans-serif,system-ui" font-size="12" font-weight="600">${symbol} · ${opts.timeframe} · ${candles.length} completed candles</text>`);
  parts.push(`<text x="${plotRight - 4}" y="16" fill="#64748b" font-family="ui-monospace,monospace" font-size="9" text-anchor="end">${firstTime} → ${lastTime} UTC</text>`);
  parts.push('</svg>');
  return parts.join('\n');
}

function escapeXml(s: string): string {
  return s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
}
