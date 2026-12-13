// The cron runs every 15 minutes. Overlap the windows so activity either side
// of a quarter-hour boundary is still visible, even after one missed run.
const WINDOW_MS = 30 * 60 * 1000;
const COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const SECURITY_ALERT_ACTION = "security.alert";

// Keep inspection inside D1. Never select labels, network details, credential
// fields or free-text metadata into the Worker or the alert. The single write
// statement also serializes deduplication across concurrent cron deliveries.
export async function recordSecurityAlerts(
  db: Pick<D1Database, "prepare">,
  scheduledTime: number,
) {
  const result = await db.prepare(`
    WITH activity AS (
      SELECT organization_id, actor_type, actor_id, target_id, created_at,
        CASE
          WHEN actor_type = 'agent' AND action = 'auth.ip_blocked' THEN 'ip_blocked'
          WHEN actor_type = 'agent' AND action IN (
            'credential.vended', 'otp.vended', 'passkey.vended', 'passkey.asserted'
          ) THEN 'agent_reads'
          WHEN actor_type = 'agent' AND action IN (
            'credential.refused', 'otp.refused', 'passkey.refused'
          ) THEN 'refusals'
          WHEN actor_type = 'human' AND action = 'credential.admin_accessed'
            THEN 'admin_reads'
          WHEN actor_type IN ('human', 'steward') AND action IN (
            'grant.approved', 'grant.assigned'
          ) THEN 'grants'
          WHEN actor_type IN ('human', 'steward') AND action IN (
            'steward_key.created', 'agent.sub_key_created', 'agent.key_rotated', 'agent.created'
          ) THEN 'new_key'
          WHEN action = 'passkey.enrolled' THEN 'new_passkey'
        END AS reason
      FROM audit_log INDEXED BY audit_log_created_idx
      WHERE created_at > ?1 AND created_at <= ?2 AND actor_type <> 'system'
    ), summary AS (
      SELECT organization_id, actor_type, actor_id, reason,
        count(*) AS events, count(DISTINCT target_id) AS targets, max(created_at) AS latest
      FROM activity
      WHERE reason IS NOT NULL
      GROUP BY organization_id, actor_type, actor_id, reason
      HAVING (reason = 'agent_reads' AND (targets >= 12 OR events >= 60))
        OR (reason = 'admin_reads' AND targets >= 5)
        OR (reason = 'refusals' AND events >= 10)
        OR (reason = 'grants' AND targets >= 10)
        OR reason IN ('new_key', 'new_passkey', 'ip_blocked')
    )
    INSERT INTO audit_log
      (id, organization_id, actor_type, actor_id, actor_label, action,
       target_type, target_id, metadata, created_at)
    SELECT lower(hex(randomblob(16))), s.organization_id, 'system',
      'security-monitor', 'AgentKey', ?3, s.actor_type, s.actor_id,
      json_object('reason', s.reason, 'events', s.events, 'targets', s.targets,
                  'agentId', CASE WHEN s.actor_type = 'agent' THEN s.actor_id END),
      ?2
    FROM summary s
    WHERE NOT EXISTS (
      SELECT 1 FROM audit_log prior
      WHERE prior.organization_id = s.organization_id AND prior.action = ?3
        AND prior.actor_type = 'system' AND prior.target_type = s.actor_type
        AND prior.target_id = s.actor_id AND prior.created_at > ?4
        AND json_extract(prior.metadata, '$.reason') = s.reason
        -- Group duplicate reads, but never let a routine key addition mask a later one.
        AND (s.reason NOT IN ('new_key', 'new_passkey') OR prior.created_at >= s.latest)
    )
  `).bind(
    scheduledTime - WINDOW_MS,
    scheduledTime,
    SECURITY_ALERT_ACTION,
    scheduledTime - COOLDOWN_MS,
  ).run();
  return result.meta.changes;
}

export function securityAlertSummary(metadata: Record<string, unknown> | null) {
  const { reason, events, targets } = metadata ?? {};
  if (typeof events !== "number" || typeof targets !== "number") return null;
  switch (reason) {
    case "ip_blocked":
      return "An agent key was used outside its allowed network. AgentKey blocked access.";
    case "agent_reads":
      return `An agent made ${events} credential, code or passkey requests across ${targets} ${targets === 1 ? "tool" : "tools"}.`;
    case "admin_reads":
      return `An admin accessed login details for ${targets} tools.`;
    case "refusals":
      return `AgentKey refused ${events} requests for credentials, codes or passkeys from one agent.`;
    case "grants":
      return `One administrator or steward granted access ${events} times.`;
    case "new_key":
      return "An agent or steward API key was created or rotated.";
    case "new_passkey":
      return "A new passkey was added.";
    default:
      return null;
  }
}

// Match the audit page's datetime-local fields. The Worker parses them in UTC.
export function securityAlertLink(event: {
  createdAt: Date;
  metadata: Record<string, unknown> | null;
}) {
  const end = event.createdAt.getTime();
  const params = new URLSearchParams({
    from: new Date(end - WINDOW_MS).toISOString().slice(0, 16),
    to: event.createdAt.toISOString().slice(0, 16),
  });
  const agentId = event.metadata?.agentId;
  if (typeof agentId === "string") params.set("agent_id", agentId);
  if (event.metadata?.reason === "ip_blocked") {
    params.set("action", "auth.ip_blocked");
    params.set("to", new Date(end + 60_000).toISOString().slice(0, 16));
  }
  if (event.metadata?.reason === "new_passkey") params.set("action", "passkey.enrolled");
  if (event.metadata?.reason === "admin_reads") params.set("action", "credential.admin_accessed");
  return `/dashboard/audit?${params}`;
}
