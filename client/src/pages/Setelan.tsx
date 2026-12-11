import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, auth, request, setCsrfToken, type SettingsResponse } from '../lib/api';
import { angka, persen, sejak, type SahabatBrain, type SahabatCatatan } from '../lib/sahabat';
import { Controls } from '../components/Controls';

/** Yang disentuh pemilik di depan; sisanya terlipat. Rem kerugian harian sudah pensiun. */
const DEPAN = ['buy_score_threshold', 'scan_interval_seconds', 'max_slippage_bps'];
const SEMBUNYI = /daily_loss|drawdown|live_trading|trading_mode|system_paused/;

const NAMA: Record<string, string> = {
  buy_score_threshold: 'Elite threshold (score)',
  scan_interval_seconds: 'Scan interval (minutes)',
  max_slippage_bps: 'Max slippage (bps)',
  total_capital_usd: 'Total capital ($)',
  paper_starting_equity_usd: 'Paper starting capital ($)',
  reserve_capital_usd: 'Safe reserve ($)',
  max_position_usd: 'Largest position size ($)',
  max_open_positions: 'Total position slots',
  take_profit_pct: 'Old profit target (%)',
  stop_loss_pct: 'Old loss brake (%)',
  trailing_stop_pct: 'Old trailing brake (%)',
};

const namaManusia = (k: string) =>
  NAMA[k] ?? k.replace(/_usd$/, ' ($)').replace(/_pct$/, ' (%)').replace(/_seconds$/, ' (seconds)').replace(/_/g, ' ');

