import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { appearance, applyAppearance } from './theme';
import './fonts.css';
import './styles.css';

// Las variables CSS tienen que existir antes del primer render.
applyAppearance(appearance());
window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
  if (appearance() === 'system') applyAppearance('system');
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
