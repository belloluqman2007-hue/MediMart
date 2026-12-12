import './polyfills';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './fonts.css';
import './styles.css';
// Brand layer: the MEDIMART/BELLO360 palette, typography and finish, loaded after the historical
// stylesheet so it restates the design tokens rather than duplicating layout rules.
import './theme.css';
import { App, StartupFailure } from './App';
import { SplashScreen } from './components/SplashScreen';
import { describeStartupFailure, startupLog } from './platform/diagnostics';
import { initializeRuntime } from './platform/runtime';
const root = createRoot(document.getElementById('root')!);
// Take over from the logo in index.html immediately: the user sees the MEDIMART identity throughout
// startup, never a blank screen and never a spinner without context.
root.render(<SplashScreen />);
void initializeRuntime()
  .then((runtime) => {
    root.render(
      <StrictMode>
        <App runtime={runtime} />
      </StrictMode>,
    );
    // Native Android already bundles its own assets; web browsers cache the PUBLIC shell via sw.js
    // with updateViaCache: 'none' so every reload checks for a fresher build immediately.
    if (
      import.meta.env.PROD &&
      !runtime.native &&
      'serviceWorker' in navigator &&
      window.isSecureContext
    )
      void navigator.serviceWorker
        .register('./sw.js', { updateViaCache: 'none' })
        .then((registration) => registration.update().catch(() => undefined))
        .catch(() => {
          /* Offline browser shell is optional; native startup does not depend on it. */
        });
  })
  .catch((error: unknown) => {
    const failure = describeStartupFailure(error);
    startupLog.error('startup', 'MediMart could not start', {
      code: failure.code,
      detail: failure.detail,
    });
    root.render(<StartupFailure storage info={failure} />);
  });