export function Setelan() {
  const [authOn, setAuthOn] = useState(false);
  useEffect(() => { auth.session().then((x) => setAuthOn(Boolean(x.authEnabled))).catch(() => undefined); }, []);
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [galat, setGalat] = useState<string | null>(null);
  const [pesan, setPesan] = useState<string | null>(null);
  const [sibuk, setSibuk] = useState(false);
  const [lama, setLama] = useState('');
  const [baru, setBaru] = useState('');
  const [otak, setOtak] = useState<SahabatBrain | null>(null);
  const [kuota, setKuota] = useState<SahabatCatatan['usage'] | null>(null);

  const ambil = useCallback(async () => {
    try {
      const s = await api.settings();
      setData(s);
      setDraft({ ...s.settings });
      setGalat(null);
    } catch (err) {
      setGalat(err instanceof Error ? err.message : String(err));
    }
  }, []);
  useEffect(() => { void ambil(); }, [ambil]);
  // Keadaan mesin dan kuota penjaga, dari endpoint baca-saja yang sudah ada.
  // Gagal ambil tidak apa-apa: kartu-kartunya berkata jujur, setelan tetap jalan.
  useEffect(() => {
    let hidup = true;
    void request<SahabatBrain>('/sahabat/brain', { signal: AbortSignal.timeout(4_000) })
      .then((b) => { if (hidup) setOtak(b); }).catch(() => undefined);
    void request<SahabatCatatan>('/sahabat/catatan', { signal: AbortSignal.timeout(4_000) })
      .then((c) => { if (hidup) setKuota(c.usage); }).catch(() => undefined);
    return () => { hidup = false; };
  }, []);

  const berubah: Record<string, unknown> = {};
  if (data) for (const k of data.editable) if (JSON.stringify(draft[k]) !== JSON.stringify(data.settings[k])) berubah[k] = draft[k];

  const simpan = async () => {
    if (!Object.keys(berubah).length) return;
    setSibuk(true); setGalat(null); setPesan(null);
    try {
      await api.patchSettings(berubah);
      setPesan(`${Object.keys(berubah).length} ${Object.keys(berubah).length === 1 ? 'setting' : 'settings'} saved. Per-hunter brakes are still set on the ticket when a session starts.`);
      await ambil();
    } catch (err) {
      setGalat(err instanceof Error ? err.message : String(err));
    } finally { setSibuk(false); }
  };

  const gantiSandi = async () => {
    setSibuk(true); setGalat(null); setPesan(null);
    try {
      const s = await auth.changePassphrase(lama, baru);
      setCsrfToken(s.csrfToken);
      setLama(''); setBaru('');
      setPesan('Owner password changed. Other sessions have been signed out.');
    } catch (err) {
      setGalat(err instanceof Error ? err.message : String(err));
    } finally { setSibuk(false); }
  };

  const kolom = (key: string) => {
    const v = draft[key];
    if (typeof v === 'boolean') {
      return (
        <label className="sb-check" key={key}>
          <input type="checkbox" checked={v} onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.checked }))} />
          <span>{namaManusia(key)}</span>
        </label>
      );
    }
    if (typeof v === 'number') {
      const menit = key === 'scan_interval_seconds';
      return (
        <label className="sb-field" key={key}>
          {namaManusia(key)}
          <input
            className="sb-input" type="number" inputMode="decimal" step={menit ? 0.5 : 'any'}
            value={menit ? Math.round((v / 60) * 100) / 100 : v}
            onChange={(e) => {
              const n = e.target.valueAsNumber;
              setDraft((d) => ({ ...d, [key]: menit && Number.isFinite(n) ? Math.round(n * 60) : n }));
            }}
          />
          {key === 'buy_score_threshold' ? <small>72 by default. The Trial lane starts 4 points below it; below that, nothing is bought.</small> : null}
          {key === 'max_slippage_bps' ? <small>100 bps = 1% price movement.</small> : null}
        </label>
      );
    }
    if (typeof v === 'string') {
      return (
        <label className="sb-field" key={key}>
          {namaManusia(key)}
          <input className="sb-input" value={v} onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))} />
        </label>
      );
    }
    return null;
  };

  const lanjutan = (data?.editable ?? []).filter((k) => !DEPAN.includes(k) && !SEMBUNYI.test(k));

  return (
    <div className="sb-page">
      <section>
        <p className="sb-greet">Settings</p>
        <h1 className="sb-sentence">Only what you need to touch.</h1>
        <p className="sb-sub">
          Each hunter’s brakes live on the session-start ticket, and day or night is the switch
          up in the header. Here is the Elite threshold, the scan rhythm, and a quiet look at the
          engine itself. The rest stays neatly folded below. Paper and live share these brains; the big switch at the top decides which money they hunt with.
        </p>
      </section>

      {pesan ? <div className="sb-notice" role="status">{pesan}</div> : null}
      {galat ? <div className="sb-notice sb-notice--error" role="alert">{galat}</div> : null}


      <div className="sb-duo">
      <section className="sb-card" aria-label="Main settings">
        <h2 className="sb-h">Rhythm and threshold</h2>
        {data ? (
          <>
            <div className="sb-grid" style={{ marginTop: 16 }}>
              {DEPAN.filter((k) => data.editable.includes(k)).map(kolom)}
            </div>
            <div className="sb-actions" style={{ marginTop: 18 }}>
              <button type="button" className="sb-btn sb-btn--primary" disabled={sibuk || !Object.keys(berubah).length} onClick={() => void simpan()}>
                {Object.keys(berubah).length ? `Save ${Object.keys(berubah).length} ${Object.keys(berubah).length === 1 ? 'change' : 'changes'}` : 'No changes'}
              </button>
            </div>
          </>
        ) : (
          <p className="sb-sub">The engine settings cannot be read yet — <button type="button" className="sb-btn sb-btn--ghost" onClick={() => void ambil()}>Try again</button></p>
        )}
      </section>
      <section className="sb-card" aria-label="Engine at a glance">
        <h2 className="sb-h">The engine, at a glance</h2>
        {otak ? (
          <div className="sb-rows" style={{ marginTop: 8 }}>
            <div className="sb-row">
              <div className="sb-grow"><b>Paper session</b><div className="sb-muted">{otak.running ? 'Hunting right now — Home has the live picture.' : 'Resting. Nothing trades until you start a session.'}</div></div>
              <b>{otak.running ? (otak.paused ? 'Paused' : 'Running') : 'Stopped'}</b>
            </div>
            <div className="sb-row">
              <div className="sb-grow"><b>Market season</b><div className="sb-muted">{otak.season.caution ? 'Caution weather — the Trial lane rests, only the cleanest pass.' : 'Ordinary weather — all lanes may hunt.'}</div></div>
              <b>{otak.season.label}{otak.season.solChangeH24 !== null ? ` · SOL ${persen(otak.season.solChangeH24)}` : ''}</b>
            </div>
            <div className="sb-row">
              <div className="sb-grow"><b>Last scan</b><div className="sb-muted">{otak.scan.scored !== null ? `${angka(otak.scan.scored)} tokens scored in the latest round.` : 'No round recorded yet.'}</div></div>
              <b>{otak.scan.lastScanAt ? sejak(otak.scan.lastScanAt) : '—'}</b>
            </div>
            <div className="sb-row">
              <div className="sb-grow"><b>Gates in force</b><div className="sb-muted">Below the Trial floor, nothing is bought at all.</div></div>
              <b>Elite {angka(otak.thresholds.elite)}+ · Trial {angka(otak.thresholds.trialFloor)}+</b>
            </div>
            <div className="sb-row">
              <div className="sb-grow"><b>Hunters</b><div className="sb-muted">Who is ticked on for the session.</div></div>
              <b>{otak.hunters.filter((h) => h.enabled).map((h) => h.name).join(' · ') || 'None ticked'}</b>
            </div>
          </div>
        ) : (
          <p className="sb-sub" style={{ marginTop: 10 }}>The engine’s current state cannot be read right now. Your settings still work.</p>
        )}
      </section>
      </div>

      <div className="sb-duo">
      <section className="sb-card sb-card--soft" aria-label="Guards and quotas">
        <h2 className="sb-h">Guards &amp; quotas</h2>
        <p className="sb-sub">RugCheck, Solana Tracker and the X narrative only speak for candidates that already passed everything else, so their quotas stay small.</p>
        {kuota === null ? (
          <p className="sb-sub" style={{ marginTop: 10 }}>Usage cannot be read right now.</p>
        ) : kuota.length ? (
          <div className="sb-rows" style={{ marginTop: 8 }}>
            {kuota.map((u) => (
              <div className="sb-row" key={u.provider}>
                <div className="sb-grow"><b>{u.provider}</b>{u.note ? <div className="sb-muted">{u.note}</div> : null}</div>
                <div className="sb-muted" style={{ textAlign: 'right' }}><b style={{ color: 'var(--heading)' }}>{angka(u.callsToday)}</b> today · {angka(u.callsMonth)} this month</div>
              </div>
            ))}
          </div>
        ) : (
          <p className="sb-sub" style={{ marginTop: 10 }}>No guard calls recorded yet — the first clean candidate will wake them.</p>
        )}
      </section>

      <section className="sb-card sb-card--soft" aria-label="About this engine">
        <h2 className="sb-h">About this engine</h2>
        <p className="sb-sub">
          DEX AI 2.0 — paper trading on Solana, one wallet, three hunters. New Token and Momentum
          propose, P6 catches the explosion itself, and one strict brain decides: behaviour first,
          guards second, gates last. Everything it turns away is still written down, so each week
          the data — not a feeling — says who earned a bigger share.
        </p>
        <div className="sb-actions" style={{ marginTop: 18 }}>
          <Link to="/brain" className="sb-btn" style={{ textDecoration: 'none' }}>Watch it think</Link>
          <Link to="/catatan" className="sb-btn sb-btn--ghost" style={{ textDecoration: 'none' }}>This week’s record</Link>
          <Link to="/" className="sb-btn sb-btn--ghost" style={{ textDecoration: 'none' }}>Start a session</Link>
        </div>
        <p className="sb-muted" style={{ marginTop: 16 }}>The PAPER | LIVE switch at the top is the only mode control — there is deliberately no second one hiding here.</p>
      </section>
      </div>


      {data && lanjutan.length ? (
        <details className="sb-fold">
          <summary>Advanced — rarely touched</summary>
          <div className="sb-fold-body">
            <p className="sb-muted" style={{ margin: 0 }}>
              Old values and the engine’s technical guards. The session-start ticket overrides what matters,
              so leave these alone unless you are really tinkering.
            </p>
            <div className="sb-grid">{lanjutan.map(kolom)}</div>
            <div className="sb-actions">
              <button type="button" className="sb-btn" disabled={sibuk || !Object.keys(berubah).length} onClick={() => void simpan()}>
                Save changes
              </button>
            </div>
          </div>
        </details>
      ) : null}

      <section className="sb-card sb-card--soft" aria-label="Controls and security">
        <h2 className="sb-h">Controls & security</h2>
        <div style={{ margin: '16px 0 22px' }}><Controls /></div>
        {authOn ? (<>
        <div className="sb-grid">
          <label className="sb-field">
            Current password
            <input className="sb-input" type="password" autoComplete="current-password" value={lama} onChange={(e) => setLama(e.target.value)} />
          </label>
          <label className="sb-field">
            New password
            <input className="sb-input" type="password" autoComplete="new-password" value={baru} onChange={(e) => setBaru(e.target.value)} />
          </label>
        </div>
        <div className="sb-actions" style={{ marginTop: 16 }}>
          <button type="button" className="sb-btn" disabled={sibuk || !lama || baru.length < 12} onClick={() => void gantiSandi()}>
            Change password
          </button>
          <button
            type="button" className="sb-btn sb-btn--ghost"
            onClick={() => void auth.logout().catch(() => undefined).finally(() => window.location.reload())}
          >
            Sign out
          </button>
          <span className="sb-muted">New password: at least 12 characters.</span>
        </div>
        </>) : (
          <p className="sb-muted" style={{ margin: 0 }}>
            Sign-in is off: this dashboard opens directly on this machine (loopback). Exposing the server
            beyond your own computer? Start it with <code>OWNER_AUTH_ENABLED=true</code> and an owner password,
            and the full sign-in comes back. The wallet key is encrypted either way, and its password is
            asked once when live trading starts.
          </p>
        )}
      </section>
    </div>
  );
}
