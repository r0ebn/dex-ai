import { Link, Navigate, Route, Routes } from 'react-router-dom';
import { HomeProvider } from './hooks/useHome';
import { ModeProvider } from './hooks/useMode';
import { SahabatLayout } from './components/SahabatLayout';
import { HunterCore } from './components/HunterCore';
import { Rumah } from './pages/Rumah';
import { Brain } from './pages/Brain';
import { Posisi } from './pages/Posisi';
import { Catatan } from './pages/Catatan';
import { Setelan } from './pages/Setelan';
import { Wallet } from './pages/Wallet';

/** SAHABAT 2.0 — Home, Brain, Positions, Journal, Wallet, Settings (Wallet hidup lagi untuk paket komunitas, 11 Des 2026). */
function Tersesat() {
  return (
    <div className="sb-page">
      <section className="sb-card sb-empty">
        <HunterCore mood="resting" />
        <h2>This path does not exist</h2>
        <p>The old pages have retired. Home, Brain, Positions, Journal, Wallet, and Settings — that is all, and everything lives there.</p>
        <p style={{ marginTop: 18 }}>
          <Link to="/" className="sb-btn sb-btn--primary" style={{ textDecoration: 'none' }}>Back to Home</Link>
        </p>
      </section>
    </div>
  );
}

export default function App() {
  return (
    <HomeProvider>
      <ModeProvider>
      <SahabatLayout>
        <Routes>
          <Route path="/" element={<Rumah />} />
          <Route path="/brain" element={<Brain />} />
          <Route path="/posisi" element={<Posisi />} />
          <Route path="/catatan" element={<Catatan />} />
          <Route path="/wallet" element={<Wallet />} />
          <Route path="/setelan" element={<Setelan />} />
          {/* Alamat lama pulang dengan anggun, bukan buntu. */}
          <Route path="/overview" element={<Navigate to="/" replace />} />
          <Route path="/paper" element={<Navigate to="/" replace />} />
          <Route path="/positions" element={<Navigate to="/posisi" replace />} />
          <Route path="/history" element={<Navigate to="/catatan" replace />} />
          <Route path="/performance" element={<Navigate to="/catatan" replace />} />
          <Route path="/settings" element={<Navigate to="/setelan" replace />} />
          <Route path="/live" element={<Navigate to="/wallet" replace />} />
          <Route path="*" element={<Tersesat />} />
        </Routes>
      </SahabatLayout>
      </ModeProvider>
    </HomeProvider>
  );
}
