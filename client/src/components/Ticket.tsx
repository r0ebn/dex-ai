import { useEffect, useMemo, useState } from 'react';
import { api, type PaperStrategyCatalog } from '../lib/api';
import { useHome } from '../hooks/useHome';
import { HUNTERS, uang, type HunterKey, type StrategyTicketSettings } from '../lib/sahabat';
import { BrakeBar } from './BrakeBar';
import { HunterRow, NumField, TicketFold, rapi, remRingkas } from './TicketParts';

/**
 * Tiket mulai latihan (keputusan pemilik 11 Des): SATU dompet bersama, centang
 * pemburu yang ikut, dan rem milik pemilik sendiri per strategi — bawaan target
 * untung 20% / rem rugi 10% / rem pengikut 10%, maks 5 posisi, buka $20,
 * termasuk P6. Tidak ada kolom rem kerugian harian: rem rugi per posisi
 * yang menjaga.
 *
 * Bentuk kiriman: POST /api/paper/start yang lama ({startingEquityUsd,
 * strategyKeys}) diperluas strategySettings sesuai KONTRAK.md. Kolom lama
 * yang masih perlu (jeda pindai, cadangan, slippage, likuiditas minimum
 * bila server punya kolomnya) ditulis lewat PATCH /api/settings hanya bila
 * diubah, persis cara tiket lama.
 */
const BAWAAN: StrategyTicketSettings = { takeProfitPct: 20, stopLossPct: 10, trailingPct: 10, maxPositions: 5, sizeUsd: 20 };

/**
 * A wallet whose arithmetic connects in your head (11 Dec 2026).
 * The brakes above are his and do not move: 3 hunters × 5 positions × $20
 * is $300 if every slot fills at full size, so the factory $100 with a $25
 * reserve promised fifteen slots a wallet could never pay for. $310 is
 * that $300 plus $10 of headroom, because pretend buys are not free — the
 * engine charges the modelled swap and priority fee on top of each $20
 * (about $0.07 a position at the seeded rates) and the 100% exposure cap
 * counts cost basis, fees included, so an exact $300 would shave the last
 * positions. Trial openings at half size only ever spend less.
 *
 * The reserve default is $0 because of how the engine actually works, read
 * in server/src/execution/paper.ts: a ticketed session allocates with
 * reserve_capital_usd forced to 0 — the global reserve, exposure and
 * equal-share budget of the pre-2.0 book deliberately do not also apply,
 * or the ticket could never be used as filled in. A $25 "untouched"
 * reserve on this form would therefore be a lie; the field stays, honestly
 * labelled, for the older unticketed book it still guards.
 *
 * Only the untouched factory pair is re-opened aligned. Any other saved
 * pair is the owner's own choice and is shown exactly as saved, and
 * nothing here writes to saved settings until he starts the session with
 * the numbers in front of him.
 */
export const TICKET_DEFAULT_CAPITAL_USD = 310;

export function openingWallet(saved: { capitalUsd: number; reserveUsd: number }): { capitalUsd: number; reserveUsd: number } {
  const factory = saved.capitalUsd === 100 && saved.reserveUsd === 25;
  return factory ? { capitalUsd: TICKET_DEFAULT_CAPITAL_USD, reserveUsd: 0 } : saved;
}

/** Kunci strategi di server bisa lebih panjang dari kunci kontrak; katalog yang menang. */
function kunciServer(key: HunterKey, catalog: PaperStrategyCatalog | null): string {
  const items = catalog?.items ?? [];
  const cocok =
    items.find((i) => i.key === key) ??
    items.find((i) => {
      const k = i.key.toLowerCase();
      return key === 'p6' ? k.includes('p6') : key === 'momentum' ? k.includes('momentum') : k.includes('new');
    });
  return cocok?.key ?? key;
}


