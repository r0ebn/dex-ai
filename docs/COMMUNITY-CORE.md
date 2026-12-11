# Community core — Jupiter prices, wallet import, SOL live, developer fee

Design decisions for the community release. This is the contract the code implements; where a fact is not yet
proven on chain, it says so instead of guessing.

## 1. Prices: Jupiter first, Birdeye removed

DexScreener discovers candidates and describes behaviour (new pairs, buy/sell counts, liquidity,
boosts, age). GeckoTerminal serves candles. The price a decision is priced on, a position is
marked with, and a live ticket is converted at comes from Jupiter Price API v3, batched (up to 50
mints per call, 15 s cache, request coalescing) through one process-wide gate shared by market
data, quotes and swap building. Keyless is capped at 30 requests/minute (0.5/s); your own free
key allows 60/minute (1/s per organisation). No key is embedded or shared: every install brings
its own free key or runs keyless. If Jupiter cannot answer for a mint, the fresh DexScreener
price from the same cycle is used and recorded as `dexscreener`; a price nobody supplies stays
absent, never invented or carried over. Decision records carry `priceSource`, `priceAt` and the
pre-overlay DexScreener price, so conflict checks still compare two real sources.

### Exactly what Birdeye contributed, and the score impact

Birdeye was last-resort discovery/overview (Jupiter was already first), a holder cross-check,
24 h top-trader wallet candidates, last-resort candles, and provider-cost reporting. Replacements:
discovery/overview are Jupiter then GeckoTerminal; the holder cross-check reads Jupiter's audit
(`topHoldersPercent`, holder count) against the RPC top-10 and stays advisory — RPC remains the
risk fact; candles are GeckoTerminal with labelled stored-candle fallback; traders are honestly
`null` because Jupiter publishes no per-token trader wallet list. The volume flags that needed
Birdeye's `trades24hChangePercent` no longer fire from overviews (they already did not fire on
Jupiter overviews).

Score weights, the 72 threshold, TP/SL/trailing and gates are unchanged. Birdeye was never a
direct score component: pair data is DexScreener, holders/security are RPC (0.15, unchanged),
smart money is Helius transfer history (0.10). Birdeye's only indirect path was extra top-trader
wallet candidates. If smart money becomes unavailable solely because those candidates are gone,
coverage drops by exactly 0.10 for that candidate: an otherwise complete candidate goes
1.00 → 0.90 and still passes the 0.85 BUY gate; one already missing another component can cross
below 0.85, be capped at 72 and BUY-blocked. That is the whole documented impact, pinned by
tests. For an install that never had a Birdeye key, the removal itself changes nothing; the Jupiter price overlay can intentionally change a decision/mark
price versus DexScreener.

### Zero keys, three hunters (11 Dec 2026)

A new-user simulation measured the hole exactly: without an own `SOLANA_RPC_URL` the public
endpoint refuses `getTokenLargestAccounts`, so holder distribution (0.15) was empty for 12/12
candidates and smart money (0.10, Helius) with it — coverage stopped at 0.75 against the 0.85
BUY gate, and New Token and Momentum could mathematically never buy. Only P6 (no score) hunted.

The fix is data, not thresholds. The keyless RugCheck report the guards already fetch (~1 rps,
6 h per-mint DB cache) carries `topHolders` with owner, percentage and program labels, plus
`totalHolders`. `assessRugReport` excludes AMM/LOCKER accounts, de-duplicates by controlling
owner (one wallet, several token accounts = one owner), skips rows without a real percentage,
and reports top-10/top-1 non-program concentration. In the scanner, after the on-chain
mint/freeze read, a candidate whose RPC holder sample is missing spends one early RugCheck call
only when the answer can change its fate: authorities verified and dead, liquidity at or above
the decision floor, and present data + 0.15 able to reach 0.85. Best candidate first, shared
queue and cache with the final lane guard (never fetched twice), 40 s wall-clock budget for the
phase so a slow RugCheck cannot stall a 5-minute scan. A dirty report still measures holders and
the lane guard still refuses the token; RugCheck down means holder data missing and no BUY.

Weights, the 0.85 gate and the 68/72 lanes are untouched. Smart money stays honestly missing
without Helius — a keyless candidate reaches 0.90, not a re-labelled copy of the buy/sell
component (that pressure is already 0.15 of the score; counting it twice under a smarter name
would be the quiet threshold cut this project refuses). Provenance travels everywhere the number
does: `holderSource` (`rpc` | `rugcheck`), `holderAsOf`, `top10HolderPct`, `totalHolders` in the
score detail, the decision market record and `signals_json`; `ScanResult.holders` counts sources
and the phase cost per cycle. Trade-offs, stated plainly: the report may be up to 6 hours old
against a minutes-fresh RPC sample; exchange wallets RugCheck does not label as programs stay
counted, so the figure is conservative; authorities are still read on chain only, so a fully
unreachable RPC still means no BUY. An own RPC always wins when it answers. The RPC onboarding
card and ticket warning were removed the same day: there is no key left to nag about.

## 2. Wallet import

