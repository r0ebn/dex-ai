import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, type ModeState } from '../lib/api';

/** The one big switch's truth, read from the server and kept fresh everywhere. */
const Ctx = createContext<{
  mode: 'paper' | 'live';
  state: ModeState | null;
  refresh: () => void;
  flip: (m: 'paper' | 'live') => Promise<string | null>;
}>({ mode: 'paper', state: null, refresh: () => undefined, flip: async () => null });

export function ModeProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ModeState | null>(null);
  const refresh = useCallback(() => {
    api.mode().then(setState).catch(() => undefined);
  }, []);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 5_000);
    return () => clearInterval(t);
  }, [refresh]);
  const flip = useCallback(async (m: 'paper' | 'live') => {
    try {
      setState(await api.setMode(m));
      return null;
    } catch (err) {
      refresh();
      return err instanceof Error ? err.message : String(err);
    }
  }, [refresh]);
  const mode = state?.mode ?? 'paper';
  useEffect(() => {
    document.documentElement.dataset.tradingMode = mode;
  }, [mode]);
  return <Ctx.Provider value={{ mode, state, refresh, flip }}>{children}</Ctx.Provider>;
}

export const useMode = () => useContext(Ctx);

/** Pure switch logic, tested: a running session locks the switch, with the reason. */
export function modeSwitchView(state: ModeState | null): { locked: boolean; reason: string | null } {
  if (state?.liveRunning) return { locked: true, reason: 'A live session is running with real money. Stop it before flipping the switch.' };
  if (state?.paperRunning) return { locked: true, reason: 'A paper session is running. Stop it before flipping the switch.' };
  return { locked: false, reason: null };
}
