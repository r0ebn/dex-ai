import { useId } from 'react';

/**
 * The Hunter Core — the engine's own face, replacing the plain yellow-moon
 * emoji on the owner's order (11 Dec 2026: "make an animation or anything so it
 * looks cooler, as long as it is relevant").
 *
 * One hand-drawn SVG, animated with CSS only (sahabat.css, "The Hunter
 * Core"): a deep-azure radar orb cradled by a gold crescent — the old moon,
 * grown up — wearing the three Solana bars in the three hunters' colours,
 * an Elite-gold star on its antenna, and the hunters themselves in orbit
 * as coin badges with comet trails: teal sprout (New Token), azure rising
 * arrow (Momentum), magenta bolt (P6 Fast Hunter). The hexagon it floats
 * in is the old brand ring.
 *
 * Two moods, because the state IS the story on an empty card:
 *  - resting: lens closed with lashes, Zzz drifting up, the orbit turning
 *    at a sleepy 56 seconds, the core breathing slowly.
 *  - hunting: lens open and scanning side to side (with a blink), a teal
 *    radar sweep turning inside the orb, sonar pings rolling out, the
 *    hunters orbiting in 16 seconds.
 *
 * Rich literal colours inside the orb and badges so it reads identically
 * on the day and night cards; rings, stars and Zzz take the theme accent.
 * Purely decorative (aria-hidden): the heading beside it says everything.
 * prefers-reduced-motion stills every layer in sahabat.css.
 */

export type HunterCoreMood = 'resting' | 'hunting';

const CX = 130;
const CY = 95;
const ORBIT = 78;

const point = (r: number, deg: number) => ({
  x: CX + r * Math.cos((deg * Math.PI) / 180),
  y: CY + r * Math.sin((deg * Math.PI) / 180),
});
const n = (v: number) => Math.round(v * 10) / 10;

/** Arc along a circle around the core, clockwise from one angle to another. */
function arc(r: number, from: number, to: number): string {
  const a = point(r, from);
  const b = point(r, to);
  return `M ${n(a.x)} ${n(a.y)} A ${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${n(b.x)} ${n(b.y)}`;
}

/** A radar sector: centre out to the rim and back. */
function sector(r: number, from: number, to: number): string {
  const a = point(r, from);
  const b = point(r, to);
  return `M ${CX} ${CY} L ${n(a.x)} ${n(a.y)} A ${r} ${r} 0 0 1 ${n(b.x)} ${n(b.y)} Z`;
}

/** Four-pointed sparkle, the Azure Daydream star. */
function Spark({ x, y, s, className, fill, opacity }: {
  x: number; y: number; s: number; className?: string; fill?: string; opacity?: number;
}) {
  const q = s * 0.14;
  const d = [
    `M ${x} ${y - s}`,
    `Q ${n(x + q)} ${n(y - q)} ${x + s} ${y}`,
    `Q ${n(x + q)} ${n(y + q)} ${x} ${y + s}`,
    `Q ${n(x - q)} ${n(y + q)} ${x - s} ${y}`,
    `Q ${n(x - q)} ${n(y - q)} ${x} ${y - s} Z`,
  ].join(' ');
  return <path className={className} d={d} fill={fill} opacity={opacity} />;
}

type HunterKey = 'new_token' | 'momentum' | 'p6';

/* Starting angles keep the antenna and the Zzz clear, so the first frame —
   and the still reduced-motion frame — is already the composed picture.
   Badge hues are the dashboard's own hunter colours, kept vivid in both
   modes (the text-safe token shades would go muddy as coin metal). */
const HUNTERS: { key: HunterKey; angle: number; metal: string; light: string; deep: string }[] = [
  { key: 'p6', angle: -10, metal: '#e35b9d', light: '#ff7eb3', deep: '#a92f6f' },
  { key: 'momentum', angle: 110, metal: '#2593dd', light: '#6fc4f7', deep: '#0b6aa8' },
  { key: 'new_token', angle: 230, metal: '#14b98a', light: '#4fe0b2', deep: '#0b7a5c' },
];

