import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { type RunBackend, createEngineBackend, inDesktopShell } from './engine/run-backend';
import { type HistoryBackend, createEngineHistoryBackend } from './engine/history-backend';
import { createEngineProvidersBackend } from './engine/providers-backend';
import { createProvidersStore, installProvidersStore } from './engine/providers-store';
import { createProvisioningStore, installProvisioningStore } from './engine/provisioning-store';
import { createRunStore, installRunStore } from './engine/run-store';
import { createEngineSystemBackend, installSystemBackend } from './engine/system-backend';
import { createShareStore, installShareStore } from './ui/share';
import './index.css';

async function boot(): Promise<{ run: RunBackend; history: HistoryBackend }> {
  if (import.meta.env.DEV && !inDesktopShell()) {
    // Headless browser preview: the demo stream stands in for the engine. Dev builds only, so
    // the fixture never ships.
    const { startPreview } = await import('./dev/preview');
    return startPreview(new URLSearchParams(window.location.search));
  }
  installRunStore(createRunStore({ storage: window.localStorage }));
  installProvidersStore(createProvidersStore(createEngineProvidersBackend()));
  const system = createEngineSystemBackend();
  installSystemBackend(system);
  installProvisioningStore(createProvisioningStore(system, { storage: window.localStorage }));
  installShareStore(createShareStore(() => system));
  try {
    // The share folder used to be kept here; the shell remembers it now.
    window.localStorage.removeItem('verdict.share.destination');
  } catch {
    // Storage unavailable: nothing to clean up.
  }
  return { run: createEngineBackend(), history: createEngineHistoryBackend() };
}

const root = document.getElementById('root');
if (root === null) {
  throw new Error('Missing #root element');
}

void boot().then(({ run, history }) => {
  createRoot(root).render(
    <StrictMode>
      <App backend={run} history={history} />
    </StrictMode>,
  );
});
