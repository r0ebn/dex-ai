# Deployment

## Build

```bash
./setup.sh                       # installs root, server and client, then builds
npm run build                    # client: tsc -b && vite build -> client/dist
                                 # server: tsc -p tsconfig.json -> server/dist (+ migrations)
```

The build is a hard gate: the client build fails on a TypeScript error and the server build copies
`src/migrations/*.sql` into `dist/migrations/` so the compiled server can migrate a fresh database.

## Run

```bash
NODE_ENV=production PORT=3001 DATABASE_PATH=/var/lib/trader/trader.db npm start
```

`npm start` and `./start.sh` run `node server/dist/index.js`. The server resolves `client/dist`
relative to its own module, so starting from the repository root or from `server/` finds the same
built dashboard. One process serves both the API and the built dashboard:

- `/api/*` — JSON API
- everything else — `index.html` (SPA fallback)
- `/api/health` — `{"ok":true,"uptimeSeconds":…,"version":…}` for a load balancer or uptime check

`NODE_ENV=production` tightens the Content-Security-Policy to `connect-src 'self'` (the Vite dev
websocket is only allowed outside production).

Behaviour verified on a production build:

- `GET /` and deep links such as `/positions` return 200 `text/html` (SPA fallback).
- Security headers on every response: CSP, `X-Content-Type-Options`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`.
- Hashed assets in `client/dist/assets` are served with `Cache-Control: public, max-age=3600`;
  `index.html` is served uncached.
- Responses are not compressed. If bandwidth matters, put the app behind a reverse proxy that gzips
  (`nginx` `gzip on`), which also terminates TLS.

## Single owner: keep it private

Sign-in is off by default and the server binds `127.0.0.1` by default, so the dashboard opens
directly on your machine and nowhere else. That is the intended setup: your machine, your
engine. Binding anything else makes the boot warn loudly; do not expose it without
`OWNER_AUTH_ENABLED=true` (passphrase, sessions, CSRF), TLS and access control (or a VPN) in
front of it first — and preferably not at all.

## Environment

The main variables. [`.env.example`](../.env.example) is the complete, commented list, including
rate limits, provider URL overrides and every optional key. Defaults are what runs with an empty
environment; paper mode needs no keys at all.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3001` | API and dashboard port. |
| `DATABASE_PATH` | `./data/trader.db` (scripts also find `data/trader.db` from the repo root or `server/`) | SQLite file. Created and migrated on boot. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. Logs are line-oriented JSON-ish records on stdout. |
| `DEX_AI_TIME_ZONE` | machine timezone | IANA timezone for calendar-day surfaces and the 21:00 recap; invalid values fall back to UTC. |
| `NODE_ENV` | unset | `production` enables the strict CSP. |
| `SOLANA_RPC_URL` | `https://api.mainnet-beta.solana.com` | RPC for balances, sending, confirmation and holder concentration. The public endpoint rate-limits `getTokenLargestAccounts`, so without an own RPC holder concentration comes from the keyless RugCheck report (cached per mint up to 6 h, labelled in the record; 90% coverage, all three hunters alive). An own provider such as Helius is a freshness upgrade and a sturdier live endpoint, not a requirement. `rpc.source` in `/api/providers/health` reports which variable supplied it (`primary`, `legacy`, `unset`); the deprecated `SOALAN_RPC_URL` (missing L) is read only while `SOLANA_RPC_URL` is unset. |
| `JUPITER_QUOTE_URL` | `https://api.jup.ag/swap/v1/quote` | Read-only quote endpoint. |
| `JUPITER_SWAP_URL` | `https://api.jup.ag/swap/v1/swap` | Swap-order endpoint (used only on the live path). |
| `DEXSCREENER_BASE_URL` | `https://api.dexscreener.com` | Discovery API. |
| `DEXSCREENER_REQUESTS_PER_MINUTE` | `240` | Client-side rate limit. |
| `JUPITER_API_KEY` | unset | Your own free Jupiter key; keyless works at a lower rate. |
| `HELIUS_API_KEY` | unset | Optional wallet intelligence and RPC fallback. |
| `SOLANA_TRACKER_API_KEY`, `MONID_API_KEY` | unset | Optional risk opinion and X-narrative note; both budgeted and gracefully off without keys. |
| `DEV_FEE_BPS`, `DEV_FEE_WALLET` | `50`, public developer wallet | 0.5% live-only developer fee; `DEV_FEE_BPS=0` disables it. See the README and `docs/COMMUNITY-CORE.md`. |
| `WALLET_PASSPHRASE` | unset | Optional environment passphrase for the encrypted wallet keystore. Without it, the Wallet page asks when creating, importing or unlocking and never stores it. Never put it in git. |
| `TELEGRAM_BOT_TOKEN` | unset | Bot token. With no allowed ids the bot does not start. |
| `TELEGRAM_ALLOWED_USER_IDS` | unset | Comma-separated numeric ids allowed to command the bot. |
| `TELEGRAM_POLLING` | enabled when configured | `false` keeps the bot configured but stops polling. |
| `BACKUP_DIR` | `<db dir>/backups` | Where `npm run backup` writes snapshots. |
| `RESTORE_FROM`, `RESTORE_FORCE` | unset | Equivalent of `--from` / `--force true` for `npm run restore`. |

Trading mode is **not** an environment variable. The dashboard's PAPER TRADING | LIVE TRADING
switch chooses it; nothing runs until a session ticket is started, and starting live always
asks for the wallet password. Live is not yet proven with real money — see `docs/LIVE-TEST.md`.

## First boot

```bash
export DATABASE_PATH=/var/lib/trader/trader.db
npm start                        # creates the file, applies migrations, seeds settings
curl -s localhost:3001/api/health
```

The seed sets `trading_mode=paper` and `live_trading_enabled=false`. The dashboard opens with no
sign-in; `GET /api/live/state` on a fresh install shows no live session and nothing running.

## Backup and restore

In short:

```bash
npm run backup                                   # verified snapshot into data/backups/
npm run backup -- --out /backups --keep 30
npm run restore -- --from /backups/trader-<stamp>.db --force true
```

## Upgrades

```bash
npm run backup                                   # before any upgrade
git pull && ./setup.sh              # installs root/server/client and rebuilds; keeps .env and data
npm start                                        # migrations apply on boot
```

Restarting is safe mid-flight: on boot the server reconciles in-flight orders and logs the result
(`safety: Restart reconciliation …`). Exit management resumes immediately.
