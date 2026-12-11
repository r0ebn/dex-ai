-- 002: token_scores needs the numeric safety score that ships with each risk verdict,
-- so the dashboard can show "score 78, safety 62" without recomputing anything client-side.
ALTER TABLE token_scores ADD COLUMN risk_score REAL;