One endpoint, `POST /api/wallet/import`, behind the owner session, owner re-authentication,
lockout, 5 attempts/15 min, `no-store`, and a required wallet passphrase (env or typed, min 12,
never stored). Accepted: base58 64-byte secret key, JSON byte array of 64, and bare 32-byte seeds
in either form. A 64-byte key must have a public half exactly matching its seed. Recovery phrases
are refused (derivation paths differ). The seed is encrypted immediately (scrypt + AES-256-GCM
keystore), buffers are zeroed, and key material is never logged, stored plain, audited or
returned. Machine-created wallets remain. One active wallet: importing over an existing wallet
requires typing its exact address; the old keystore is retired (not deleted), the signer locks
and live authorization is revoked. Use a dedicated trading wallet, never a main wallet.

## 3. Live money is SOL, display is dollars

Paper is untouched: dollars, sessions, ledger and history exactly as before. Live buys are
SOL → token and sells token → SOL (ExactIn, `wrapAndUnwrapSol`). A dollar ticket is converted
down to lamports at Jupiter's SOL price; a reading older than 120 s is labelled stale in the UI
and refused for sizing. Buys must leave the owner's `min_sol_reserve` gas reserve (0.05 SOL when the setting is zero/unset, as on older installs) after spend + base fee + priority fee + one token-account rent; sells only need actual
gas, so the reserve can never trap an exit. The Wallet page shows real SOL beside live USD value,
chain-based equity, positions and PnL.

Verification reads native lamports for the SOL side and token balances for the token side. Buy:
tokens arrived, at least Jupiter's threshold when stated, total lamport drop no more than spend
+ network fee + two rents (drain alarm; no floor, because a pre-existing wSOL unwrap legitimately
refunds). Sell: exactly the quoted token amount left, SOL received (delta + network fee, possibly
including wSOL rent refund) positive and at least threshold. Pool fees, slippage and any developer
fee are inside the amounts; only the actual network fee is added in the ledger. Token decimals are
honoured both directions. The signer allows exactly one System Program instruction: a positive
Transfer from the trading wallet to its own derived wSOL ATA. (Superseded since this was
written: the eligibility gates — security run, 14 paper days, authorization phrase — were
removed from the user's path. Live now starts from the dashboard switch, a SOL ticket, one
real-money confirmation and the wallet password; the custody and signer mechanics here stand.
See `docs/LIVE-TEST.md`.)

Not yet empirically proven: the exact transaction shape Jupiter returns for
`wrapAndUnwrapSol:true`. If it differs from ATA-create + own-wSOL transfer + sync/close, the signer
refuses safely. Rehearsal exercises the SOL-shaped verification, but no broadcast happened in this
build and live was not activated.

## 4. Developer fee 0.5%, fail-safe

50 bps on live ExactIn SOL swaps only, in SOL, to
`8qfZqWyff37vANoRK3D3oR3ctB2gq8Dz6MfSPmx98EUH`; derived wSOL ATA
`DcX73iofaV25NxvqaKwAwVpPC7bDUuNwzycexhzih1Ar`. About 1.0% round trip on top of pool fees and
slippage. Paper and rehearsal never carry fee parameters. Metis/Router `platformFeeBps` +
`feeAccount`, no referral. Both parameters or neither: the fee activates only after RPC verifies
the ATA exists, is SPL Token, mint wSOL, owner the developer wallet. Missing/unverified/RPC error
means inactive in log, UI and order record, and the user's swap proceeds without it. A clear fee
error at swap-build triggers one fresh no-fee quote and rebuild; other errors are not swallowed.
`DEV_FEE_BPS=0` genuinely disables it; invalid or above the 100 bps ceiling turns it off, never
silently clamped. Jupiter `outAmount` is already net of fee and is never reduced twice; the
reported `platformFee.amount` is recorded as reported.

### Test gate before real fee collection (human hands required)

Jupiter V1 docs do not specify fee rounding or the denomination/consistency of
`platformFee.amount`, `outAmount` and `otherAmountThreshold` when the fee side is known only at
`/swap`. Do not collect real fees until the developer has: (1) initialised the wSOL ATA above from
the developer wallet (developer pays rent once; user transactions never create it; closing it to
unwrap deletes it and deactivates fees until recreated); (2) run small SOL → liquid token and
token → SOL tests with the same ATA, reconciling developer wSOL increase with the reported fee or
recording rounding; (3) compared fee vs no-fee `outAmount`/`otherAmountThreshold` both directions
with no double deduction; (4) tested one Token-2022 memecoin and one multi-hop/shared-accounts
route; (5) checked empty address, missing ATA, non-SOL pair and `DEV_FEE_BPS=0`; (6) checked a
small swap near the bot floor for rounding to zero or absurd jumps; and (7) confirmed the real
Jupiter wrap transaction passes the narrow signer exception. Until then an uninitialised ATA keeps
the fee inactive in practice, by design.

## UI

Wallet is its own page (Home, Brain, Positions, Journal, Wallet, Settings): create/import,
lock/unlock/verify, address, SOL + USD, gas reserve, live positions/equity, gates as they are,
developer fee with address and active/inactive reason, and an honest risk warning.
