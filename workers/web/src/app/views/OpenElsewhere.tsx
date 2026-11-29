import { useState } from "react";

/**
 * Another tab is the active one (active-tab.ts). This tab holds no data and
 * opens no database; Use here asks that tab to step aside, waits for it, and
 * starts this one over as the active tab.
 */
export function OpenElsewhere({ onUseHere }: { onUseHere: () => Promise<void> }) {
  const [waiting, setWaiting] = useState(false);
  return (
    <main className="status-page">
      <h1>Potem</h1>
      <p>Potem is open in another tab.</p>
      <button
        type="button"
        disabled={waiting}
        onClick={() => {
          setWaiting(true);
          onUseHere().catch((e: unknown) => {
            console.warn("could not take over from the other tab", e);
            setWaiting(false);
          });
        }}
      >
        Use here
      </button>
    </main>
  );
}
