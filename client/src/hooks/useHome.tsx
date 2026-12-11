import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { request } from '../lib/api';
import type { SahabatHome } from '../lib/sahabat';

/**
 * Saldo hidup Sahabat. Jalur utama: server mendorong keadaan lewat SSE
 * (/api/sahabat/stream, event "state"). Bila aliran itu tidak ada atau putus,
 * UI jatuh anggun ke polling ber-timeout 3,5 detik tiap 4 detik dan mencoba
 * aliran lagi tiap menit. Fokus/visibility selalu memicu ambil ulang, dan
 * angka terakhir yang baik tidak pernah dibuang gara-gara satu panggilan gagal.
 */
interface HomeState {
  home: SahabatHome | null;
  /** Kapan payload terakhir diterima (jam peramban), untuk "diperbarui x detik lalu". */
  receivedAt: number | null;
  live: boolean;
  error: string | null;
  refresh: () => void;
}

const Ctx = createContext<HomeState>({ home: null, receivedAt: null, live: false, error: null, refresh: () => undefined });

export function useHome(): HomeState {
  return useContext(Ctx);
}

/** Detik berjalan, untuk indikator segar dan hitung mundur P6. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function HomeProvider({ children }: { children: ReactNode }) {
  const [home, setHome] = useState<SahabatHome | null>(null);
  const [receivedAt, setReceivedAt] = useState<number | null>(null);
  const [live, setLive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const liveRef = useRef(false);

  const accept = useCallback((data: SahabatHome) => {
    setHome(data);
    setReceivedAt(Date.now());
    setError(null);
  }, []);

  const poll = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      accept(await request<SahabatHome>('/sahabat/home', { signal: AbortSignal.timeout(3_500) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
    }
  }, [accept]);

  useEffect(() => {
    let closed = false;
    let source: EventSource | null = null;
    let sseTimer: number | undefined;
    let retryTimer: number | undefined;

    const stopStream = () => {
      source?.close();
      source = null;
      liveRef.current = false;
      setLive(false);
    };

    const connect = () => {
      if (closed || source) return;
      try {
        source = new EventSource('/api/sahabat/stream');
      } catch {
        return;
      }
      // Aliran yang diam lebih dari 8 detik sejak dibuka dianggap belum ada;
      // polling mengambil alih dan aliran dicoba lagi semenit kemudian.
      sseTimer = window.setTimeout(() => {
        if (!liveRef.current) {
          stopStream();
          retryTimer = window.setTimeout(connect, 60_000);
        }
      }, 8_000);
      source.addEventListener('state', (event) => {
        try {
          accept(JSON.parse((event as MessageEvent).data) as SahabatHome);
          liveRef.current = true;
          setLive(true);
        } catch {
          // Satu event rusak tidak menjatuhkan aliran; event berikutnya menyembuhkan.
        }
      });
      source.onerror = () => {
        stopStream();
        void poll();
        retryTimer = window.setTimeout(connect, 30_000);
      };
    };

    void poll();
    connect();
    const pollTimer = window.setInterval(() => {
      if (!liveRef.current && document.visibilityState === 'visible') void poll();
    }, 4_000);
    const onWake = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    window.addEventListener('focus', onWake);
    document.addEventListener('visibilitychange', onWake);
    return () => {
      closed = true;
      stopStream();
      window.clearInterval(pollTimer);
      window.clearTimeout(sseTimer);
      window.clearTimeout(retryTimer);
      window.removeEventListener('focus', onWake);
      document.removeEventListener('visibilitychange', onWake);
    };
  }, [accept, poll]);

  return <Ctx.Provider value={{ home, receivedAt, live, error, refresh: () => void poll() }}>{children}</Ctx.Provider>;
}
