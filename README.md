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
> the open, together with its community, and paper mode is the way in. If you
> ever trade live, use only money you can afford to lose completely.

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
- Guards cross-check holders and contract risk on chain, plus optional
  RugCheck, Solana Tracker and an X-narrative note via Monid (recorded, never
  a gate by itself).
- Prices come from **Jupiter** first, discovery from DexScreener, candles from
  GeckoTerminal. Every decision records which source priced it, and when.
- The **Brain page** shows the engine thinking live: the candidate funnel,
  recent decisions with their rejection reasons, and what it is watching now.
  Empty hands are normal here. Patience is part of the strategy.
- Exits are managed (take profit, stop loss, trailing, liquidity, momentum,
  time), pauses never trap capital, and the ledger is one SQLite file on your
  disk that you can inspect, back up and restore.

The dashboard is **Azure Daydream**, day and night, with the Hunter Core at
its heart. Home, Brain, Positions, Journal, Wallet, Settings — plain words,
no terminal cosplay.

## Quick start

You need **Node.js 20 or newer (22 LTS recommended)** and git. Linux and
WSL2 are the tested home; macOS should work the same way (the scripts are
plain bash); on Windows, please use WSL2 with Ubuntu rather than native
Windows — that is the honest, supported path.

```bash
git clone <this-repo-url> dex-ai
cd dex-ai
./setup.sh     # installs root + server + dashboard, creates .env, builds
./start.sh     # one process, dashboard + API
```

Then open **http://127.0.0.1:3001**.

First run: the setup screen asks for a one-time setup token. It is written to
`data/owner-setup-token` on your machine (readable only by you). Paste it
once, choose your owner passphrase (12+ characters), and the token burns
itself. You start in **paper mode with play money**. Fill in the session
ticket — starting capital, which hunters join, your own brakes — and press
start when you are ready. Nothing here is in a hurry.

Calendar days and the evening recap use your machine's timezone, or `DEX_AI_TIME_ZONE` if you
set an IANA name in `.env`. The server binds `127.0.0.1` by default. Keep it that way unless you fully
understand what exposing a trading console means; if it must be reachable,
put TLS and access control (or a VPN) in front of it first. See
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Optional keys — all of them optional

Paper mode runs with **no paid keys and no keys at all**. Each of these is
your own, on your machine, and each degrades gracefully (and says so in the
record) when absent. Everything is commented in [`.env.example`](.env.example).

| Variable | What it adds | Without it |
| --- | --- | --- |
| `SOLANA_RPC_URL` | Your own RPC (free tiers exist). Holder concentration needs `getTokenLargestAccounts`. | Public endpoint; it rate-limits holder data, so scores cap and buys are blocked by design. This is the first key worth getting. |
| `JUPITER_API_KEY` | Your own free Jupiter key: 60 requests/min instead of 30. | Keyless, slower, still works. |
| `HELIUS_API_KEY` | Wallet intelligence / smart-money evidence, RPC fallback. | That component is absent and coverage says so. |
| `SOLANA_TRACKER_API_KEY` | A second risk opinion on candidates that already pass. | Guard gracefully off. |
| `MONID_API_KEY` | X-narrative note, recorded only, daily budget. | Layer gracefully off. |
| `TELEGRAM_BOT_TOKEN` + `TELEGRAM_ALLOWED_USER_IDS` | Your own bot: notifications and commands, allow-listed to your numeric id. | No bot; the dashboard is complete without it. |

Never share a key, and never commit your `.env`. Nobody from this project
will ever ask for one.

## Wallet, live SOL, and the gates

Paper is dollars and play money. Live, if you ever go there, is **SOL**:
buys are SOL → token, sells token → SOL via Jupiter, with dollars shown
beside the real SOL so you always know what is real.

- Create a wallet in the app, or import one (base58 secret key or JSON byte
  array; recovery phrases are refused on purpose). The seed is encrypted
  immediately (scrypt + AES-256-GCM), never logged, never returned.
- **Use a dedicated trading wallet.** Never your main wallet, never a wallet
  holding money you need. Anyone asking for your private key or seed phrase
  is robbing you, including anyone claiming to be us.
- Live is locked behind strict gates, all of them, in order: a passing
  security run, **14 days of paper record**, **at least 10 paper fills**, a
  verified wallet, and a typed authorization phrase. There is no shortcut
  button, and that is deliberate. A gas reserve is protected on buys and can
  never trap an exit.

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
  track record being sold to you here, because there isn't one to sell.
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
