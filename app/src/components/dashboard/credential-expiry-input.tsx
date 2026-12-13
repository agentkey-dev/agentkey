import Link from "next/link";
import { useId } from "react";
import { expiryForSave } from "@/lib/tool-setup";

export function CredentialExpiryInput({
  date,
  saved = null,
  onChange,
}: {
  date: string;
  saved?: Date | string | null;
  onChange: (date: string) => void;
}) {
  const hintId = useId();
  const change = expiryForSave(date, saved);
  const cutoff = change === undefined ? saved : change;
  const expired = cutoff && new Date(cutoff) <= new Date();
  const time = cutoff && new Date(cutoff).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "long",
  });

  return (
    <div className="grid gap-1.5 text-sm text-on-surface-variant">
      <label className="grid gap-1.5">
        Credential expires (optional)
        <input
          name="credentialExpiresAt"
          type="date"
          max="9999-12-31"
          aria-describedby={hintId}
          value={date}
          onChange={(event) => onChange(event.target.value)}
          className="min-w-0 border border-white/10 bg-surface px-3 py-2 text-sm text-on-surface outline-none focus:border-primary"
        />
      </label>
      <div className="text-xs">
        <span id={hintId} aria-live="polite" className={expired ? "text-amber-200" : undefined}>
          {expired
            ? `This expiry (${time}) has passed. Update or clear the date so agents can fetch the credential.`
            : time
              ? `AgentKey blocks new requests for this credential starting ${time}.`
              : "AgentKey blocks new requests for this credential at the end of the selected day in your time zone."}
        </span>{" "}
        <Link
          href="/dashboard/notifications#expiry"
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary underline underline-offset-2"
        >
          Manage expiry alerts
        </Link>
      </div>
    </div>
  );
}
