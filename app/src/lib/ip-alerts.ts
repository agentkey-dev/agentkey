type AlertEnv = {
  DB: D1Database;
  EMAIL: SendEmail;
  AUTH_EMAIL_FROM: string;
  APP_URL: string;
};

const minute = 60_000;

// The refusal is the durable signal. A single upsert leases each admin's
// delivery across overlapping cron runs. Keep IPs and labels out of email.
export async function sendIpAlerts(env: AlertEnv, now: number) {
  const attempt = crypto.randomUUID();
  const claim = await env.DB.prepare(`
    INSERT INTO ip_alert_deliveries (agent_id, membership_id, attempt_id, retry_at)
    SELECT a.id, m.id, ?1, ?2
    FROM audit_log l INDEXED BY audit_log_action_idx
    JOIN agents a ON a.id = l.actor_id AND a.organization_id = l.organization_id
    JOIN organization_memberships m ON m.organization_id = a.organization_id AND m.role = 'admin'
    LEFT JOIN ip_alert_deliveries d ON d.agent_id = a.id AND d.membership_id = m.id
    WHERE l.action = 'auth.ip_blocked' AND l.actor_type = 'agent'
      AND l.created_at > ?3 AND l.created_at <= ?4
      AND (d.retry_at IS NULL OR d.retry_at <= ?4)
    GROUP BY a.id, m.id ORDER BY max(l.created_at)
    LIMIT 24
    ON CONFLICT(agent_id, membership_id) DO UPDATE SET
      attempt_id = excluded.attempt_id, retry_at = excluded.retry_at
  `).bind(attempt, now + 15 * minute, now - 60 * minute, now).run();
  if (!claim.meta.changes) return;
  const { results } = await env.DB.prepare(`
    SELECT d.agent_id, d.membership_id, u.email
    FROM ip_alert_deliveries d JOIN agents a ON a.id = d.agent_id
    JOIN organization_memberships m ON m.id = d.membership_id
      AND m.organization_id = a.organization_id AND m.role = 'admin'
    JOIN users u ON u.id = m.user_id WHERE d.attempt_id = ?
  `).bind(attempt).all<{ agent_id: string; membership_id: string; email: string }>();
  for (const row of results) {
    const link = new URL("/dashboard/agents", env.APP_URL);
    link.searchParams.set("selected", row.agent_id);
    try {
      await env.EMAIL.send({
        from: env.AUTH_EMAIL_FROM,
        to: row.email,
        subject: "AgentKey blocked a request from a different network",
        text: [
          "An active agent key was used outside its allowed network. AgentKey denied access.",
          "Verify the agent’s network independently before changing the restriction. If this was unexpected, rotate the key or revoke the affected sub-key.",
          "Review the agent and its blocked requests in the correct workspace:",
          link.href,
        ].join("\n\n"),
      });
      await env.DB.prepare(`
        UPDATE ip_alert_deliveries SET retry_at = ?
        WHERE agent_id = ? AND membership_id = ? AND attempt_id = ?
      `).bind(now + 6 * 60 * minute, row.agent_id, row.membership_id, attempt).run();
    } catch {
      console.error("Agent IP alert delivery failed.");
    }
  }
}
