import type { ChangeEvent, ReactNode } from 'react';
import type { HunterKey } from '../lib/sahabat';

/**
 * The shared bones of both session tickets (11 Dec 2026: "the ticket
 * is a bit of a mess, people have to scroll down first just to start a
 * trade — in live too").
 *
 * One shape for paper and live, so learning one ticket is learning both:
 * the money on the left, three hunter switches on the right with their
 * brakes readable at a glance, and the start bar pinned to the bottom of
 * the screen for as long as the ticket is on it (position: sticky in
 * sahabat.css). Everything that used to make the ticket three screens tall
 * still exists, folded: each hunter's five numbers and brake preview under
 * its own "Tune", the engine settings under "Advanced". A newcomer sees
 * capital, switches, one honest line of arithmetic and the start button;
 * you open exactly the fold you want and nothing moves away from you,
 * because the start bar travels along.
 *
 * Folds are real buttons with aria-expanded, and a closed panel carries
 * `hidden` — out of the tab order and out of the screen reader's way, but
 * still mounted, so typed numbers survive closing and reopening.
 */

/** 20, 0.5, 0.1 — a typed number without float dust; an empty field is a dash. */
export const rapi = (v: number): string =>
  Number.isFinite(v) ? String(Math.round(v * 1000) / 1000) : '—';

/** The three brakes as one glanceable phrase: "+20% · −10% · trail 10%". */
export const remRingkas = (r: { takeProfitPct: number; stopLossPct: number; trailingPct: number }): string =>
  `+${rapi(r.takeProfitPct)}% · −${rapi(r.stopLossPct)}% · trail ${rapi(r.trailingPct)}%`;

export function NumField(props: {
  label: string; value: number; onChange: (v: number) => void;
  step?: number; min?: number; max?: number; hint?: string; disabled?: boolean;
}) {
  return (
    <label className="sb-field">
      {props.label}
      <input
        className="sb-input" type="number" inputMode="decimal"
        value={Number.isFinite(props.value) ? props.value : ''}
        step={props.step ?? 1} min={props.min} max={props.max} disabled={props.disabled}
        onChange={(e: ChangeEvent<HTMLInputElement>) => props.onChange(e.target.valueAsNumber)}
      />
      {props.hint ? <small>{props.hint}</small> : null}
    </label>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg className={`sb-tk-chev ${open ? 'sb-tk-chev--open' : ''}`} width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * One hunter, one calm row: switch, name and temperament, the brakes and
 * slots it would hunt with, and a Tune fold holding every number plus the
 * brake preview. The row wears the hunter's own colour ([data-hunter] in
 * sahabat.css), the same one its cards and positions wear everywhere else.
 */
export function HunterRow(props: {
  hunterKey: HunterKey;
  name: string;
  watak: string;
  /** e.g. "+20% · −10% · trail 10%" and "5 × $20", live as numbers are typed. */
  brakes: string;
  slots: string;
  on: boolean;
  onToggle: (on: boolean) => void;
  open: boolean;
  onOpen: (open: boolean) => void;
  /** Unique across the page — paper and live never share a screen, but ids stay honest anyway. */
  panelId: string;
  children: ReactNode;
}) {
  return (
    <div className={`sb-tk-hunter ${props.on ? '' : 'sb-tk-hunter--off'}`} data-hunter={props.hunterKey}>
      <div className="sb-tk-row">
        <label className="sb-tk-pick">
          <input
            className="sb-tk-switch" type="checkbox" checked={props.on}
            onChange={(e) => props.onToggle(e.target.checked)}
          />
          <span className="sb-tk-who">
            <b>{props.name}</b>
            <small>{props.on ? props.watak : `${props.watak} · resting this session`}</small>
          </span>
        </label>
        <span className="sb-tk-chips">
          <span className="sb-tk-chip sb-tk-chip--brakes">{props.brakes}</span>
          <span className="sb-tk-chip">{props.slots}</span>
        </span>
        <button
          type="button" className="sb-tk-tune" aria-expanded={props.open} aria-controls={props.panelId}
          aria-label={`Tune ${props.name}: profit target, brakes, positions and size`}
          onClick={() => props.onOpen(!props.open)}
        >
          Tune <Chevron open={props.open} />
        </button>
      </div>
      <div className="sb-tk-panel" id={props.panelId} hidden={!props.open}>
        {props.children}
      </div>
    </div>
  );
}

/** A full-width fold for the settings that are not any one hunter's. */
export function TicketFold(props: {
  title: string;
  /** The current values in one line, so the fold never has to be opened just to check. */
  summary: string;
  open: boolean;
  onOpen: (open: boolean) => void;
  panelId: string;
  children: ReactNode;
}) {
  return (
    <div className="sb-tk-fold">
      <button
        type="button" className="sb-tk-fold-head" aria-expanded={props.open} aria-controls={props.panelId}
        onClick={() => props.onOpen(!props.open)}
      >
        <span className="sb-tk-fold-title">{props.title}</span>
        <span className="sb-tk-fold-summary">{props.summary}</span>
        <Chevron open={props.open} />
      </button>
      <div className="sb-tk-panel" id={props.panelId} hidden={!props.open}>
        {props.children}
      </div>
    </div>
  );
}
