import { useState, useSyncExternalStore } from "react";
import type { Session } from "../host.ts";

/** Said while a sign-out the server hasn't heard is pending. */
export const PENDING_SIGN_OUT_TEXT = "Your data is removed from this device. Connect to the internet to finish signing out.";

/**
 * The signed-out screen's Sign in, and the pending sign-out line above it.
 * While a sign-out is pending, Sign in first sends it, and signs in only once
 * the server has heard it: signing in over a live session would skip the
 * sign-out the person asked for.
 */
export function SignInControls({
  session,
  returnTo,
}: {
  session: Pick<Session, "signIn" | "signOutPending" | "onSignOutPending" | "finishSignOut">;
  returnTo: string;
}) {
  const read = () => session.signOutPending;
  const pending = useSyncExternalStore(session.onSignOutPending, read, read);
  const [busy, setBusy] = useState(false);
  return (
    <>
      {pending && <p>{PENDING_SIGN_OUT_TEXT}</p>}
      <button
        type="button"
        className="text-button link"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void session.finishSignOut().then((done) => {
            setBusy(false);
            if (done) session.signIn(returnTo);
          });
        }}
      >
        Sign in
      </button>
    </>
  );
}

/** The page a start shows when it found a sign-out pending (start.ts beginStart): no app, no storage. */
export function SignedOutPage({ session, returnTo }: { session: Parameters<typeof SignInControls>[0]["session"]; returnTo: string }) {
  return (
    <main className="status-page">
      <h1>Potem</h1>
      <SignInControls session={session} returnTo={returnTo} />
    </main>
  );
}
