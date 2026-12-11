import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { OwnerGate } from './components/OwnerGate';
import './styles/tokens.css';
import './styles/app.css';
import './styles/design-v2.css';
import './styles/sahabat.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <OwnerGate>
        <App />
      </OwnerGate>
    </BrowserRouter>
  </StrictMode>,
);
