/**
 * Purpose: React 19 browser entry point mounting App into #root.
 * Context: Loads global Cindy tokens/styles and renders the root workbench shell without Electron dependencies.
 * Exports/Usage: Executed by Vite via index.html.
 * Prerequisites: React 19, react-dom/client, ./App.tsx, and ./styles/global.css.
 */
import { installInsecureContextPolyfills } from './utils/insecureContextPolyfill.ts';
import { installDeepLinkBaseUrlResolver } from './utils/deepLinkBootstrap.ts';
import { installModulePreloadSelfHeal } from './utils/modulePreloadSelfHeal.ts';
import { installDesktopExternalLinkHandler } from './utils/desktopExternalLinks.ts';
import { initUiI18n } from './i18n/index.ts';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/global.css';
import './styles/mobileShell.css';
import { App } from './App.tsx';
import { WorkbenchErrorBoundary } from './components/ui/WorkbenchErrorBoundary.tsx';
import { RemoteLoginGate } from './features/auth/RemoteLoginGate.tsx';

installInsecureContextPolyfills();
installDeepLinkBaseUrlResolver();
installModulePreloadSelfHeal();
installDesktopExternalLinkHandler();
initUiI18n();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root mount element #root was not found.');
}

createRoot(rootEl).render(
  <StrictMode>
    <WorkbenchErrorBoundary scope="root">
      <RemoteLoginGate>
        <App />
      </RemoteLoginGate>
    </WorkbenchErrorBoundary>
  </StrictMode>,
);
rootEl.dataset.mbotMounted = 'true';
