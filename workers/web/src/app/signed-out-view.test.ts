import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppContext, type AppDeps, SignedOut } from "./App.tsx";
import type { SignOutReason } from "./host.ts";

function render(reason: SignOutReason, over: { lapsedEdits?: number; pending?: boolean; discarded?: number } = {}) {
  vi.stubGlobal("window", { location: { pathname: "/", search: "" } });
  const deps = {
    host: {
      session: {
        signOutReason: reason,
        signOutPending: over.pending ?? false,
        onSignOutPending: () => () => {},
        finishSignOut: async () => true,
        signIn: () => {},
        discardSaved: async () => {},
      },
    },
    editing: {
      lapsedEdits: () => over.lapsedEdits ?? 0,
      droppedUploads: () => 0,
      discarded: () => over.discarded ?? over.lapsedEdits ?? 0,
    },
  } as unknown as AppDeps;
  try {
    return renderToStaticMarkup(createElement(AppContext.Provider, { value: deps }, createElement(SignedOut)));
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("SignedOut", () => {
  it("after an expiry, offers Sign out beside Sign in, and says how many edits wait", () => {
    const html = render("expired", { lapsedEdits: 2 });
    expect(html).toContain("Sign in to send 2 edits.");
    expect(html).toContain(">Sign in</button>");
    expect(html).toContain(">Sign out</button>");
  });

  it("after an explicit sign-out, offers only Sign in", () => {
    const html = render("signed_out", { discarded: 1 });
    expect(html).toContain("1 change wasn&#x27;t saved.");
    expect(html).not.toContain("Sign out");
  });

  it("while a sign-out the server didn't hear is pending, says the data is gone and the sign-out needs the internet", () => {
    const line = "Your data is removed from this device. Connect to the internet to finish signing out.";
    expect(render("signed_out", { pending: true })).toContain(line);
    expect(render("expired", { pending: true })).toContain(line);
    expect(render("signed_out")).not.toContain(line);
  });
});
