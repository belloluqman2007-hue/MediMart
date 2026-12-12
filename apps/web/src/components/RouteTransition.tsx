import type { ReactNode } from 'react';

/**
 * A short, purely visual crossfade between routes. `key` remounts the wrapper, so the CSS enter
 * animation runs once per navigation; nothing is delayed and no data is re-fetched.
 */
export function RouteTransition({ routeKey, children }: { routeKey: string; children: ReactNode }) {
  return (
    <div className="route-transition" key={routeKey}>
      {children}
    </div>
  );
}
