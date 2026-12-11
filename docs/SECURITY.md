# Security model

> **11 Dec 2026 — the simple product supersedes parts of this document.** The four eligibility
> gates (14 paper days, security run, wallet verification ceremony, typed authorization phrase)
> and the default owner sign-in were removed from the user's path. Live trading is a dashboard
> switch plus a session ticket in SOL, one clear real-money confirmation, and the wallet password
> typed at start. What remains, quietly: encrypted keystore (scrypt + AES-256-GCM), the narrow
> Jupiter-only signer, gas reserve, idempotency with uncertain orders blocking retries until
> reconciliation, cross-site write rejection, loopback by default with a loud warning when exposed,
> and optional full owner auth via `OWNER_AUTH_ENABLED=true`. First real money: `docs/LIVE-TEST.md`.
> Sections below describing gates/sign-in are history unless they describe those remaining mechanics.

Scope: the owner console, wallet custody, live execution, Telegram bot, provider inputs, safety
controls and the HTTP surface. Single-owner, self-hosted deployment; no public sign-up.

## Assets

- The trading wallet keystore, imported key material and wallet passphrase. These enter only
  through the authenticated, rate-limited wallet flows (or the server environment), are never
  logged, and key material leaves only through the deliberate export flow below.
- Owner control: pause/resume, emergency stop, breaker resets, strategy parameters.
- The ledger (`orders`, `trades`, `positions`): wrong writes are financial loss.
- The Telegram bot token and the list of authorized user ids.

## Trust boundaries and entry points

| Entry point | Boundary | Controls |
|---|---|---|
| Telegram updates | Untrusted internet → bot | Numeric allow-list, private chats only, per-command cooldown, generic refusal, full audit trail |
| `/api/*` JSON bodies | Browser/LAN → Express | 100kb body cap, zod schemas, parameterised SQL only, typed 4xx errors |
| `/api/scan`, `/api/backtest`, wallet auth, live execution | Abuse / cost | Per-IP fixed-window rate limits |
| DexScreener responses | Upstream → scanner | zod validation with array length caps |
| Jupiter/RPC | Outbound only | Fixed hosts, no user-supplied URLs |
| Settings / strategies / safety writes | Owner actions | Typed confirmation phrases, audit rows in `system_logs` |

## AuthN / AuthZ model

- The dashboard requires an owner session. Every `/api` route except `/api/health` and `/api/auth/*`
  answers 401 without one. The passphrase is stored only as a salted scrypt hash in
  `owner_credentials`; sessions are SHA-256 digests in `owner_sessions` behind an HttpOnly,
  SameSite=Strict cookie (Secure over TLS), 12 h absolute and 60 min idle. Writes need the
  per-session CSRF token in `x-csrf-token` plus an Origin match. Five failed logins lock the address
  for 15 minutes, persisted.
- First-run setup creates the owner, so it demands a one-time setup token that only exists on the
  server host (`owner-setup-token`, mode 0600) or in the deployment secret store
  (`OWNER_SETUP_TOKEN`). The database keeps its SHA-256 only; it expires after 24 h and is consumed
  on success. With no token armed, setup is refused — an anonymous visitor of a public preview URL
  cannot claim ownership. The contract, which the tests assert (`server/tests/auth-setup.test.ts`):
  no token presented → 401 `setup_token_required`; token presented but wrong or expired → 403
  `setup_token_invalid`; owner already exists → 409 `already_configured`. A generated token with no
  delivery path (in-memory database, unwritable file) is discarded and setup stays locked, so the
  failure mode is always closed, never open. `OWNER_SETUP_TOKEN` must be at least 24 characters and
  wins over the generated file; a shorter value, or one that is only whitespace, is a configuration
  error that leaves setup locked (it never falls back to a token the operator did not choose). An
  empty value counts as unset — `NAME=` and a missing name look the same to the process, and an
  empty placeholder from a secret store must not lock a fresh install out — so it falls through to
  the generated file token. The token value is never logged.
- Destructive operations additionally require an explicit confirmation phrase (`EMERGENCY STOP`,
  `RESUME`, `RESET`, `RECONCILE`) and are rate-limited and audited.
- Telegram identities are authenticated by a numeric allow-list; anything that is not a listed
  numeric id in a private chat receives "Unauthorized." and is recorded as `rejected`, with no system
  data. The bot only starts after `getMe` confirms its identity.
- Wallet creation, import, replacement, unlock and export have their own owner-session, CSRF,
  re-authentication, confirmation and rate-limit controls. Live orders additionally require an
  unlocked, verified wallet and every live gate (security run, paper record, wallet verification,
  owner authorization).

## Secrets

- Provider and Telegram secrets come from the environment; the bot token is redacted from logs and
  stored messages. The wallet passphrase may instead be typed for one wallet operation, and an
  imported secret key is encrypted immediately with buffers zeroed. API responses never include
  key material, with one deliberate exception:
  the private-key export flow (`POST /api/wallet/export/authorize`, then
  `POST /api/wallet/export/reveal`). It needs an owner session, CSRF, a fresh owner-passphrase
  re-authentication under the same persisted lockout as sign-in, the wallet address typed as
  confirmation, and a single-use ticket bound to that session that expires after 60 s; the reveal
  response is `Cache-Control: no-store`, is never logged or audited with the key, and the ticket is
  stored only as a SHA-256 digest (`server/src/wallet/export.ts`, `server/tests/wallet-export.test.ts`).
- `.env.example` carries names only. `TELEGRAM_ALLOWED_USER_IDS` is not a secret but is validated as
  numeric ids.

## Residual risks

- Owner authentication is enforced on every `/api` route except `/api/health` and the auth routes
  themselves; before setup, the only reachable owner action is the token-gated first-run screen.
  Loopback remains the intended boundary: authentication is not a reason to expose the console.
- Telegram bot transport is exercised with a fake transport in tests; every operator brings their
  own bot token and numeric allow-list.
- Backtests use collected snapshots only (no order-book depth or wallet data) and say so in the UI.

## Release gate

`npm --prefix server run security:check` runs the security test files and records the result for
the live-trading gate. It must pass completely and be fresh; a crashed or unparsable run is a
failed run. Every security fix should ship with a regression test.
