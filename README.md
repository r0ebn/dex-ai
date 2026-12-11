# DEX AI

**A self-hosted Solana memecoin hunting engine. Your machine, your keys, your wallet — paper first.**

*[Baca dalam Bahasa Indonesia](README.id.md)*

DEX AI watches Solana memecoins around the clock, runs every candidate through
strict, explainable filters, and mostly says **no**. It is built for patient
people who want to study how an automated hunter actually behaves — every
decision, every rejection and every reason is written down where you can read
it — before a single real coin is at stake.

![The Hunter Core, resting and hunting, in day and night mode](docs/assets/hunter-core.png)

> **Honest first, before anything else.** Memecoins can go to zero in minutes,
> and most of them do. This is not financial advice, it is not a money printer,
> and **nobody is claiming it is profitable** — this engine is being tested in
> the open, together with its community, and paper mode is the way in.
> **Live trading is built and covered by offline tests, but it has not yet
> been proven with real money** — no real swap has been broadcast by this
> code. Until the tiny live test in [docs/LIVE-TEST.md](docs/LIVE-TEST.md)
> has been run and checked on chain, treat live as unproven, and only ever
> use money you can afford to lose completely.

## The developer fee, in the open

No fine print, so here it is near the top:

- **Live swaps carry a 0.5% developer fee per side** (50 bps, about **1.0%
  round trip**), in SOL, on top of pool fees and slippage. It goes to the
  public wallet `8qfZqWyff37vANoRK3D3oR3ctB2gq8Dz6MfSPmx98EUH`.
- **Paper mode is never charged anything.** Ever.
- You can switch it off completely with `DEV_FEE_BPS=0` in your `.env`. That
  is a real off switch, not a decoration — the code is right here to check.
- The fee is fail-safe: it only activates after the developer's wSOL fee
  account (`DcX73iofaV25NxvqaKwAwVpPC7bDUuNwzycexhzih1Ar`) is verified on
  chain. **At the time of this release that account is not initialised yet,
  so in practice the fee is currently inactive** and swaps proceed without
  it; the Wallet page always shows the live status and reason either way.

Keeping the fee on is how the project stays maintained. Turning it off is
your right as the person running the machine. Both are fine.

## What it does

Three hunters share one wallet and one set of brakes:

- **New Token** — hunter of newborn tokens, watching fresh pairs for real
  behaviour instead of launch noise.
- **Momentum** — follows the current while it runs strong, on established
  pairs that are actually moving.
- **P6 Fast** — catches quick spikes, just for a moment, with tight time limits.

The philosophy is *filter first, trade rarely*:

- Candidates are scored, not vibed. **Elite lane 72+**, **Trial lane 68–71**
  with smaller size; below that, nothing. Missing data lowers coverage and
  can block a buy outright — the engine never invents a number it was not given.
- Behaviour rules read the pattern of a token's life so far, buy pressure and
  volume acceleration, and refuse the shapes that usually mean a trap.
- Guards cross-check holders and contract risk: mint/freeze authorities are
  read on chain, holder concentration comes from your own RPC when you have
  one and from the **keyless RugCheck report** when you do not, plus optional
  Solana Tracker and an X-narrative note via Monid (recorded, never a gate
  by itself). A fresh clone needs **no key and no sign-up anywhere** — all
  three hunters can buy as installed.
- Prices come from **Jupiter** first, discovery from DexScreener, candles from
  GeckoTerminal. Every decision records which source priced it, and when.
- The **Brain page** shows the engine thinking live: the candidate funnel,
  recent decisions with their rejection reasons, and what it is watching now.
  Empty hands are normal here. Patience is part of the strategy.
- Exits are managed (take profit, stop loss, trailing, liquidity, momentum,
  time), pauses never trap capital, and the ledger is one SQLite file on your
  disk that you can inspect, back up and restore.
- A fresh install scans **every 5 minutes** by default (an existing database
  keeps whatever interval its owner chose), and the Brain says plainly how
  many discovered coins had no fresh price to judge, and why.
- When an approved buy still does not become a position, the **exact refusal
  is recorded** — price impact and its limit, cash free, slots open, the
  failed capital check — so "buy, but no position" is never a mystery.
- Starting a session is **one screen**: the ticket's summary and start bar
  stick in view while you fold open only what you want to change, and the
  three brakes (hard loss, trailing, target) read as one bar.
