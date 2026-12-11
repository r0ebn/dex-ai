import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, request, type LivePositionView, type PositionItem } from '../lib/api';
import {
  HUNTERS, alasanKeluar, angka, durasi, hariJam, hasil, kelasJalur, persen, uang,
  type SahabatCatatan,
} from '../lib/sahabat';
import { CoinLogo } from './CoinLogo';
import { TokenLink, dexscreenerUrlOf } from './TokenLink';

/**
 * Trade History, said straight, under the open positions where you go
 * looking for it (11 Dec 2026: nobody should have to ask where it is —
 * the Journal only ever told the last thirty as "stories already
 * finished". The Journal keeps its stories and its weekly report; this is
 * the book itself).
 *
 * Paper reads the engine's own closed-positions payload
 * (/api/positions?state=closed, paper-only in the query itself, capped at
 * 500 by the server), so the whole book actually traded is here, not
 * the journal's last thirty stories. That payload carries entry and exit
 * fill prices (a closed position's lastPrice is the sell fill), size, fees,
 * both times, the exit reason, the lane, the coin's logo and its pair page
 * (the catatan payload stays only as a fallback for a row the engine sent
 * without them). Nothing is derived that the engine did not
 * write: PnL percent is realised over the dollars that went in (the same
 * arithmetic the server uses), and no exit dollar value is shown, because
 * the payload does not send one and entry-plus-PnL would quietly fold the
 * buy fee in twice.
 *
 * Live reads the live state only — real closed positions, SOL first — and
 * the two books never meet: which one this is, the switch at the top decided
 * before this component was ever rendered.
 */

export interface HistoryTrade {
  id: number | string;
  symbol: string;
  mint: string;
  imageUrl: string | null;
  dexUrl: string | null;
  strategy: string | null;
  lane: string | null;
  openedAt: string | null;
  closedAt: string | null;
  entryUsd: number | null;
  entrySol: number | null;
  entryPrice: number | null;
  exitPrice: number | null;
  pnlUsd: number;
  feesUsd: number | null;
  exitReason: string | null;
}

const urutTerbaru = (a: HistoryTrade, b: HistoryTrade) =>
  String(b.closedAt ?? b.openedAt ?? '').localeCompare(String(a.closedAt ?? a.openedAt ?? ''));

export function paperHistory(items: PositionItem[], recent: SahabatCatatan['closed']): HistoryTrade[] {
  if (!items.length) {
    // The full payload did not answer; the journal's newest thirty still
    // beat an empty page, with only the facts they actually carry.
    return recent.map((c) => ({
      id: c.id, symbol: c.symbol, mint: c.mint, imageUrl: c.imageUrl, dexUrl: c.dexscreenerUrl ?? dexscreenerUrlOf(c.mint),
      strategy: c.strategy, lane: c.lane, openedAt: null, closedAt: c.closedAt,
      entryUsd: null, entrySol: null, entryPrice: null, exitPrice: null,
      pnlUsd: c.pnlUsd, feesUsd: null, exitReason: c.exitReason,
    })).sort(urutTerbaru);
  }
  const hias = new Map(recent.map((c) => [String(c.id), c]));
  return items.map((p) => {
    const r = hias.get(String(p.id));
    return {
      id: p.id,
      symbol: p.symbol ?? p.mint.slice(0, 6),
      mint: p.mint,
      imageUrl: p.imageUrl ?? r?.imageUrl ?? null,
      dexUrl: p.pairUrl ?? r?.dexscreenerUrl ?? dexscreenerUrlOf(p.mint, p.pairAddress),
      strategy: p.strategyKey,
      lane: p.lane ?? r?.lane ?? null,
      openedAt: p.openedAt,
      closedAt: p.closedAt,
      entryUsd: p.entryAmountUsd,
      entrySol: null,
      entryPrice: p.entryPrice,
      exitPrice: p.lastPrice,
      pnlUsd: p.realizedPnlUsd,
      feesUsd: p.feesUsd,
      exitReason: p.exitReason,
    };
  }).sort(urutTerbaru);
}

