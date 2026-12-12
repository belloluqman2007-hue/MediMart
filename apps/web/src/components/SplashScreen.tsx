import { useEffect, useState } from 'react';
import { MediMartLogo } from './BrandLogo';

/**
 * The in-application splash.
 *
 * `index.html` renders the identical lockup before any script runs, so the logo is already on
 * screen while the bundle is parsed and the runtime initializes. This component takes over from it
 * seamlessly: it is mounted immediately at the same size and position, adds the one short progress
 * line that tells the user the application is working, and fades out once the workspace is ready.
 *
 * It deliberately does not fetch anything, read storage or wait for the network: every delay here
 * would be added to the only moment a user judges startup.
 */
export function SplashScreen({ message = 'Preparing your workspace' }: { message?: string }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    // One frame in, the markup from index.html is replaced without a visible reflow.
    const frame = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <div
      className={`splash-screen ${visible ? 'is-visible' : ''}`}
      role="status"
      aria-live="polite"
    >
      <MediMartLogo width={300} className="splash-logo" />
      <div className="splash-progress" aria-hidden="true">
        <span />
      </div>
      <p className="splash-caption">{message}</p>
    </div>
  );
}
