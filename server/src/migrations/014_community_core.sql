-- 014_community_core.sql — live money is SOL, dollars are the display language.
-- Additive only: no existing table is recreated, no row is rewritten or deleted, and the
-- paper ledger (dollars, sessions, history) is untouched. NULL = a paper row or a row
-- written before live swaps were denominated in SOL.

-- What a live order actually moved in SOL, at which Jupiter SOL price, and the developer
-- fee exactly as Jupiter reported it (never recomputed, never subtracted twice: the quote's
-- outAmount is already net of it). Lamports are TEXT because they are exact integers.
ALTER TABLE orders ADD COLUMN sol_lamports TEXT;
ALTER TABLE orders ADD COLUMN sol_price_usd REAL;
ALTER TABLE orders ADD COLUMN network_fee_lamports TEXT;
ALTER TABLE orders ADD COLUMN dev_fee_bps INTEGER;
ALTER TABLE orders ADD COLUMN dev_fee_reported TEXT;
ALTER TABLE orders ADD COLUMN dev_fee_account TEXT;
ALTER TABLE orders ADD COLUMN dev_fee_reason TEXT;

ALTER TABLE trades ADD COLUMN sol_lamports TEXT;
ALTER TABLE trades ADD COLUMN sol_price_usd REAL;

-- A live position remembers the lamports that bought it, so its SOL story survives whatever
-- the SOL price does afterwards. entry_amount_usd / cost_basis_usd stay the dollar record.
ALTER TABLE positions ADD COLUMN entry_sol_lamports TEXT;
