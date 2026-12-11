-- 016_fill_block.sql — the exact reason an approved BUY never became a position.
-- Additive only: one nullable column. { code, at, mode, detail } where detail
-- holds the numbers the refusal was made on (price impact and its limit, cash
-- free, slots open, the failed capital checks, the live engine's sentence).
-- NULL means no refusal was recorded — a filled decision, or a row written
-- before this migration whose reason the Brain may still find on its blocked
-- orders row, and says so plainly when it cannot. No setting is touched.

ALTER TABLE ai_decisions ADD COLUMN fill_block_json TEXT;