/** The hunter's glyph, drawn white on its coin. */
function Glyph({ kind, x, y }: { kind: HunterKey; x: number; y: number }) {
  if (kind === 'p6') {
    return (
      <path
        d={`M ${n(x + 2.5)} ${n(y - 8)} L ${n(x - 4.5)} ${n(y + 1.5)} L ${n(x - 0.5)} ${n(y + 1.5)} L ${n(x - 2.5)} ${n(y + 8.5)} L ${n(x + 5)} ${n(y - 1.5)} L ${n(x + 1)} ${n(y - 1.5)} Z`}
        fill="#ffffff"
      />
    );
  }
  if (kind === 'momentum') {
    return (
      <g fill="none" stroke="#ffffff" strokeLinecap="round" strokeLinejoin="round">
        <path d={`M ${n(x - 7.5)} ${n(y + 5)} L ${n(x - 2.5)} ${n(y - 0.5)} L ${n(x + 1.5)} ${n(y + 2.5)} L ${n(x + 7)} ${n(y - 5.5)}`} strokeWidth={2.6} />
        <path d={`M ${n(x + 2.8)} ${n(y - 6.2)} L ${n(x + 7.4)} ${n(y - 6.4)} L ${n(x + 7.2)} ${n(y - 1.8)}`} strokeWidth={2.4} />
      </g>
    );
  }
  return (
    <g>
      <path d={`M ${n(x)} ${n(y + 7.5)} C ${n(x)} ${n(y + 2)} ${n(x)} ${n(y - 1)} ${n(x)} ${n(y - 4)}`} stroke="#ffffff" strokeWidth={2.4} fill="none" strokeLinecap="round" />
      <path d={`M ${n(x)} ${n(y - 2)} C ${n(x - 6.5)} ${n(y - 2.5)} ${n(x - 8)} ${n(y - 6.5)} ${n(x - 7.6)} ${n(y - 8.6)} C ${n(x - 3)} ${n(y - 8.8)} ${n(x - 0.6)} ${n(y - 6)} ${n(x)} ${n(y - 2)} Z`} fill="#ffffff" />
      <path d={`M ${n(x)} ${n(y - 4.5)} C ${n(x + 1)} ${n(y - 8.5)} ${n(x + 4.5)} ${n(y - 9.6)} ${n(x + 7.8)} ${n(y - 9.2)} C ${n(x + 7.6)} ${n(y - 5)} ${n(x + 4.5)} ${n(y - 3.4)} ${n(x)} ${n(y - 4.5)} Z`} fill="#d9fff1" />
    </g>
  );
}

