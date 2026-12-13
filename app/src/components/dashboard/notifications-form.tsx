"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { unwrapResponseData } from "@/components/dashboard/api";

type NotificationSettings = {
  slackConfigured: boolean;
  slackWebhookPreview: string | null;
  discordConfigured: boolean;
  discordWebhookPreview: string | null;
  stewardManaged?: boolean;
  expiryEmail: boolean;
  expirySlack: boolean;
  expiryDiscord: boolean;
  lastSlackDeliveryStatus: "success" | "failed" | null;
  lastSlackDeliveryAt: string | Date | null;
  lastSlackError: string | null;
  lastDiscordDeliveryStatus: "success" | "failed" | null;
  lastDiscordDeliveryAt: string | Date | null;
  lastDiscordError: string | null;
};

function getErrorMessage(payload: unknown) {
  if (
    payload &&
    typeof payload === "object" &&
    "error" in payload &&
    typeof payload.error === "string"
  ) {
    return payload.error;
  }

  return "Failed to update notifications.";
}

function DeliveryStatus({
  status,
  attemptedAt,
  error,
}: {
  status: "success" | "failed" | null;
  attemptedAt: string | Date | null;
  error: string | null;
}) {
  if (!status || !attemptedAt) {
    return (
      <p className="text-sm text-on-surface-variant">
        No delivery attempts yet.
      </p>
    );
  }

  return (
    <div className="space-y-1 text-sm text-on-surface-variant">
      <p>
        Last delivery:{" "}
        <span
          className={
            status === "success" ? "text-emerald-300" : "text-rose-300"
          }
        >
          {status}
        </span>{" "}
        at {new Date(attemptedAt).toLocaleString()}
      </p>
      {error ? <p className="text-rose-300">{error}</p> : null}
    </div>
  );
}