- **Trade History lives on the Positions page**, under the open positions:
  the whole finished book, newest first, with each coin's logo, lane,
  hunter, entry, exit, result and the reason it ended.

The dashboard is **Azure Daydream**, day and night, with the Hunter Core at
its heart. Home, Brain, Positions, Journal, Wallet, Settings — plain words,
no terminal cosplay.

## Quick start

You need **Node.js 20 or newer (22 LTS recommended)** and git. Linux and
WSL2 are the tested home; macOS should work the same way (the scripts are
plain bash); on Windows, please use WSL2 with Ubuntu rather than native
Windows — that is the honest, supported path.

```bash
git clone https://github.com/r0ebn/dex-ai dex-ai
cd dex-ai
./setup.sh     # installs root + server + dashboard, creates .env, builds
./start.sh     # one process, dashboard + API
```

Then open **http://127.0.0.1:3001**.

That is the whole install. **The dashboard opens directly — no sign-in
screen, no account, no setup token.** At the top sits one big switch:

**PAPER TRADING** (pretend money) | **LIVE TRADING** (real money, amber)

Start on paper. Fill in the session ticket — starting capital, which
hunters join, your own brakes — and press start when you are ready. Nothing
runs until you do, paper and live never run at the same time, and nothing
here is in a hurry. Tokens in the Brain, Positions and Journal are clickable
straight through to their DexScreener page, so you can always check the
engine's homework.

Calendar days and the evening recap use your machine's timezone, or
`DEX_AI_TIME_ZONE` if you set an IANA name in `.env`.

**Why no sign-in is safe enough, and when it stops being:** the server binds
`127.0.0.1` by default, so the dashboard is reachable from your machine
alone, and cross-site writes from other web pages are rejected either way.
But anyone who *can* reach the port gets the dashboard — so if you ever bind
anything else, the boot warns you loudly, and you should first turn sign-in
on with `OWNER_AUTH_ENABLED=true` and an `OWNER_PASSPHRASE`, plus TLS and
access control (or a VPN). Preferably, just keep it on loopback. See
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Optional keys — all of them optional

Paper mode runs with **no paid keys and no keys at all**. Each of these is
your own, on your machine, and each degrades gracefully (and says so in the
record) when absent. Everything is commented in [`.env.example`](.env.example).

| Variable | What it adds | Without it |
| --- | --- | --- |
| `SOLANA_RPC_URL` | Your own RPC (free tiers exist): holder samples minutes-fresh via `getTokenLargestAccounts`, and a sturdier endpoint for live sends. | Public endpoint for chain reads, and holder concentration from the keyless RugCheck report (cached per mint for up to 6 hours, labelled in every record). All three hunters buy either way; this is a freshness upgrade, not a requirement. |
| `JUPITER_API_KEY` | Your own free Jupiter key: 60 requests/min instead of 30. | Keyless, slower, still works. |
| `HELIUS_API_KEY` | Wallet intelligence / smart-money evidence, RPC fallback. | That component is absent and coverage says so. |
| `SOLANA_TRACKER_API_KEY` | A second risk opinion on candidates that already pass. | Guard gracefully off. |
| `MONID_API_KEY` | X-narrative note, recorded only, daily budget. | Layer gracefully off. |
| `TELEGRAM_BOT_TOKEN` + `TELEGRAM_ALLOWED_USER_IDS` | Your own bot: notifications and commands, allow-listed to your numeric id. | No bot; the dashboard is complete without it. |

That was not always true, and the honest version is worth one paragraph.
The public RPC refuses the holder method, holder distribution is 15% of the
score and smart money another 10%, so a keyless install used to stop at 75%
coverage against the 85% BUY gate — two hunters tied, quietly. Since
11 Dec 2026 the RugCheck report the guards already fetch for free carries
the same measurement (non-program top holders, de-duplicated by owner), so
a keyless candidate reaches 90% coverage with smart money still honestly
missing. No gate, weight or threshold moved; the data simply arrives now.
The trade-off is freshness: a report cached for up to 6 hours against an
own-RPC sample minutes old, and every score and signal says which source
measured it. If RugCheck is down, holder data is missing and nothing buys
on a guess — exactly as before.

Never share a key, and never commit your `.env`. Nobody from this project
will ever ask for one.

## Wallet and live SOL — simple, and honestly unproven

Paper is dollars and play money. Live, if you ever go there, is **SOL**:
buys are SOL → token, sells token → SOL via Jupiter, with dollars shown
beside the real SOL so you always know what is real.

