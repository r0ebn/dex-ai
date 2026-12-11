import { useState, type CSSProperties } from 'react';

/**
 * A coin's face, beside every ticker.
 *
 * The picture is the one the scanner already stored in tokens.image_url
 * (DexScreener info.imageUrl or the token-profile icon), handed over by
 * /api/sahabat/* — the dashboard never asks a provider for a logo, so a page
 * full of coins costs no API quota, only lazy image loads the browser caches.
 *
 * When there is no stored logo, or the stored one refuses to load (a dead
 * CDN link is common for newborn tokens), the coin still gets a face: a round
 * badge with its initials, in a colour hashed from the mint. The same mint
 * always lands on the same hue, on every page and every visit, so a coin
 * stays recognisable at a glance even without artwork. The badge is a bright
 * pastel with dark ink of the same hue, which keeps the initials readable at
 * every hue (yellows included) in day and night mode alike.
 *
 * The ticker always sits right next to this, so the logo itself is decorative
 * for screen readers (alt="") rather than repeating the symbol.
 */

/** FNV-1a over the mint, folded to a hue. Stable, tiny, no dependencies. */
export function mintHue(mint: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < mint.length; i++) {
    h ^= mint.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 360;
}

/** Up to two letters worth wearing: "STONK" -> "ST", "$wif" -> "WI", junk -> the mint. */
export function coinInitials(symbol: string | null | undefined, mint: string): string {
  const clean = (symbol ?? '').replace(/[^A-Za-z0-9]/g, '');
  return (clean || mint.replace(/[^A-Za-z0-9]/g, '') || '?').slice(0, 2).toUpperCase();
}

export function CoinLogo({
  symbol,
  mint,
  imageUrl,
  size = 36,
  className = '',
}: {
  symbol: string | null | undefined;
  mint: string;
  imageUrl: string | null | undefined;
  size?: number;
  className?: string;
}) {
  // Remember which URL failed, not just "failed": if the payload later brings
  // a different (working) logo for this coin, it gets its chance.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const url = imageUrl && /^https:\/\//i.test(imageUrl) ? imageUrl : null;
  const showImage = url !== null && failedUrl !== url;

  return (
    <span
      className={`sb-coin ${showImage ? 'sb-coin--img' : 'sb-coin--badge'} ${className}`.trim()}
      style={{ '--coin-size': `${size}px`, '--coin-hue': mintHue(mint) } as CSSProperties}
      aria-hidden="true"
      title={symbol ?? undefined}
    >
      {showImage && url ? (
        <img
          src={url}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setFailedUrl(url)}
        />
      ) : (
        <span className="sb-coin-initials">{coinInitials(symbol, mint)}</span>
      )}
    </span>
  );
}