export function HunterCore({ mood = 'resting' }: { mood?: HunterCoreMood }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const id = (name: string) => `hc-${name}-${uid}`;
  const hunting = mood === 'hunting';
  const hex = [0, 1, 2, 3, 4, 5].map((i) => point(65, -90 + i * 60));

  return (
    <div className={`sb-hunter-core sb-hunter-core--${mood}`} aria-hidden="true" data-mood={mood}>
      <svg viewBox="0 0 260 192" role="presentation" focusable="false">
        <defs>
          <radialGradient id={id('orb')} cx="35%" cy="26%" r="82%">
            <stop offset="0%" stopColor="#8fd2f8" />
            <stop offset="34%" stopColor="#1b7dc2" />
            <stop offset="72%" stopColor="#0b3464" />
            <stop offset="100%" stopColor="#071c38" />
          </radialGradient>
          <radialGradient id={id('halo')}>
            <stop offset="0%" stopColor="#4db2ef" stopOpacity={0.34} />
            <stop offset="62%" stopColor="#4db2ef" stopOpacity={0.12} />
            <stop offset="100%" stopColor="#4db2ef" stopOpacity={0} />
          </radialGradient>
          <radialGradient id={id('iris')} cx="38%" cy="32%" r="80%">
            <stop offset="0%" stopColor="#7de8ff" />
            <stop offset="55%" stopColor="#1593d8" />
            <stop offset="100%" stopColor="#073d73" />
          </radialGradient>
          <linearGradient id={id('gold')} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#ffe19a" />
            <stop offset="55%" stopColor="#f4bd45" />
            <stop offset="100%" stopColor="#c98310" />
          </linearGradient>
          {HUNTERS.map((h) => (
            <radialGradient key={h.key} id={id(h.key)} cx="35%" cy="28%" r="85%">
              <stop offset="0%" stopColor={h.light} />
              <stop offset="100%" stopColor={h.deep} />
            </radialGradient>
          ))}
          <clipPath id={id('clip')}>
            <circle cx={CX} cy={CY} r={48} />
          </clipPath>
        </defs>

        <ellipse className="hc-halo" cx={CX} cy={96} rx={104} ry={86} fill={`url(#${id('halo')})`} />

        {/* The sky around it */}
        <Spark className="hc-twinkle" x={38} y={34} s={6} opacity={0.7} />
        <Spark className="hc-twinkle hc-twinkle--late" x={226} y={152} s={5} opacity={0.6} />
        <Spark className="hc-twinkle hc-twinkle--gold" x={220} y={44} s={4} fill="#f4bd45" opacity={0.9} />
        <Spark className="hc-twinkle hc-twinkle--gold hc-twinkle--late" x={46} y={166} s={4} fill="#f4bd45" opacity={0.7} />
        <circle className="hc-star" cx={70} cy={18} r={2} opacity={0.6} />
        <circle className="hc-star" cx={240} cy={98} r={2.2} opacity={0.5} />
        <circle className="hc-star" cx={22} cy={110} r={2} opacity={0.5} />

        {/* Gyroscope rings and the old brand hexagon, all turning at their
            own unhurried speeds so the machine never looks frozen. */}
        <ellipse className="hc-ring hc-ring--a" cx={CX} cy={CY} rx={96} ry={35} fill="none" strokeWidth={1.4} opacity={0.3} />
        <ellipse className="hc-ring hc-ring--b" cx={CX} cy={CY} rx={96} ry={35} fill="none" stroke="#e35b9d" strokeWidth={1.2} opacity={0.22} />
        <g className="hc-hex">
          <polygon
            className="hc-line"
            points={hex.map((p) => `${n(p.x)},${n(p.y)}`).join(' ')}
            fill="none"
            strokeWidth={1.6}
            strokeLinejoin="round"
            opacity={0.38}
          />
          {hex.map((p, i) => (
            <circle key={i} className="hc-node" cx={n(p.x)} cy={n(p.y)} r={2.6} strokeWidth={1.4} />
          ))}
        </g>
        <circle className="hc-line" cx={CX} cy={CY} r={ORBIT} fill="none" strokeWidth={1.3} strokeDasharray="2 6" strokeLinecap="round" opacity={0.45} />

        {hunting ? (
          <>
            <circle className="hc-ping" cx={CX} cy={CY} r={58} fill="none" stroke="#2fd8bd" strokeWidth={1.8} />
            <circle className="hc-ping hc-ping--late" cx={CX} cy={CY} r={58} fill="none" stroke="#2fd8bd" strokeWidth={1.8} />
          </>
        ) : null}

        {/* The core itself, floating */}
        <g className="hc-core">
          <circle cx={CX} cy={CY + 4} r={48} fill="#04101f" opacity={0.22} />
          <circle cx={CX} cy={CY} r={48} fill={`url(#${id('orb')})`} />
          <g clipPath={`url(#${id('clip')})`} stroke="#bfe6ff" fill="none" opacity={0.2}>
            <circle cx={CX} cy={CY} r={16} />
            <circle cx={CX} cy={CY} r={30} />
            <circle cx={CX} cy={CY} r={43} />
            <path d="M82 95 H178 M130 47 V143 M96 61 L164 129 M164 61 L96 129" />
          </g>

          {hunting ? (
            <g className="hc-sweep" clipPath={`url(#${id('clip')})`}>
              {/* A fading wake behind one bright leading edge */}
              <path d={sector(48, -128, -102)} fill="#39e0c0" opacity={0.1} />
              <path d={sector(48, -102, -76)} fill="#39e0c0" opacity={0.2} />
              <path d={sector(48, -76, -50)} fill="#39e0c0" opacity={0.36} />
              <path d={`M ${CX} ${CY} L ${n(point(48, -50).x)} ${n(point(48, -50).y)}`} stroke="#5ff0d2" strokeWidth={2.4} strokeLinecap="round" />
              <circle cx={n(point(38, -50).x)} cy={n(point(38, -50).y)} r={3} fill="#5ff0d2" />
            </g>
          ) : null}

          <g clipPath={`url(#${id('clip')})`}>
            <Spark x={158} y={66} s={3.5} fill="#ffffff" opacity={0.9} />
            <Spark x={102} y={124} s={2.8} fill="#bfe6ff" opacity={0.8} />
            <circle cx={166} cy={112} r={1.8} fill="#ffffff" opacity={0.8} />
            <circle cx={96} cy={66} r={1.6} fill="#ffffff" opacity={0.7} />
          </g>

          {/* The crescent that used to be the whole logo, now holding it */}
          <path d="M 108 51 A 48 48 0 1 0 108 139 A 39 39 0 1 1 108 51 Z" fill={`url(#${id('gold')})`} />
          <g fill="#c98310" opacity={0.26}>
            <circle cx={80} cy={78} r={4.2} />
            <circle cx={77} cy={107} r={3} />
            <circle cx={89} cy={128} r={2.4} />
          </g>
          <circle cx={CX} cy={CY} r={48} fill="none" stroke="#8fd2f8" strokeWidth={1.6} opacity={0.75} />
          <ellipse cx={112} cy={62} rx={20} ry={9} fill="#ffffff" opacity={0.3} transform="rotate(-28 112 62)" clipPath={`url(#${id('clip')})`} />

          {/* Antenna, tipped with the Elite star it is always hoping for */}
          <path className="hc-line" d="M 130 48 C 130 38 136 34 142 30" fill="none" strokeWidth={2.4} strokeLinecap="round" />
          <g className="hc-elite-star">
            <Spark x={146} y={26} s={10} fill={`url(#${id('gold')})`} />
            <circle cx={146} cy={26} r={2.2} fill="#fff3cf" />
          </g>

          {/* The lens: a camera eye, closed asleep or open and scanning */}
          <circle cx={130} cy={81} r={26} fill="#081f3d" />
          <circle cx={130} cy={81} r={26} fill="none" stroke="#7cc7f7" strokeWidth={2.2} opacity={0.9} />
          <circle cx={130} cy={81} r={23.5} fill="none" stroke="#1d5b8f" strokeWidth={1.4} />
          {hunting ? (
            <>
              <circle cx={130} cy={81} r={21.5} fill="#eaf7ff" />
              <g className="hc-iris-scan">
                <g className="hc-iris-blink">
                  <circle cx={130} cy={80} r={13.5} fill={`url(#${id('iris')})`} />
                  <circle cx={130} cy={80} r={7} fill="#061a2e" />
                  <circle cx={125.5} cy={74.5} r={3.4} fill="#ffffff" />
                  <circle cx={134.5} cy={85} r={1.7} fill="#bfe9ff" />
                </g>
              </g>
            </>
          ) : (
            <>
              <circle cx={130} cy={81} r={21.5} fill="#cfe8f7" />
              <path d="M 113 79 Q 130 91 147 79" fill="none" stroke="#0a3358" strokeWidth={3.4} strokeLinecap="round" />
              <path d="M 117 84 l-3.5 4 M 130 87.5 v5 M 143 84 l3.5 4" stroke="#0a3358" strokeWidth={2.4} strokeLinecap="round" fill="none" />
              <circle cx={121} cy={70} r={3} fill="#ffffff" opacity={0.75} />
            </>
          )}

          {/* Solana's three bars, one per hunter */}
          <g>
            <path d="M 117 114 h22 l-4.5 4.6 h-22 Z" fill="#2fe0b0" />
            <path d="M 117 121.5 h22 l4.5 4.6 h-22 Z" fill="#43b6f2" />
            <path d="M 117 129 h22 l-4.5 4.6 h-22 Z" fill="#ff7eb3" />
          </g>
        </g>

        {/* The three hunters in orbit, comet trails behind them. The group
            turns; each coin counter-turns so its glyph always stands up. */}
        <g className="hc-orbit">
          {HUNTERS.map((h) => (
            <g key={`${h.key}-trail`} fill="none" stroke={h.metal} strokeLinecap="round">
              <path d={arc(ORBIT, h.angle - 42, h.angle - 7)} strokeWidth={8} opacity={0.14} />
              <path d={arc(ORBIT, h.angle - 42, h.angle - 7)} strokeWidth={3.2} opacity={hunting ? 0.75 : 0.4} />
            </g>
          ))}
          {HUNTERS.map((h) => {
            const p = point(ORBIT, h.angle);
            return (
              <g key={h.key} className="hc-badge" data-hunter-badge={h.key}>
                <circle cx={n(p.x)} cy={n(p.y)} r={16.5} fill={h.metal} opacity={0.22} />
                <circle cx={n(p.x)} cy={n(p.y)} r={14.5} fill={`url(#${id(h.key)})`} stroke="#ffffff" strokeOpacity={0.85} strokeWidth={1.6} />
                <circle cx={n(p.x)} cy={n(p.y)} r={11.2} fill="none" stroke="#ffffff" strokeOpacity={0.45} strokeWidth={1} />
                <Glyph kind={h.key} x={p.x} y={p.y} />
              </g>
            );
          })}
        </g>

        {!hunting ? (
          <g className="hc-zzz" fontWeight={800}>
            <text className="hc-z hc-z--1" x={182} y={56} fontSize={13}>z</text>
            <text className="hc-z hc-z--2" x={196} y={42} fontSize={17}>z</text>
            <text className="hc-z hc-z--3" x={213} y={26} fontSize={22}>Z</text>
          </g>
        ) : null}
      </svg>
    </div>
  );
}