- The Wallet page offers exactly two choices: **create a fresh wallet** on
  this machine, or **import a private key** by pasting it (base58 secret key
  or JSON byte array; recovery phrases are refused on purpose). Either way
  you choose a **wallet password** at that moment; the key is encrypted with
  it immediately (scrypt + AES-256-GCM), never logged, never returned, and
  the password itself is never stored. Forget it and that wallet is gone —
  there is no reset, by design.
- **Use a dedicated trading wallet.** Never your main wallet, never a wallet
  holding money you need. Anyone asking for your private key or seed phrase
  is robbing you, including anyone claiming to be us.
- There is **no waiting period and no ceremony** between you and live: flip
  the switch to LIVE TRADING, tick your hunters on the same ticket paper
  uses, set a budget in SOL (dollars shown beside it) and your brakes, read
  one clear real-money confirmation, **type the wallet password**, confirm.
  That simplicity is deliberate — and it puts the discipline where it
  belongs, with you. **Paper first anyway.** We recommend weeks of it; the
  software will not force you, so be stricter than the software.
- Quietly underneath, the safety mechanics stay: a gas reserve buys can
  never spend (and exits can never be trapped by), an isolated signer that
  will only sign a Jupiter swap paid by your trading wallet, autonomous
  exits on your brakes, idempotent orders (an uncertain order blocks retries
  until reconciliation settles it against the chain), a session that halts
  on restart instead of resuming behind your back, and a **live Journal kept
  completely separate** from the paper book.
- **Unproven, said plainly:** all of that is covered by offline tests with a
  fake executor and a fake chain. No real swap has ever been broadcast by
  this code, so live is *not* proven with real money and nobody should
  claim otherwise — including us.

### Your first live money: the tiny test

[docs/LIVE-TEST.md](docs/LIVE-TEST.md) is the full checklist; the short
version: a **dedicated wallet holding only test money** (about 0.15 SOL),
one hunter, a 0.05 SOL budget, 0.02 SOL per position, one position at a
time. Watch the Brain; if nothing passes the filters, that is the system
working — never lower thresholds to force a fill. Check the first fill on
Solscan within minutes, lamport by lamport, let the exit happen on its own
brakes if you can, and test emergency stop and a mid-session restart while
the money is still tiny. Any amount that does not match the ticket: stop
immediately and keep the evidence. Only after that, consider a normal size.

Details, including what is *not* yet proven on chain, are written plainly in
[docs/COMMUNITY-CORE.md](docs/COMMUNITY-CORE.md) and
[docs/LIVE-EXECUTION.md](docs/LIVE-EXECUTION.md).

## Risks, without sugar

- Memecoins are adversarial: rugs, honeypots, wash trading, snipers, and
  liquidity that vanishes. Filters reduce exposure; they do not remove it.
- Automated trading can lose money faster than manual trading, especially
  with real funds, thin pools and network congestion.
- Paper fills are a model (real quotes, adverse slippage), not a promise.
  Live results will differ, usually for the worse.
- This software is young and being tested with its community. There is no
  track record being sold to you here, because there isn't one to sell —
  and live trading specifically has never broadcast a real swap yet. The
  first real money through it should be the tiny test, watched, or none.
- You are responsible for your keys, your machine, your taxes and your
  local rules. This is software, not financial advice.

## Development

```bash
npm test            # full server suite
npm run test:client # dashboard tests
npm run typecheck
npm run build
npm run dev         # API on 3001, dashboard dev server on 3000
```

More reading: [architecture](docs/ARCHITECTURE.md),
[paper engine](docs/PAPER-ENGINE.md), [chart intelligence](docs/CHART-INTELLIGENCE.md),
[security model](docs/SECURITY.md), [deployment](docs/DEPLOYMENT.md).

## Contributing

Welcome, genuinely. The most valuable contributions right now are honest
paper reports ("this filter let X through, here is the decision record"),
reproducible bugs, provider-resilience fixes, and tests. Please keep the
house rules: no invented numbers, missing data stays missing, exits never
get trapped, secrets never get logged, and a change that loosens a safety
gate needs a very good reason and a test. Security holes go privately first
— see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © r0ebn. Run it, fork it, learn from it. If it ever helps
you, keeping the developer fee on — or simply sharing what your hunters
taught you — keeps the project alive.
