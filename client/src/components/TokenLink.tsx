import type { ReactNode } from 'react';

/**
 * A coin's name, straight to its DexScreener page in a new tab. The URL comes
 * from the server, derived only from the stored pair URL / pair address / mint;
 * when there is none, the name is plain text — never a guessed link.
 */
export function TokenLink({ url, symbol, children }: { url?: string | null; symbol?: string | null; children?: ReactNode }) {
  const label = children ?? symbol ?? '—';
  if (!url || !/^https:\/\/dexscreener\.com\/solana\/[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(url)) return <>{label}</>;
  return (
    <a className="sb-token-link" href={url} target="_blank" rel="noopener noreferrer" title={`${symbol ?? 'This coin'} on DexScreener (new tab)`}>
      {label}
      <span aria-hidden="true" className="sb-token-link-arrow"> ↗</span>
    </a>
  );
}

/** Client-side twin of the server rule, for live rows that carry pair + mint. */
export function dexscreenerUrlOf(mint: string, pairAddress?: string | null, storedUrl?: string | null): string | null {
  const b58 = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;
  if (storedUrl && /^https:\/\/dexscreener\.com\/solana\/[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(storedUrl.trim())) return storedUrl.trim();
  if (pairAddress && b58.test(pairAddress)) return `https://dexscreener.com/solana/${pairAddress}`;
  return b58.test(mint) ? `https://dexscreener.com/solana/${mint}` : null;
}
