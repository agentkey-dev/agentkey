import { sanitizeWebhookField, sendNotificationWebhook } from "./core/notifications";
import { openVaultValue } from "./vault-format";

const day = 86_400_000;
const lease = 15 * 60_000;
const batchSize = 24;

type AlertEnv = {
  DB: D1Database;
  APP_URL: string;
  AUTH_EMAIL_FROM: string;
  EMAIL: SendEmail;
  VAULT_MODE?: string;
  ENCRYPTION_KEY?: string;
  ENCRYPTION_KEY_V2?: string;
};

type Alert = {
  organization_id: string;
  organization: string;
  tool_id: string;
  tool: string;
  stage: "14d" | "3d" | "24h" | "expired" | "renewal";
  event_at: number;
  channel: "email" | "slack" | "discord";
  recipient_id: string;
  destination: string;
};

type Report = { organizationId: string; toolId: string };

// The audit entry is also a durable failure signal. A report triggers an immediate
// targeted attempt. The scheduled scan can recover missed or failed attempts.
// Select just the current threshold, even if enabled in the last few hours.
async function claim(env: AlertEnv, now: number, attempt: string, report?: Report) {
  const expiry = `
    SELECT id, organization_id, credential_expires_at, credential_last_rotated_at,
      CASE WHEN credential_expires_at <= ?1 THEN 'expired'
           WHEN credential_expires_at <= ?1 + ${day} THEN '24h'
           WHEN credential_expires_at <= ?1 + ${3 * day} THEN '3d'
           ELSE '14d' END
    FROM tools
    WHERE credential_mode = 'shared'
      AND credential_expires_at > ?1 - ${day} AND credential_expires_at <= ?1 + ${14 * day}
    UNION ALL`;
  const sql = `
    WITH events(tool_id, org, event_at, rotated_at, stage) AS (
      ${report ? "" : expiry}
      SELECT t.id, t.organization_id, max(a.created_at), t.credential_last_rotated_at, 'renewal'
      FROM audit_log a JOIN tools t ON a.target_id = t.id AND a.organization_id = t.organization_id
      WHERE a.action = 'credential.renewal_failed' AND a.actor_type = 'agent'
        AND a.target_type = 'tool' AND a.created_at > ?1 - ${day} AND a.created_at <= ?1
        AND t.credential_mode = 'shared' AND coalesce(t.credential_last_rotated_at, 0) <= a.created_at
        ${report ? "AND t.organization_id = ?3 AND t.id = ?4" : ""}
      GROUP BY t.id, t.organization_id
    ), destinations(org, channel, recipient) AS (
      SELECT s.organization_id, 'email', m.user_id
      FROM organization_notification_settings s
      JOIN organization_memberships m ON m.organization_id = s.organization_id AND m.role = 'admin'
      WHERE s.expiry_email = 1
      UNION ALL
      SELECT organization_id, 'slack', '' FROM organization_notification_settings
        WHERE expiry_slack = 1 AND slack_webhook_encrypted IS NOT NULL
      UNION ALL
      SELECT organization_id, 'discord', '' FROM organization_notification_settings
        WHERE expiry_discord = 1 AND discord_webhook_encrypted IS NOT NULL
    )
    INSERT INTO credential_alert_deliveries
      (tool_id, stage, channel, recipient_id, event_at, attempt_id, retry_at)
    SELECT e.tool_id, e.stage, c.channel, c.recipient, e.event_at, ?2, ?1 + ${lease}
    FROM events e JOIN destinations c ON c.org = e.org
    LEFT JOIN credential_alert_deliveries d ON d.tool_id = e.tool_id AND d.stage = e.stage
      AND d.channel = c.channel AND d.recipient_id = c.recipient
    WHERE d.tool_id IS NULL OR d.retry_at <= ?1
      OR (e.stage <> 'renewal' AND d.event_at <> e.event_at)
      OR (e.stage = 'renewal' AND e.event_at >= d.event_at + ${day})
      OR (e.stage = 'renewal' AND e.rotated_at > d.event_at)
    ORDER BY d.retry_at IS NOT NULL, d.retry_at, e.event_at, e.tool_id
    LIMIT ${batchSize}
    ON CONFLICT(tool_id, stage, channel, recipient_id) DO UPDATE SET
      event_at = excluded.event_at, attempt_id = excluded.attempt_id, retry_at = excluded.retry_at
  `;
  const args = report ? [now, attempt, report.organizationId, report.toolId] : [now, attempt];
  const result = await env.DB.prepare(sql).bind(...args).run();
  if (!result.meta.changes) return [];
  // Resolve recipients again after claiming. A changed expiry, rotation, disabled
  // channel or removed admin invalidates work before we read a destination.
  const deliveries = await env.DB.prepare(`
    SELECT t.organization_id, o.name AS organization, t.id AS tool_id, t.name AS tool,
           d.stage, d.channel, d.recipient_id, d.event_at,
           CASE d.channel WHEN 'email' THEN u.email
                          WHEN 'slack' THEN s.slack_webhook_encrypted
                          WHEN 'discord' THEN s.discord_webhook_encrypted END AS destination
    FROM credential_alert_deliveries d
    JOIN tools t ON t.id = d.tool_id AND t.credential_mode = 'shared'
    JOIN organizations o ON o.id = t.organization_id
    JOIN organization_notification_settings s ON s.organization_id = o.id
    LEFT JOIN organization_memberships m ON m.organization_id = o.id
      AND m.user_id = d.recipient_id AND m.role = 'admin'
    LEFT JOIN users u ON u.id = m.user_id
    WHERE d.attempt_id = ?1
      AND CASE WHEN d.stage = 'renewal' THEN coalesce(t.credential_last_rotated_at, 0) <= d.event_at
               ELSE t.credential_expires_at = d.event_at END
      AND ((d.channel = 'email' AND s.expiry_email = 1 AND u.email IS NOT NULL)
        OR (d.channel = 'slack' AND s.expiry_slack = 1 AND s.slack_webhook_encrypted IS NOT NULL)
        OR (d.channel = 'discord' AND s.expiry_discord = 1 AND s.discord_webhook_encrypted IS NOT NULL))
  `).bind(attempt).all<Alert>();
  return deliveries.results;
}

