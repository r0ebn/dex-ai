import { useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { api, type PaperStrategyCatalog } from '../lib/api';
import { useHome } from '../hooks/useHome';
import { HUNTERS, uang, type HunterKey, type StrategyTicketSettings } from '../lib/sahabat';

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

function Kolom(props: {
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

  const nilaiEquity = equity ?? catalog?.startingEquityUsd ?? home?.startingEquity ?? 100;
  const nilaiJeda = jedaMenit ?? (catalog ? Math.round((catalog.scanIntervalSeconds / 60) * 100) / 100 : 5);
  const nilaiCadangan = cadangan ?? catalog?.allocationPreview.reserveUsd ?? 0;
  const nilaiSlippage = slippage ?? catalog?.risk.max_slippage_bps ?? 100;
  const nilaiLikuiditas = likuiditas ?? (kunciLikuiditas && settings ? Number(settings[kunciLikuiditas] ?? 25_000) : 25_000);
  const dipilih = HUNTERS.filter((h) => ikut[h.key]);
  const totalSlot = dipilih.reduce((n, h) => n + (rem[h.key].maxPositions || 0), 0);
  const modalKerja = Math.max(0, nilaiEquity - nilaiCadangan);

  const ubahRem = (key: HunterKey, field: keyof StrategyTicketSettings) => (v: number) => {
    setRem((r) => ({ ...r, [key]: { ...r[key], [field]: v } }));
    setPaham(false);
  };

  const mulai = async () => {
    const masalah: string[] = [];
    if (!dipilih.length) masalah.push('tick at least one hunter');
    if (!Number.isFinite(nilaiEquity) || nilaiEquity < 1 || nilaiEquity > 1_000_000) masalah.push('capital must be between $1 and $1,000,000');
    const jedaDetik = Math.round(nilaiJeda * 60);
    if (!Number.isFinite(jedaDetik) || jedaDetik < 30 || jedaDetik > 14_400) masalah.push('scan interval must be between 0.5 and 240 minutes');
    if (!Number.isFinite(nilaiCadangan) || nilaiCadangan < 0 || nilaiCadangan >= nilaiEquity) masalah.push('reserve must be $0 or more and smaller than the capital');
    if (!Number.isInteger(nilaiSlippage) || nilaiSlippage < 10 || nilaiSlippage > 1000) masalah.push('slippage must be a whole number from 10 to 1000 bps');
    for (const h of dipilih) {
      const r = rem[h.key];
      if (!Number.isFinite(r.takeProfitPct) || r.takeProfitPct < 1 || r.takeProfitPct > 1000) masalah.push(`${h.name} profit target must be 1% to 1000%`);
      if (!Number.isFinite(r.stopLossPct) || r.stopLossPct < 0.5 || r.stopLossPct > 90) masalah.push(`${h.name} loss brake must be 0.5% to 90%`);
      if (!Number.isFinite(r.trailingPct) || r.trailingPct < 0.5 || r.trailingPct > 90) masalah.push(`${h.name} trailing brake must be 0.5% to 90%`);
      if (!Number.isInteger(r.maxPositions) || r.maxPositions < 1 || r.maxPositions > 50) masalah.push(`${h.name} max positions must be a whole number from 1 to 50`);
      if (!Number.isFinite(r.sizeUsd) || r.sizeUsd < 1 || r.sizeUsd > 1_000_000) masalah.push(`${h.name} size per position must be $1 to $1,000,000`);
    }
    if (!paham) masalah.push('tick the box confirming this is paper mode first');
    if (masalah.length) {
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

  return (
    <section className="sb-card" aria-labelledby="tiket-h">
      <p className="sb-label">Paper session ticket</p>
      <h2 className="sb-h" id="tiket-h" style={{ marginTop: 6 }}>One wallet, your choice of hunters</h2>
      <p className="sb-sub">
        Every ticked hunter hunts from the same capital. Each hunter’s brakes are yours alone — by
        default a 20% profit target, 10% loss brake, 10% trailing brake, max 5 positions, $20 per opening.
        The Trial lane opens at half that size. This is paper mode; no real money moves.
      </p>

      {pesan ? <div className="sb-notice" role="status" style={{ marginTop: 16 }}>{pesan}</div> : null}
      {galat ? <div className="sb-notice sb-notice--error" role="alert" style={{ marginTop: 16 }}>{galat}</div> : null}

      <div className="sb-grid" style={{ marginTop: 20 }}>
        <Kolom label="Paper capital ($)" value={nilaiEquity} min={1} onChange={(v) => { setEquity(v); setPaham(false); }}
          hint={`Available for hunting: ${uang(modalKerja, 0)}`} />
        <Kolom label="Safe reserve ($)" value={nilaiCadangan} min={0} onChange={(v) => { setCadangan(v); setPaham(false); }}
          hint="The part of the capital that stays untouched" />
        <Kolom label="Scan interval (minutes)" value={nilaiJeda} step={0.5} min={0.5} onChange={(v) => { setJedaMenit(v); setPaham(false); }}
          hint="P6 still keeps watch far more often" />
        <Kolom label="Max slippage (bps)" value={nilaiSlippage} step={10} min={10} max={1000} onChange={(v) => { setSlippage(v); setPaham(false); }}
          hint="100 bps = 1% price movement" />
        {kunciLikuiditas ? (
          <Kolom label="Minimum liquidity ($)" value={nilaiLikuiditas} step={1000} min={0} onChange={(v) => { setLikuiditas(v); setPaham(false); }}
            hint="Below this, a token does not even get a look" />
        ) : null}
      </div>

      <div style={{ display: 'grid', gap: 14, marginTop: 20 }}>
        {HUNTERS.map((h) => (
          <div key={h.key} className={`sb-ticket-hunter ${ikut[h.key] ? '' : 'sb-ticket-hunter--off'}`}>
            <label className="sb-check">
              <input
                type="checkbox" checked={ikut[h.key]}
                onChange={(e) => { setIkut((s) => ({ ...s, [h.key]: e.target.checked })); setPaham(false); }}
              />
              <span><b>{h.name}</b> — {h.watak.toLowerCase()}.</span>
            </label>
            <div className="sb-grid">
              <Kolom label="Profit target (%)" value={rem[h.key].takeProfitPct} min={1} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'takeProfitPct')} />
              <Kolom label="Loss brake (%)" value={rem[h.key].stopLossPct} step={0.5} min={0.5} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'stopLossPct')} />
              <Kolom label="Trailing brake (%)" value={rem[h.key].trailingPct} step={0.5} min={0.5} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'trailingPct')} />
              <Kolom label="Max positions" value={rem[h.key].maxPositions} min={1} max={50} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'maxPositions')} />
              <Kolom label="Size per position ($)" value={rem[h.key].sizeUsd} min={1} disabled={!ikut[h.key]} onChange={ubahRem(h.key, 'sizeUsd')} />
            </div>
            {h.key === 'p6' ? (
              <p className="sb-muted" style={{ margin: 0 }}>
                P6’s temperament still works on top of these brakes: anything quiet for 10 minutes is let go,
                nothing is held longer than an hour, and three losses in a row send it to rest.
              </p>
            ) : null}
          </div>
        ))}
      </div>

      <label className="sb-check" style={{ marginTop: 20 }}>
        <input type="checkbox" checked={paham} onChange={(e) => setPaham(e.target.checked)} />
        <span>I understand this is practice with pretend money, complete with pretend fees and price movement. Real money lives on the LIVE side of the switch.</span>
      </label>

      <div className="sb-actions" style={{ marginTop: 18 }}>
        <button type="button" className="sb-btn sb-btn--primary" disabled={sibuk} onClick={() => void mulai()}>
          {sibuk ? 'Waking the hunters…' : 'Start paper session'}
        </button>
        <span className="sb-muted">
          {dipilih.length ? `${dipilih.map((h) => h.name).join(' + ')} · ${totalSlot} position ${totalSlot === 1 ? 'slot' : 'slots'} · ${uang(nilaiEquity, 0)} wallet` : 'No hunter ticked yet.'}
        </span>
      </div>
    </section>
  );
}
