# Architecture

One Node process holds the whole system: market data, scoring, decisions, the paper ledger, the
safety layer, the API and the built dashboard. SQLite is the only store. That is deliberate — a
single owner-operator gets atomic state, a one-file backup, and no queue to lose an order in.

## Runtime

```
DexScreener ─┐                      ┌─ scheduler (scan cycle, exit cycle)
Solana RPC  ─┼─ market-data ──► db ─┤
Jupiter     ─┘                      └─ Express API ──► client/dist (SPA)
                                        │
                                   telegram polling (optional)
```

- `server/src/index.ts` — boots the DB, runs migrations and seed, starts the scheduler, the Telegram
  poller (only when configured) and the HTTP server.
- `server/src/app.ts` — Express app: security headers, JSON body limits, rate limits, `/api` router,
  static client from `client/dist` with SPA fallback.
- The scheduler drives two loops: scanning (discovery → scoring → risk → decision → paper fill) and
  position management (exit evaluation). Exits keep running while buying is paused.

## Data flow of one trading cycle

1. `scanner/` pulls candidates (profiles, boosts, search) through a rate-limited DexScreener client and
   stores tokens plus market snapshots.
2. `risk-engine/` grades each token LOW/MEDIUM/HIGH/CRITICAL from liquidity, volume, holder spread and
   age, and gates trade impact.
3. `ai-brain/decision.ts` applies 12 gates and emits BUY / WAIT / REJECT with a reasoning trail stored in
   `ai_decisions`. It never touches capital or the network beyond read-only data.
4. `capital/limits.ts` is the only place a position size is decided: reserve, per-position cap,
   exposure, open slots, daily loss, drawdown. Callers request a size; they cannot set one.
5. `execution/paper.ts` fills against a Jupiter quote with modelled slippage, fees and impact, keyed by
   a unique order key so a retry or restart cannot double-fill.
6. `positions/lifecycle.ts` handles take profit, stop loss, trailing stop, time, momentum and liquidity
   exits; `portfolio/accounting.ts` keeps realized/unrealized P&L, daily rollups and the equity curve.
7. `safety/` can block new buys (stale data, daily loss, drawdown, duplicate execution, RPC failure,
   emergency stop) without stopping exits.

Live execution (`execution/live.ts`, `wallet/`) reuses the same quote and reconciliation path but adds
an isolated signer that will sign only a Jupiter swap paid by the trading wallet, and a live
session that starts only from the dashboard ticket, one real-money confirmation and the wallet
password (the old eligibility gates were removed from the user's path; see docs/LIVE-TEST.md)
(`wallet/live-gates.ts`, `api/trading.ts`).

## Storage

SQLite in WAL mode at `DATABASE_PATH`. Migrations are numbered SQL files in `server/src/migrations/`,
applied in order and recorded in `schema_migrations`; they are copied into `dist/` by the build.

41 tables on a fresh database, by purpose:

| Purpose | Tables |
|---|---|
| Market record | `tokens`, `token_pairs`, `market_snapshots`, `token_scores`, `token_guard_cache`, `shadow_candidates`, `provider_usage` |
| Charts | `candles`, `chart_analyses`, `chart_latest`, `chart_studies` |
| Decisions | `ai_decisions`, `risk_events` |
| Trading | `orders`, `positions`, `trades`, `portfolio`, `equity_snapshots`, `daily_performance`, `paper_sessions`, `paper_session_ledgers`, `paper_session_daily_performance`, `paper_trading_events` |
| Owner, wallet and live mode | `owner_credentials`, `owner_sessions`, `owner_login_attempts`, `owner_setup_token`, `wallets`, `wallet_export_tickets`, `live_authorizations`, `security_checks` |
| Safety | `circuit_breakers`, `job_state`, `system_logs` |
| Strategy and research | `strategies`, `strategy_versions`, `strategy_performance`, `backtest_runs` |
| Operations | `settings`, `telegram_messages`, `schema_migrations` |

Invariants held by tests: `cash + Σ open cost basis == starting capital + Σ realized P&L`; no order
fills twice; every exit rule fires at its threshold; live orders are refused while any gate is unmet.

## Overview market aggregate

`GET /api/overview` summarises the latest snapshot per token (`market_snapshots`, newest
`captured_at`/`id` per `token_mint`):

| Field | Meaning |
|---|---|
| `volume24`, `liquidity` | Sums over the sampled tokens; a missing value contributes 0 |
| `sampled` | Tokens that have at least one snapshot |
| `medianChange1h` | Median of the latest `chg_h1_pct` per token, or `null` when none is valid |

`medianChange1h` is a median, not a mean: one token that gained 983,458% must not set the headline
for the whole sample. Only finite numbers count — SQL NULL, `NaN`, ±Infinity and non-numeric text are
excluded from the calculation, never coerced to zero. With an even count the two middle values are
averaged.

## Client

React + Vite SPA in `client/src`, Azure Daydream day/night styling with the Hunter Core. The
owner-facing pages are Home, Brain, Positions, Journal, Wallet and Settings; older paths redirect
to their current home. It polls `/api` through `lib/api.ts`; no provider secrets are stored in the
browser and no signing happens there. Wallet passphrases or an imported key pass through only the
explicit authenticated wallet form that needs them.

## Trust boundaries

- The AI layer reads market data and writes decisions. It cannot size, sign or send.
- The signer holds the only key material; the seed exists in plaintext only inside it, briefly.
- The API is single-tenant and loopback by default, with sign-in off; cross-site writes are
  rejected either way. `OWNER_AUTH_ENABLED=true` restores the full owner session (one-time setup
  token or passphrase, per-session CSRF token, see `docs/SECURITY.md`) for anyone exposing the
  server. It must still not be exposed to the internet without TLS and a proxy
  (see `docs/DEPLOYMENT.md`).
- Provider secrets enter through environment variables (`.env` is git-ignored). The exceptions are
  deliberate and narrow: owner/wallet passphrases and wallet import/export in authenticated,
  rate-limited flows, never logged or stored in plaintext.

See `docs/SECURITY.md` for the threat model, `docs/LIVE-EXECUTION.md` for the custody and execution
path, `docs/DEPLOYMENT.md` for build and environment.
