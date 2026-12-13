"use client";

import { useState } from "react";

export function SignOutOtherDevices() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function signOutOthers() {
    if (!window.confirm("Sign out all your other AgentKey browser sessions across all workspaces? This browser stays signed in. Your agents will keep working.")) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/auth/sign-out-others", {
        method: "POST",
        headers: { "X-AgentKey-Confirm": "sign-out-others" },
      });
      if (!response.ok) {
        setMessage(response.status === 401 ? "Sign in again to continue." : "Could not sign out other devices. Try again.");
        return;
      }
      const { revoked } = await response.json() as { revoked: number };
      setMessage(revoked === 0
        ? "No other active sessions."
        : `Signed out ${revoked} other browser ${revoked === 1 ? "session" : "sessions"}.`);
    } catch {
      setMessage("Could not confirm sign-out. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="max-w-3xl space-y-3 rounded-sm border border-white/10 bg-surface-container p-5">
      <h2 className="text-lg font-semibold text-on-surface">Your browser sessions</h2>
      <p className="text-sm text-on-surface-variant">
        Sign out of your other AgentKey sessions across all workspaces. This session,
        your agents and your API keys stay active.
      </p>
      <button type="button" onClick={signOutOthers} disabled={busy}
        className="rounded-sm border border-white/20 px-3 py-2 text-sm text-on-surface hover:border-primary/40 disabled:opacity-60">
        {busy ? "Signing out…" : "Sign out other devices"}
      </button>
      <p role="status" className="text-sm text-on-surface-variant empty:hidden">{message}</p>
    </section>
  );
}
