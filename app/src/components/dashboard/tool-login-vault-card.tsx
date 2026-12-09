"use client";

import { useEffect, useState } from "react";

import { unwrapResponseData } from "@/components/dashboard/api";
import type { ToolCatalogItem } from "@/lib/tool-catalog";

type LoginField = "username" | "password" | "otp";

type LoginSecretResponse = {
  toolId: string;
  field: LoginField;
  value: string;
  expiresInSeconds?: number;
};

const REVEAL_TIMEOUT_SECONDS = 15;

function getErrorMessage(payload: unknown) {
  if (
    payload &&
    typeof payload === "object" &&
    "error" in payload &&
    typeof payload.error === "string"
  ) {
    return payload.error;
  }

  return "Could not access login credential.";
}

async function fetchLoginField(
  toolId: string,
  body: {
    field: LoginField;
    mode: "copy" | "reveal";
    agentId?: string;
  },
): Promise<LoginSecretResponse> {
  const response = await fetch(`/api/admin/tools/${toolId}/login-credential`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(getErrorMessage(payload));
  }

  const data = unwrapResponseData<LoginSecretResponse>(payload);
  if (!data || typeof data.value !== "string") {
    throw new Error("Invalid credential response.");
  }

  return data;
}

export function ToolLoginVaultCard({
  tool,
  onAccessed,
}: {
  tool: ToolCatalogItem;
  onAccessed?: () => void;
}) {
  const [selectedAgentId, setSelectedAgentId] = useState<string>(
    tool.approvedAgentList[0]?.agentId ?? "",
  );
  const [busyAction, setBusyAction] = useState<
    "username" | "password" | "otp" | "reveal" | null
  >(null);
  const [copiedFeedback, setCopiedFeedback] = useState<{
    field: LoginField;
    expiresInSeconds?: number;
  } | null>(null);
  const [revealedPassword, setRevealedPassword] = useState<string | null>(null);
  const [revealSecondsLeft, setRevealSecondsLeft] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);

  const effectiveAgentId =
    tool.credentialMode === "per_agent"
      ? tool.approvedAgentList.some((a) => a.agentId === selectedAgentId)
        ? selectedAgentId
        : (tool.approvedAgentList[0]?.agentId ?? "")
      : undefined;

  useEffect(() => {
    if (!copiedFeedback) {
      return;
    }

    const timer = window.setTimeout(() => {
      setCopiedFeedback(null);
    }, 2200);

    return () => {
      window.clearTimeout(timer);
    };
  }, [copiedFeedback]);

  useEffect(() => {
    if (revealedPassword === null) {
      return;
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        setRevealedPassword(null);
        setRevealSecondsLeft(0);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);

    const interval = window.setInterval(() => {
      setRevealSecondsLeft((prev) => {
        if (prev <= 1) {
          setRevealedPassword(null);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.clearInterval(interval);
    };
  }, [revealedPassword]);

  if (tool.authType !== "login") {
    return null;
  }

  const sharedMissing =
    tool.credentialMode === "shared" &&
    tool.credentialConfigured === false;
  const perAgentMissing =
    tool.credentialMode === "per_agent" &&
    tool.approvedAgentList.length === 0;

  async function handleCopy(field: LoginField) {
    if (busyAction) {
      return;
    }

    setError(null);
    setBusyAction(field);

    let resolvedSecret: LoginSecretResponse | null = null;
    let fetchError: Error | null = null;

    const secretPromise = fetchLoginField(tool.id, {
      field,
      mode: "copy",
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
    }).then(
      (res) => {
        resolvedSecret = res;
        return res;
      },
      (err) => {
        fetchError =
          err instanceof Error ? err : new Error("Could not copy credential.");
        throw fetchError;
      },
    );

    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.write === "function" &&
        typeof ClipboardItem !== "undefined"
      ) {
        try {
          const blobPromise = secretPromise.then(
            (res) => new Blob([res.value], { type: "text/plain" }),
          );
          await navigator.clipboard.write([
            new ClipboardItem({ "text/plain": blobPromise }),
          ]);
        } catch {
          if (fetchError) {
            throw fetchError;
          }
          const res = resolvedSecret ?? (await secretPromise);
          await navigator.clipboard.writeText(res.value);
        }
      } else if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        const res = await secretPromise;
        await navigator.clipboard.writeText(res.value);
      } else {
        await secretPromise.catch(() => {});
        throw new Error(
          "Clipboard access is unavailable in this browser. Use Show password instead.",
        );
      }

      const finalRes = resolvedSecret ?? (await secretPromise);
      setCopiedFeedback({
        field,
        expiresInSeconds: finalRes.expiresInSeconds,
      });
      onAccessed?.();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not copy credential.",
      );
    } finally {
      setBusyAction(null);
    }
  }

  async function handleToggleReveal() {
    if (revealedPassword !== null) {
      setRevealedPassword(null);
      setRevealSecondsLeft(0);
      return;
    }

    if (busyAction) {
      return;
    }

    setError(null);
    setBusyAction("reveal");

    try {
      const res = await fetchLoginField(tool.id, {
        field: "password",
        mode: "reveal",
        ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      });
      setRevealedPassword(res.value);
      setRevealSecondsLeft(REVEAL_TIMEOUT_SECONDS);
      onAccessed?.();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not reveal password.",
      );
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <section className="space-y-3 border border-white/10 bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-on-surface">
          Login credentials
        </h3>
        <span className="font-mono text-[10px] uppercase tracking-widest text-on-surface-variant/60">
          audited · decrypted on demand
        </span>
      </div>

      {sharedMissing ? (
        <p className="text-xs text-on-surface-variant">
          No shared login credential is stored yet. Open{" "}
          <span className="text-on-surface">Edit tool</span> below to save a
          username and password.
        </p>
      ) : perAgentMissing ? (
        <p className="text-xs text-on-surface-variant">
          Grant access to an agent below to store and copy a per-agent login
          credential.
        </p>
      ) : (
        <div className="space-y-3">
          {tool.credentialMode === "per_agent" &&
          tool.approvedAgentList.length > 1 ? (
            <label className="grid gap-1 text-xs text-on-surface-variant">
              Agent login
              <select
                value={effectiveAgentId ?? ""}
                onChange={(event) => {
                  setSelectedAgentId(event.target.value);
                  setRevealedPassword(null);
                  setRevealSecondsLeft(0);
                  setCopiedFeedback(null);
                  setError(null);
                }}
                className="border border-white/10 bg-surface-container px-3 py-1.5 text-xs text-on-surface outline-none focus:border-primary"
              >
                {tool.approvedAgentList.map((agent) => (
                  <option key={agent.agentId} value={agent.agentId}>
                    {agent.agentName}
                  </option>
                ))}
              </select>
            </label>
          ) : tool.credentialMode === "per_agent" &&
            tool.approvedAgentList.length === 1 ? (
            <div className="text-xs text-on-surface-variant">
              Agent:{" "}
              <span className="font-medium text-on-surface">
                {tool.approvedAgentList[0]?.agentName}
              </span>
            </div>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleCopy("username")}
              className="inline-flex items-center justify-center border border-white/10 bg-surface-container px-3 py-1.5 text-xs font-medium text-on-surface transition-colors hover:border-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === "username"
                ? "Copying…"
                : copiedFeedback?.field === "username"
                  ? "Copied username"
                  : "Copy username / email"}
            </button>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleCopy("password")}
              className="inline-flex items-center justify-center border border-primary/40 bg-primary/15 px-3 py-1.5 text-xs font-semibold text-primary transition-colors hover:bg-primary/25 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === "password"
                ? "Copying…"
                : copiedFeedback?.field === "password"
                  ? "Copied password"
                  : "Copy password"}
            </button>

            {(tool.credentialMode === "shared" && tool.totpConfigured) ||
            tool.credentialMode === "per_agent" ? (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleCopy("otp")}
                className="inline-flex items-center justify-center border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 transition-colors hover:border-emerald-400/50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busyAction === "otp"
                  ? "Generating…"
                  : copiedFeedback?.field === "otp"
                    ? `Copied 2FA code${
                        copiedFeedback.expiresInSeconds
                          ? ` (${copiedFeedback.expiresInSeconds}s)`
                          : ""
                      }`
                    : "Copy 2FA code"}
              </button>
            ) : null}

            <button
              type="button"
              disabled={busyAction !== null && busyAction !== "reveal"}
              onClick={() => void handleToggleReveal()}
              className="inline-flex items-center justify-center border border-white/10 px-3 py-1.5 text-xs text-on-surface-variant transition-colors hover:border-white/25 hover:text-on-surface disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === "reveal"
                ? "Revealing…"
                : revealedPassword !== null
                  ? `Hide password (${revealSecondsLeft}s)`
                  : "Show password"}
            </button>
          </div>

          {revealedPassword !== null ? (
            <div className="flex items-center justify-between gap-3 border border-amber-500/30 bg-surface-container-lowest px-3 py-2">
              <code
                data-1p-ignore
                data-lpignore="true"
                spellCheck={false}
                className="select-all break-all font-mono text-xs text-on-surface"
              >
                {revealedPassword}
              </code>
              <span className="shrink-0 font-mono text-[10px] uppercase tracking-wider text-amber-300/80">
                auto-hide {revealSecondsLeft}s
              </span>
            </div>
          ) : null}

          <p className="text-[11px] text-on-surface-variant/70">
            Secrets are never loaded with the page. Each copy or reveal fetches
            only the requested field over a same-origin session and records an
            entry in the audit log.
          </p>
        </div>
      )}

      {error ? <p className="text-xs text-rose-300">{error}</p> : null}
    </section>
  );
}