export function Ticket() {
  const { home, refresh } = useHome();
  const [catalog, setCatalog] = useState<PaperStrategyCatalog | null>(null);
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [editable, setEditable] = useState<string[]>([]);
  const [ikut, setIkut] = useState<Record<HunterKey, boolean>>({ new_token: true, momentum: true, p6: true });
  const [rem, setRem] = useState<Record<HunterKey, StrategyTicketSettings>>({
    new_token: { ...BAWAAN }, momentum: { ...BAWAAN }, p6: { ...BAWAAN },
  });
  const [equity, setEquity] = useState<number | null>(null);
  const [jedaMenit, setJedaMenit] = useState<number | null>(null);
  const [cadangan, setCadangan] = useState<number | null>(null);
  const [slippage, setSlippage] = useState<number | null>(null);
  const [likuiditas, setLikuiditas] = useState<number | null>(null);
  const [paham, setPaham] = useState(false);
  const [sibuk, setSibuk] = useState(false);
  const [pesan, setPesan] = useState<string | null>(null);
  const [galat, setGalat] = useState<string | null>(null);
  // Every fold starts closed: capital, switches and the start bar are the
  // whole first screen. A fold the validation complains about opens itself.
  const [buka, setBuka] = useState<Record<HunterKey, boolean>>({ new_token: false, momentum: false, p6: false });
  const [bukaLanjutan, setBukaLanjutan] = useState(false);

  useEffect(() => {
    let hidup = true;
    api.paperStrategies().then((c) => { if (hidup) setCatalog(c); }).catch(() => undefined);
    api.settings().then((s) => { if (hidup) { setSettings(s.settings); setEditable(s.editable); } }).catch(() => undefined);
    return () => { hidup = false; };
  }, []);

  // Kolom likuiditas minimum hanya tampil bila server memang punya setelannya.
  const kunciLikuiditas = useMemo(
    () => editable.find((k) => /liquidity/.test(k) && /min/.test(k)) ?? editable.find((k) => /min.*liquidity|liquidity.*min/.test(k)) ?? null,
    [editable],
  );

  const dompetAwal = catalog
    ? openingWallet({ capitalUsd: catalog.startingEquityUsd, reserveUsd: catalog.allocationPreview.reserveUsd })
    : null;
  const nilaiEquity = equity ?? dompetAwal?.capitalUsd ?? home?.startingEquity ?? TICKET_DEFAULT_CAPITAL_USD;
  const nilaiJeda = jedaMenit ?? (catalog ? Math.round((catalog.scanIntervalSeconds / 60) * 100) / 100 : 5);
  const nilaiCadangan = cadangan ?? dompetAwal?.reserveUsd ?? 0;
  const nilaiSlippage = slippage ?? catalog?.risk.max_slippage_bps ?? 100;
  const nilaiLikuiditas = likuiditas ?? (kunciLikuiditas && settings ? Number(settings[kunciLikuiditas] ?? 25_000) : 25_000);
  const dipilih = HUNTERS.filter((h) => ikut[h.key]);
  const totalSlot = dipilih.reduce((n, h) => n + (rem[h.key].maxPositions || 0), 0);
  // Every ticked slot at full ticket size, live as the numbers are typed —
  // the one line that keeps the wallet honest about the slots it promises.
  const totalPenuh = dipilih.reduce(
    (n, h) => n + (Number.isFinite(rem[h.key].maxPositions) && Number.isFinite(rem[h.key].sizeUsd)
      ? rem[h.key].maxPositions * rem[h.key].sizeUsd
      : 0),
    0,
  );
  const seragam = dipilih.length > 0
    && dipilih.every((h) => rem[h.key].maxPositions === rem[dipilih[0].key].maxPositions && rem[h.key].sizeUsd === rem[dipilih[0].key].sizeUsd);
  const selisih = nilaiEquity - totalPenuh;

  const ubahRem = (key: HunterKey, field: keyof StrategyTicketSettings) => (v: number) => {
    setRem((r) => ({ ...r, [key]: { ...r[key], [field]: v } }));
    setPaham(false);
  };

  const mulai = async () => {
    const masalah: string[] = [];
    const salahPemburu = new Set<HunterKey>();
    let salahLanjutan = false;
    const keluhLanjutan = (m: string) => { masalah.push(m); salahLanjutan = true; };
    const keluhPemburu = (k: HunterKey, m: string) => { masalah.push(m); salahPemburu.add(k); };
    if (!dipilih.length) masalah.push('tick at least one hunter');
    if (!Number.isFinite(nilaiEquity) || nilaiEquity < 1 || nilaiEquity > 1_000_000) masalah.push('capital must be between $1 and $1,000,000');
    const jedaDetik = Math.round(nilaiJeda * 60);
    if (!Number.isFinite(jedaDetik) || jedaDetik < 30 || jedaDetik > 14_400) keluhLanjutan('scan interval must be between 0.5 and 240 minutes');
    if (!Number.isFinite(nilaiCadangan) || nilaiCadangan < 0 || nilaiCadangan >= nilaiEquity) keluhLanjutan('reserve must be $0 or more and smaller than the capital');
    if (!Number.isInteger(nilaiSlippage) || nilaiSlippage < 10 || nilaiSlippage > 1000) keluhLanjutan('slippage must be a whole number from 10 to 1000 bps');
    for (const h of dipilih) {
      const r = rem[h.key];
      if (!Number.isFinite(r.takeProfitPct) || r.takeProfitPct < 1 || r.takeProfitPct > 1000) keluhPemburu(h.key, `${h.name} profit target must be 1% to 1000%`);
      if (!Number.isFinite(r.stopLossPct) || r.stopLossPct < 0.5 || r.stopLossPct > 90) keluhPemburu(h.key, `${h.name} loss brake must be 0.5% to 90%`);
      if (!Number.isFinite(r.trailingPct) || r.trailingPct < 0.5 || r.trailingPct > 90) keluhPemburu(h.key, `${h.name} trailing brake must be 0.5% to 90%`);
      if (!Number.isInteger(r.maxPositions) || r.maxPositions < 1 || r.maxPositions > 50) keluhPemburu(h.key, `${h.name} max positions must be a whole number from 1 to 50`);
      if (!Number.isFinite(r.sizeUsd) || r.sizeUsd < 1 || r.sizeUsd > 1_000_000) keluhPemburu(h.key, `${h.name} size per position must be $1 to $1,000,000`);
    }
    if (!paham) masalah.push('tick the box confirming this is paper mode first');
    if (masalah.length) {
      // Never complain about a number the reader cannot see: the folds that
      // hold the offending fields open themselves, beside the message.
      if (salahPemburu.size) setBuka((b) => ({ ...b, ...Object.fromEntries([...salahPemburu].map((k) => [k, true])) }));
      if (salahLanjutan) setBukaLanjutan(true);
      setGalat(`Check the ticket: ${masalah.join('; ')}.`);
      return;
    }

    // Hanya yang berubah yang ditulis balik, seperti tiket lama. Modal dan
    // cadangan dipaku bersama supaya server tidak menskalakan ulang diam-diam;
    // batas slot global lama disamakan dengan jumlah slot para pemburu supaya
    // tidak mencekik tiket ini, dan ukuran posisi global dipaku ke yang terbesar.
    const patch: Record<string, unknown> = {};
    if (catalog) {
      if (nilaiEquity !== catalog.startingEquityUsd || nilaiCadangan !== catalog.allocationPreview.reserveUsd) {
        patch.total_capital_usd = nilaiEquity;
        patch.paper_starting_equity_usd = nilaiEquity;
        patch.reserve_capital_usd = nilaiCadangan;
      }
      if (jedaDetik !== catalog.scanIntervalSeconds) patch.scan_interval_seconds = jedaDetik;
      if (nilaiSlippage !== catalog.risk.max_slippage_bps) patch.max_slippage_bps = nilaiSlippage;
      // Sesi bertiket: slot dan ukuran per strategi menang atas global lama
      // (API-FINAL), jadi batas global tidak perlu disentuh.
    }
    if (kunciLikuiditas && settings && nilaiLikuiditas !== Number(settings[kunciLikuiditas])) {
      patch[kunciLikuiditas] = nilaiLikuiditas;
    }

    const strategySettings: Record<string, StrategyTicketSettings> = {};
    for (const h of dipilih) strategySettings[kunciServer(h.key, catalog)] = rem[h.key];

    setSibuk(true); setGalat(null); setPesan(null);
    try {
      if (Object.keys(patch).length) await api.patchSettings(patch);
      const hasilMulai = await api.startPaper({
        startingEquityUsd: nilaiEquity,
        strategyKeys: dipilih.map((h) => kunciServer(h.key, catalog)),
        strategySettings,
      });
      setPesan(
        `Paper session started. ${dipilih.map((h) => h.name).join(' + ')} hunting from one ${uang(nilaiEquity, 0)} wallet` +
          (hasilMulai.archivedPositions ? `; ${hasilMulai.archivedPositions} old ${hasilMulai.archivedPositions === 1 ? 'position was' : 'positions were'} archived into the previous session.` : '.'),
      );
      setPaham(false);
      refresh();
    } catch (err) {
      setGalat(err instanceof Error ? err.message : String(err));
    } finally {
      setSibuk(false);
    }
  };

  const ringkasLanjutan =
    `scan every ${rapi(nilaiJeda)} min · slippage ${rapi(nilaiSlippage)} bps · reserve ${uang(nilaiCadangan, 0)}` +
    (kunciLikuiditas ? ` · liquidity ≥ ${uang(nilaiLikuiditas, 0)}` : '');

  return (
    <section className="sb-card sb-tk" aria-labelledby="tiket-h">
      <div className="sb-tk-head">
        <div>
          <p className="sb-label">Paper session ticket</p>
          <h2 className="sb-h" id="tiket-h" style={{ marginTop: 6 }}>One wallet, your choice of hunters</h2>
        </div>
        <p className="sb-sub sb-tk-head-note">
          Your brakes alone — 20% profit target · 10% loss brake · 10% trailing by default, the
          Trial lane at half size. Start exactly as it is, or tune anything first.
        </p>
      </div>

      {home?.rpcConfigured === false ? (
        <p className="sb-tk-rpc" role="status">
          <b>One thing first:</b> without its own free RPC key the engine can watch with New Token and
          Momentum, but not buy with them — P6 hunts either way. <a href="#rpc-key">The two-minute fix is just below.</a>
        </p>
      ) : null}

      <div className="sb-tk-body">
        <div className="sb-tk-money">
          <label className="sb-field">
            Paper capital
            <span className="sb-tk-amount">
              <span aria-hidden="true">$</span>
              <input
                className="sb-input" type="number" inputMode="decimal" min={1} aria-label="Paper capital in dollars"
                value={Number.isFinite(nilaiEquity) ? nilaiEquity : ''}
                onChange={(e) => { setEquity(e.target.valueAsNumber); setPaham(false); }}
              />
            </span>
            <small>The whole wallet hunts; brakes are per position</small>
          </label>
          {dipilih.length && totalPenuh > 0 ? (
            <p className="sb-tk-math" role="status">
              <b>The arithmetic, out loud:</b>{' '}
              {seragam
                ? <>{dipilih.length} {dipilih.length === 1 ? 'hunter' : 'hunters'} × {rem[dipilih[0].key].maxPositions} positions × {uang(rem[dipilih[0].key].sizeUsd, 0)} = <b>{uang(totalPenuh, 0)}</b> if every slot fills at full size.</>
                : <>every ticked slot filled at full size is <b>{uang(totalPenuh, 0)}</b>.</>}{' '}
              {selisih > 0
                ? <><b>{uang(selisih, 0)}</b> left over for pretend fees and price movement, and Trial opens at half size — the slots are a real promise, not decoration.</>
                : selisih === 0
                  ? <>Exactly this wallet, so pretend fees will shave the last position a little.</>
                  : <>That is <b>{uang(-selisih, 0)}</b> more than this wallet, so the last slots open smaller or wait for cash to free up. Nothing breaks — but not every slot can be full at once.</>}
            </p>
          ) : (
            <p className="sb-tk-math">Switch a hunter on and the arithmetic appears here — what every slot would cost at full size, against this wallet.</p>
          )}
        </div>

        <div className="sb-tk-hunters" role="group" aria-label="Who hunts this session, and their brakes">
          {HUNTERS.map((h) => (
            <HunterRow
              key={h.key}
              hunterKey={h.key}
              name={h.name}
              watak={h.watak}
              brakes={remRingkas(rem[h.key])}
              slots={`${rapi(rem[h.key].maxPositions)} × ${uang(rem[h.key].sizeUsd, 0)}`}
              on={ikut[h.key]}
              onToggle={(on) => { setIkut((s) => ({ ...s, [h.key]: on })); setPaham(false); }}
              open={buka[h.key]}
              onOpen={(open) => setBuka((b) => ({ ...b, [h.key]: open }))}
              panelId={`tiket-paper-${h.key}`}
            >
              <div className="sb-grid sb-tk-fields">
                <NumField label="Profit target (%)" value={rem[h.key].takeProfitPct} min={1} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'takeProfitPct')} />
                <NumField label="Loss brake (%)" value={rem[h.key].stopLossPct} step={0.5} min={0.5} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'stopLossPct')} />
                <NumField label="Trailing brake (%)" value={rem[h.key].trailingPct} step={0.5} min={0.5} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'trailingPct')} />
                <NumField label="Max positions" value={rem[h.key].maxPositions} min={1} max={50} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'maxPositions')} />
                <NumField label="Size per position ($)" value={rem[h.key].sizeUsd} min={1} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'sizeUsd')} />
              </div>
              {ikut[h.key] ? (
                <BrakeBar
                  preview
                  input={{
                    takeProfitPct: rem[h.key].takeProfitPct,
                    stopLossPct: rem[h.key].stopLossPct,
                    trailingPct: rem[h.key].trailingPct,
                  }}
                />
              ) : (
                <p className="sb-muted" style={{ margin: 0 }}>{h.name} is resting this session, so these numbers wait with it. Switch it on to change them.</p>
              )}
              {h.key === 'p6' ? (
                <p className="sb-muted" style={{ margin: 0 }}>
                  P6’s temperament still works on top of these brakes: anything quiet for 10 minutes is let go,
                  nothing is held longer than an hour, and three losses in a row send it to rest.
                </p>
              ) : null}
            </HunterRow>
          ))}

          <TicketFold
            title="Advanced settings"
            summary={ringkasLanjutan}
            open={bukaLanjutan}
            onOpen={setBukaLanjutan}
            panelId="tiket-paper-lanjutan"
          >
            <div className="sb-grid sb-tk-fields">
              <NumField label="Scan interval (minutes)" value={nilaiJeda} step={0.5} min={0.5} onChange={(v) => { setJedaMenit(v); setPaham(false); }}
                hint="P6 still keeps watch far more often" />
              <NumField label="Max slippage (bps)" value={nilaiSlippage} step={10} min={10} max={1000} onChange={(v) => { setSlippage(v); setPaham(false); }}
                hint="100 bps = 1% price movement" />
              {kunciLikuiditas ? (
                <NumField label="Minimum liquidity ($)" value={nilaiLikuiditas} step={1000} min={0} onChange={(v) => { setLikuiditas(v); setPaham(false); }}
                  hint="Below this, a token does not even get a look" />
              ) : null}
              <NumField label="Safe reserve ($)" value={nilaiCadangan} min={0} onChange={(v) => { setCadangan(v); setPaham(false); }}
                hint="Ticket hunters are not held back by this — it only guards the older, unticketed book" />
            </div>
          </TicketFold>
        </div>
      </div>

      {/* The start bar travels with the reader (sticky, sahabat.css): folds
          open above it, the button never scrolls away, and a complaint
          about the ticket lands here, beside the button that raised it. */}
      <div className="sb-tk-bar">
        {pesan ? <div className="sb-notice" role="status">{pesan}</div> : null}
        {galat ? <div className="sb-notice sb-notice--error" role="alert">{galat}</div> : null}
        <div className="sb-tk-bar-row">
          <label className="sb-check sb-tk-confirm">
            <input type="checkbox" checked={paham} onChange={(e) => setPaham(e.target.checked)} />
            <span>I understand this is practice with pretend money, pretend fees and price movement included. Real money lives on the LIVE side of the switch.</span>
          </label>
          <div className="sb-tk-go">
            <span className="sb-tk-summary">
              {dipilih.length ? `${dipilih.map((h) => h.name).join(' + ')} · ${totalSlot} ${totalSlot === 1 ? 'slot' : 'slots'} · ${uang(nilaiEquity, 0)}` : 'No hunter switched on yet.'}
            </span>
            <button type="button" className="sb-btn sb-btn--primary sb-tk-start" disabled={sibuk} onClick={() => void mulai()}>
              {sibuk ? 'Waking the hunters…' : 'Start paper session'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
