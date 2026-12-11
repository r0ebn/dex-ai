# Paper trading engine

The paper engine turns approved BUY decisions into simulated positions and keeps the books honest. Every
number the dashboard shows comes from SQLite; nothing is computed in the browser.

## Flow of one cycle

```
scheduler tick
  └─ scanner.runScan
       ├─ discovery → scoring → risk → decision
       ├─ BUY decisions → execution/executePaperBuy
       │     ├─ capital/limits.evaluateCapital   (the only place a size is decided)
       │     ├─ execution/jupiter.quote          (real route + price impact, read-only)
       │     └─ one SQLite transaction: orders + positions + portfolio + trades
       └─ positions/lifecycle.managePositions
             ├─ marks every open position from the newest snapshot
             ├─ take profit · stop loss · trailing stop · liquidity · momentum · time
             └─ exit → executePaperSell (same transaction pattern)
  └─ portfolio/accounting.snapshotEquity + rollupDaily
```

Exits run even when `system_paused` is true: pausing stops new buying, it never traps capital.

## Capital limits

`server/src/capital/limits.ts` is a pure function over settings, ledger, open positions and today's
realized P&L. Fixed check order (first failure is the reported reason):

1. `DUPLICATE_POSITION` — one open position per mint
2. `POSITION_SLOTS` — `max_open_positions`
3. `DAILY_LOSS_LIMIT` — `daily_loss_limit_usd`
4. `DRAWDOWN_LIMIT` — `max_drawdown_pct` from the equity high-water mark
5. `RESERVE_PROTECTED` — cash above `reserve_capital_usd`
6. `EXPOSURE_LIMIT` — `max_portfolio_exposure_pct` of equity
7. `POSITION_CAP` — min(`max_position_usd`, `max_position_pct` of equity)
8. liquidity cap — 0.5% of pool liquidity
9. `BELOW_MIN_TRADE` — $5 floor

Size = min(request, per-position cap, cash above reserve, exposure headroom, liquidity cap), floored to
cents. Any hard gate returns size 0, so an order can never exceed a limit by rounding.

## Executor

`server/src/execution/paper.ts`.

- **Idempotency.** Key `paper:buy:<mint>:<decisionId>` (sells `paper:sell:<positionId>:<reason>`), unique
  in `orders`. A retried scan, API retry or post-restart replay returns the original fill, never a second one.
- **Price model.** The decision/mark reference is Jupiter first, with the fresh DexScreener price
  from the same cycle as the labelled fallback (see `docs/COMMUNITY-CORE.md`); the fill price is
  that reference
  multiplied by the slippage model in `server/src/execution/slippage.ts` (deterministic: same inputs,
  same fill). A quote with impact above `max_price_impact_pct` is refused. With no route, the fill
  falls back to the reference price and the order's `raw_json` records `quoteError` — the UI never
  claims a quote it did not get.
- **Slippage model.** `impact% = 100 × sizeUsd / (liquidity.usd × 0.5)` — the constant-product curve
  for a quote-in swap, where the quote reserve is half of DexScreener's two-sided liquidity. Applied
  slippage is `round(impactBps) + halfSpreadBps` (10 bps taker half-spread), in the adverse direction
  only: buys fill above mid, sells below. When a Jupiter quote exists it can only raise the impact,
  never lower it. A **buy** whose required slippage exceeds `max_slippage_bps` is blocked
  (`SLIPPAGE_LIMIT`) instead of filled at mid or at the cap; a **sell** clamps at the cap so a decided
  exit always completes, and `capped: true` is recorded. Unknown pool depth blocks a buy
  (`LIQUIDITY_UNKNOWN`) and charges a sell `unknownLiquidityBps` (250). The full breakdown and its
  assumptions are stored on the order's `raw_json.slippage`. Fees are separate: `swap_fee_bps` and
  `priority_fee_usd` are charged in USD, not in the price.
- **Costs.** Protocol fee `swap_fee_bps` + `priority_fee_usd`, applied on both sides; a buy's cost basis
  includes its fee, so every P&L figure is net of costs.
- **Accounting invariant** (enforced by tests): `cash + Σ open cost basis == starting capital + Σ realized P&L`,
  and therefore `equity == starting + realized + unrealized`.

## Exits

`server/src/positions/lifecycle.ts`, evaluated in this order:

| Rule | Trigger |
|---|---|
| Stop loss | mark ≤ entry × (1 − `stop_loss_pct`) |
| Trailing stop | armed once price ≥ entry × (1 + `trailing_stop_pct`); exits at mark ≤ high-water × (1 − trail) |
| Take profit | mark ≥ entry × (1 + `take_profit_pct`) |
| Liquidity exit | pool liquidity below `1 − liquidity_drop_exit_pct` of entry liquidity |
| Momentum reversal | 1h change ≤ `momentum_reversal_pct`, after the first 10 minutes |
| Time exit | age ≥ `max_position_age_minutes` |

