"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

import { unwrapResponseData } from "@/components/dashboard/api";
import { TimeAgo } from "@/components/dashboard/time-ago";
import type { StewardKeySummary } from "@/lib/services/steward";
import {
  getStewardInstructions,
  getStewardPreset,
  stewardPresets,
  type StewardPreset,
} from "@/lib/steward-onboarding";

const endpoint = "/api/admin/steward-keys";
const primary = "bg-primary px-4 py-2 font-semibold text-on-primary hover:opacity-90 disabled:opacity-50";
const secondary = "border border-white/15 px-3 py-2 text-on-surface hover:border-primary/60 disabled:opacity-50";

type CreatedKey = { apiKey: string; stewardKey: StewardKeySummary };

function CopyButton({ value, label }: { value: string; label: string }) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timeout = window.setTimeout(() => setFeedback(""), 3000);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  return (
    <button
      type="button"
      className={secondary}
      aria-live="polite"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setFeedback("Copied");
        } catch {
          setFeedback("Copy failed. Select manually.");
        }
      }}
    >
      {feedback || label}
    </button>
  );
}

function SetupGuide({ baseUrl, role }: { baseUrl: string; role: StewardPreset }) {
  const instructions = getStewardInstructions(baseUrl, role);
  return (
    <div className="space-y-3">
      <p>
        Add these instructions to a separate agent.
        {role === "approve" && " Specify which agents can use which tools and when to ask you."}
        {" "}Run it once, then schedule it in your agent runner, for example every 15 minutes.
        Refresh the key list here to confirm it connected.
      </p>
      <details>
        <summary className="cursor-pointer text-primary">Preview instructions</summary>
        <pre className="mt-2 max-h-64 overflow-auto bg-surface-container-lowest p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
          {instructions}
        </pre>
      </details>
      <CopyButton label="Copy instructions" value={instructions} />
    </div>
  );
}

