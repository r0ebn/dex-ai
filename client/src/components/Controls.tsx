import { useState } from 'react';
import { api } from '../lib/api';
import { useHome } from '../hooks/useHome';

/**
 * Kendali mesin yang selalu terjangkau: berhenti biasa, berhenti darurat,
 * dan jalan lagi setelah berhenti sementara. Yang berbahaya minta dua
 * ketukan, dengan kalimat yang menjelaskan akibatnya sebelum terjadi.
 */
export function Controls() {
  const { home, refresh } = useHome();
  const [konfirmasi, setKonfirmasi] = useState<'stop' | 'darurat' | null>(null);
  const [sibuk, setSibuk] = useState(false);
  const [pesan, setPesan] = useState<string | null>(null);
  const [galat, setGalat] = useState<string | null>(null);
  if (!home) return null;

  const jalankan = async (fn: () => Promise<string>) => {
    setSibuk(true); setGalat(null); setPesan(null);
    try {
      setPesan(await fn());
      setKonfirmasi(null);
      refresh();
    } catch (err) {
      setGalat(err instanceof Error ? err.message : String(err));
    } finally {
      setSibuk(false);
    }
  };

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {pesan ? <div className="sb-notice" role="status">{pesan}</div> : null}
      {galat ? <div className="sb-notice sb-notice--error" role="alert">{galat}</div> : null}

      {konfirmasi === 'stop' ? (
        <div className="sb-notice">
          <p style={{ margin: '0 0 12px' }}>
            Stop this paper session? The engine will stop buying and stop watching positions that are still
            open. The journal and its history stay intact.
          </p>
          <div className="sb-actions">
            <button type="button" className="sb-btn" disabled={sibuk} onClick={() => void jalankan(async () => {
              await api.stopPaper();
              return 'Session stopped. The engine is resting; no more automatic buying or selling.';
            })}>Yes, stop it</button>
            <button type="button" className="sb-btn sb-btn--ghost" onClick={() => setKonfirmasi(null)}>Cancel</button>
          </div>
        </div>
      ) : konfirmasi === 'darurat' ? (
        <div className="sb-notice sb-notice--error">
          <p style={{ margin: '0 0 12px' }}>
            An emergency stop freezes the engine on the spot — no new buys until you start it again
            yourself. Use this if something feels wrong.
          </p>
          <div className="sb-actions">
            <button type="button" className="sb-btn sb-btn--danger-solid" disabled={sibuk} onClick={() => void jalankan(async () => {
              await api.emergencyStop({ reason: 'Emergency stop from the Sahabat dashboard' });
              return 'The engine is frozen. It will not buy anything until you start it again.';
            })}>Freeze the engine now</button>
            <button type="button" className="sb-btn sb-btn--ghost" onClick={() => setKonfirmasi(null)}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="sb-actions">
          {home.paused ? (
            <button type="button" className="sb-btn sb-btn--primary" disabled={sibuk} onClick={() => void jalankan(async () => {
              const r = await api.resumeTrading();
              return r.paused
                ? 'The engine is still held back by its technical guard; try again in a little while.'
                : 'The engine is running again. The hunters are back on watch.';
            })}>Start the engine again</button>
          ) : null}
          {home.running ? (
            <button type="button" className="sb-btn" disabled={sibuk} onClick={() => setKonfirmasi('stop')}>
              Stop the session
            </button>
          ) : null}
          <button type="button" className="sb-btn sb-btn--danger" disabled={sibuk} onClick={() => setKonfirmasi('darurat')}>
            Emergency stop
          </button>
        </div>
      )}
    </div>
  );
}