export function liveHistory(closed: LivePositionView[]): HistoryTrade[] {
  return closed.map((p) => ({
    id: p.id,
    symbol: p.symbol,
    mint: p.mint,
    imageUrl: p.imageUrl,
    dexUrl: dexscreenerUrlOf(p.mint, p.pairAddress, p.pairUrl),
    strategy: p.strategy,
    lane: p.lane,
    openedAt: p.openedAt,
    closedAt: p.closedAt,
    entryUsd: p.entryUsd,
    entrySol: p.entrySol,
    entryPrice: p.entryPriceUsd ?? null,
    exitPrice: p.priceUsd,
    pnlUsd: p.realizedPnlUsd,
    feesUsd: null,
    exitReason: p.exitReason,
  })).sort(urutTerbaru);
}

/**
 * A memecoin price without lying by rounding: $1.234, $0.01234, $0.00001234.
 * Four significant figures, never scientific notation, never $0.00 for a
 * coin that really traded.
 */
export function hargaKoin(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return '—';
  if (v >= 100) return uang(v);
  const dp = Math.min(12, Math.max(2, 3 - Math.floor(Math.log10(v))));
  return `$${v.toFixed(dp).replace(/0+$/, '').replace(/\.$/, '.0')}`;
}

const LANE: Record<string, string> = { istimewa: 'Elite', uji: 'Trial', p6: 'P6' };
export const namaPemburu = (key: string | null): string =>
  HUNTERS.find((h) => h.key === key)?.name
  ?? (key ? key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : 'No hunter recorded');

const nada = (v: number) => (v === 0 ? 'sb-flat' : v > 0 ? 'sb-up' : 'sb-down');
const SEHALAMAN = 25;

