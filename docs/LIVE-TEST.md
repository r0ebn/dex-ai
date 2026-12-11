# The tiny live test — your first real money, deliberately tiny

Live trading is built and covered by offline tests (fake executor, fake chain),
but **no real swap has ever been broadcast by this code**. Your first real money
should move only in a test like this one, with you watching, at a size whose
total loss is a shrug. Do not skip steps; each one exists because something can be wrong in
exactly that place.

## Before (15 minutes, no money)

1. Server running the current code, dashboard opens with no sign-in, the
   PAPER TRADING | LIVE TRADING switch is at the top, paper history intact.
2. `GET /api/live/state` shows `engineWired: true`, no session, no uncertain
   orders. Wallet page shows the right address and a balance read from chain.
3. Decide the test wallet: a **dedicated** wallet holding only the test money.
   Never the main wallet. Fund it with about **0.15 SOL** (0.05 gas reserve +
   0.05 budget + slack). Confirm the balance on Solscan and on the Wallet page
   — they must agree.
4. Note the developer-fee state on the Wallet page. If the wSOL fee account is
   still uninitialised, the fee is inactive and swaps proceed without it; that
   is expected, and the order record will say so.

## The test itself

5. Flip to **LIVE TRADING**. One hunter only (Momentum is the calmest), budget
   **0.05 SOL**, size per position **0.02 SOL**, max positions **1**, brakes
   20/10/10. Read the confirmation card out loud: real money, the exact SOL and
   dollars, the wallet. Type the wallet password, confirm.
6. Watch the Brain. Nothing may buy outside the normal gates. If nothing passes
   for a long while, that is the system working — do not lower thresholds to
   force a fill. (If a forced fill is truly wanted, stop, and instead run one
   manual rehearsal plus a single executor buy you approve explicitly of 0.01 SOL of a
   liquid token as a separate, explicitly agreed step — not by weakening gates.)
7. On the first fill, verify within minutes:
   - Solscan: the signature exists, SOL out = ticket + network fee (+ rent at
     most), tokens in = the position quantity, no unexpected transfers.
   - Dashboard: position SOL/dollars/brakes match Solscan; Journal shows the
     fill with its signature; paper book unchanged.
   - The order row: `confirmed`, `onchain_verified=1`, dev-fee reason honest.
8. Let the exit happen on its own brakes if patience allows; otherwise stop the
   session and sell manually from the wallet app, then record that the exit path
   is still unproven. A proven buy + unproven exit must be said exactly that way.
9. Test the brakes of the *system*, still tiny: emergency stop during a session
   (freezes, locks wallet, does not force-sell), restart the backend mid-session
   (session halted, never resumes), start again (reconciliation report clean).

## Abort conditions — stop immediately, keep the evidence

- Any amount on Solscan that does not match the ticket to the lamport (beyond
  fee/rent), any second unexpected transaction, any order stuck `unconfirmed`
  that reconciliation cannot settle, any paper row changed by live activity.
- Emergency stop first, then read `live_session_events`, `orders`, and the
  chain. Nothing gets retried by hand until the cause is written down.

## After

- Write the result down for yourself (and, if you like, for the community): signatures, amounts, what is proven
  (buy / exit / reconciliation / emergency stop) and what is still not.
- Only then consider a normal-sized budget, and note that the developer fee stays inactive
  until the developer's wSOL fee account is initialised; when it does go active,
  its first live swap deserves the same Solscan check: fee inside the quote,
  never on top.
