import type { Db } from '../db/client.js';

export interface PositionRow {
  id: number;
  token_mint: string;
  pair_address: string;
  symbol: string | null;
  strategy_key: string | null;
  mode: string;
  state: string;
  opened_at: string;
  closed_at: string | null;
  entry_price: number;
  entry_amount_usd: number;
  token_amount: number;
  qty_remaining: number;
  cost_basis_usd: number;
  take_profit_pct: number;
  stop_loss_pct: number;
  trailing_stop_pct: number;
  high_water_price: number | null;
  stop_price: number | null;
  last_price: number | null;
  last_checked_at: string | null;
  realized_pnl_usd: number;
  fees_usd: number;
  exit_reason: string | null;
  decision_id: number | null;
  notes: string | null;
  entry_liquidity_usd: number | null;
  last_liquidity_usd: number | null;
  entry_fee_usd: number;
  quote_source: string | null;
  session_id: string | null;
  lane: string | null;
  signals_json: string | null;
}

export interface OrderRow {
  id: number;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  position_id: number | null;
  token_mint: string;
  pair_address: string | null;
  side: string;
  mode: string;
  status: string;
  amount_usd: number | null;
  token_amount: number | null;
  expected_price: number | null;
  executed_price: number | null;
  slippage_bps: number | null;
  price_impact_pct: number | null;
  fee_usd: number | null;
  signature: string | null;
  error: string | null;
  raw_json: string | null;
}

export interface TradeRow {
  id: number;
  order_id: number | null;
  position_id: number | null;
  token_mint: string;
  symbol: string | null;
  side: string;
  mode: string;
  executed_at: string;
  price: number;
  amount_usd: number;
  token_amount: number;
  gross_pnl_usd: number | null;
  fees_usd: number;
  net_pnl_usd: number | null;
  strategy_key: string | null;
  signature: string | null;
}
