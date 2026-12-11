# Live execution and key custody

> **11 Dec 2026 — the simple product supersedes parts of this document.** The four eligibility
> gates (14 paper days, security run, wallet verification ceremony, typed authorization phrase)
> and the default owner sign-in were removed from the user's path. Live trading is a dashboard
> switch plus a session ticket in SOL, one clear real-money confirmation, and the wallet password
> typed at start. What remains, quietly: encrypted keystore (scrypt + AES-256-GCM), the narrow
> Jupiter-only signer, gas reserve, idempotency with uncertain orders blocking retries until
> reconciliation, cross-site write rejection, loopback by default with a loud warning when exposed,
> and optional full owner auth via `OWNER_AUTH_ENABLED=true`. First real money: `docs/LIVE-TEST.md`.
> Sections below describing gates/sign-in are history unless they describe those remaining mechanics.

The live path is deliberately narrow: one dedicated wallet, Jupiter SOL swaps only, and four
gates before any real money moves. `docs/COMMUNITY-CORE.md` is the detailed community-release
contract for wallet import, SOL sizing, verification and the developer fee.

## Custody

| Question | Answer |
| --- | --- |
| Where is the private key? | Only as an AES-256-GCM ciphertext in `wallets.encrypted_seed` (SQLite). |
| How is it encrypted? | scrypt (N=16384, r=8, p=1) derives the key from the wallet passphrase; a per-wallet random salt and IV. |
| Where does the passphrase live? | Optionally in `WALLET_PASSPHRASE`, or typed on the Wallet page for create/import/unlock. A typed passphrase is used for that operation and is not stored or logged. Key material is returned only by the deliberate, heavily gated export flow described in `docs/SECURITY.md`. |
| Who can sign? | `server/src/wallet/signer.ts` only. It is imported by the executor and the wallet API, never by `ai-brain`. |
| What does the API expose? | Normally the address, creation time, verification time and custody facts — not the keystore, seed or passphrase. The sole exception is the deliberate export reveal, behind fresh re-authentication, typed-address confirmation and a 60-second single-use ticket. |
| What stops a second process? | Nothing: one server process is the trust boundary, as in any self-custody bot. Run one instance. |

The seed is decrypted into a `Buffer` on unlock, used for signing, and zeroed on `lock()`. Node cannot
promise the copy is gone from memory, which is why the process is treated as the trust boundary.

## What the signer will sign

A transaction is refused unless all of these hold:

- exactly one signature slot, still zero (Jupiter's unsigned template), and our wallet is the fee payer;
- the caller presents a one-shot arming token issued by the executor for that order;
- every instruction targets an allow-listed program: Jupiter v6, ComputeBudget, Associated Token
  Account, SPL Token, Token-2022, Memo, or the one narrow System Program case below;
- at least one instruction calls Jupiter (no signing of unrelated transactions);
- no stake/vote/loader instruction, and exactly one narrow System Program exception: a positive
  transfer from the trading wallet to its own derived wSOL associated token account, as required
  to wrap SOL for the Jupiter swap. No transfer to anyone else can be signed;
- address-table lookups resolve through RPC, so no instruction can hide behind an unresolved key;
- the resulting signature verifies against the stored address before it is returned.

## Execution flow

```
quote (Jupiter /swap/v1/quote, ExactIn, raw kept; buys SOL → token, sells token → SOL)
  → build swap (POST /swap/v1/swap, wrapAndUnwrapSol=true; verified developer-fee parameters
    are both present or both absent)
  → sign (isolated signer, guards above)
  → send (sendTransaction, base64)
  → confirm (getSignatureStatuses, confirmed/finalized, error captured)
  → verify (getTransaction: err null, native lamports for the SOL side, token balance for the
    token side, thresholds and a drain alarm)
  → reconcile (order → trade → position → live portfolio cash/fees, all in one SQLite transaction)
```

Order statuses: `pending → quoted → signed → sent → confirmed | failed | unconfirmed`. A confirmed but
unreadable transaction is recorded as `unconfirmed` with `onchain_verified = 0` — never as a fill.
Duplicate execution is blocked by the unique `orders.idempotency_key`; a second attempt returns
`duplicate` and broadcasts nothing.

## Rehearsal

`POST /api/execution/rehearse {tokenMint, amountUsd}` runs the same code against a simulated transport:
the real quote is fetched, the swap transaction is built and signed by the real signer, then a
deterministic stand-in confirms it and reports the quote's token deltas. Records are written with
`mode = 'rehearsal'`, `rehearsal = 1`, `onchain_verified = 0`, and the trade has no signature. The signed
transaction is never broadcast. Rehearsal does not need the live gates. It exercises the path before the gates can open, but it is
not proof of a funded on-chain trade.

## The four live gates

| Gate | Met when | Fed by |
| --- | --- | --- |
| security | newest run passed 0 failures, within 30 days | `npm --prefix server run security:check` |
| paper | first paper fill ≥ 14 days ago and ≥ 10 paper fills | paper engine trades |
| wallet | wallet exists and `verified_at` set | challenge signed on the Wallet page |
| owner | authorization phrase stored for this wallet | Settings page |

`GET /api/live/gates` reports each gate with a detail line and the action that clears it. `PATCH
/api/settings {live_trading_enabled: true}` is rejected while any gate is unmet and names the missing
ones. The executor calls `assertLiveAllowed` before every live order, so a lapsed gate stops trading
even if the settings row still says live.

## Runbook to go live

1. Decide whether `WALLET_PASSPHRASE` (≥ 12 characters) lives in the server environment or is
   typed on the Wallet page when needed. Never commit it.
2. Wallet page → create a dedicated trading wallet, or import a dedicated one. Never use a main
   wallet. Note the address.
3. Unlock signer → Verify control (the server signs the challenge and checks it against the address).
4. Fund the address only with SOL you can afford to lose, leaving room for the protected gas
   reserve. The Wallet page shows real SOL beside its live dollar value.
5. Run a rehearsal for the token you intend to trade and read the result (status, programs, amounts).
6. Let paper trading run 14 days with at least 10 fills.
7. `npm --prefix server run security:check`; live stays locked if any security test fails.
8. Settings → type `I AUTHORIZE LIVE TRADING` → Enable live trading.

## Honest limits

- Do not treat tests or rehearsal as proof of a funded trade. The exact Jupiter
  `wrapAndUnwrapSol:true` transaction shape and developer-fee rounding still need the small,
  human-run empirical checks listed in `docs/COMMUNITY-CORE.md`; if the shape differs from the
  narrow signer allowance, signing refuses safely.
- Only Jupiter SOL swaps are implemented: no general transfers, withdrawals or arbitrary
  transactions. The sole System Program allowance is wrapping the wallet's own SOL into its own
  wSOL account.
- The developer fee is inactive until the developer wSOL fee account is initialised and verified
  on chain. Missing or unverifiable fee state means the user's swap proceeds without fee
  parameters; `DEV_FEE_BPS=0` disables it outright.
- Public RPC rate-limits can delay confirmation, verification or lookup resolution; each of those fails
  closed (refused or `unconfirmed`), never open.
- Priority fee is passed as lamports per the configured `priority_fee_usd`; there is no dynamic fee
  escalation.
