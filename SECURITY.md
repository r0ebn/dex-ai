# Security

DEX AI can hold an encrypted trading wallet, so please treat it like one.

## Reporting a hole

Please report vulnerabilities **privately** first — use GitHub's private
vulnerability reporting ("Report a vulnerability" under the Security tab) so
a fix can ship before the details are public. Do not open a public issue with
an exploit, and never include a real key, passphrase, database or `.env` in a
report. A clear description, the affected file or endpoint, and steps to
reproduce on a throwaway install are plenty.

## Rules that protect you

- **Never send your private key, seed, passphrase or API keys to anyone.**
  Not to the developer, not to a "support" account, not in an issue. Nobody
  legitimate will ever ask. Anyone who asks is trying to rob you.
- Use a **dedicated trading wallet** with only what you can afford to lose,
  never your main wallet.
- Keep the server on loopback (`127.0.0.1`, the default). Sign-in is off by
  default because the dashboard is reachable from your machine alone; anyone
  who can reach the port gets the dashboard, so never port-forward it without
  `OWNER_AUTH_ENABLED=true`, TLS and access control in front of it. The boot
  warns loudly if you bind anything but loopback with sign-in off.
- Your `.env`, `data/` directory and wallet keystore stay on your machine.
  They are git-ignored; keep it that way, and back the database up before
  upgrades.
- The developer fee is public and switchable (`DEV_FEE_BPS=0`). If a copy of
  this software hides a fee, asks for your seed phrase, or points the fee
  somewhere else without telling you, it is not this project — do not run it.

The internal security model (optional auth, signer isolation, live-session safety) is documented in
[docs/SECURITY.md](docs/SECURITY.md) and [docs/LIVE-EXECUTION.md](docs/LIVE-EXECUTION.md).