export function TradeHistory(props: {
  trades: HistoryTrade[];
  mode: 'paper' | 'live';
  /** Said out loud when the engine's own cap may be hiding older trades. */
  cappedNote?: string | null;
  emptyText: string;
}) {
  const [pemburu, setPemburu] = useState<string>('all');
  const [hasilSaja, setHasilSaja] = useState<'all' | 'profit' | 'loss'>('all');
  const [tampil, setTampil] = useState(SEHALAMAN);

  const saringan = useMemo(() => {
    const hitung = (f: (t: HistoryTrade) => boolean) => props.trades.filter(f).length;
    const dikenal = new Set<string>(HUNTERS.map((h) => h.key));
    const lain = hitung((t) => !t.strategy || !dikenal.has(t.strategy));
    return [
      { key: 'all', label: 'All hunters', n: props.trades.length },
      ...HUNTERS.map((h) => ({ key: h.key as string, label: h.name, n: hitung((t) => t.strategy === h.key) })),
      ...(lain ? [{ key: 'other', label: 'Earlier', n: lain }] : []),
    ].filter((f) => f.key === 'all' || f.n > 0);
  }, [props.trades]);

  const terpilih = props.trades.filter((t) => {
    const cocokPemburu = pemburu === 'all'
      || (pemburu === 'other' ? !HUNTERS.some((h) => h.key === t.strategy) : t.strategy === pemburu);
    const cocokHasil = hasilSaja === 'all' || (hasilSaja === 'profit' ? t.pnlUsd > 0 : t.pnlUsd < 0);
    return cocokPemburu && cocokHasil;
  });
  const menang = terpilih.filter((t) => t.pnlUsd > 0).length;
  const bersih = terpilih.reduce((n, t) => n + t.pnlUsd, 0);
  const terlihat = terpilih.slice(0, tampil);

  const pilih = (f: () => void) => { f(); setTampil(SEHALAMAN); };

  return (
    <section className={`sb-card sb-hist ${props.mode === 'live' ? 'sb-card--live' : ''}`} id="trade-history" aria-labelledby="riwayat-h">
      <div className="sb-hist-head">
        <div>
          <p className="sb-label">{props.mode === 'live' ? 'Trade history · real money only' : 'Trade history · paper'}</p>
          <h2 className="sb-h" id="riwayat-h" style={{ marginTop: 6 }}>
            {props.trades.length
              ? `${angka(props.trades.length)} finished ${props.trades.length === 1 ? 'trade' : 'trades'}, newest first`
              : 'No finished trades yet'}
          </h2>
        </div>
        {terpilih.length ? (
          <p className="sb-hist-sum" role="status">
            <b>{angka(terpilih.length)}</b> {terpilih.length === props.trades.length ? 'trades' : 'matching'} ·{' '}
            <b>{angka(menang)}</b> in profit ({angka((menang / terpilih.length) * 100)}%) · net{' '}
            <b className={nada(bersih)}>{hasil(Math.round(bersih * 100) / 100)}</b>
          </p>
        ) : null}
      </div>

      {props.trades.length ? (
        <>
          <div className="sb-hist-filters">
            <div className="sb-hist-pills" role="group" aria-label="Filter by hunter">
              {saringan.map((f) => (
                <button
                  key={f.key} type="button" data-hunter={HUNTERS.some((h) => h.key === f.key) ? f.key : undefined}
                  className={`sb-hist-pill ${pemburu === f.key ? 'sb-hist-pill--on' : ''}`}
                  aria-pressed={pemburu === f.key}
                  onClick={() => pilih(() => setPemburu(f.key))}
                >
                  {f.label} <span>{angka(f.n)}</span>
                </button>
              ))}
            </div>
            <div className="sb-hist-pills" role="group" aria-label="Filter by result">
              {([['all', 'All results'], ['profit', 'In profit'], ['loss', 'In loss']] as const).map(([key, label]) => (
                <button
                  key={key} type="button"
                  className={`sb-hist-pill ${hasilSaja === key ? 'sb-hist-pill--on' : ''}`}
                  aria-pressed={hasilSaja === key}
                  onClick={() => pilih(() => setHasilSaja(key))}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {terlihat.length ? (
            <div className="sb-hist-list">
              {terlihat.map((t) => {
                const pnlPct = t.entryUsd && t.entryUsd > 0 ? (t.pnlUsd / t.entryUsd) * 100 : null;
                const menit = t.openedAt && t.closedAt
                  ? (new Date(t.closedAt).getTime() - new Date(t.openedAt).getTime()) / 60_000
                  : null;
                return (
                  <article
                    className="sb-hist-row" key={t.id}
                    data-hunter={HUNTERS.some((h) => h.key === t.strategy) ? t.strategy! : undefined}
                    data-lane={t.lane ?? undefined}
                  >
                    <CoinLogo symbol={t.symbol} mint={t.mint} imageUrl={t.imageUrl} size={44} />
                    <div className="sb-hist-main">
                      <div className="sb-hist-title">
                        <b className="sb-hist-ticker"><TokenLink url={t.dexUrl} symbol={t.symbol} /></b>
                        {t.lane && LANE[t.lane] ? (
                          <span className={`sb-chip ${kelasJalur(t.lane)}`}>{t.lane === 'p6' ? '⚡ ' : t.lane === 'istimewa' ? '★ ' : ''}{LANE[t.lane]}</span>
                        ) : null}
                        <span className="sb-hunter-name sb-hist-hunter">{namaPemburu(t.strategy)}</span>
                        <span className="sb-muted">closed {hariJam(t.closedAt)}</span>
                      </div>
                      <p className="sb-hist-facts">
                        {t.openedAt ? <>In <b>{hariJam(t.openedAt)}</b></> : 'In'}
                        {t.entrySol !== null
                          ? <> · <b>{t.entrySol.toFixed(3)} SOL</b>{t.entryUsd ? <> ({uang(t.entryUsd)})</> : null}</>
                          : t.entryUsd !== null ? <> · <b>{uang(t.entryUsd)}</b></> : null}
                        {t.entryPrice ? <> at <b>{hargaKoin(t.entryPrice)}</b></> : null}
                        {t.exitPrice ? <> <span aria-hidden="true">→</span> out at <b>{hargaKoin(t.exitPrice)}</b></> : null}
                        {menit !== null && Number.isFinite(menit) && menit >= 0 ? <> · held <b>{durasi(menit)}</b></> : null}
                      </p>
                      <p className="sb-muted sb-hist-why">
                        Finished because {alasanKeluar(t.exitReason)}.
                        {t.feesUsd !== null && t.feesUsd > 0 ? <> Fees {uang(t.feesUsd)} all in.</> : null}
                      </p>
                    </div>
                    <div className="sb-hist-pnl">
                      <b className={nada(t.pnlUsd)}>{hasil(t.pnlUsd)}</b>
                      {pnlPct !== null ? <span className={`sb-hist-pct ${nada(t.pnlUsd)}`}>{persen(pnlPct)}</span> : null}
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <p className="sb-sub" style={{ marginTop: 16 }}>No trade matches those filters. The book itself is untouched — loosen a filter and it is all still here.</p>
          )}

          <div className="sb-hist-more">
            <span className="sb-muted">
              Showing {angka(terlihat.length)} of {angka(terpilih.length)}
              {props.cappedNote ? <> · {props.cappedNote}</> : null}
            </span>
            {terpilih.length > terlihat.length ? (
              <button type="button" className="sb-btn" onClick={() => setTampil((n) => n + SEHALAMAN)}>
                Show {Math.min(SEHALAMAN, terpilih.length - terlihat.length)} more · {angka(terpilih.length - terlihat.length)} older
              </button>
            ) : tampil > SEHALAMAN && terpilih.length > SEHALAMAN ? (
              <button type="button" className="sb-btn sb-btn--ghost" onClick={() => setTampil(SEHALAMAN)}>Back to the newest {SEHALAMAN}</button>
            ) : null}
          </div>
        </>
      ) : (
        <p className="sb-sub" style={{ marginTop: 10 }}>{props.emptyText}</p>
      )}
    </section>
  );
}

/**
 * The paper book, fetched whole: closed positions from the engine's own
 * payload (500 is the server's cap, said out loud if it is ever reached),
 * with the journal payload alongside only as a fallback. Refreshed gently, like the Journal, so a position
 * that closes while the page is open walks down into history by itself.
 */
export function PaperTradeHistory() {
  const [trades, setTrades] = useState<HistoryTrade[] | null>(null);
  const [capped, setCapped] = useState(false);
  const [galat, setGalat] = useState<string | null>(null);

  const ambil = useCallback(async () => {
    const [tutup, catatan] = await Promise.allSettled([
      api.positions('closed', 500),
      request<SahabatCatatan>('/sahabat/catatan', { signal: AbortSignal.timeout(4_000) }),
    ]);
    const items = tutup.status === 'fulfilled' ? tutup.value.items : [];
    const recent = catatan.status === 'fulfilled' ? catatan.value.closed : [];
    if (!items.length && !recent.length && tutup.status === 'rejected' && catatan.status === 'rejected') {
      setGalat('The engine is not answering yet, so the history cannot be read. It will fill in on its own once it wakes.');
      return;
    }
    setGalat(null);
    setCapped(items.length >= 500);
    setTrades(paperHistory(items, recent));
  }, []);

  useEffect(() => {
    void ambil();
    const t = window.setInterval(() => { if (document.visibilityState === 'visible') void ambil(); }, 30_000);
    const bangun = () => { if (document.visibilityState === 'visible') void ambil(); };
    window.addEventListener('focus', bangun);
    return () => { window.clearInterval(t); window.removeEventListener('focus', bangun); };
  }, [ambil]);

  if (trades === null) {
    return (
      <section className="sb-card" id="trade-history" aria-label="Trade history">
        <p className="sb-label">Trade history · paper</p>
        <p className="sb-sub" style={{ marginTop: 8 }}>{galat ?? 'Opening the book — every finished paper trade, newest first…'}</p>
        {galat ? <p style={{ marginTop: 14 }}><button type="button" className="sb-btn" onClick={() => void ambil()}>Try again</button></p> : null}
      </section>
    );
  }
  return (
    <TradeHistory
      trades={trades}
      mode="paper"
      cappedNote={capped ? 'the engine sends the newest 500 closed trades; anything older is still in its database' : null}
      emptyText="No paper trade has finished yet. The first position to close will land here with its entry, its exit, its result and the reason it ended."
    />
  );
}
