import { useId, type SVGProps } from 'react';

/**
 * Brand mark: the Hunter Core at coin size (components/HunterCore.tsx is
 * the full animated face on the empty cards) — the azure radar orb in its
 * gold crescent, lens open, one orbiting dot per hunter (teal New Token,
 * azure Momentum, magenta P6) and the Elite-gold spark, which is the only
 * part that moves up here. Literal colours, identical by day and night;
 * public/favicon.svg is this same drawing on a deep-azure tile.
 */
export function BrandMark({
  size = 30,
  ...rest
}: { size?: number } & SVGProps<SVGSVGElement>) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" {...rest}>
      <defs>
        <radialGradient id={`hc-mark-orb-${uid}`} cx="35%" cy="26%" r="85%">
          <stop offset="0%" stopColor="#8fd2f8" />
          <stop offset="42%" stopColor="#1b7dc2" />
          <stop offset="100%" stopColor="#0a2e57" />
        </radialGradient>
        <linearGradient id={`hc-mark-gold-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ffe19a" />
          <stop offset="100%" stopColor="#d99a16" />
        </linearGradient>
      </defs>
      <ellipse cx="16" cy="16.5" rx="14" ry="6.6" fill="none" stroke="#3595d6" strokeWidth={1.1} opacity={0.8} transform="rotate(-20 16 16.5)" />
      <circle cx="16.5" cy="16.5" r="8.2" fill={`url(#hc-mark-orb-${uid})`} />
      <path d="M 12.7 8.8 A 8.2 8.2 0 1 0 12.7 24.2 A 6.7 6.7 0 1 1 12.7 8.8 Z" fill={`url(#hc-mark-gold-${uid})`} />
      <circle cx="16.5" cy="16.5" r="8.2" fill="none" stroke="#8fd2f8" strokeWidth={0.8} opacity={0.8} />
      <circle cx="17.6" cy="15.7" r="4" fill="#081f3d" />
      <circle cx="17.6" cy="15.7" r="3.3" fill="#eaf7ff" />
      <circle cx="18.2" cy="15.5" r="2" fill="#1593d8" />
      <circle cx="18.2" cy="15.5" r="1.05" fill="#061a2e" />
      <circle cx="17.5" cy="14.7" r="0.6" fill="#ffffff" />
      <g stroke="#ffffff" strokeWidth={0.7}>
        <circle cx="3.6" cy="9.8" r="2.2" fill="#14b98a" />
        <circle cx="28.4" cy="21.5" r="2.2" fill="#e35b9d" />
        <circle cx="21.5" cy="3.8" r="1.9" fill="#35a5ec" />
      </g>
      <path
        className="hc-mark-spark"
        d="M 27.6 3.4 Q 28 5.6 30.2 6 Q 28 6.4 27.6 8.6 Q 27.2 6.4 25 6 Q 27.2 5.6 27.6 3.4 Z"
        fill="#f4bd45"
      />
    </svg>
  );
}

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <span className="brand-lockup">
      <span className="brand-mark">
        <BrandMark size={compact ? 24 : 30} />
      </span>
      <span className="brand-text">
        <span className="brand-name">
          DEX <span className="brand-name-accent">AI</span>
        </span>
        {compact ? null : <span className="brand-sub">Autonomous Solana desk</span>}
      </span>
    </span>
  );
}
