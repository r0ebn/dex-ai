import type { Db } from '../db/client.js';

/**
 * Smart-money view built from our own snapshots only. It measures aggregate flow (buy pressure,
 * volume acceleration, liquidity and price change) — it does not know wallet identities, because
 * no on-chain wallet feed is configured. The API labels this explicitly.
 */
export interface SmartMoneyRow {
  mint: string;
  symbol: string | null;
  name: string | null;
  snapshots: number;
  lastAt: string;
  priceUsd: number | null;
  priceChangePct: number | null;
  liquidityUsd: number | null;
  liquidityChangePct: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  buyPressurePct: number | null;
  volumeH1Usd: number | null;
  volumeAcceleration: number | null;
  chgH1Pct: number | null;
  score: number;
}

export interface SmartMoneyPayload {
  computedAt: string;
  windowHours: number;
  caveat: string;
  rows: SmartMoneyRow[];
}

const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, n));

export function smartMoneyFlow(db: Db, { windowHours = 24, limit = 25, now = new Date() } = {}): SmartMoneyPayload {
  const fromIso = new Date(now.getTime() - windowHours * 3600_000).toISOString();
  const rows = db
    .prepare(
      `SELECT s.token_mint, t.symbol, t.name, s.captured_at, s.price_usd, s.liquidity_usd, s.vol_h1_usd, s.vol_m5_usd,
              s.buys_h1, s.sells_h1, s.chg_h1_pct
       FROM market_snapshots s
       LEFT JOIN tokens t ON t.mint = s.token_mint
       WHERE s.captured_at >= ?
       ORDER BY s.token_mint ASC, s.captured_at ASC`,
    )
    .all(fromIso) as {
    token_mint: string;
    symbol: string | null;
    name: string | null;
    captured_at: string;
    price_usd: number | null;
    liquidity_usd: number | null;
    vol_h1_usd: number | null;
    vol_m5_usd: number | null;
    buys_h1: number | null;
    sells_h1: number | null;
    chg_h1_pct: number | null;
  }[];

  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = grouped.get(row.token_mint);
    if (list) list.push(row);
    else grouped.set(row.token_mint, [row]);
  }

  const out: SmartMoneyRow[] = [];
  for (const [mint, list] of grouped) {
    if (list.length < 2) continue;
    const first = list[0]!;
    const last = list[list.length - 1]!;
    if (!last.price_usd || last.price_usd <= 0) continue;

    const buyPressurePct =
      last.buys_h1 !== null && last.sells_h1 !== null && last.buys_h1 + last.sells_h1 > 0
        ? (last.buys_h1 / (last.buys_h1 + last.sells_h1)) * 100
        : null;
    const volumeAcceleration =
      last.vol_h1_usd !== null && last.vol_m5_usd !== null && last.vol_m5_usd > 0
        ? clamp(last.vol_h1_usd / (last.vol_m5_usd * 12), 0, 10)
        : null;
    const liquidityChangePct =
      first.liquidity_usd && first.liquidity_usd > 0 && last.liquidity_usd !== null
        ? ((last.liquidity_usd - first.liquidity_usd) / first.liquidity_usd) * 100
        : null;
    const priceChangePct =
      first.price_usd && first.price_usd > 0 ? ((last.price_usd - first.price_usd) / first.price_usd) * 100 : null;

    let score = 0;
    if (buyPressurePct !== null) score += clamp((buyPressurePct - 50) / 25, 0, 1) * 40;
    if (volumeAcceleration !== null) score += clamp(volumeAcceleration / 2, 0, 1) * 25;
    if (liquidityChangePct !== null) score += clamp(liquidityChangePct / 25, 0, 1) * 20;
    if (last.chg_h1_pct !== null) score += clamp((last.chg_h1_pct + 5) / 25, 0, 1) * 15;

    out.push({
      mint,
      symbol: last.symbol,
      name: last.name,
      snapshots: list.length,
      lastAt: last.captured_at,
      priceUsd: last.price_usd,
      priceChangePct: priceChangePct === null ? null : Math.round(priceChangePct * 100) / 100,
      liquidityUsd: last.liquidity_usd,
      liquidityChangePct: liquidityChangePct === null ? null : Math.round(liquidityChangePct * 100) / 100,
      buysH1: last.buys_h1,
      sellsH1: last.sells_h1,
      buyPressurePct: buyPressurePct === null ? null : Math.round(buyPressurePct * 10) / 10,
      volumeH1Usd: last.vol_h1_usd,
      volumeAcceleration: volumeAcceleration === null ? null : Math.round(volumeAcceleration * 100) / 100,
      chgH1Pct: last.chg_h1_pct,
      score: Math.round(score * 10) / 10,
    });
  }

  out.sort((a, b) => b.score - a.score || (b.volumeH1Usd ?? 0) - (a.volumeH1Usd ?? 0));
  return {
    computedAt: now.toISOString(),
    windowHours,
    caveat:
      'Aggregate buy/sell flow from this system’s own snapshots. No wallet identities are tracked, so this is flow pressure, not verified smart-money wallets.',
    rows: out.slice(0, limit),
  };
}
