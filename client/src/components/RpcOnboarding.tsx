import { useState } from 'react';

/**
 * One free key wakes two hunters (11 Dec 2026). Without its own
 * Solana RPC endpoint the engine falls back to the public one, which
 * rate-limits getTokenLargestAccounts: holder data comes back empty, a
 * candidate's score coverage caps below the BUY gate, and New Token and
 * Momentum can watch all day without ever being allowed to buy. P6 does
 * not use a score, so it hunts either way — which is exactly why a quiet
 * dashboard can look healthy while two hunters are tied.
 *
 * Shown only when the payload says rpcConfigured === false. Undefined
 * (an older engine) accuses nobody, a configured RPC makes the card
 * vanish by itself, and closing it keeps it closed for this browser
 * session only — a real missing key deserves one reminder next visit,
 * not a nag on every page.
 *
 * The .env path is the project folder, next to .env.example: that is
 * where the README's quick start copies it and where the engine reads it.
 */

const KEY = 'dexai.rpc-card.dismissed';

function dismissed(): boolean {
  try {
    return window.sessionStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function RpcOnboarding({ rpcConfigured }: { rpcConfigured?: boolean }) {
  const [closed, setClosed] = useState(dismissed);
  if (rpcConfigured !== false || closed) return null;

  const close = () => {
    try {
      window.sessionStorage.setItem(KEY, '1');
    } catch {
      /* private mode: closing for this page is still closing */
    }
    setClosed(true);
  };

  return (
    <section className="sb-card sb-rpc" id="rpc-key" aria-labelledby="rpc-h">
      <div className="sb-rpc-head">
        <div>
          <p className="sb-label">Two hunters are waiting on one free key</p>
          <h2 className="sb-h" id="rpc-h" style={{ marginTop: 6 }}>
            New Token and Momentum can watch, but not buy yet
          </h2>
        </div>
        <button type="button" className="sb-btn sb-btn--ghost sb-rpc-close" onClick={close}>
          Not now ✕
        </button>
      </div>
      <p className="sb-sub" style={{ marginTop: 10 }}>
        Nothing is broken, and no money is at risk. The engine is using Solana’s public RPC, and that
        endpoint will not say who holds a coin — so every candidate’s holder check comes back empty,
        its score coverage stops short of the BUY gate, and the two score hunters turn everything away
        no matter how good it looks. P6 does not use a score, so it is the only one that can buy today.
        One free RPC key of your own opens all three, in about two minutes, with no credit card.
      </p>
      <ol className="sb-rpc-steps">
        <li>
          <b>Make a free key.</b> Sign up at{' '}
          <a href="https://www.helius.dev" target="_blank" rel="noopener noreferrer">helius.dev</a> or{' '}
          <a href="https://www.alchemy.com" target="_blank" rel="noopener noreferrer">alchemy.com</a>{' '}
          and create a Solana mainnet key. The free tier is plenty for this engine.
        </li>
        <li>
          <b>Paste one line into <code>.env</code></b> in the project folder — the same folder as{' '}
          <code>.env.example</code> (copy that file to <code>.env</code> first if there is none yet),
          using the RPC URL they gave you:
          <code className="sb-rpc-code">
            SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY
            <span>or, from Alchemy: SOLANA_RPC_URL=https://solana-mainnet.g.alchemy.com/v2/YOUR_KEY</span>
          </code>
        </li>
        <li>
          <b>Restart the engine.</b> That is all — this card disappears by itself once the key is in,
          holder checks start answering, and New Token and Momentum join P6 for real.
        </li>
      </ol>
      <p className="sb-muted" style={{ marginTop: 12 }}>
        Keep the key in that file only; the dashboard never shows it. Prefer to stay on the public
        endpoint? Close this card — P6 keeps hunting, and the other two keep scoring what they can.
      </p>
    </section>
  );
}
