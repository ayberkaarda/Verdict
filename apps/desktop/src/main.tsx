import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { type RunBackend, createEngineBackend, inDesktopShell } from './engine/run-backend';
import { createEngineProvidersBackend } from './engine/providers-backend';
import { createProvidersStore, installProvidersStore } from './engine/providers-store';
import { createRunStore, installRunStore } from './engine/run-store';
import './index.css';

async function boot(): Promise<RunBackend> {
  if (import.meta.env.DEV && !inDesktopShell()) {
    // Headless browser preview: the demo stream stands in for the engine. Dev builds only, so
    // the fixture never ships.
    const { startPreview } = await import('./dev/preview');
    return startPreview(new URLSearchParams(window.location.search));
  }
  installRunStore(createRunStore({ storage: window.localStorage }));
  installProvidersStore(createProvidersStore(createEngineProvidersBackend()));
  return createEngineBackend();
}

const root = document.getElementById('root');
if (root === null) {
  throw new Error('Missing #root element');
}

void boot().then((backend) => {
  createRoot(root).render(
    <StrictMode>
      <App backend={backend} />
    </StrictMode>,
  );
});
