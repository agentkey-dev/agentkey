"use client";

import { useState } from "react";
import type { AgentCatalogItem } from "@/lib/agent-catalog";

export function AgentIpRestriction({
  agent, currentIp, onSaved,
}: {
  agent: AgentCatalogItem;
  currentIp: string | null;
  onSaved: (restriction: string | null) => void;
}) {
  const active = agent.ipRestriction;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(active ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function save(restriction: string | null, confirmImpact = false) {
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/admin/agents/${agent.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ previous: active, restriction, confirmImpact }),
      });
      const result = await response.json() as {
        error?: string;
        data: { ipRestriction: string | null } | { confirmImpact: true };
      };
      if (!response.ok) {
        setError(result.error || "Could not save this IP restriction.");
        return;
      }
      if ("confirmImpact" in result.data) {
        if (!confirmImpact && window.confirm(
          "This may block addresses that used this agent in the last 7 days. Shared scripts, cloud jobs or rotating IPv6 addresses may lose access. Apply anyway?",
        )) {
          await save(restriction, true);
        }
        return;
      }
      onSaved(result.data.ipRestriction);
      setEditing(false);
      setNotice(restriction ? "IP restriction saved." : "IP restriction removed.");
    } catch {
      setError("Could not verify the change. Refresh to check the current restriction.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="grid gap-3 border border-white/10 bg-surface p-4 text-sm text-on-surface-variant">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[11px] uppercase tracking-[0.2em]">IP restriction</h3>
        <span className={active ? "text-primary" : ""}>{active ? "Restricted" : "Off"}</span>
      </div>
      {active && <code className="break-all text-on-surface">{active}</code>}
      <p>
        Only the allowed network can use this agent’s key and sub-keys.
        Admins get email alerts for blocked requests and can always sign in to change this setting.
      </p>
      {editing ? (
        <form className="grid min-w-0 gap-3" onSubmit={(event) => {
          event.preventDefault();
          void save(value.trim());
        }}>
          <label className="grid min-w-0 gap-1.5">
            Allowed IP addresses
            <input
              required maxLength={100} disabled={pending}
              autoComplete="off" spellCheck={false}
              value={value} onChange={(event) => setValue(event.target.value)}
              placeholder="203.0.113.7, 2001:db8:1:2::/64"
              className="min-w-0 border border-white/10 bg-surface-container px-3 py-2 font-mono text-sm text-on-surface outline-none focus:border-primary"
            />
          </label>
          <p className="text-xs leading-relaxed">
            Enter one IPv4 and/or one IPv6 address, separated by a comma.
            For rotating IPv6 addresses, a /64 allows the entire local network.
            Verify the agent’s public IP independently before saving.
          </p>
          {currentIp && (
            <button type="button" disabled={pending} className="break-all text-left text-primary hover:underline"
              onClick={() => setValue(currentIp)}>
              Use this browser’s IP · {currentIp}
            </button>
          )}
          <div className="flex flex-wrap gap-4">
            <button type="submit" disabled={pending || !value.trim() || value.trim() === active}
              className="bg-primary px-3 py-2 font-medium text-on-primary disabled:opacity-50">
              {pending ? "Saving…" : "Save restriction"}
            </button>
            <button type="button" disabled={pending} onClick={() => { setEditing(false); setError(""); }}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          {!active && currentIp && (
            <button type="button" disabled={pending} onClick={() => void save(currentIp)}
              className="break-all border border-primary/30 px-3 py-2 text-left text-primary hover:border-primary">
              Restrict to this browser’s IP · {currentIp}
            </button>
          )}
          <button type="button" disabled={pending} className="text-primary hover:underline"
            onClick={() => { setValue(active ?? ""); setEditing(true); setError(""); setNotice(""); }}>
            {active ? "Change restriction" : "Enter agent IP"}
          </button>
          {active && (
            <button type="button" disabled={pending} className="text-rose-300 hover:underline"
              onClick={() => {
                if (window.confirm("Allow this agent’s key and sub-keys from any network?")) void save(null);
              }}>
              Remove restriction
            </button>
          )}
          <a className="hover:underline" href={`/dashboard/audit?agent_id=${agent.id}&action=auth.ip_blocked`}>
            Blocked requests
          </a>
        </div>
      )}
      {!active && currentIp && !editing && (
        <p className="text-xs">Use this shortcut only if your agent connects from the same public IP. IPv6 addresses can rotate.</p>
      )}
      {error && <p role="alert" className="text-rose-300">{error}</p>}
      {notice && <p role="status" className="text-emerald-400">{notice}</p>}
    </section>
  );
}
