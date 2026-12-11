import type { ChartAnalysis, Candle, Timeframe } from './types.js';

/**
 * Visual vs quantitative cross-check.
 *
 * The rendered chart is read back from its own SVG (embeddings of scale, candle bodies, overlays and
 * setup levels) and compared with the numeric series that produced it. A disagreement means the
 * picture and the numbers are not the same story, so the analysis is downgraded to CONFLICT instead
 * of being presented as trustworthy.
 *
 * A separate image-interpretation model is not configured in this deployment; `checked` records that
 * the comparison that did run is geometry-based, not a vision model.
 */

export interface VisualInput {
  svg: string;
  candles: Candle[];
  timeframe: Timeframe;
}

const PRICE_TOLERANCE = 0.005;

export function compareVisual(analysis: ChartAnalysis, input: VisualInput): ChartAnalysis['visual'] {
  const notes: string[] = [];
  const disagreements: string[] = [];
  const svg = input.svg;

  const scale = /<g id="chart-scale"([^>]*)\/>/.exec(svg);
  if (!scale) {
    return { checked: false, disagreements: [], notes: ['Rendered chart has no embedded scale; visual comparison skipped.'] };
  }
  const attrs = new Map<string, string>();
  for (const m of scale[1]!.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs.set(m[1]!, m[2]!);
  const attr = (name: string): number => {
    const raw = attrs.get(name);
    return raw === undefined ? Number.NaN : Number(raw);
  };
  const count = attr('data-count');
  const lastClose = attr('data-last-close');

  const bodies = [...svg.matchAll(/class="candle" data-i="(\d+)"[^>]*data-close="([^"]*)"[^>]*y="([^"]*)"/g)];
  if (count !== input.candles.length) {
    disagreements.push(`Rendered ${count} candles but analysed ${input.candles.length}.`);
  }
  if (bodies.length !== input.candles.length) {
    disagreements.push(`Rendered ${bodies.length} candle bodies for ${input.candles.length} candles.`);
  }
  const numericLast = input.candles[input.candles.length - 1]!.close;
  if (Number.isFinite(lastClose) && Math.abs(lastClose - numericLast) / numericLast > 1e-9) {
    disagreements.push(`Scale reports last close ${lastClose} but the series says ${numericLast}.`);
  }

  // Overlay positions must agree with the numeric EMA they represent.
  const overlays = [...svg.matchAll(/class="overlay" data-name="([^"]*)" data-last="([^"]*)" points="([^"]*)"/g)];
  const emaByName: Record<string, number | null> = {
    EMA9: analysis.indicators.find((i) => i.name === 'EMA9')?.value ?? null,
    EMA20: analysis.indicators.find((i) => i.name === 'EMA20')?.value ?? null,
    EMA50: analysis.indicators.find((i) => i.name === 'EMA50')?.value ?? null,
  };
  for (const m of overlays) {
    const name = m[1]!;
    const drawn = Number(m[2]);
    const numeric = emaByName[name] ?? null;
    if (numeric === null) continue;
    if (!Number.isFinite(drawn) || Math.abs(drawn - numeric) / numeric > PRICE_TOLERANCE) {
      disagreements.push(`${name} is drawn at ${drawn} but computed at ${numeric}.`);
    }
  }
  if (overlays.length === 0) notes.push('No EMA overlay was drawn (warm-up not satisfied on this window).');

  // Setup levels must be present and match when a setup exists.
  if (analysis.setup) {
    const stop = /class="setup-stop" data-price="([^"]*)"/.exec(svg);
    if (!stop) {
      disagreements.push('A setup was produced but the chart draws no stop-loss level.');
    } else if (Math.abs(Number(stop[1]) - analysis.setup.stopLoss) / analysis.setup.stopLoss > PRICE_TOLERANCE) {
      disagreements.push(`Chart stop ${stop[1]} does not match the setup stop ${analysis.setup.stopLoss}.`);
    }
    const targets = [...svg.matchAll(/class="setup-target" data-price="([^"]*)"/g)].map((m) => Number(m[1]));
    if (targets.length !== analysis.setup.targets.length) {
      disagreements.push(`Chart draws ${targets.length} targets but the setup has ${analysis.setup.targets.length}.`);
    }
  }

  // Support/resistance bands must be drawn for the zones that are not invalidated.
  const liveZones = analysis.zones.filter((z) => !z.invalidated && z.timeframe === input.timeframe).slice(0, 12);
  const drawnZones = [...svg.matchAll(/class="zone"/g)].length;
  if (liveZones.length > 0 && drawnZones === 0) {
    disagreements.push('Support/resistance zones exist but none are drawn on the chart.');
  }

  notes.push('Visual comparison is geometry-based (rendered SVG read back and matched against the numeric series). No image-interpretation model is configured.');
  return { checked: true, disagreements, notes };
}