function formatAlert(alert: Alert, origin: string) {
  const time = new Date(alert.event_at).toUTCString();
  const renewalFailed = alert.stage === "renewal";
  const expired = alert.stage === "expired";
  const subject = renewalFailed ? "AgentKey renewal failure reported"
    : expired ? "AgentKey credential expired" : "AgentKey credential expiring soon";
  const summary = renewalFailed ? `An approved agent reported a failed renewal at ${time}.`
    : `AgentKey ${expired ? "stopped" : "will stop"} providing this credential at ${time}.`;
  const toolUrl = new URL("/dashboard/tools", origin);
  toolUrl.searchParams.set("selected", alert.tool_id);
  const label = (name: string) => sanitizeWebhookField(name, 100)
    .replace(/[^\p{L}\p{N} ()_\-]/gu, " ").replace(/\s+/g, " ").trim();
  const text = [
    subject, "",
    `${label(alert.organization)} / ${label(alert.tool)}`,
    summary,
    renewalFailed ? "Check the connection and renew access if needed."
      : "Rotate the shared credential and update its expiry date.",
    toolUrl.href,
  ].join("\n");
  return { text, subject };
}

async function deliver(env: AlertEnv, alert: Alert, webhook: typeof sendNotificationWebhook) {
  const { text, subject } = formatAlert(alert, env.APP_URL);
  if (alert.channel === "email") {
    await env.EMAIL.send({ to: alert.destination, from: env.AUTH_EMAIL_FROM, subject, text });
    return true;
  }
  // Scheduled events have no OpenNext request context. Use the Worker bindings
  // directly and preserve the same vault mode and row binding as normal requests.
  const mode = env.VAULT_MODE;
  if (mode && ((mode !== "v2" && mode !== "mixed") || !env.ENCRYPTION_KEY_V2)) {
    throw new Error("Invalid vault configuration.");
  }
  const url = openVaultValue(alert.destination, [
    "organization_notification_settings", alert.channel + "_webhook_encrypted", alert.organization_id,
  ], { v2: env.ENCRYPTION_KEY_V2, legacy: mode === "v2" ? undefined : env.ENCRYPTION_KEY });
  const result = await webhook(alert.channel, url, text);
  return result.status === "success";
}

async function record(env: AlertEnv, alert: Alert, attempt: string, now: number, ok: boolean) {
  const { DB: db } = env;
  const status = ok ? "success" : "failed";
  const statements = [
    db.prepare(`
      UPDATE credential_alert_deliveries SET retry_at = ?1
      WHERE attempt_id = ?2 AND tool_id = ?3 AND stage = ?4 AND channel = ?5 AND recipient_id = ?6
    `).bind(ok ? null : now + lease, attempt, alert.tool_id, alert.stage, alert.channel, alert.recipient_id),
    db.prepare(`
      INSERT INTO audit_log
        (id, organization_id, actor_type, actor_id, actor_label, action, target_type, target_id, metadata, created_at)
      VALUES (?1, ?2, 'system', 'credential-alerts', 'Credential alerts', ?3, 'tool', ?4, ?5, ?6)
    `).bind(crypto.randomUUID(), alert.organization_id,
      ok ? "notification.sent" : "notification.failed", alert.tool_id,
      JSON.stringify({ provider: alert.channel, stage: alert.stage, eventAt: alert.event_at }), now),
  ];
  if (alert.channel !== "email") {
    const prefix = alert.channel === "slack" ? "last_slack" : "last_discord";
    statements.push(db.prepare(`
      UPDATE organization_notification_settings
      SET ${prefix}_delivery_status = ?1, ${prefix}_delivery_at = ?2, ${prefix}_error = ?3
      WHERE organization_id = ?4 AND coalesce(${prefix}_delivery_at, 0) <= ?2
    `).bind(status, now, ok ? null : "Credential alert delivery failed.", alert.organization_id));
  }
  await db.batch(statements);
}

export async function runCredentialAlerts(
  env: AlertEnv,
  now = Date.now(),
  report?: Report,
  webhook = sendNotificationWebhook,
) {
  const attempt = crypto.randomUUID();
  const alerts = await claim(env, now, attempt, report);
  let failed = 0;
  // Bound concurrency and retain the lease on interruption. No provider response
  // bodies, credential values, webhook URLs or email addresses enter logs.
  for (let i = 0; i < alerts.length; i += 4) {
    await Promise.all(alerts.slice(i, i + 4).map(async (alert) => {
      const ok = await deliver(env, alert, webhook).catch(() => false);
      if (!ok) failed++;
      await record(env, alert, attempt, now, ok);
    }));
  }
  return { attempted: alerts.length, failed };
}