`stop_price` is stored on the position (max of hard stop and trail) so the UI and the auditor see the
level that will exit it.

## API

| Route | Returns |
|---|---|
| `GET /api/portfolio` | equity state, ledger, limits in use, trading settings, disclaimer |
| `GET /api/positions?state=open\|closed\|all` | positions with unrealized P&L, stop/target, age |
| `POST /api/positions/:id/close` | manual close; 409 when already closed; idempotent per position |
| `GET /api/trades?limit&side&mint` | fills with slippage, impact, fees, net P&L |
| `GET /api/performance` | summary stats, daily rollups, equity curve |


## Multi-strategy sessions

A session trades only the strategies selected when it started (migration `011_session_strategies`).
The selection and the version of each strategy are written once into `paper_sessions.strategy_config_json`
and are never updated; a session created before this existed keeps `NULL` and is shown as "legacy".

### Compatibility audit

| Strategy | Paper execution | Why |
|---|---|---|
| Momentum Trading v1 | yes | `ai-brain/decision.ts:selectStrategy` produces BUYs with `strategyKey = 'momentum'`; they pass the shared gates and fill through `execution/paper.ts`. |
| New Token Discovery v1 | yes | Same selector, `strategyKey = 'new_token'`. Thinner liquidity; all coverage, liquidity and risk gates still apply. |
| Smart Money Following v1 | no | No runtime producer: the selector never returns `smart_money` and its registry row is disabled until tracked wallets exist. The provider only annotates score components. Needs a signal path before it can be selected. |

The registry (`strategies` table) is shared with Backtesting, but a backtest parameter set is not a
paper strategy: selectability requires a live signal path, gate compatibility and the shared executor.

### Allocation policy (deterministic)

1. **One book.** All selected strategies share the single paper ledger, position-slot pool and risk
   limits. There is no per-strategy cash account and no independent trading loop.
2. **Equal-share budgets.** With *n* selected strategies, `deployable = total_capital − reserve` is
   split into *n* equal budgets (floored to cents). A strategy's open cost basis plus its next order
   may not exceed its budget: the order is clamped to the remainder and refused with `STRATEGY_BUDGET`
   when the remainder is below `MIN_TRADE_USD`. Unused budget is not lent to other strategies — the
   budget is a cap, never a promise of capital.
3. **No duplicate exposure.** Any open paper position on a mint blocks every strategy from opening the
   same mint (`DUPLICATE_POSITION`), checked again inside the fill transaction so concurrent calls
   cannot both fill. The block is scoped to open positions only: once a position is fully closed
   (take profit, trailing stop, stop loss, time or manual exit), the mint is eligible again on a
   fresh decision, with a new position, order and trade rows under the active session's ledger.
   There is no per-token cooldown or history-based ban; post-exit protection is the portfolio-level
   capital limits (daily loss, drawdown) and the circuit breakers, which apply to re-entries exactly
   as to first entries. Replaying an old decision never re-opens anything: its idempotency key
   resolves to the original order.
4. **Deterministic order.** Candidates are evaluated by desired size desc, then mint asc.
5. **Immutable configuration.** Starting while a session runs is refused (`already_running`, 409).
   Changing strategies requires stopping and starting a new session; history keeps its snapshot.

Attribution is carried end to end: `ai_decisions.strategy_key` (signal), `orders.strategy_key`
(order, including blocked attempts), `positions.strategy_key` and `trades.strategy_key`. Per-strategy
realized P&L is the sum of that session's sell fills; unrealized is mark minus cost of its open
positions. Order idempotency keys include the session and strategy, so the same token bought again in
a new session is a new order rather than a replayed one.

### API

| Route | Purpose |
|---|---|
| `GET /api/paper/strategies` | strategy cards with compatibility, defaults, allocation preview, risk config |
| `GET /api/paper/state` | run state plus `strategies.config`, `allocation`, `attribution`, recent `sessions` |
| `POST /api/paper/start` | `{ startingEquityUsd?, strategyKeys? }`; 400 `no_strategies_selected` / `strategy_not_paper_compatible`, 409 `already_running` |
| `GET /api/paper/sessions` | session history with each session's immutable strategy snapshot |
| `POST /api/paper/stop` | stop the running session |

## Tests

`npm test` runs the full server suite, including capital gates and boundaries, duplicate
buys/sells, restart recovery on a real file database, the ledger invariant under random fills,
every exit rule, position management, the API, and scoring/risk checks.