function NewKey({
  created,
  baseUrl,
  onDone,
}: {
  created: CreatedKey;
  baseUrl: string;
  onDone: () => void;
}) {
  const [visible, setVisible] = useState(false);
  const role = getStewardPreset(created.stewardKey.scopes);
  useEffect(() => {
    if (!visible) return;
    const hide = () => setVisible(false);
    const timeout = window.setTimeout(hide, 15_000);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.clearTimeout(timeout);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [visible]);

  return (
    <div className="space-y-4 border border-primary/30 bg-surface p-4">
      <h3 role="status" className="font-semibold text-on-surface">
        Key created for {created.stewardKey.name}
      </h3>
      <p>
        Save the key now in your steward’s secret manager as{" "}
        <code className="break-all text-on-surface">AGENTKEY_STEWARD_KEY</code>.
        Keep it out of chat and instructions. The key disappears when you finish
        setup, leave this page or wait five minutes.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <CopyButton label="Copy key" value={created.apiKey} />
        <button type="button" className={secondary} onClick={() => setVisible(!visible)}>
          {visible ? "Hide key" : "Reveal for 15 seconds"}
        </button>
      </div>
      {visible && (
        <code className="block bg-surface-container-lowest p-3 break-all text-on-surface select-all">
          {created.apiKey}
        </code>
      )}
      {role && <SetupGuide baseUrl={baseUrl} role={role} />}
      <button type="button" className={primary} onClick={onDone}>
        I saved the key
      </button>
    </div>
  );
}

function CreateKeyForm({
  pending,
  onCreate,
  onCancel,
}: {
  pending: boolean;
  onCreate: (name: string, role: StewardPreset) => void;
  onCancel: () => void;
}) {
  const [role, setRole] = useState<StewardPreset>("review");
  const [name, setName] = useState("");

  return (
    <form
      className="space-y-4 border border-white/10 bg-surface p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (name.trim().length >= 2 && !pending) onCreate(name.trim(), role);
      }}
    >
      <label className="grid gap-2 font-medium text-on-surface">
        Steward name
        <input
          value={name}
          onChange={event => setName(event.target.value)}
          disabled={pending}
          required
          minLength={2}
          maxLength={120}
          placeholder="e.g. Operations reviewer"
          className="min-w-0 border border-white/10 bg-surface-container-lowest px-3 py-2 font-normal outline-none focus:border-primary"
        />
      </label>
      <fieldset disabled={pending}>
        <legend className="mb-2 font-medium text-on-surface">Workspace permissions</legend>
        <div className="grid gap-2 md:grid-cols-2">
          {(["review", "approve"] as const).map(option => (
            <label
              key={option}
              className="flex cursor-pointer items-start gap-3 border border-white/10 p-3 has-checked:border-primary/60 has-checked:bg-primary/5"
            >
              <input
                type="radio"
                name="role"
                value={option}
                className="mt-1 accent-primary"
                checked={role === option}
                onChange={() => setRole(option)}
              />
              <span>
                <span className="block font-medium text-on-surface">{stewardPresets[option].label}</span>
                {stewardPresets[option].description}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {role === "approve" && (
        <label className="flex items-start gap-2 text-amber-200">
          <input type="checkbox" required disabled={pending} className="mt-1" />
          I understand this key can grant access across the entire workspace.
          I’ll keep it separate from agents that request access.
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <button disabled={pending || name.trim().length < 2} type="submit" className={primary}>
          {pending ? "Creating…" : "Create steward key"}
        </button>
        <button type="button" disabled={pending} className={secondary} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function StewardSetup({
  activeKeys,
  baseUrl,
}: {
  activeKeys: StewardKeySummary[];
  baseUrl: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedKey | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!created) return;
    const clear = () => setCreated(null);
    const timeout = window.setTimeout(clear, 5 * 60_000);
    window.addEventListener("pagehide", clear);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener("pagehide", clear);
    };
  }, [created]);

  function create(name: string, role: StewardPreset) {
    setError("");
    startTransition(async () => {
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, scopes: stewardPresets[role].scopes }),
        });
        if (!response.ok) throw new Error();
        const result = unwrapResponseData<CreatedKey>(await response.json());
        if (!result.apiKey || !result.stewardKey?.id) throw new Error();
        setCreated(result);
        setCreating(false);
      } catch {
        setError("Couldn’t confirm creation. Check the active keys below and revoke any unsaved key before trying again.");
      }
      router.refresh();
    });
  }

  function revoke(key: StewardKeySummary) {
    if (!window.confirm(`Revoke the key for ${key.name}? This stops future use. Existing access grants will stay in place.`)) return;
    setError("");
    setNotice("");
    startTransition(async () => {
      try {
        const response = await fetch(`${endpoint}/${key.id}`, { method: "DELETE" });
        if (!response.ok) throw new Error();
        if (created?.stewardKey.id === key.id) setCreated(null);
        setNotice("Steward key revoked. Existing access grants are unchanged.");
      } catch {
        setError("Couldn’t confirm revocation. Check your session and try again if the key is still active.");
      }
      router.refresh();
    });
  }

  return (
    <div className="space-y-4 border border-white/10 bg-surface-container p-4 text-sm leading-relaxed text-on-surface-variant sm:p-6 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-2xl">
          <h2 id="stewards-heading" className="text-lg font-semibold text-on-surface">
            Delegate access reviews
          </h2>
          <p className="mt-1">
            A steward is a separate agent you run to review requests or approve access.
            Creating a key gives it permission. You choose when it runs.
          </p>
        </div>
        {!creating && !created && (
          <button type="button" disabled={pending} className={primary} onClick={() => {
            setCreating(true);
            setError("");
            setNotice("");
          }}>
            Set up a steward
          </button>
        )}
      </div>
      {creating && <CreateKeyForm pending={pending} onCreate={create} onCancel={() => setCreating(false)} />}
      {created && <NewKey baseUrl={baseUrl} created={created} onDone={() => setCreated(null)} />}
      {error && <p role="alert" className="text-rose-300">{error}</p>}
      {notice && <p role="status" className="text-emerald-300">{notice}</p>}
      {activeKeys.length > 0 ? (
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-medium text-on-surface">Active keys</h3>
          <button type="button" className="text-primary hover:underline disabled:opacity-50"
            disabled={pending} onClick={() => startTransition(() => router.refresh())}>
            Refresh key list
          </button>
        </div>
      ) : !created && <p>No active steward keys.</p>}
      <ul>
        {activeKeys.map(key => {
          const role = getStewardPreset(key.scopes);
          return (
            <li key={key.id} className="space-y-2 border-t border-white/10 pt-3 pb-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-semibold text-on-surface">{key.name}</span>
                  {" · "}
                  {role ? stewardPresets[role].label : key.scopes.includes("*") ? "Full access" : key.scopes.join(", ")}
                  <p className="text-xs">
                    <code>{key.keyPrefix}…</code>
                    {" · "}
                    {key.lastUsedAt ? <>Last used <TimeAgo date={key.lastUsedAt} /></> : "Never used"}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={pending}
                  className="px-2 py-2 text-rose-300 hover:underline disabled:opacity-50"
                  aria-label={`Revoke key for ${key.name}`}
                  onClick={() => revoke(key)}
                >
                  Revoke
                </button>
              </div>
              {role && key.id !== created?.stewardKey.id && (
                <details>
                  <summary className="cursor-pointer text-primary">Setup instructions</summary>
                  <SetupGuide baseUrl={baseUrl} role={role} />
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