export function NotificationsForm({
  settings,
}: {
  settings: NotificationSettings;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const hasRecentFailure =
    settings.lastSlackDeliveryStatus === "failed" ||
    settings.lastDiscordDeliveryStatus === "failed";

  return (
    <div className="space-y-6 border border-white/10 bg-surface-container p-6">
      {hasRecentFailure ? (
        <div className="border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-100">
          A recent webhook delivery failed. Review the provider-specific status
          below and update the webhook if needed.
        </div>
      ) : null}

      <div>
        <h2 className="text-lg font-semibold text-on-surface">
          Alert delivery
        </h2>
        <p className="mt-1 text-sm text-on-surface-variant">
          Choose where to send credential alerts. You can also use the webhooks below
          for access requests and suggestions.
        </p>
      </div>

      <form
        className="grid gap-6"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const formData = new FormData(form);

          const payload = {
            slackWebhook: String(formData.get("slackWebhook") ?? "").trim(),
            discordWebhook: String(formData.get("discordWebhook") ?? "").trim(),
            clearSlack: formData.get("clearSlack") === "on",
            clearDiscord: formData.get("clearDiscord") === "on",
            stewardManaged: formData.get("stewardManaged") === "on",
            expiryEmail: formData.has("expiryEmail"),
            expirySlack: formData.has("expirySlack"),
            expiryDiscord: formData.has("expiryDiscord"),
          };

          setError(null);

          setSaved(false);
          startTransition(async () => {
            try {
              const response = await fetch("/api/admin/notifications", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
              });
              const data = await response.json();

              if (!response.ok) {
                setError(getErrorMessage(data));
                return;
              }

              const updated = unwrapResponseData<NotificationSettings>(data);
              for (const field of ["stewardManaged", "expiryEmail", "expirySlack", "expiryDiscord"] as const) {
                const input = form.elements.namedItem(field);
                if (input instanceof HTMLInputElement) input.defaultChecked = Boolean(updated[field]);
              }
              setSaved(true);
              setTimeout(() => setSaved(false), 3000);
              form.reset();
              router.refresh();
            } catch {
              setError("Could not save your notification settings. Try again.");
            }
          });
        }}
      >
        <section id="expiry" className="grid scroll-mt-6 gap-3 border border-white/10 bg-surface p-5">
          <h3 className="text-base font-semibold text-on-surface">Credential alerts</h3>
          <p className="text-sm leading-relaxed text-on-surface-variant">
            Set an expiry on a shared tool to get reminders 14 days, 3 days and 24 hours
            before access stops, plus a notice at expiry. AgentKey checks every 15 minutes.
            If you start late, only the most urgent reminder goes out.
          </p>
          <div className="flex flex-wrap gap-x-6 gap-y-3">
            {([
              ["expiryEmail", "Email all workspace admins"],
              ["expirySlack", "Slack"],
              ["expiryDiscord", "Discord"],
            ] as const).map(([field, label]) => (
              <label key={field} className="flex items-center gap-2 text-sm text-on-surface">
                <input type="checkbox" name={field} defaultChecked={settings[field]} />
                {label}
              </label>
            ))}
          </div>
          <p className="text-sm leading-relaxed text-on-surface-variant">
            These channels also receive alerts when an approved agent{" "}
            <a href="/dashboard/docs#webhooks" className="text-primary hover:underline">
              reports a failed renewal
            </a>. Alerts contain the workspace and tool name. Credentials stay in the vault.
          </p>
        </section>

        <section className="grid gap-3 border border-white/10 bg-surface p-5">
          <h3 className="text-base font-semibold text-on-surface">Request alerts</h3>
          <label className="flex items-center gap-2 text-sm text-on-surface-variant">
            <input
              name="stewardManaged"
              type="checkbox"
              defaultChecked={Boolean(settings.stewardManaged)}
            />
            Mute Slack and Discord alerts for requests and suggestions
          </label>
          <p className="text-sm text-on-surface-variant">
            This only silences those alerts. To delegate reviews,{" "}
            <a className="text-primary hover:underline" href="#stewards">set up a steward</a>{" "}
            and verify it runs before muting alerts.
          </p>
        </section>

        <section className="grid gap-4 border border-white/10 bg-surface p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-on-surface">Slack</h3>
              <p className="text-sm text-on-surface-variant">
                {settings.slackConfigured
                  ? `Configured: ${settings.slackWebhookPreview}`
                  : "Not configured"}
              </p>
            </div>
            <span className="text-xs uppercase tracking-[0.2em] text-primary">
              Incoming webhook
            </span>
          </div>
          <label className="grid gap-2 text-sm text-on-surface-variant">
            {settings.slackConfigured ? "Replace Slack webhook" : "Slack webhook URL"}
            <input
              name="slackWebhook"
              type="url"
              className="border border-white/10 bg-surface-container-lowest px-3 py-2 text-on-surface outline-none focus:border-primary"
              placeholder="https://hooks.slack.com/services/..."
            />
            <span className="text-xs text-on-surface-variant">
              Create one at{" "}
              <a
                href="https://api.slack.com/apps"
                target="_blank"
                rel="noreferrer"
                className="text-primary hover:underline"
              >
                api.slack.com/apps
              </a>
              {" → Incoming Webhooks → Add New Webhook to Workspace"}
            </span>
          </label>
          <label className="flex items-center gap-2 text-sm text-on-surface-variant">
            <input name="clearSlack" type="checkbox" />
            Remove Slack destination
          </label>
          <DeliveryStatus
            status={settings.lastSlackDeliveryStatus}
            attemptedAt={settings.lastSlackDeliveryAt}
            error={settings.lastSlackError}
          />
        </section>

        <section className="grid gap-4 border border-white/10 bg-surface p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-on-surface">
                Discord
              </h3>
              <p className="text-sm text-on-surface-variant">
                {settings.discordConfigured
                  ? `Configured: ${settings.discordWebhookPreview}`
                  : "Not configured"}
              </p>
            </div>
            <span className="text-xs uppercase tracking-[0.2em] text-primary">
              Channel webhook
            </span>
          </div>
          <label className="grid gap-2 text-sm text-on-surface-variant">
            {settings.discordConfigured ? "Replace Discord webhook" : "Discord webhook URL"}
            <input
              name="discordWebhook"
              type="url"
              className="border border-white/10 bg-surface-container-lowest px-3 py-2 text-on-surface outline-none focus:border-primary"
              placeholder="https://discord.com/api/webhooks/..."
            />
            <span className="text-xs text-on-surface-variant">
              In Discord: channel settings → Integrations → Webhooks → New Webhook → Copy URL
            </span>
          </label>
          <label className="flex items-center gap-2 text-sm text-on-surface-variant">
            <input name="clearDiscord" type="checkbox" />
            Remove Discord destination
          </label>
          <DeliveryStatus
            status={settings.lastDiscordDeliveryStatus}
            attemptedAt={settings.lastDiscordDeliveryAt}
            error={settings.lastDiscordError}
          />
        </section>

        {error ? <p role="alert" className="text-sm text-rose-300">{error}</p> : null}
        {saved ? (
          <p role="status" className="text-sm text-emerald-400">
            Notification settings saved.
          </p>
        ) : null}

        <button
          type="submit"
          disabled={isPending}
          className="inline-flex items-center justify-center bg-primary px-4 py-2 text-sm font-semibold text-on-primary transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isPending ? "Saving..." : "Save notifications"}
        </button>
      </form>
    </div>
  );
}
